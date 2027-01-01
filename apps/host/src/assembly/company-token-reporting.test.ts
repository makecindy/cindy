import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { RoutingDescriptor } from '@cindy/model-providers';
import { createTurnExecutor } from '../agent/turn-executor.mjs';
import { createHostUsageRecording } from '../agent/usage-recording.ts';
import { createHostMessageStore } from '../message-store.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createEventHub } from '../events.mjs';
import { createProfileHoldNotifier } from '../agent/profile-hold.ts';
import { projectHostAuthState } from '../auth-state.ts';
import {
  createHostAnalyticsPreferenceNotifier,
  createHostCompanyTokenReporting,
  isHostProfileWriteBlocked,
  wireHostCompanyTokenReporting,
} from './company-token-reporting.ts';
import { commitAnalyticsPreference } from '../agent/wave4/analyticsPreferenceCore.ts';
import { createHostDocumentRegistry } from '../ipc/document-lifetime.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import {
  setCurrentDbClient,
  clearCurrentDbClient,
  getCurrentDbClientSnapshot,
} from '../../../desktop/src/main/localDb/client/current.ts';
import { setSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.ts';
import { getActiveCatalog, setActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.ts';
import { setActiveLedgerCurrency } from '../../../desktop/src/main/usage/ledgerCurrency.ts';
import {
  companyExecutionReporting,
  startCompanyUsage,
} from '../../../desktop/src/main/usage/companyTokenFacts.ts';
import { CompanyTokenQueue } from '../../../desktop/src/main/usage/companyTokenQueue.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import type { User as AccountUser } from '../../../desktop/src/shared/authUser.ts';

const originalCatalog = getActiveCatalog();
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-company-token-reporting-')));
const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = path.join(root, 'home');
process.env.USERPROFILE = path.join(root, 'home');
fs.mkdirSync(process.env.HOME, { recursive: true });

configureAppDataDir(path.join(root, 'app-data'));
configureHostOwner({ userDataDir: root, ownerId: 'org-member-1' });
const layout = hostRuntimeLayout();
const opened = await openOwnerDatabase({
  userDataDir: root,
  ownerId: 'org-member-1',
  isPackaged: false,
  drizzleDir: layout.drizzleDir,
  sqliteVecExtPath: layout.sqliteVecPath,
});
const ownerDb = {
  sqlite: opened.db,
  client: createDbClientForHandle({
    db: opened.db,
    drizzle: opened.drizzle,
    dispose: async () => { opened.db.close(); },
  }),
};
setCurrentDbClient(ownerDb.client, 'org-member-1');
setActiveLedgerCurrency('USD');

const usage = createHostUsageRecording({
  pricing: {
    getGatewayModelPricing: async () => null,
    getGatewayModelPricingForModel: async () => null,
    getGatewayAccountCurrency: async () => 'USD',
  },
  isOpenAiSubscriptionProviderId: () => false,
  readGatewayKey: () => null, loadDeviceProviders: async () => undefined,
  codexProxyAuthInjection: () => 'env-key',
  isProfileHeld: () => false,
});

interface RecordedRequest {
  method: string;
  url: string;
  authorization: string | undefined;
  body: unknown;
}

type FakeRouteHandler = (
  req: RecordedRequest,
  rawReq: http.IncomingMessage,
  res: http.ServerResponse,
) => Promise<void> | void;

async function startFakeCompanyServer(handler: FakeRouteHandler) {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let body: unknown = undefined;
      if (text) {
        try { body = JSON.parse(text); } catch { body = text; }
      }
      const entry: RecordedRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        authorization: req.headers.authorization,
        body,
      };
      requests.push(entry);
      void Promise.resolve(handler(entry, req, res)).catch(() => {
        if (!res.writableEnded) {
          res.statusCode = 500;
          res.end();
        }
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function makeOrgUser(id: string, orgId: string): AccountUser {
  return {
    id,
    orgId,
    membershipKind: 'org',
    name: `User ${id}`,
    email: `${id}@company.invalid`,
    role: 'member',
    orgName: 'Company',
  } as unknown as AccountUser;
}

function makeMePayload(
  user: AccountUser,
  rule?: {
    models: string[];
    orgRevision: number;
    memberRevision: number;
    participating: boolean;
  } | null,
) {
  return {
    membership: {
      id: user.id,
      orgId: user.orgId,
      kind: 'org',
      role: 'member',
      displayName: user.name,
      email: null,
      orgName: 'Company',
      ...(rule !== undefined ? { companyTokenReporting: rule } : {}),
    },
    passportId: `passport-${user.id}`,
    identities: [],
  };
}

function sendJson(res: http.ServerResponse, status: number, data?: unknown, headers?: Record<string, string>) {
  res.writeHead(status, {
    ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...headers,
  });
  res.end(data !== undefined ? JSON.stringify(data) : undefined);
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    // real-wait: poll local loopback fake HTTP server and async file settlement
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function createHostFixture(baseUrl: string, options?: {
  user?: AccountUser | null;
  authenticated?: boolean;
  realm?: 'cn' | 'global' | null;
  token?: string | null;
  deviceId?: string | null;
  generation?: number;
  reportingBuild?: boolean;
  gatewayBaseUrl?: string;
  byokBase?: Record<string, string>;
  harnesses?: Array<{ key: string; reportsUsage?: boolean }>;
  catalogProviders?: Array<{
    id: string;
    routing: Partial<Record<'claude-code' | 'codex' | 'pi', RoutingDescriptor | undefined>>;
  }>;
}) {
  const profileDir = fs.mkdtempSync(path.join(root, 'profile-'));
  const eventHub = createEventHub();
  const profileHolds = createProfileHoldNotifier();
  const profileWritableListeners = new Set<() => void>();
  const preferenceNotifier = createHostAnalyticsPreferenceNotifier();
  const sessionInvalidatedListeners = new Set<() => void>();

  const state: {
    user: AccountUser | null;
    authenticated: boolean;
    realm: 'cn' | 'global' | null;
    token: string | null;
    deviceId: string | null;
    generation: number;
    authClosed: boolean;
    boundaryPending: boolean;
    shuttingDown: boolean;
    held: boolean;
    reportingBuild: boolean;
    refreshCalls: number;
    refreshResult: boolean;
  } = {
    user: options && 'user' in options ? (options.user ?? null) : makeOrgUser('org-member-1', 'org-1'),
    authenticated: options?.authenticated ?? true,
    realm: (options && 'realm' in options ? (options.realm ?? null) : 'cn'),
    token: options && 'token' in options ? (options.token ?? null) : 'tok-1',
    deviceId: options && 'deviceId' in options ? (options.deviceId ?? null) : 'device-host-1',
    generation: options?.generation ?? 1,
    authClosed: false,
    boundaryPending: false,
    shuttingDown: false,
    held: false,
    reportingBuild: options?.reportingBuild ?? true,
    refreshCalls: 0,
    refreshResult: false,
  };

  const service = createHostCompanyTokenReporting({
    profileDir,
    fetch: (url, init) => {
      assert.ok(url.startsWith('http://127.0.0.1:'), `test must only call local fake server, got ${url}`);
      return globalThis.fetch(url, init);
    },
    projectAuthState: () => projectHostAuthState({
      account: { authenticated: state.authenticated, realm: state.realm },
      accountUser: state.user,
      owner: state.authenticated && state.user ? state.user.id : null,
      generation: state.generation,
      deviceId: state.deviceId,
    }),
    getAccessToken: () => state.token,
    getRealm: () => state.realm,
    fallbackRealm: () => 'cn',
    isAuthClosed: () => state.authClosed,
    isBoundaryPending: () => state.boundaryPending,
    isShuttingDown: () => state.shuttingDown,
    isProfileHeld: () => state.held,
    refreshAuth: async () => {
      state.refreshCalls += 1;
      return state.refreshResult;
    },
    onAuthEvent: (listener) => eventHub.subscribe((event: { type?: string }) => {
      if (event.type === 'auth_changed') listener();
    }),
    onSessionInvalidated: (listener) => {
      sessionInvalidatedListeners.add(listener);
      return () => { sessionInvalidatedListeners.delete(listener); };
    },
    onProfileHold: (listener) => profileHolds.subscribe(listener),
    onProfileWritable: (listener) => {
      profileWritableListeners.add(listener);
      return () => { profileWritableListeners.delete(listener); };
    },
    subscribePreference: preferenceNotifier.subscribe,
    isReportingBuild: () => state.reportingBuild,
    getAuthApiBaseUrl: () => baseUrl,
    getActiveCatalog: () => ({
      providers: options?.catalogProviders ?? [{
        id: 'custom-direct',
        routing: {
          'claude-code': {
            upstream: 'https://api.anthropic.com',
            authStrategy: 'api-key-header',
            wireProtocol: 'anthropic-messages',
          },
          codex: {
            upstream: 'https://api.openai.com',
            authStrategy: 'api-key-header',
            wireProtocol: 'openai-responses',
          },
        },
      }],
    }),
    getPluginHarnessRegistry: () => ({
      list: () => options?.harnesses ?? [
        { key: '_root__cindy-antigravity-acp:agy', reportsUsage: true },
        { key: 'custom:silent-acp', reportsUsage: false },
      ],
    }),
    readByokInferenceBase: (id) => options?.byokBase?.[id] ?? null,
    effectiveXdGatewayBaseUrl: () => options?.gatewayBaseUrl ?? 'https://gateway.cindy.invalid',
  });

  return {
    profileDir,
    outboxFile: path.join(profileDir, 'company-token-outbox.json'),
    delegatedDir: path.join(profileDir, 'company-token-executor'),
    settingsFile: path.join(profileDir, 'analytics-settings.json'),
    state,
    eventHub,
    profileHolds,
    profileWritableListeners,
    preferenceNotifier,
    service,
    emitAuthChanged() {
      eventHub.publish({ type: 'auth_changed' });
    },
    emitSessionInvalidated() {
      for (const listener of sessionInvalidatedListeners) listener();
    },
    enterHold() {
      state.held = true;
      profileHolds.notify();
    },
    releaseHold() {
      state.held = false;
      for (const listener of profileWritableListeners) listener();
    },
    dispose() {
      service.dispose();
    },
  };
}

let turnSeq = 0;
async function runHostClaudeDirectTurn(model: string, inputTokens: number, outputTokens: number) {
  const sessionId = `company-turn-${++turnSeq}`;
  ownerDb.sqlite.prepare(
    `INSERT INTO sessions(id,source,status,created_at,updated_at,model) VALUES (?, 'desktop', 'active', 1, 1, ?)`,
  ).run(sessionId, model);
  setSessionProvider(sessionId, 'anthropic');

  const listeners = new Set<(event: Record<string, unknown>) => void>();
  const session = {
    id: sessionId,
    instanceId: `runtime-${sessionId}`,
    agentKind: 'claude-code' as const,
    remoteHostId: null,
    agentDeviceId: null,
    workDir: root,
    getTurnGeneration: () => 1,
    isTurnRunning: () => false,
    onEvent(listener: (event: Record<string, unknown>) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    holdEventStream() {},
    async abort() {},
  };
  const emit = (event: Record<string, unknown>) => {
    for (const listener of [...listeners]) listener({ sessionTurnGeneration: 1, ...event });
  };
  const store = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish() {} });
  let runtimeOwner: ReturnType<typeof getCurrentDbClientSnapshot> = null;
  const executor = createTurnExecutor({
    getMaker: () => ({ getSession: (sid: string) => (sid === sessionId ? session : null), async closeSession() {} }),
    assertCurrent() {
      if (runtimeOwner === null) runtimeOwner = getCurrentDbClientSnapshot();
      if (runtimeOwner !== getCurrentDbClientSnapshot()) throw new Error('owner changed');
    },
    isCurrent: () => runtimeOwner !== null && runtimeOwner === getCurrentDbClientSnapshot(),
    isStoppingRuntime: () => false,
    hub: { publish() {} },
    persistMessage: store,
    getOwner: getCurrentDbClientSnapshot,
    onPersistenceError: () => {},
    onTerminal() {},
    markStarted: async () => {},
    markEnded: async () => {},
    usage,
    runtimeOwner: () => runtimeOwner,
  });

  await executor.beginHostTurn(sessionId);
  emit({ type: 'status', source: 'claude-code', data: { isRunning: true } });
  emit({ type: 'text', source: 'claude-code', data: { text: 'done', isFinal: true }, agentMeta: { uuid: `msg-${turnSeq}` } });
  emit({
    type: 'done',
    source: 'claude-code',
    data: {
      total_cost_usd: 0,
      modelUsageCumulativeStartsAtZero: true,
      modelUsage: { [model]: { inputTokens, outputTokens, cacheReadInputTokens: 10, cacheCreationInputTokens: 5, costUSD: 0 } },
    },
  });
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  await usage.drain();
  usage.open();
}

after(async () => {
  setActiveCatalog(originalCatalog);
  usage.close();
  clearCurrentDbClient();
  await ownerDb.client.dispose();
  for (const [key, value] of [['HOME', savedEnv.HOME], ['USERPROFILE', savedEnv.USERPROFILE]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test('1. Host turn records direct-route company tokens and uploads exact Desktop schema after upload slot', { timeout: 30_000 }, async () => {
  const user = makeOrgUser('org-member-1', 'org-1');
  const uploadedBatches: Array<{ authorization?: string; body: Record<string, unknown> }> = [];
  const server = await startFakeCompanyServer((req, _raw, res) => {
    if (req.url === '/api/me') {
      return sendJson(res, 200, makeMePayload(user, {
        models: ['claude-sonnet-4-6'],
        orgRevision: 4,
        memberRevision: 2,
        participating: true,
      }));
    }
    if (req.url === '/api/orgs/org-1/company-token-reporting/batches' && req.method === 'POST') {
      uploadedBatches.push({ authorization: req.authorization, body: req.body as Record<string, unknown> });
      return sendJson(res, 204);
    }
    sendJson(res, 404);
  });

  const fixture = createHostFixture(server.baseUrl, {
    user,
    catalogProviders: [{
      id: 'anthropic',
      routing: {
        'claude-code': {
          upstream: 'https://api.anthropic.com',
          authStrategy: 'api-key-header',
          wireProtocol: 'anthropic-messages',
        },
      },
    }],
  });

  try {
    fixture.service.refresh();
    await waitFor(() => companyExecutionReporting()?.available() === true);

    await runHostClaudeDirectTurn('claude-sonnet-4-6', 120, 30);

    assert.ok(fs.existsSync(fixture.outboxFile), 'turn usage must be written to shared company-token-outbox.json');
    const saved = JSON.parse(fs.readFileSync(fixture.outboxFile, 'utf8'));
    const today = new Date().toISOString().slice(0, 10);
    assert.equal(saved.owner, JSON.stringify(['cn', 'org-1', 'org-member-1']));
    assert.equal(saved.orgRevision, 4);
    assert.equal(saved.memberRevision, 2);
    assert.deepEqual(saved.rows, [{
      day: today,
      model: 'claude-sonnet-4-6',
      input: 120,
      output: 30,
      cacheRead: 10,
      cacheWrite: 5,
    }]);
    assert.equal(uploadedBatches.length, 0, 'today bucket must wait for daily upload slot');

    saved.rows[0].day = '2025-01-05';
    fs.writeFileSync(fixture.outboxFile, JSON.stringify(saved), { mode: 0o600 });
    fixture.service.refresh();
    await waitFor(() => uploadedBatches.length === 1);

    const batch = uploadedBatches[0]!;
    assert.equal(batch.authorization, 'Bearer tok-1');
    assert.deepEqual(Object.keys(batch.body).sort(), ['batchId', 'memberRevision', 'orgRevision', 'rows']);
    assert.equal(typeof batch.body.batchId, 'string');
    assert.equal(batch.body.orgRevision, 4);
    assert.equal(batch.body.memberRevision, 2);
    assert.deepEqual(batch.body.rows, [{
      day: '2025-01-05',
      model: 'claude-sonnet-4-6',
      input: 120,
      output: 30,
      cacheRead: 10,
      cacheWrite: 5,
    }]);
    await waitFor(() => !fs.existsSync(fixture.outboxFile));
  } finally {
    fixture.dispose();
    await server.close();
  }
});

test('2. Four privacy/no-report boundaries: org disabled, user disabled, account switched, logged out', { timeout: 30_000 }, async () => {
  const userA = makeOrgUser('org-member-a', 'org-1');
  const userB = makeOrgUser('org-member-b', 'org-2');
  let orgEnabled = false;
  let memberParticipating = true;
  const participationUpdates: Array<{ url: string; body: unknown }> = [];
  const uploadedBatches: Array<{ url: string; body: unknown }> = [];

  const server = await startFakeCompanyServer((req, _raw, res) => {
    if (req.url === '/api/me') {
      const currentUser = req.authorization === 'Bearer tok-b' ? userB : userA;
      if (!orgEnabled && currentUser === userA) {
        return sendJson(res, 200, makeMePayload(currentUser));
      }
      return sendJson(res, 200, makeMePayload(currentUser, {
        models: ['gpt-5'],
        orgRevision: 1,
        memberRevision: 1,
        participating: currentUser === userA ? memberParticipating : true,
      }));
    }
    if (req.url.endsWith('/participation') && req.method === 'PUT') {
      participationUpdates.push({ url: req.url, body: req.body });
      memberParticipating = Boolean((req.body as { participating?: boolean })?.participating);
      return sendJson(res, 204);
    }
    if (req.url.endsWith('/batches') && req.method === 'POST') {
      uploadedBatches.push({ url: req.url, body: req.body });
      return sendJson(res, 204);
    }
    sendJson(res, 404);
  });

  const fixture = createHostFixture(server.baseUrl, { user: userA, token: 'tok-a' });
  try {
    new CompanyTokenQueue(fixture.outboxFile).add(
      { owner: JSON.stringify(['cn', 'org-1', 'org-member-a']), orgRevision: 1, memberRevision: 1 },
      [{ day: '2025-01-01', model: 'gpt-5', input: 10, output: 2, cacheRead: 0, cacheWrite: 0 }],
    );
    fixture.service.refresh();
    await waitFor(() => server.requests.some((r) => r.url === '/api/me'));
    await waitFor(() => !fs.existsSync(fixture.outboxFile));
    assert.equal(startCompanyUsage(), undefined);
    assert.equal(companyExecutionReporting()?.available(), false);
    assert.equal(uploadedBatches.length, 0);

    orgEnabled = true;
    fixture.service.refresh();
    await waitFor(() => companyExecutionReporting()?.available() === true);
    const recordBeforeOptOut = startCompanyUsage()!;
    assert.equal(typeof recordBeforeOptOut, 'function');
    recordBeforeOptOut([{ model: 'gpt-5', input: 50, output: 10, cacheRead: 0, cacheWrite: 0 }]);
    assert.ok(fs.existsSync(fixture.outboxFile));

    fs.writeFileSync(fixture.settingsFile, JSON.stringify({ analyticsEnabled: false }));
    fixture.preferenceNotifier.notify(false, false);
    assert.equal(startCompanyUsage(), undefined);
    assert.equal(fs.existsSync(fixture.outboxFile), false, 'disabling analytics must purge pending outbox immediately');
    recordBeforeOptOut([{ model: 'gpt-5', input: 99, output: 1, cacheRead: 0, cacheWrite: 0 }]);
    assert.equal(fs.existsSync(fixture.outboxFile), false, 'stale turn capture callback must not write after opt-out');
    await waitFor(() => participationUpdates.length === 1);
    assert.deepEqual(participationUpdates[0]?.body, { participating: false });
    assert.equal(uploadedBatches.length, 0);

    fs.writeFileSync(fixture.settingsFile, JSON.stringify({ analyticsEnabled: true }));
    fixture.preferenceNotifier.notify(true, true);
    await waitFor(() => companyExecutionReporting()?.available() === true);
    assert.equal(participationUpdates.length, 2);
    assert.deepEqual(participationUpdates[1]?.body, { participating: true });
    const recordA = startCompanyUsage()!;
    recordA([{ model: 'gpt-5', input: 33, output: 7, cacheRead: 0, cacheWrite: 0 }]);
    assert.ok(fs.existsSync(fixture.outboxFile));

    fixture.state.user = userB;
    fixture.state.token = 'tok-b';
    fixture.state.generation = 2;
    fixture.emitAuthChanged();
    assert.equal(fs.existsSync(fixture.outboxFile), false, 'account switch must purge outgoing owner outbox');
    recordA([{ model: 'gpt-5', input: 88, output: 12, cacheRead: 0, cacheWrite: 0 }]);
    assert.equal(fs.existsSync(fixture.outboxFile), false, 'outgoing owner turn callback must not record after account switch');
    await waitFor(() => companyExecutionReporting()?.available() === true);
    assert.equal(uploadedBatches.length, 0, 'outgoing account batches must never upload under new account');

    startCompanyUsage()!([{ model: 'gpt-5', input: 15, output: 5, cacheRead: 0, cacheWrite: 0 }]);
    assert.ok(fs.existsSync(fixture.outboxFile));

    fixture.state.authenticated = false;
    fixture.state.user = null;
    fixture.state.token = null;
    fixture.emitSessionInvalidated();
    assert.equal(startCompanyUsage(), undefined);
    assert.equal(companyExecutionReporting()?.available(), false);
    assert.equal(fs.existsSync(fixture.outboxFile), false, 'logout must purge pending outbox');
    assert.equal(uploadedBatches.length, 0);
  } finally {
    fixture.dispose();
    await server.close();
  }
});

test('3. Rate-limit (429 Retry-After) backs off without hammering server and retries after cooldown', { timeout: 30_000 }, async () => {
  const user = makeOrgUser('org-member-rate', 'org-rate');
  let batchAttempts = 0;
  let grantAttempts = 0;
  const server = await startFakeCompanyServer((req, _raw, res) => {
    if (req.url === '/api/me') {
      return sendJson(res, 200, makeMePayload(user, {
        models: ['gpt-5'],
        orgRevision: 2,
        memberRevision: 1,
        participating: true,
      }));
    }
    if (req.url.endsWith('/batches') && req.method === 'POST') {
      batchAttempts += 1;
      if (batchAttempts === 1) {
        return sendJson(res, 429, undefined, { 'Retry-After': '1' });
      }
      return sendJson(res, 204);
    }
    if (req.url.endsWith('/grants') && req.method === 'POST') {
      grantAttempts += 1;
      if (grantAttempts === 1) {
        return sendJson(res, 429, undefined, { 'Retry-After': '1' });
      }
      return sendJson(res, 200, { grant: 'grant-after-retry' });
    }
    sendJson(res, 404);
  });

  const fixture = createHostFixture(server.baseUrl, { user, token: 'tok-rate' });
  try {
    new CompanyTokenQueue(fixture.outboxFile).add(
      { owner: JSON.stringify(['cn', 'org-rate', 'org-member-rate']), orgRevision: 2, memberRevision: 1 },
      [{ day: '2025-01-02', model: 'gpt-5', input: 40, output: 10, cacheRead: 0, cacheWrite: 0 }],
    );

    fixture.service.refresh();
    await waitFor(() => batchAttempts === 1);
    assert.ok(fs.existsSync(fixture.outboxFile), 'rate-limited batch must remain queued');

    fixture.service.refresh();
    await waitFor(() => server.requests.filter((r) => r.url === '/api/me').length >= 2);
    assert.equal(batchAttempts, 1, 'direct /batches must respect Retry-After cooldown');

    const execution = companyExecutionReporting()!;
    await assert.rejects(
      execution.issue({ nonce: 'n1', recipient: 'r1' }),
      /deferred/,
    );
    assert.equal(grantAttempts, 1);
    await assert.rejects(
      execution.issue({ nonce: 'n2', recipient: 'r2' }),
      /deferred/,
    );
    assert.equal(grantAttempts, 1, 'second /grants call during cooldown must not hit server');

    await waitFor(() => batchAttempts === 2 && !fs.existsSync(fixture.outboxFile), 4_000);
    let grant: string | null = null;
    const grantDeadline = Date.now() + 4_000;
    while (grant === null) {
      try {
        grant = await execution.issue({ nonce: 'n3', recipient: 'r3' });
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes('deferred') || Date.now() > grantDeadline) throw error;
        // real-wait: wait for local 429 Retry-After + jitter cooldown against fake HTTP server
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    assert.equal(grant, 'grant-after-retry');
    assert.equal(grantAttempts, 2);
  } finally {
    fixture.dispose();
    await server.close();
  }
});

test('4. Account switch mid-upload aborts in-flight request, purges outbox, and prevents cross-account leak', { timeout: 30_000 }, async () => {
  const userA = makeOrgUser('org-member-a', 'org-a');
  const userB = makeOrgUser('org-member-b', 'org-b');
  let batchRequestStarted = false;
  let batchAbortedOnServer = false;
  const pendingBatch: { release?: () => void } = {};
  const committedBatches: Array<{ url: string; auth?: string }> = [];

  const server = await startFakeCompanyServer((req, rawReq, res) => {
    if (req.url === '/api/me') {
      const currentUser = req.authorization === 'Bearer tok-b' ? userB : userA;
      return sendJson(res, 200, makeMePayload(currentUser, {
        models: ['gpt-5'],
        orgRevision: 1,
        memberRevision: 1,
        participating: true,
      }));
    }
    if (req.url.endsWith('/batches') && req.method === 'POST') {
      if (req.authorization === 'Bearer tok-a') {
        batchRequestStarted = true;
        rawReq.on('close', () => {
          if (!res.writableEnded) batchAbortedOnServer = true;
        });
        pendingBatch.release = () => {
          if (!res.writableEnded) sendJson(res, 204);
        };
        return;
      }
      committedBatches.push({ url: req.url, auth: req.authorization });
      return sendJson(res, 204);
    }
    sendJson(res, 404);
  });

  const fixture = createHostFixture(server.baseUrl, { user: userA, token: 'tok-a' });
  try {
    new CompanyTokenQueue(fixture.outboxFile).add(
      { owner: JSON.stringify(['cn', 'org-a', 'org-member-a']), orgRevision: 1, memberRevision: 1 },
      [{ day: '2025-01-03', model: 'gpt-5', input: 77, output: 13, cacheRead: 0, cacheWrite: 0 }],
    );

    fixture.service.refresh();
    await waitFor(() => batchRequestStarted);

    fixture.state.user = userB;
    fixture.state.token = 'tok-b';
    fixture.state.generation = 2;
    fixture.emitAuthChanged();

    assert.equal(fs.existsSync(fixture.outboxFile), false);
    await waitFor(() => batchAbortedOnServer);
    pendingBatch.release?.();

    await waitFor(() => companyExecutionReporting()?.available() === true);
    assert.deepEqual(committedBatches, []);
  } finally {
    pendingBatch.release?.();
    fixture.dispose();
    await server.close();
  }
});

test('5. Profile hold suspends without deleting Desktop shared files, and resumes cleanly after release', { timeout: 30_000 }, async () => {
  const user = makeOrgUser('org-member-hold', 'org-hold');
  let batchStarted = false;
  let batchAborted = false;
  let holdSecondBatch = true;
  const completedUploads: unknown[] = [];

  const server = await startFakeCompanyServer((req, rawReq, res) => {
    if (req.url === '/api/me') {
      return sendJson(res, 200, makeMePayload(user, {
        models: ['gpt-5'],
        orgRevision: 3,
        memberRevision: 1,
        participating: true,
      }));
    }
    if (req.url.endsWith('/batches') && req.method === 'POST') {
      if (holdSecondBatch) {
        holdSecondBatch = false;
        batchStarted = true;
        rawReq.on('close', () => {
          if (!res.writableEnded) batchAborted = true;
        });
        return;
      }
      completedUploads.push(req.body);
      return sendJson(res, 204);
    }
    sendJson(res, 404);
  });

  const fixture = createHostFixture(server.baseUrl, { user, token: 'tok-hold' });
  const ownerScope = {
    owner: JSON.stringify(['cn', 'org-hold', 'org-member-hold']),
    orgRevision: 3,
    memberRevision: 1,
  };
  try {
    new CompanyTokenQueue(fixture.outboxFile).add(ownerScope, [
      { day: '2025-01-04', model: 'gpt-5', input: 20, output: 5, cacheRead: 0, cacheWrite: 0 },
    ]);

    fixture.service.refresh();
    await waitFor(() => batchStarted);

    fixture.enterHold();
    await waitFor(() => batchAborted);

    assert.ok(fs.existsSync(fixture.outboxFile), 'profile hold must preserve Desktop shared outbox file');
    const beforeHoldSnapshot = fs.readFileSync(fixture.outboxFile, 'utf8');
    assert.equal(startCompanyUsage(), undefined);
    assert.equal(companyExecutionReporting()?.available(), false);

    fixture.preferenceNotifier.notify(false, false);
    assert.equal(fs.readFileSync(fixture.outboxFile, 'utf8'), beforeHoldSnapshot);

    new CompanyTokenQueue(fixture.outboxFile).add(ownerScope, [
      { day: '2025-01-05', model: 'gpt-5', input: 30, output: 10, cacheRead: 0, cacheWrite: 0 },
    ]);

    fixture.releaseHold();
    await waitFor(() => completedUploads.length === 2 && !fs.existsSync(fixture.outboxFile));

    startCompanyUsage()!([{ model: 'gpt-5', input: 25, output: 5, cacheRead: 0, cacheWrite: 0 }]);
    const savedBeforeSecondHold = JSON.parse(fs.readFileSync(fixture.outboxFile, 'utf8'));
    savedBeforeSecondHold.rows[0].day = '2025-01-04';
    fs.writeFileSync(fixture.outboxFile, JSON.stringify(savedBeforeSecondHold), { mode: 0o600 });
    fixture.enterHold();
    fs.writeFileSync(fixture.settingsFile, JSON.stringify({ analyticsEnabled: false }));
    fixture.releaseHold();
    await waitFor(() => !fs.existsSync(fixture.outboxFile));
    assert.equal(completedUploads.length, 2, 'Host must purge without uploading if Desktop opted out during hold');

    fs.writeFileSync(fixture.settingsFile, JSON.stringify({ analyticsEnabled: true }));
    fixture.preferenceNotifier.notify(true, true);
    await waitFor(() => companyExecutionReporting()?.available() === true);
    startCompanyUsage()!([{ model: 'gpt-5', input: 11, output: 2, cacheRead: 0, cacheWrite: 0 }]);
    assert.ok(fs.existsSync(fixture.outboxFile));
    fs.writeFileSync(fixture.settingsFile, '{corrupt-json');
    fixture.service.refresh();
    await waitFor(() => companyExecutionReporting()?.available() === false);
    assert.equal(startCompanyUsage(), undefined);
    assert.ok(fs.existsSync(fixture.outboxFile), 'unreadable settings must pause without purging existing outbox');

    fixture.state.shuttingDown = true;
    fixture.service.dispose();
    fixture.emitSessionInvalidated();
    assert.ok(fs.existsSync(fixture.outboxFile), 'normal shutdown must preserve queued outbox');
  } finally {
    fixture.dispose();
    await server.close();
  }
});

test('6. Delegated execution (challenge/issue/redeem/receipts) and route classification match Desktop', { timeout: 30_000 }, async () => {
  const user = makeOrgUser('org-member-exec', 'org-exec');
  const receiptId = '11111111-2222-4333-8444-555555555555';
  const today = new Date().toISOString().slice(0, 10);
  const receiptUploads: unknown[] = [];

  const server = await startFakeCompanyServer((req, _raw, res) => {
    if (req.url === '/api/me') {
      return sendJson(res, 200, makeMePayload(user, {
        models: ['gpt-5'],
        orgRevision: 5,
        memberRevision: 2,
        participating: true,
      }));
    }
    if (req.url.endsWith('/grants') && req.method === 'POST') {
      return sendJson(res, 200, { grant: 'signed-grant-1' });
    }
    if (req.url.endsWith('/redeem') && req.method === 'POST') {
      return sendJson(res, 200, {
        receipt: receiptId,
        expires: Date.now() + 3_600_000,
        day: today,
        orgRevision: 5,
        memberRevision: 2,
      });
    }
    if (req.url.endsWith('/receipts/check') && req.method === 'POST') {
      return sendJson(res, 200, { receipts: [receiptId] });
    }
    if (req.url.endsWith(`/receipts/${receiptId}/batches`) && req.method === 'POST') {
      receiptUploads.push(req.body);
      return sendJson(res, 204);
    }
    sendJson(res, 404);
  });

  const fixture = createHostFixture(server.baseUrl, {
    user,
    token: 'tok-exec',
    gatewayBaseUrl: 'https://gateway.cindy.invalid',
    byokBase: {
      'byok-direct': 'https://llm.enterprise.example',
      'byok-gateway': 'https://gateway.cindy.invalid/v1',
    },
    catalogProviders: [
      {
        id: 'xd',
        routing: {
          'claude-code': { upstream: 'https://gateway.cindy.invalid', authStrategy: 'gateway-key', wireProtocol: 'anthropic-messages' },
        },
      },
      {
        id: 'disguised-gateway',
        routing: {
          'claude-code': { upstream: 'https://gateway.cindy.invalid/proxy', authStrategy: 'api-key-header', wireProtocol: 'anthropic-messages' },
        },
      },
      {
        id: 'custom-direct',
        routing: {
          'claude-code': { upstream: 'https://api.anthropic.com', authStrategy: 'api-key-header', wireProtocol: 'anthropic-messages' },
        },
      },
    ],
  });

  try {
    fixture.service.refresh();
    await waitFor(() => companyExecutionReporting()?.available() === true);
    const execution = companyExecutionReporting()!;

    assert.equal(execution.direct('xd', 'claude-code'), false);
    assert.equal(execution.direct('disguised-gateway', 'claude-code'), false);
    assert.equal(execution.direct('custom-direct', 'claude-code'), true);
    assert.equal(execution.direct('acp-plugin:_root__cindy-antigravity-acp:agy', 'acp'), true);
    assert.equal(execution.direct('acp-plugin:custom:silent-acp', 'acp'), false);
    assert.equal(execution.direct('acp-plugin:_root__cindy-antigravity-acp:agy@byok-direct', 'acp'), false);
    assert.equal(execution.directByokPlugin?.('byok-direct'), true);
    assert.equal(execution.directByokPlugin?.('byok-gateway'), false);

    const challenge = execution.challenge('nonce-123');
    assert.ok(challenge && challenge.nonce === 'nonce-123' && /^[a-f0-9]{64}$/.test(challenge.recipient));
    const grant = await execution.issue(challenge);
    assert.equal(grant, 'signed-grant-1');
    const redeemed = await execution.redeem('nonce-123', grant);
    assert.ok(redeemed && redeemed.receipt === receiptId);
    redeemed.record([{ model: 'gpt-5', input: 60, output: 15, cacheRead: 4, cacheWrite: 1 }]);

    const receiptFile = path.join(fixture.delegatedDir, receiptId);
    assert.ok(fs.existsSync(receiptFile));
    const storedReceipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
    storedReceipt.rows[0].day = '2025-01-05';
    fs.writeFileSync(receiptFile, JSON.stringify(storedReceipt), { mode: 0o600 });

    fixture.service.refresh();
    await waitFor(() => receiptUploads.length === 1 && !fs.existsSync(receiptFile));
    assert.deepEqual((receiptUploads[0] as { rows: unknown[] }).rows, [{
      day: '2025-01-05',
      model: 'gpt-5',
      input: 60,
      output: 15,
      cacheRead: 4,
      cacheWrite: 1,
    }]);
  } finally {
    fixture.dispose();
    await server.close();
  }
});

test('7. wireHostCompanyTokenReporting connects eventHub, profileHolds, profileWritableListeners, and preference notifier', { timeout: 30_000 }, async () => {
  const savedTapdbDev = process.env.XDT_TAPDB_DEV;
  delete process.env.XDT_TAPDB_DEV;
  const user = makeOrgUser('org-member-wire', 'org-wire');
  const server = await startFakeCompanyServer((req, _raw, res) => {
    if (req.url === '/api/me') {
      return sendJson(res, 200, makeMePayload(user, {
        models: ['gpt-5'],
        orgRevision: 1,
        memberRevision: 1,
        participating: true,
      }));
    }
    sendJson(res, 204);
  });
  const profileDir = fs.mkdtempSync(path.join(root, 'profile-wire-'));
  const eventHub = createEventHub();
  const profileHolds = createProfileHoldNotifier();
  const profileWritableListeners = new Set<() => void>();
  const prefs = createHostAnalyticsPreferenceNotifier();
  let held = false;

  const service = wireHostCompanyTokenReporting({
    profileDir,
    fetch: (url, init) => {
      assert.ok(url.startsWith('http://127.0.0.1:'));
      return globalThis.fetch(url, init);
    },
    projectAuthState: () => projectHostAuthState({
      account: { authenticated: true, realm: 'cn' },
      accountUser: user,
      owner: user.id,
      generation: 1,
      deviceId: 'dev-wire',
    }),
    getAccessToken: () => 'tok-wire',
    getRealm: () => 'cn',
    isAuthClosed: () => false,
    isShuttingDown: () => false,
    isProfileHeld: () => held,
    refreshAuth: async () => false,
    eventHub,
    profileHolds,
    profileWritableListeners,
    subscribePreference: prefs.subscribe,
  });

  try {
    assert.equal(profileWritableListeners.size, 1);
    service.refresh();
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(server.requests.length, 0, 'non-reporting build must not send requests');
    held = true;
    profileHolds.notify();
    held = false;
    for (const listener of profileWritableListeners) listener();
  } finally {
    service.dispose();
    assert.equal(profileWritableListeners.size, 0, 'dispose must clean up profileWritableListeners');
    if (savedTapdbDev === undefined) delete process.env.XDT_TAPDB_DEV;
    else process.env.XDT_TAPDB_DEV = savedTapdbDev;
    await server.close();
  }
});

test('8. commitAnalyticsPreference notifies company token reporting before post-commit deliver disconnect', { timeout: 30_000 }, async () => {
  const user = makeOrgUser('org-member-1', 'org-post-commit');
  const participationUpdates: unknown[] = [];
  const server = await startFakeCompanyServer((req, _raw, res) => {
    if (req.url === '/api/me') {
      return sendJson(res, 200, makeMePayload(user, {
        models: ['gpt-5'],
        orgRevision: 1,
        memberRevision: 1,
        participating: true,
      }));
    }
    if (req.url.endsWith('/participation') && req.method === 'PUT') {
      participationUpdates.push(req.body);
      return sendJson(res, 204);
    }
    sendJson(res, 204);
  });

  const fixture = createHostFixture(server.baseUrl, { user, token: 'tok-post-commit' });
  try {
    fixture.service.refresh();
    await waitFor(() => companyExecutionReporting()?.available() === true);
    startCompanyUsage()!([{ model: 'gpt-5', input: 42, output: 8, cacheRead: 0, cacheWrite: 0 }]);
    assert.ok(fs.existsSync(fixture.outboxFile));

    const ac = new AbortController();
    const docId = '01950000-0000-7000-8000-000000000001';
    const ownerStamp = { dataOwnerId: 'org-member-1', ownerGeneration: 1 };
    const registry = createHostDocumentRegistry();
    const stream = {
      id: 'stream-post-commit',
      signal: ac.signal,
      windowSignal: ac.signal,
      takeWindowBinding: () => ({ windowRole: 'main' as const, connectionGeneration: 1 }),
    };
    const docScope = { stream, document: docId, instance: 'host-inst-1', owner: ownerStamp };
    const docTicket = registry.control(docScope, 'open', Date.now(), undefined, undefined);
    const caller = {
      caller: 'local' as const,
      owner: ownerStamp,
      signal: ac.signal,
      registerReplyCheck: () => {},
    };
    registry.bind(caller, docScope, docTicket, () => true, false, []);
    const authority = {
      readOwnerStamp: () => ({ dataOwnerId: 'org-member-1', ownerGeneration: 1 }),
      isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => 0,
      assertWritable: () => {},
    };
    const scope = {
      document: 'doc-post-commit',
      signal: ac.signal,
      assertCurrent() {
        if (fs.existsSync(fixture.settingsFile)) {
          const onDisk = JSON.parse(fs.readFileSync(fixture.settingsFile, 'utf8'));
          if (onDisk.analyticsEnabled === false) throw new Error('window disconnected after commit');
        }
      },
      assertBeforeCommit() {},
    };
    const reporter = {
      realm: () => 'cn' as const,
      dispatch: async () => {},
      onCommitted({ enabled, consent, reset }: { enabled: boolean; consent: boolean; reset: boolean }) {
        fixture.preferenceNotifier.notify(enabled && consent, reset ? undefined : enabled);
      },
    };
    const drain = await commitAnalyticsPreference(
      caller, false, { step: 'drain', ticket: '', enabled: false, reporting: false },
      fixture.profileDir, authority, () => scope as never, reporter,
    );
    const apply = await commitAnalyticsPreference(
      caller, false, { step: 'apply', ticket: drain.ticket, enabled: false, reporting: false },
      fixture.profileDir, authority, () => scope as never, reporter,
    );
    await assert.rejects(
      commitAnalyticsPreference(
        caller, false, { step: 'finish', ticket: apply.ticket, enabled: false, reporting: false },
        fixture.profileDir, authority, () => scope as never, reporter,
      ),
      /window disconnected after commit/,
    );

    assert.equal(startCompanyUsage(), undefined, 'post-commit disconnect must still disable company reporting');
    assert.equal(fs.existsSync(fixture.outboxFile), false, 'post-commit disconnect must still purge pending outbox');
    await waitFor(() => participationUpdates.length === 1);
    assert.deepEqual(participationUpdates[0], { participating: false });
  } finally {
    fixture.dispose();
    await server.close();
  }
});

test('9. Stale coexistence state after logout never purges Desktop outbox on 12h timer, while active-monitor logout purges and cross-account leftovers never upload', { timeout: 30_000 }, async () => {
  assert.equal(isHostProfileWriteBlocked({ holdReason: null, coexistenceState: 'desktop-running', monitorActive: true }), true);
  assert.equal(isHostProfileWriteBlocked({ holdReason: null, coexistenceState: undefined, monitorActive: true }), true);
  assert.equal(isHostProfileWriteBlocked({ holdReason: null, coexistenceState: 'clear', monitorActive: false }), true);
  assert.equal(isHostProfileWriteBlocked({ holdReason: 'desktop', coexistenceState: 'clear', monitorActive: true }), true);
  assert.equal(isHostProfileWriteBlocked({ holdReason: null, coexistenceState: 'clear', monitorActive: true }), false);

  const receiptA = '11111111-1111-4111-8111-111111111111';
  const receiptDesktop = '22222222-2222-4222-8222-222222222222';
  const ownerA = { owner: JSON.stringify(['cn', 'org-a', 'org-member-a']), orgRevision: 1, memberRevision: 1 };
  const ownerDesktop = { owner: JSON.stringify(['cn', 'org-desktop', 'org-member-desktop']), orgRevision: 1, memberRevision: 1 };

  mock.timers.enable({ apis: ['setTimeout'] });
  const fixture = createHostFixture('http://127.0.0.1:1', {
    authenticated: true,
    user: makeOrgUser('org-member-a', 'org-a'),
    token: 'tok-a',
    realm: 'cn',
    deviceId: 'dev-a',
  });
  let monitorActive = true;
  let coexistenceState: string | undefined = 'clear';
  let holdReason: string | null = null;
  const syncHeld = () => {
    fixture.state.held = isHostProfileWriteBlocked({ holdReason, coexistenceState, monitorActive });
  };
  try {
    syncHeld();
    new CompanyTokenQueue(fixture.outboxFile).add(ownerA, [
      { day: '2025-01-04', model: 'gpt-5', input: 20, output: 5, cacheRead: 0, cacheWrite: 0 },
    ]);
    fs.mkdirSync(fixture.delegatedDir, { recursive: true, mode: 0o700 });
    new CompanyTokenQueue(path.join(fixture.delegatedDir, receiptA)).add(ownerA, [
      { day: '2025-01-04', model: 'gpt-5', input: 10, output: 2, cacheRead: 0, cacheWrite: 0 },
    ]);

    fixture.state.authClosed = true;
    fixture.state.authenticated = false;
    fixture.state.user = null;
    fixture.state.token = null;
    fixture.service.refresh();
    assert.equal(fs.existsSync(fixture.outboxFile), false);
    assert.equal(fs.existsSync(path.join(fixture.delegatedDir, receiptA)), false);

    monitorActive = false;
    syncHeld();
    fixture.service.suspend();

    new CompanyTokenQueue(fixture.outboxFile).add(ownerDesktop, [
      { day: '2025-01-05', model: 'gpt-5', input: 30, output: 6, cacheRead: 0, cacheWrite: 0 },
    ]);
    fs.mkdirSync(fixture.delegatedDir, { recursive: true, mode: 0o700 });
    new CompanyTokenQueue(path.join(fixture.delegatedDir, receiptDesktop)).add(ownerDesktop, [
      { day: '2025-01-05', model: 'gpt-5', input: 15, output: 3, cacheRead: 0, cacheWrite: 0 },
    ]);

    fixture.service.refresh();
    mock.timers.tick(12 * 60 * 60_000 + 1_000);
    assert.equal(fs.existsSync(fixture.outboxFile), true);
    assert.equal(fs.existsSync(path.join(fixture.delegatedDir, receiptDesktop)), true);
  } finally {
    fixture.dispose();
    mock.timers.reset();
  }

  const userB = makeOrgUser('org-member-b', 'org-b');
  const uploadedBatches: Array<{ url: string; body: unknown }> = [];
  const checkedReceipts: string[][] = [];
  const server = await startFakeCompanyServer((req, _rawReq, res) => {
    if (req.url === '/api/me') {
      sendJson(res, 200, makeMePayload(userB, {
        participating: true,
        orgRevision: 1,
        memberRevision: 1,
        models: ['gpt-5'],
      }));
      return;
    }
    if (req.url.endsWith('/receipts/check')) {
      const parsed = req.body as { receipts: string[] };
      checkedReceipts.push(parsed.receipts);
      sendJson(res, 200, { receipts: [] });
      return;
    }
    if (req.url.includes('/batches')) {
      uploadedBatches.push({ url: req.url, body: req.body });
      sendJson(res, 200, { ok: true });
      return;
    }
    sendJson(res, 404);
  });

  const fixtureCross = createHostFixture(server.baseUrl, {
    authenticated: true,
    user: makeOrgUser('org-member-a', 'org-a'),
    token: 'tok-a',
    realm: 'cn',
    deviceId: 'dev-cross',
  });
  try {
    fs.writeFileSync(fixtureCross.settingsFile, JSON.stringify({ enabled: true }));
    new CompanyTokenQueue(fixtureCross.outboxFile).add(ownerA, [
      { day: '2025-01-01', model: 'gpt-5', input: 99, output: 11, cacheRead: 0, cacheWrite: 0 },
    ]);
    fs.mkdirSync(fixtureCross.delegatedDir, { recursive: true, mode: 0o700 });
    new CompanyTokenQueue(path.join(fixtureCross.delegatedDir, receiptA)).add(ownerA, [
      { day: '2025-01-01', model: 'gpt-5', input: 44, output: 7, cacheRead: 0, cacheWrite: 0 },
    ]);

    fixtureCross.state.held = true;
    fixtureCross.state.authClosed = true;
    fixtureCross.state.authenticated = false;
    fixtureCross.state.user = null;
    fixtureCross.state.token = null;
    fixtureCross.service.refresh();
    assert.equal(fs.existsSync(fixtureCross.outboxFile), true);
    assert.equal(fs.existsSync(path.join(fixtureCross.delegatedDir, receiptA)), true);

    fixtureCross.state.authClosed = false;
    fixtureCross.state.authenticated = true;
    fixtureCross.state.user = userB;
    fixtureCross.state.token = 'tok-b';
    fixtureCross.state.generation += 1;
    fixtureCross.state.held = false;
    fixtureCross.service.refresh();

    await waitFor(() => !fs.existsSync(fixtureCross.outboxFile) && !fs.existsSync(path.join(fixtureCross.delegatedDir, receiptA)));
    assert.deepEqual(uploadedBatches, []);
    assert.deepEqual(checkedReceipts, []);
  } finally {
    fixtureCross.dispose();
    await server.close();
  }
});
