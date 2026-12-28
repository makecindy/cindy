import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { getTableColumns } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodexAgent, Maker, type Logger, type SessionMeta, type SessionStorage } from '@cindy/maker-core';
import type { DbClient } from '../../localDb/client/DbClient';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current';
import { sessions } from '../../localDb/schema';
import { sharedAccountRegisterWiring } from '../../remote-agent/__tests__/poolHarness';
import { decodeStartOptions, encodeStartOptions } from '../../remote-agent/wire';
import { createAgentHandoffPendingRegistry } from '../agentHandoff';
import { createSwitchedSessionBootstrap } from '../agentSwitchDepsCore';
import {
  createPendingAgentSwitchRegistry,
  performSessionAgentSwitch,
  type AgentSwitchSessionRow,
  type MakerSessionAgentSwitchHandlerDeps,
} from '../sessionAgentSwitchHandler';

const PARKED = '019c0000-0000-7000-8000-000000000001';
const FRESH = '019c0000-0000-7000-8000-000000000002';
const EARLY = 'EARLY_REQUEST the export must stay in CSV';
const AWAY = 'AWAY_REQUEST rename the export button';
const TASK = 'parked-task';
const logger: Logger = {
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger,
};
const appServer = (historyPresent: boolean, resumeError: string, recovers: boolean) => `
import { createInterface } from 'node:readline';
import { existsSync, writeFileSync } from 'node:fs';
const marker = process.env.CODEX_HOME + '/resume-failed';
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === 'thread/resume' && !${historyPresent} && !(${recovers} && existsSync(marker))) {
    writeFileSync(marker, '');
    process.stdout.write(JSON.stringify({ id, error: { code: -32600,
      message: ${JSON.stringify(resumeError)} } }) + '\\n');
    continue;
  }
  const thread = threadId => ({ thread: { id: threadId }, model: 'gpt-5.4', modelProvider: 'openai', cwd: process.cwd() });
  const result = {
    initialize: { userAgent: 'fixture/0.153.4', codexHome: process.env.CODEX_HOME, platformOs: process.platform },
    'thread/start': thread('${FRESH}'),
    'thread/resume': thread(params?.threadId),
    'skills/list': { data: [] }, 'model/list': { data: [], nextCursor: null },
    'mcpServerStatus/list': { data: [], nextCursor: null },
    'config/read': { config: { cli_auth_credentials_store: 'ephemeral', features: { memories: false } } },
    'thread/unsubscribe': { status: 'unsubscribed' },
  }[method] ?? {};
  process.stdout.write(JSON.stringify({ id, result }) + '\\n');
}
`;

let root: string;
const cleanup: Array<() => unknown> = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parked-history-')));
});

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  clearCurrentDbClient();
  await rm(root, { recursive: true, force: true });
});

async function switchBack(options: {
  historyPresent?: boolean;
  boundaryFails?: boolean;
  remoteDevice?: boolean;
  resumeError?: string;
  recoverAfterFirstResume?: boolean;
  nextAfterStartFailure?: (context: unknown, error: unknown) => Promise<unknown>;
  relocateNativeHistory?: () => Promise<string>;
} = {}) {
  const script = path.join(root, 'app-server.mjs');
  await writeFile(script, appServer(
    options.historyPresent === true, options.resumeError ?? `no rollout found for thread id ${PARKED}`,
    options.recoverAfterFirstResume === true,
  ));
  const agent = new CodexAgent({
    binaryPath: process.execPath, logger, runtimeConfig: {},
    auth: {
      getState: async () => ({ authenticated: true }), triggerLogin: async () => ({ authenticated: true }),
      logout: async () => {},
      getAuthEnv: async () => ({ CODEX_HOME: root, NODE_OPTIONS: `--import ${pathToFileURL(script).href}` }),
    },
  });
  cleanup.push(() => agent.dispose());

  const sqlite = new Database(':memory:');
  cleanup.push(() => sqlite.close());
  sqlite.exec(`CREATE TABLE sessions (${Object.values(getTableColumns(sessions))
    .map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
  const agentDeviceId = options.remoteDevice ? 'studio' : null;
  sqlite.prepare(`INSERT INTO sessions (id, title, status, source, agent_kind, model, working_dir, sdk_session_id, agent_device_id)
    VALUES (?, 'Fixture', 'active', 'desktop', 'cc', 'claude-fixture', ?, 'claude-native', ?)`).run(TASK, root, agentDeviceId);
  setCurrentDbClient({ drizzle: drizzle(sqlite) } as unknown as DbClient, 'fixture-owner');
  const readRow = () => ({
    ...sqlite.prepare(`SELECT id, status, source, agent_kind AS agentKind, model, provider_id AS providerId,
      sdk_session_id AS sdkSessionId, agent_device_id AS agentDeviceId, cleared_at AS clearedAt FROM sessions`).get() as object,
    remoteHostId: null, orcaRole: null, permissionMode: 'ask',
  }) as unknown as AgentSwitchSessionRow & { id: string; clearedAt: number | null };
  const writeNativeId = (id: string | null) => {
    sqlite.prepare('UPDATE sessions SET sdk_session_id = ?').run(id);
  };

  const rows = new Map<string, SessionMeta>();
  const storage: SessionStorage = {
    create: async meta => { const row = { ...meta, createdAt: 1, updatedAt: 1 }; rows.set(row.id, row); return row; },
    get: async id => rows.get(id) ?? null,
    list: async () => [...rows.values()],
    update: async (id, patch) => { const row = { ...rows.get(id)!, ...patch }; rows.set(id, row); return row; },
    compareAndClearSdkSessionId: async () => false,
    delete: async id => { rows.delete(id); },
  };
  const maker = new Maker({
    agents: { codex: agent }, storage, logger,
    startDeviceAgentSession: async ({ agentKind, options: start }) => {
      const wire = decodeStartOptions(encodeStartOptions(start, agentKind as 'codex'));
      return agent.startSession({
        ...start, resumeSessionId: wire.resumeSessionId,
        vendorOptions: wire.requireNativeResume ? { _cindyRequireNativeResume: true } : undefined,
      });
    },
  });
  cleanup.push(() => maker.closeSession(TASK));

  const wiring = sharedAccountRegisterWiring({
    getSessionRowSnapshotStrict: async () => readRow(),
    setSdkSessionId: writeNativeId,
    maker,
    admitLocalSessionRoute: async () => {},
    resolveSubscriptionPoolProvider: async () => null,
    desktopCodexAuthAdapter: { getState: async () => ({ authenticated: true }) },
    ...(options.nextAfterStartFailure ? {
      applyProviderGroupAssignment: async () => ({ agentKind: 'codex', route: { agentDeviceId: null, providerId: null } }),
      providerGroupService: { nextAfterStartFailure: options.nextAfterStartFailure },
    } : {}),
    agentSwitchDeps: { relocateNativeHistory: options.relocateNativeHistory },
    relocateForFreshStart: async (ports: { relocateNativeHistory(): Promise<string> }) => ({
      nativeId: await ports.relocateNativeHistory(),
    }),
    createSessionWithRuntimePlugins: (...args: Parameters<Maker['createSession']>) => maker.createSession(...args),
  });
  const bootstrap = wiring.bootstrapSession as unknown as (
    opts: Parameters<Maker['createSession']>[0], assertAccess?: () => void, reconnect?: undefined, nativeHistory?: unknown,
  ) => Promise<unknown>;
  const createSession = vi.spyOn(maker, 'createSession');
  const pending = createAgentHandoffPendingRegistry(async () => null);
  const pendingSwitches = createPendingAgentSwitchRegistry();
  const warn = vi.fn();
  const insertBoundaryMessage = vi.fn(async () => {
    if (options.boundaryFails) throw new Error('boundary unavailable');
    return 'boundary-1';
  });
  const deps: MakerSessionAgentSwitchHandlerDeps = {
    getSessionRow: async () => readRow(),
    getLiveSession: id => maker.getSession(id),
    closeSession: id => maker.closeSession(id),
    listMessagesForHandoff: async () => [
      { role: 'user', content: EARLY, createdAt: 1, rowid: 1 },
      { role: 'assistant', content: 'EARLY_REPLY', createdAt: 2, rowid: 2 },
      { role: 'user', content: AWAY, createdAt: 200, rowid: 8 },
    ],
    findParkedEngineSession: async () => ({ sdkSessionId: PARKED, watermarkCreatedAt: 100, watermarkRowid: 7 }),
    applyAgentSwitchToDb: async (_id, patch) => {
      sqlite.prepare('UPDATE sessions SET agent_kind = ?, model = ?, provider_id = ?, sdk_session_id = ?')
        .run(patch.agentKind, patch.model, patch.providerId ?? null, patch.sdkSessionId ?? null);
    },
    setSessionProvider: () => {},
    insertBoundaryMessage,
    applyResumeFallbackAtomically: async () => { writeNativeId(null); },
    setPendingHandoff: (id, text, generation, replay, opts) => pending.set(id, text, generation, replay, opts),
    readPendingHandoffGeneration: id => pending.readGeneration(id),
    bootstrapSwitchedSession: createSwitchedSessionBootstrap({
      getActiveAppSession: () => ({ generation: 1 }) as never,
      buildCreateOptsWithStderr: opts => opts,
      resolveSwitchedSessionVendorOptions: () => undefined,
      synthesizeOrcaVendorOptionsFromDb: async () => undefined,
      readSessionExtraDirsFromDb: async () => [],
      directoryGrantsForRuntime: () => ({}),
      readSessionWritableDirsFromDb: async () => [],
      prepareWorkingDirForStart: async () => true,
      ensureRemoteReadyForSessionStart: async () => undefined,
      bootstrapSession: (opts, assertAccess, nativeHistory) => bootstrap(
        { ...opts, ...(agentDeviceId ? { agentDeviceId } : {}) }, assertAccess, undefined, nativeHistory),
      broadcastSessionCreated: () => {},
      log: { warn() {} },
    }),
    withCloseSuppressed: (_id, run) => run(),
    assertModelRouteUsable: async () => undefined,
    admitRemoteTarget: async () => undefined,
    pendingSwitches,
    log: { info() {}, warn },
  } as MakerSessionAgentSwitchHandlerDeps;

  const result = await performSessionAgentSwitch(deps, {
    sessionId: TASK, targetAgentKind: 'codex', model: 'gpt-5.4', providerId: null, applyNow: true,
  });
  const fallbackReason = warn.mock.calls.find(([message]) => message.includes('fallback to fresh'))?.[1].err;
  return { result, fallbackReason, handoff: await pending.peek(TASK), session: maker.getSession(TASK), staged: pendingSwitches.get(TASK), resumed: createSession.mock.calls.map(([start]) => start.resumeSessionId) };
}

describe('switching back to a parked Codex conversation', () => {
  it.each([{ remoteDevice: false }, { remoteDevice: true }])(
    'hands over the whole conversation when its saved history is gone (remote=$remoteDevice)',
    async ({ remoteDevice }) => {
      const { result, handoff, session, fallbackReason } = await switchBack({ remoteDevice });
      expect(result).toMatchObject({ switched: true, engineReady: true });
      expect(session?.sdkSessionId).toBe(FRESH);
      expect(handoff).toContain(AWAY);
      expect(handoff).toContain(EARLY);
      expect(fallbackReason).toContain('no rollout found');
    },
  );

  it.each([
    { resumeError: undefined, asked: 0 },
    { resumeError: "You've hit your usage limit", asked: 1 },
    { resumeError: '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] paused', asked: 1 },
  ])('looks for another account only when the account itself failed ($asked)', async ({ resumeError, asked }) => {
    const nextAfterStartFailure = vi.fn(async () => null);
    const { handoff, resumed, fallbackReason } = await switchBack({ resumeError, nextAfterStartFailure });
    expect(fallbackReason).toContain(resumeError ?? 'no rollout found');
    expect(resumed[0]).toBe(PARKED);
    expect(nextAfterStartFailure).toHaveBeenCalledTimes(asked);
    expect(handoff).toContain(EARLY);
  });

  it('keeps the saved history when a paused account hands over to another member', async () => {
    const relocateNativeHistory = vi.fn(async () => PARKED);
    const nextAfterStartFailure = vi.fn(async () => ({
      agentKind: 'codex', route: { agentDeviceId: 'backup', providerId: null },
    }));
    const { result, handoff, session, resumed, fallbackReason } = await switchBack({
      resumeError: '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] paused', recoverAfterFirstResume: true,
      nextAfterStartFailure, relocateNativeHistory,
    });
    expect(result).toMatchObject({ switched: true, engineReady: true });
    expect(relocateNativeHistory).toHaveBeenCalledOnce();
    expect(resumed).toEqual([PARKED, PARKED]);
    expect(session?.sdkSessionId).toBe(PARKED);
    expect(handoff).not.toContain(EARLY);
    expect(fallbackReason).toBeUndefined();
  });

  it('does not start an empty conversation when the switch record could not be saved', async () => {
    const { result, handoff, session, staged, fallbackReason } = await switchBack({ boundaryFails: true });
    expect(result).toMatchObject({ switched: true, engineReady: false, retryPending: true });
    expect(session).toBeUndefined();
    expect(handoff).toContain(EARLY);
    expect(staged?.resumeFallbackRecovery?.handoff).toContain(EARLY);
    expect(fallbackReason).toContain('no rollout found');
  });

  it.each([{ boundaryFails: false }, { boundaryFails: true }])(
    'sends only what was missed when the saved history is intact (record failed=$boundaryFails)',
    async ({ boundaryFails }) => {
      const { result, handoff, session } = await switchBack({ historyPresent: true, boundaryFails });
      expect(result).toMatchObject({ switched: true, engineReady: true });
      expect(session?.sdkSessionId).toBe(PARKED);
      expect(handoff).toContain(AWAY);
      expect(handoff).not.toContain(EARLY);
    },
  );
});
