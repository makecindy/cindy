import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUNDLED_CATALOG, buildUserProvider, type Catalog, type Provider } from '@cindy/model-providers';
import { providerGroupCodexUsageFromReads } from '../../provider-group/usage.js';

const env = vi.hoisted(() => ({
  userDataDir: '',
  ownerId: 'owner-1',
  ownerGen: 1,
  catalog: { providers: [] } as unknown as Catalog,
  mainPrimaryUsed: 10,
  whamFetch: vi.fn(),
  outboundFetch: vi.fn(),
  readNativeAccount: vi.fn(),
  readNativeAccountUsage: vi.fn(),
  onWriteUsage: null as null | ((payload: unknown) => Promise<void>),
}));

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => env.userDataDir),
    getAppPath: vi.fn(() => env.userDataDir),
    isPackaged: false,
    on: vi.fn(),
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), on: vi.fn() },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
  net: { fetch: (...args: unknown[]) => env.whamFetch(...args) },
  Notification: { isSupported: () => false },
  powerMonitor: { on: vi.fn(), off: vi.fn(), getSystemIdleState: () => 'active' },
  safeStorage: { isEncryptionAvailable: () => false },
}));

vi.mock('../../appSessionState.js', async (original) => {
  const actual = await original<typeof import('../../appSessionState.js')>();
  return {
    ...actual,
    activeOwnerScopeKey: () => `${env.ownerId}:${env.ownerGen}`,
    getActiveAppSession: () => ({ dataOwnerId: env.ownerId, ownerGeneration: env.ownerGen }),
    getActiveDataOwnerPushStamp: () => ({ dataOwnerId: env.ownerId, ownerGeneration: env.ownerGen }),
    isAppSessionBoundaryPending: () => false,
    ownerScopedUserDataPath: (...parts: string[]) => path.join(env.userDataDir, 'owners', env.ownerId, ...parts),
  };
});

vi.mock('../../maker-host/active-catalog.js', async (original) => {
  const actual = await original<typeof import('../../maker-host/active-catalog.js')>();
  return {
    ...actual,
    getActiveCatalog: () => env.catalog,
    getXdGatewayModels: () => [],
  };
});

vi.mock('../../maker-host/createDesktopProviderService.js', () => ({
  getDesktopSelectableCatalog: () => env.catalog,
}));

vi.mock('../../maker-host/outbound-fetch.desktop.js', async (original) => {
  const actual = await original<typeof import('../../maker-host/outbound-fetch.desktop.js')>();
  return {
    ...actual,
    outboundFetch: (url: string, init: RequestInit, beforeDispatch?: () => void) =>
      env.outboundFetch(url, init, beforeDispatch),
  };
});

vi.mock('../ownModels.js', async (original) => {
  const actual = await original<typeof import('../ownModels.js')>();
  return {
    ...actual,
    resolveOwnDecisionModel: (id: string, providerId?: string) => ({
      id,
      provider_id: providerId ?? 'openai-extra',
      name: 'OpenAI Extra',
      source: 'own' as const,
      subscription: true,
      agentKind: 'codex' as const,
      nativeAuth: 'subscription' as const,
      execution_mode: 'native' as const,
      capabilities: { images: true, box: false, max_questions: 16 },
    }),
  };
});

vi.mock('../../goal-host/index.js', () => ({ getGoalController: () => null }));
vi.mock('../../device-link/ipc.js', () => ({ handleListDevices: vi.fn(), defaultDeps: {} }));
vi.mock('../../device-link/index.js', () => ({ getSelfDeviceId: () => 'self-device', remoteBackgroundInvoke: vi.fn() }));

vi.mock('../../maker-host/nativeProviderAuthBinding.js', async (original) => {
  const actual = await original<typeof import('../../maker-host/nativeProviderAuthBinding.js')>();
  return {
    ...actual,
    isNativeProviderAuthBound: () => true,
    isNativeProviderAuthRevoked: () => false,
    isNativeProviderAuthSharedSystemCredential: () => true,
  };
});

vi.mock('../../localDb/client/current.js', async (original) => {
  const actual = await original<typeof import('../../localDb/client/current.js')>();
  return {
    ...actual,
    getCurrentDbClientUserId: () => env.ownerId,
  };
});

vi.mock('../../usage/accountUsageStorage.js', async (original) => {
  const actual = await original<typeof import('../../usage/accountUsageStorage.js')>();
  return {
    ...actual,
    readStoredLegacyAccountUsage: async () => null,
    writeStoredLegacyAccountUsage: async (...args: Parameters<typeof actual.writeStoredLegacyAccountUsage>) => {
      if (env.onWriteUsage) await env.onWriteUsage(args[2]);
      return actual.writeStoredLegacyAccountUsage(...args);
    },
  };
});

vi.mock('../../subscription-accounts/nativeCli.js', async (original) => {
  const actual = await original<typeof import('../../subscription-accounts/nativeCli.js')>();
  return {
    ...actual,
    readNativeAccount: (...args: unknown[]) => env.readNativeAccount(...args),
    readNativeAccountUsage: (...args: unknown[]) => env.readNativeAccountUsage(...args),
  };
});

import * as subscriptionRuntime from '../../subscription-accounts/runtime.js';
import { legacyCodexAccountHome } from '../../maker-host/codex-account-path.js';
import { parseCodexAccountIdentity } from '../../maker-host/codex-auth-identity.js';
import { readCodexAccountUsageSnapshotWithWebRefresh } from '../../maker-ipc/usage.js';
import {
  forgetCodexAccountUsageSnapshots,
  peekCodexAccountUsageSnapshot,
  readCodexAccountUsageSnapshot,
  recordCodexAccountUsageSnapshot,
} from '../../usageBroadcaster.js';
import { OPENAI_DECISION_EXECUTION, OPENAI_DECISION_MODEL } from '../decisionModelExecution.js';
import { runOpenAiNativeDecisions } from '../openaiNativeDecisions.js';
import type { OwnDecisionModel } from '../ownModels.js';

const EXTRA_PROVIDER_ID = 'openai-extra';

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

function writeExtraCodexAccount(
  providerId: string,
  options: {
    subject: string;
    email: string;
    workspaceId: string;
    accessToken?: string;
    omitTopLevelAccountId?: boolean;
  },
): string {
  const home = legacyCodexAccountHome(env.userDataDir, env.ownerId, providerId);
  fs.mkdirSync(home, { recursive: true });
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const accessToken = options.accessToken ?? makeJwt({ sub: options.subject, exp });
  const idToken = makeJwt({
    sub: options.subject,
    email: options.email,
    'https://api.openai.com/auth': { chatgpt_account_id: options.workspaceId },
    exp,
  });
  const tokens: Record<string, unknown> = {
    access_token: accessToken,
    id_token: idToken,
  };
  if (!options.omitTopLevelAccountId) {
    tokens.account_id = options.workspaceId;
  }
  const authRaw = JSON.stringify({ tokens });
  fs.writeFileSync(path.join(home, 'auth.json'), authRaw, { mode: 0o600 });
  const identity = parseCodexAccountIdentity(authRaw);
  if (!identity) throw new Error('Invalid test Codex identity');
  fs.writeFileSync(path.join(home, 'account.json'), JSON.stringify(identity), { mode: 0o600 });
  return accessToken;
}

function makeWhamResponse(usedPercent: number, secondaryUsedPercent = 10): Response {
  const nowSec = Math.floor(Date.now() / 1000);
  return new Response(
    JSON.stringify({
      plan_type: 'plus',
      rate_limit: {
        limit_reached: usedPercent >= 100,
        primary_window: {
          limit_window_seconds: 18_000,
          used_percent: usedPercent,
          reset_at: nowSec + 7200,
        },
        secondary_window: {
          limit_window_seconds: 604_800,
          used_percent: secondaryUsedPercent,
          reset_at: nowSec + 86_400,
        },
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function makeExtraProvider(id: string): Provider {
  return buildUserProvider(
    {
      id,
      name: 'OpenAI Extra',
      auth: { method: 'oauth', native: 'codex' },
      runtimes: {
        codex: {
          baseUrl: 'https://chatgpt.com/backend-api/codex',
          wireProtocol: 'openai-responses',
          models: [{ id: OPENAI_DECISION_MODEL, name: 'GPT-6 Luna' }],
        },
      },
    },
    { modelRegistry: BUNDLED_CATALOG.modelRegistry },
  );
}

function makeDecisionModel(providerId: string): OwnDecisionModel {
  return {
    id: OPENAI_DECISION_MODEL,
    provider_id: providerId,
    name: 'OpenAI Extra',
    source: 'own',
    subscription: true,
    agentKind: 'codex',
    nativeAuth: 'subscription',
    ...OPENAI_DECISION_EXECUTION,
  };
}

const QUESTIONS = {
  kind: { type: 'choice', instructions: 'Pick one', criteria: { task: 'Task', chat: 'Chat' } },
};

const DECISION_CONTEXT = {
  assertCurrent: () => {},
  readImage: vi.fn(),
};

function decisionOkResponse(): Response {
  return new Response(
    JSON.stringify({
      answers: [
        {
          type: 'choice',
          name: 'q0',
          choice: 'task',
          confidence: 0.9,
          probabilities: [
            { value: 'task', probability: 0.9 },
            { value: 'chat', probability: 0.1 },
          ],
        },
      ],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('runOpenAiNativeDecisions independent OpenAI account reserve', () => {
  beforeEach(() => {
    env.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-openai-native-reserve-'));
    env.ownerGen += 1;
    env.mainPrimaryUsed = 10;
    env.catalog = {
      providers: [
        {
          id: 'openai',
          name: 'OpenAI',
          source: 'builtin',
          agents: ['codex'],
          auth: { method: 'oauth', native: 'codex' },
          routing: { codex: { upstream: 'https://chatgpt.com/backend-api/codex', authStrategy: 'oauth' } },
          models: { codex: [{ id: OPENAI_DECISION_MODEL, name: 'GPT-6 Luna' }] },
        },
        makeExtraProvider(EXTRA_PROVIDER_ID),
      ],
    } as unknown as Catalog;
    forgetCodexAccountUsageSnapshots();
    const configureReader = (
      subscriptionRuntime as {
        setIndependentCodexUsageReader?: (reader: typeof readCodexAccountUsageSnapshotWithWebRefresh | null) => void;
      }
    ).setIndependentCodexUsageReader;
    configureReader?.(readCodexAccountUsageSnapshotWithWebRefresh);
    env.whamFetch.mockReset();
    env.onWriteUsage = null;
    env.outboundFetch.mockReset().mockImplementation(async (_url: string, _init: RequestInit, beforeDispatch?: () => void) => {
      beforeDispatch?.();
      return decisionOkResponse();
    });
    env.readNativeAccount.mockReset().mockResolvedValue({
      authenticated: true,
      identity: 'main@example.com',
      plan: 'plus',
    });
    env.readNativeAccountUsage.mockReset().mockImplementation(async () => {
      const now = Date.now();
      const resetsAt = Math.floor(now / 1000) + 7200;
      return {
        codexUsage: providerGroupCodexUsageFromReads(
          null,
          {
            rateLimits: {
              planType: 'plus',
              primary: { usedPercent: env.mainPrimaryUsed, windowMinutes: 300, resetsAt },
              secondary: { usedPercent: 10, windowMinutes: 10_080, resetsAt: resetsAt + 86_400 },
            },
          },
          now,
        ),
        codexPlan: 'plus',
      };
    });
  });

  afterEach(() => {
    const configureReader = (
      subscriptionRuntime as {
        setIndependentCodexUsageReader?: (reader: typeof readCodexAccountUsageSnapshotWithWebRefresh | null) => void;
      }
    ).setIndependentCodexUsageReader;
    configureReader?.(null);
    forgetCodexAccountUsageSnapshots();
    if (env.userDataDir) {
      fs.rmSync(env.userDataDir, { recursive: true, force: true });
    }
  });

  it('rejects when extra account is below reserve even if main account has abundant quota', async () => {
    writeExtraCodexAccount(EXTRA_PROVIDER_ID, {
      subject: 'sub-extra-low',
      email: 'extra-low@example.com',
      workspaceId: 'ws-extra-low',
    });
    env.mainPrimaryUsed = 10;
    env.whamFetch.mockResolvedValue(makeWhamResponse(90));

    const result = await runOpenAiNativeDecisions({
      model: makeDecisionModel(EXTRA_PROVIDER_ID),
      questions: QUESTIONS,
      state: 'hello',
      context: DECISION_CONTEXT,
      remote: { ownComputer: true, reservePercent: 20 },
    });

    expect(result).toMatchObject({
      ok: false,
      errorCode: 'UPSTREAM_UNAVAILABLE',
      message: '该共享供应商的剩余配额已达保留阈值',
    });
    expect(env.outboundFetch).not.toHaveBeenCalled();
  });

  it('allows when main account is below reserve but extra account has abundant quota', async () => {
    const token = writeExtraCodexAccount(EXTRA_PROVIDER_ID, {
      subject: 'sub-extra-full',
      email: 'extra-full@example.com',
      workspaceId: 'ws-extra-full',
    });
    env.mainPrimaryUsed = 90;
    env.whamFetch.mockResolvedValue(makeWhamResponse(10));

    const result = await runOpenAiNativeDecisions({
      model: makeDecisionModel(EXTRA_PROVIDER_ID),
      questions: QUESTIONS,
      state: 'hello',
      context: DECISION_CONTEXT,
      remote: { ownComputer: true, reservePercent: 20 },
    });

    expect(result).toMatchObject({ ok: true });
    expect(env.outboundFetch).toHaveBeenCalledTimes(1);
    const headers = (env.outboundFetch.mock.calls[0]?.[1] as RequestInit | undefined)?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${token}`);
  });

  it('reads own quota when workspace id is only in nested id_token claims without tokens.account_id', async () => {
    writeExtraCodexAccount(EXTRA_PROVIDER_ID, {
      subject: 'sub-nested',
      email: 'nested@example.com',
      workspaceId: 'ws-nested-only',
      omitTopLevelAccountId: true,
    });
    env.mainPrimaryUsed = 10;
    env.whamFetch.mockImplementation(async (_url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      expect(headers['ChatGPT-Account-Id']).toBe('ws-nested-only');
      return makeWhamResponse(90);
    });

    const result = await runOpenAiNativeDecisions({
      model: makeDecisionModel(EXTRA_PROVIDER_ID),
      questions: QUESTIONS,
      state: 'hello',
      context: DECISION_CONTEXT,
      remote: { ownComputer: true, reservePercent: 20 },
    });

    expect(result).toMatchObject({
      ok: false,
      errorCode: 'UPSTREAM_UNAVAILABLE',
      message: '该共享供应商的剩余配额已达保留阈值',
    });
    expect(env.whamFetch).toHaveBeenCalledTimes(1);
    expect(env.outboundFetch).not.toHaveBeenCalled();
  });

  it('does not dispatch if the extra account switches after auth acquisition and before dispatch', async () => {
    writeExtraCodexAccount(EXTRA_PROVIDER_ID, {
      subject: 'sub-account-a',
      email: 'a@example.com',
      workspaceId: 'ws-account-a',
    });
    env.whamFetch.mockImplementation(async () => {
      writeExtraCodexAccount(EXTRA_PROVIDER_ID, {
        subject: 'sub-account-b',
        email: 'b@example.com',
        workspaceId: 'ws-account-b',
      });
      return makeWhamResponse(10);
    });

    const result = await runOpenAiNativeDecisions({
      model: makeDecisionModel(EXTRA_PROVIDER_ID),
      questions: QUESTIONS,
      state: 'hello',
      context: DECISION_CONTEXT,
      remote: { ownComputer: true, reservePercent: 20 },
    });

    expect(result).toMatchObject({
      ok: false,
      errorCode: 'CONNECTION_UNAVAILABLE',
    });
    expect(env.outboundFetch).not.toHaveBeenCalled();
  });

  it('preserves fail-open behavior when extra account quota cannot be read', async () => {
    const token = writeExtraCodexAccount(EXTRA_PROVIDER_ID, {
      subject: 'sub-unreadable',
      email: 'unreadable@example.com',
      workspaceId: 'ws-unreadable',
    });
    env.mainPrimaryUsed = 95;
    env.whamFetch.mockResolvedValue(new Response('upstream error', { status: 500 }));

    const result = await runOpenAiNativeDecisions({
      model: makeDecisionModel(EXTRA_PROVIDER_ID),
      questions: QUESTIONS,
      state: 'hello',
      context: DECISION_CONTEXT,
      remote: { ownComputer: true, reservePercent: 20 },
    });

    expect(result).toMatchObject({ ok: true });
    expect(env.outboundFetch).toHaveBeenCalledTimes(1);
    const headers = (env.outboundFetch.mock.calls[0]?.[1] as RequestInit | undefined)?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${token}`);
    expect(createHash('sha256').update(token).digest('hex').length).toBe(64);
  });

  it('discards mismatched or unattributed web snapshots even if top-level app-server accountId matches', async () => {
    const now = Date.now();
    const resetsAt = Math.floor(now / 1000) + 7200;
    subscriptionRuntime.setIndependentCodexUsageReader(async () => ({
      accountId: 'ws-expected',
      updatedAt: now,
      webSnapshot: {
        source: 'openai-web',
        updatedAt: now,
        primary: { usedPercent: 95, windowMinutes: 300, resetsAt },
        secondary: { usedPercent: 10, windowMinutes: 10_080, resetsAt: resetsAt + 86_400 },
      },
    }));

    await expect(
      subscriptionRuntime.readLegacySubscriptionBelowReserve('openai', OPENAI_DECISION_MODEL, 20, EXTRA_PROVIDER_ID, 'ws-expected'),
    ).resolves.toBeUndefined();

    subscriptionRuntime.setIndependentCodexUsageReader(async () => ({
      accountId: 'ws-other',
      updatedAt: now,
      webSnapshot: {
        accountId: 'ws-other',
        source: 'openai-web',
        updatedAt: now,
        primary: { usedPercent: 95, windowMinutes: 300, resetsAt },
        secondary: { usedPercent: 10, windowMinutes: 10_080, resetsAt: resetsAt + 86_400 },
      },
    }));

    await expect(
      subscriptionRuntime.readLegacySubscriptionBelowReserve('openai', OPENAI_DECISION_MODEL, 20, EXTRA_PROVIDER_ID, 'ws-expected'),
    ).resolves.toBeUndefined();
  });

  it('never falls back to default account for explicit empty, whitespace, or unknown provider ids', async () => {
    env.mainPrimaryUsed = 95;
    for (const invalidId of ['', '   ', ' openai ', 'unknown-provider']) {
      await expect(
        subscriptionRuntime.readLegacySubscriptionBelowReserve('openai', OPENAI_DECISION_MODEL, 20, invalidId),
      ).resolves.toBeUndefined();
    }
    await expect(
      subscriptionRuntime.readLegacySubscriptionBelowReserve('openai', OPENAI_DECISION_MODEL, 20),
    ).resolves.toBe(true);
  });

  it.each([
    { status: 200, expectOk: false },
    { status: 429, expectOk: true },
    { status: 500, expectOk: true },
  ])('reuses fresh quota or backs off across 5 sequential requests (HTTP $status)', async ({ status, expectOk }) => {
    writeExtraCodexAccount(EXTRA_PROVIDER_ID, {
      subject: `sub-seq-${status}`,
      email: `seq-${status}@example.com`,
      workspaceId: `ws-seq-${status}`,
    });
    env.whamFetch.mockImplementation(async () =>
      status === 200 ? makeWhamResponse(90) : new Response('err', { status }),
    );

    for (let i = 0; i < 5; i++) {
      const result = await runOpenAiNativeDecisions({
        model: makeDecisionModel(EXTRA_PROVIDER_ID),
        questions: QUESTIONS,
        state: 'hello',
        context: DECISION_CONTEXT,
        remote: { ownComputer: true, reservePercent: 20 },
      });
      expect(result.ok).toBe(expectOk);
    }

    expect(env.whamFetch).toHaveBeenCalledTimes(1);
    expect(env.outboundFetch).toHaveBeenCalledTimes(expectOk ? 5 : 0);
  });

  it.each([
    { status: 200, expectOk: false },
    { status: 429, expectOk: true },
    { status: 500, expectOk: true },
  ])('coalesces 6 concurrent requests for the same account into a single WHAM fetch (HTTP $status)', async ({ status, expectOk }) => {
    writeExtraCodexAccount(EXTRA_PROVIDER_ID, {
      subject: `sub-conc-${status}`,
      email: `conc-${status}@example.com`,
      workspaceId: `ws-conc-${status}`,
    });
    let fetchStarted!: () => void;
    const fetchStartedPromise = new Promise<void>((resolve) => {
      fetchStarted = resolve;
    });
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    env.whamFetch.mockImplementation(async () => {
      fetchStarted();
      await gate;
      return status === 200 ? makeWhamResponse(90) : new Response('err', { status });
    });

    const pending = Promise.all(
      Array.from({ length: 6 }, () =>
        runOpenAiNativeDecisions({
          model: makeDecisionModel(EXTRA_PROVIDER_ID),
          questions: QUESTIONS,
          state: 'hello',
          context: DECISION_CONTEXT,
          remote: { ownComputer: true, reservePercent: 20 },
        }),
      ),
    );
    await fetchStartedPromise;
    await Promise.resolve();
    releaseFetch();
    const results = await pending;

    for (const result of results) {
      expect(result.ok).toBe(expectOk);
    }
    expect(env.whamFetch).toHaveBeenCalledTimes(1);
    expect(env.outboundFetch).toHaveBeenCalledTimes(expectOk ? 6 : 0);
  });

  it('does not let a windowless plan_type response renew an expired low-quota window', async () => {
    let now = 1_780_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      writeExtraCodexAccount(EXTRA_PROVIDER_ID, {
        subject: 'sub-windowless-renew',
        email: 'renew@example.com',
        workspaceId: 'ws-windowless-renew',
      });
      env.whamFetch.mockImplementationOnce(async () => makeWhamResponse(95));
      const first = await runOpenAiNativeDecisions({
        model: makeDecisionModel(EXTRA_PROVIDER_ID),
        questions: QUESTIONS,
        state: 'hello',
        context: DECISION_CONTEXT,
        remote: { ownComputer: true, reservePercent: 20 },
      });
      expect(first).toMatchObject({ ok: false, errorCode: 'UPSTREAM_UNAVAILABLE' });
      expect(env.outboundFetch).not.toHaveBeenCalled();

      now += 11 * 60_000;
      env.whamFetch.mockImplementationOnce(async () =>
        new Response(JSON.stringify({ plan_type: 'plus' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
      const second = await runOpenAiNativeDecisions({
        model: makeDecisionModel(EXTRA_PROVIDER_ID),
        questions: QUESTIONS,
        state: 'hello',
        context: DECISION_CONTEXT,
        remote: { ownComputer: true, reservePercent: 20 },
      });
      expect(second).toMatchObject({ ok: true });
      expect(env.outboundFetch).toHaveBeenCalledTimes(1);
      expect(env.whamFetch).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('caps waiting on a hung WHAM endpoint and still dispatches the decision request', async () => {
    writeExtraCodexAccount(EXTRA_PROVIDER_ID, {
      subject: 'sub-hung-wham',
      email: 'hung@example.com',
      workspaceId: 'ws-hung-wham',
    });
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    env.whamFetch.mockImplementation(async () => {
      await gate;
      return makeWhamResponse(90);
    });

    const started = Date.now();
    try {
      const result = await runOpenAiNativeDecisions({
        model: makeDecisionModel(EXTRA_PROVIDER_ID),
        questions: QUESTIONS,
        state: 'hello',
        context: DECISION_CONTEXT,
        remote: { ownComputer: true, reservePercent: 20 },
      });
      const elapsed = Date.now() - started;
      expect(result).toMatchObject({ ok: true });
      expect(env.outboundFetch).toHaveBeenCalledTimes(1);
      expect(elapsed).toBeLessThan(2_500);
    } finally {
      releaseFetch();
    }
  });

  it('returns promptly when cancelled during quota read without aborting the shared refresh', async () => {
    writeExtraCodexAccount(EXTRA_PROVIDER_ID, {
      subject: 'sub-cancel-read',
      email: 'cancel@example.com',
      workspaceId: 'ws-cancel-read',
    });
    let fetchStarted!: () => void;
    const fetchStartedPromise = new Promise<void>((resolve) => {
      fetchStarted = resolve;
    });
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    let whamSignalAborted = false;
    env.whamFetch.mockImplementation(async (_url: string, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => {
        whamSignalAborted = true;
      });
      fetchStarted();
      await gate;
      return makeWhamResponse(90);
    });

    const controller = new AbortController();
    const started = Date.now();
    try {
      const pending = runOpenAiNativeDecisions({
        model: makeDecisionModel(EXTRA_PROVIDER_ID),
        questions: QUESTIONS,
        state: 'hello',
        context: { ...DECISION_CONTEXT, signal: controller.signal },
        remote: { ownComputer: true, reservePercent: 20 },
      });
      await fetchStartedPromise;
      controller.abort();
      const result = await pending;
      const elapsed = Date.now() - started;
      expect(result.ok).toBe(false);
      expect(elapsed).toBeLessThan(500);
      expect(env.outboundFetch).not.toHaveBeenCalled();
      expect(env.whamFetch).toHaveBeenCalledTimes(1);
      expect(whamSignalAborted).toBe(false);
    } finally {
      releaseFetch();
    }
  });

  it('does not misattribute an unattributed prior web window after merging a windowless plan_type response while preserving UI display', async () => {
    let now = 1_780_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      writeExtraCodexAccount(EXTRA_PROVIDER_ID, {
        subject: 'sub-account-b',
        email: 'b@example.com',
        workspaceId: 'ws-account-b',
      });
      const resetsAt = Math.floor(now / 1000) + 7200;
      await recordCodexAccountUsageSnapshot(
        {
          accountId: 'ws-account-b',
          source: 'codex-app-server',
          updatedAt: now - 120_000,
          primary: { usedPercent: 10, windowMinutes: 300, resetsAt },
        },
        EXTRA_PROVIDER_ID,
      );
      await recordCodexAccountUsageSnapshot(
        {
          accountId: null,
          source: 'openai-web',
          updatedAt: now - 120_000,
          primary: { usedPercent: 95, windowMinutes: 300, resetsAt },
        },
        EXTRA_PROVIDER_ID,
      );
      env.whamFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ plan_type: 'plus' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );

      const result = await runOpenAiNativeDecisions({
        model: makeDecisionModel(EXTRA_PROVIDER_ID),
        questions: QUESTIONS,
        state: 'hello',
        context: DECISION_CONTEXT,
        remote: { ownComputer: true, reservePercent: 20 },
      });

      expect(result).toMatchObject({ ok: true });
      expect(env.outboundFetch).toHaveBeenCalledTimes(1);
      const displayed = await readCodexAccountUsageSnapshot(EXTRA_PROVIDER_ID);
      expect(displayed?.webSnapshot?.primary?.usedPercent).toBe(95);
      expect(displayed?.webSnapshot?.planType).toBe('plus');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('backs off exponentially across 429/500 failures beyond 30s and recovers on 200', async () => {
    let now = 1_780_000_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      writeExtraCodexAccount(EXTRA_PROVIDER_ID, {
        subject: 'sub-backoff-prog',
        email: 'backoff@example.com',
        workspaceId: 'ws-backoff-prog',
      });
      env.whamFetch
        .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
        .mockResolvedValueOnce(new Response('server error', { status: 500 }))
        .mockImplementationOnce(async () => makeWhamResponse(90));

      const first = await runOpenAiNativeDecisions({
        model: makeDecisionModel(EXTRA_PROVIDER_ID),
        questions: QUESTIONS,
        state: 'hello',
        context: DECISION_CONTEXT,
        remote: { ownComputer: true, reservePercent: 20 },
      });
      expect(first.ok).toBe(true);
      expect(env.whamFetch).toHaveBeenCalledTimes(1);

      now += 31_000;
      const withinInitialBackoff = await runOpenAiNativeDecisions({
        model: makeDecisionModel(EXTRA_PROVIDER_ID),
        questions: QUESTIONS,
        state: 'hello',
        context: DECISION_CONTEXT,
        remote: { ownComputer: true, reservePercent: 20 },
      });
      expect(withinInitialBackoff.ok).toBe(true);
      expect(env.whamFetch).toHaveBeenCalledTimes(1);

      now += 5 * 60_000;
      const secondFail = await runOpenAiNativeDecisions({
        model: makeDecisionModel(EXTRA_PROVIDER_ID),
        questions: QUESTIONS,
        state: 'hello',
        context: DECISION_CONTEXT,
        remote: { ownComputer: true, reservePercent: 20 },
      });
      expect(secondFail.ok).toBe(true);
      expect(env.whamFetch).toHaveBeenCalledTimes(2);

      now += 6 * 60_000;
      const withinDoubledBackoff = await runOpenAiNativeDecisions({
        model: makeDecisionModel(EXTRA_PROVIDER_ID),
        questions: QUESTIONS,
        state: 'hello',
        context: DECISION_CONTEXT,
        remote: { ownComputer: true, reservePercent: 20 },
      });
      expect(withinDoubledBackoff.ok).toBe(true);
      expect(env.whamFetch).toHaveBeenCalledTimes(2);

      now += 5 * 60_000;
      const recovered = await runOpenAiNativeDecisions({
        model: makeDecisionModel(EXTRA_PROVIDER_ID),
        questions: QUESTIONS,
        state: 'hello',
        context: DECISION_CONTEXT,
        remote: { ownComputer: true, reservePercent: 20 },
      });
      expect(recovered).toMatchObject({ ok: false, errorCode: 'UPSTREAM_UNAVAILABLE' });
      expect(env.whamFetch).toHaveBeenCalledTimes(3);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('blocks via synchronous memory peek when a staggered account-switch clear stalls on disk while a peer writes 95% to memory', async () => {
    writeExtraCodexAccount(EXTRA_PROVIDER_ID, {
      subject: 'sub-old-a',
      email: 'old-a@example.com',
      workspaceId: 'ws-old-a',
    });
    const resetsAt = Math.floor(Date.now() / 1000) + 7200;
    await recordCodexAccountUsageSnapshot(
      {
        accountId: 'ws-old-a',
        windowsAccountId: 'ws-old-a',
        source: 'openai-web',
        updatedAt: Date.now(),
        windowsUpdatedAt: Date.now(),
        primary: { usedPercent: 10, windowMinutes: 300, resetsAt },
      },
      EXTRA_PROVIDER_ID,
    );
    writeExtraCodexAccount(EXTRA_PROVIDER_ID, {
      subject: 'sub-new-b',
      email: 'new-b@example.com',
      workspaceId: 'ws-new-b',
    });

    let clearStarted!: () => void;
    const clearStartedPromise = new Promise<void>((resolve) => { clearStarted = resolve; });
    let releaseDisk!: () => void;
    const diskGate = new Promise<void>((resolve) => { releaseDisk = resolve; });
    env.onWriteUsage = async (payload) => {
      if (payload === null) clearStarted();
      await diskGate;
    };
    env.whamFetch.mockImplementation(async () => makeWhamResponse(95));

    try {
      const firstPromise = runOpenAiNativeDecisions({
        model: makeDecisionModel(EXTRA_PROVIDER_ID),
        questions: QUESTIONS,
        state: 'hello',
        context: DECISION_CONTEXT,
        remote: { ownComputer: true, reservePercent: 20 },
      });
      await clearStartedPromise;

      const secondPromise = runOpenAiNativeDecisions({
        model: makeDecisionModel(EXTRA_PROVIDER_ID),
        questions: QUESTIONS,
        state: 'hello',
        context: DECISION_CONTEXT,
        remote: { ownComputer: true, reservePercent: 20 },
      });

      await vi.waitFor(() => {
        expect(peekCodexAccountUsageSnapshot(EXTRA_PROVIDER_ID)?.webSnapshot?.primary?.usedPercent).toBe(95);
      });

      const [first, second] = await Promise.all([firstPromise, secondPromise]);
      expect(first).toMatchObject({ ok: false, errorCode: 'UPSTREAM_UNAVAILABLE' });
      expect(second).toMatchObject({ ok: false, errorCode: 'UPSTREAM_UNAVAILABLE' });
      expect(env.whamFetch).toHaveBeenCalledTimes(1);
      expect(env.outboundFetch).not.toHaveBeenCalled();
    } finally {
      releaseDisk();
    }
  });

  it('keeps blocking within 30s after an unattributed app-server bucket is recorded alongside account B web quota', async () => {
    writeExtraCodexAccount(EXTRA_PROVIDER_ID, {
      subject: 'sub-app-bucket-b',
      email: 'app-b@example.com',
      workspaceId: 'ws-app-bucket-b',
    });
    env.whamFetch.mockImplementation(async () => makeWhamResponse(95));

    const first = await runOpenAiNativeDecisions({
      model: makeDecisionModel(EXTRA_PROVIDER_ID),
      questions: QUESTIONS,
      state: 'hello',
      context: DECISION_CONTEXT,
      remote: { ownComputer: true, reservePercent: 20 },
    });
    expect(first).toMatchObject({ ok: false, errorCode: 'UPSTREAM_UNAVAILABLE' });

    const resetsAt = Math.floor(Date.now() / 1000) + 7200;
    await recordCodexAccountUsageSnapshot(
      {
        source: 'codex-app-server',
        updatedAt: Date.now(),
        primary: { usedPercent: 10, windowMinutes: 300, resetsAt },
      },
      EXTRA_PROVIDER_ID,
    );

    const second = await runOpenAiNativeDecisions({
      model: makeDecisionModel(EXTRA_PROVIDER_ID),
      questions: QUESTIONS,
      state: 'hello',
      context: DECISION_CONTEXT,
      remote: { ownComputer: true, reservePercent: 20 },
    });
    expect(second).toMatchObject({ ok: false, errorCode: 'UPSTREAM_UNAVAILABLE' });
    expect(env.whamFetch).toHaveBeenCalledTimes(1);
    expect(env.outboundFetch).not.toHaveBeenCalled();
  });
});
