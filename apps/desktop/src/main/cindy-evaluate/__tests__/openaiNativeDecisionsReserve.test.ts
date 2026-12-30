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
import { forgetCodexAccountUsageSnapshots } from '../../usageBroadcaster.js';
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
});
