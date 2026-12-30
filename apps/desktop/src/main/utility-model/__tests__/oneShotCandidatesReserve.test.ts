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
  undiciFetch: vi.fn(),
  resolveProxy: vi.fn(async () => null),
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

vi.mock('../../maker-host/outbound-proxy-resolver.js', () => ({
  resolveDesktopOutboundProxy: () => env.resolveProxy(),
}));

vi.mock('undici', async (original) => {
  const actual = await original<Record<string, unknown>>();
  return {
    ...actual,
    fetch: (...args: unknown[]) => env.undiciFetch(...args),
  };
});

vi.mock('../../usage/auxiliaryUsage.js', async (original) => {
  const actual = await original<typeof import('../../usage/auxiliaryUsage.js')>();
  return {
    ...actual,
    createAuxiliaryUsageRecorder: () => Object.assign(vi.fn(async () => {}), { close: vi.fn() }),
  };
});

vi.mock('../../appCapabilities.js', () => ({
  getAppCapabilities: () => ({ canUseCindyGateway: true }),
}));

vi.mock('../oneshotProviderUsability.js', () => ({
  hasOneshotProviderCredential: () => true,
}));

vi.mock('../UtilityModelSelection.js', () => ({
  getUtilityModelChainProfiles: () => [],
}));

vi.mock('../resolveAuxiliaryModelChain.js', () => ({
  getEffectiveAuxiliaryModelChain: () => ({ source: 'auto' as const, refs: [] }),
}));

vi.mock('../remoteUtilityText.js', () => ({
  remoteUtilityText: {
    request: vi.fn(),
    captureRoute: () => () => true,
  },
}));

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
  recordCodexAccountUsageSnapshot,
} from '../../usageBroadcaster.js';
import { requestUtilityText } from '../oneShotCandidates.js';

const EXTRA_PROVIDER_ID = 'openai-extra';
const MODEL_ID = 'gpt-5.4-mini';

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
          models: [{ id: MODEL_ID, name: 'GPT-5.4 Mini' }],
        },
      },
    },
    { modelRegistry: BUNDLED_CATALOG.modelRegistry },
  );
}

function makeResponsesOk() {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/json' }),
    text: async () => JSON.stringify({ output_text: 'ok' }),
  };
}

describe('requestUtilityText independent OpenAI account reserve', () => {
  beforeEach(() => {
    env.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-oneshot-reserve-'));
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
          models: { codex: [{ id: MODEL_ID, name: 'GPT-5.4 Mini' }] },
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
    env.resolveProxy.mockReset().mockResolvedValue(null);
    env.undiciFetch.mockReset().mockResolvedValue(makeResponsesOk());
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

    const result = await requestUtilityText({} as never, 'hello', {
      providerId: EXTRA_PROVIDER_ID,
      agentKind: 'codex',
      model: MODEL_ID,
      reservePercent: 20,
    });

    expect(result).toMatchObject({ ok: false, reason: 'no_candidate' });
    expect(env.undiciFetch).not.toHaveBeenCalled();
  });

  it('allows when main account is below reserve but extra account has abundant quota', async () => {
    const token = writeExtraCodexAccount(EXTRA_PROVIDER_ID, {
      subject: 'sub-extra-full',
      email: 'extra-full@example.com',
      workspaceId: 'ws-extra-full',
    });
    env.mainPrimaryUsed = 90;
    env.whamFetch.mockResolvedValue(makeWhamResponse(10));

    const result = await requestUtilityText({} as never, 'hello', {
      providerId: EXTRA_PROVIDER_ID,
      agentKind: 'codex',
      model: MODEL_ID,
      reservePercent: 20,
    });

    expect(result).toMatchObject({ ok: true, text: 'ok' });
    expect(env.undiciFetch).toHaveBeenCalledTimes(1);
    const headers = new Headers((env.undiciFetch.mock.calls[0]?.[1] as { headers?: HeadersInit } | undefined)?.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${token}`);
    expect(headers.get('chatgpt-account-id')).toBe('ws-extra-full');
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

    const result = await requestUtilityText({} as never, 'hello', {
      providerId: EXTRA_PROVIDER_ID,
      agentKind: 'codex',
      model: MODEL_ID,
      reservePercent: 20,
    });

    expect(result).toMatchObject({ ok: false, reason: 'no_candidate' });
    expect(env.whamFetch).toHaveBeenCalledTimes(1);
    expect(env.undiciFetch).not.toHaveBeenCalled();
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

    const result = await requestUtilityText({} as never, 'hello', {
      providerId: EXTRA_PROVIDER_ID,
      agentKind: 'codex',
      model: MODEL_ID,
      reservePercent: 20,
    });

    expect(result.ok).toBe(false);
    expect(env.undiciFetch).not.toHaveBeenCalled();
  });

  it('does not dispatch if the extra account switches during the last beforeDispatch callback', async () => {
    writeExtraCodexAccount(EXTRA_PROVIDER_ID, {
      subject: 'sub-account-a',
      email: 'a@example.com',
      workspaceId: 'ws-account-a',
    });
    env.whamFetch.mockResolvedValue(makeWhamResponse(10));
    let calls = 0;

    const result = await requestUtilityText({} as never, 'hello', {
      providerId: EXTRA_PROVIDER_ID,
      agentKind: 'codex',
      model: MODEL_ID,
      reservePercent: 20,
      beforeDispatch: async () => {
        calls += 1;
        if (calls === 2) {
          writeExtraCodexAccount(EXTRA_PROVIDER_ID, {
            subject: 'sub-account-b',
            email: 'b@example.com',
            workspaceId: 'ws-account-b',
          });
        }
        return true;
      },
    });

    expect(calls).toBe(2);
    expect(result.ok).toBe(false);
    expect(env.undiciFetch).not.toHaveBeenCalled();
  });

  it('does not dispatch if the extra account switches while outbound proxy resolution is pending', async () => {
    writeExtraCodexAccount(EXTRA_PROVIDER_ID, {
      subject: 'sub-account-a',
      email: 'a@example.com',
      workspaceId: 'ws-account-a',
    });
    env.whamFetch.mockResolvedValue(makeWhamResponse(10));
    env.resolveProxy.mockImplementationOnce(async () => {
      writeExtraCodexAccount(EXTRA_PROVIDER_ID, {
        subject: 'sub-account-b',
        email: 'b@example.com',
        workspaceId: 'ws-account-b',
      });
      return null;
    });

    const result = await requestUtilityText({} as never, 'hello', {
      providerId: EXTRA_PROVIDER_ID,
      agentKind: 'codex',
      model: MODEL_ID,
      reservePercent: 20,
    });

    expect(env.resolveProxy).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(false);
    expect(env.undiciFetch).not.toHaveBeenCalled();
  });

  it('preserves fail-open behavior when extra account quota cannot be read', async () => {
    const token = writeExtraCodexAccount(EXTRA_PROVIDER_ID, {
      subject: 'sub-unreadable',
      email: 'unreadable@example.com',
      workspaceId: 'ws-unreadable',
    });
    env.mainPrimaryUsed = 95;
    env.whamFetch.mockResolvedValue(new Response('upstream error', { status: 500 }));

    const result = await requestUtilityText({} as never, 'hello', {
      providerId: EXTRA_PROVIDER_ID,
      agentKind: 'codex',
      model: MODEL_ID,
      reservePercent: 20,
    });

    expect(result).toMatchObject({ ok: true, text: 'ok' });
    expect(env.undiciFetch).toHaveBeenCalledTimes(1);
    const headers = new Headers((env.undiciFetch.mock.calls[0]?.[1] as { headers?: HeadersInit } | undefined)?.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${token}`);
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
      const result = await requestUtilityText({} as never, 'hello', {
        providerId: EXTRA_PROVIDER_ID,
        agentKind: 'codex',
        model: MODEL_ID,
        reservePercent: 20,
      });
      expect(result.ok).toBe(expectOk);
    }

    expect(env.whamFetch).toHaveBeenCalledTimes(1);
    expect(env.undiciFetch).toHaveBeenCalledTimes(expectOk ? 5 : 0);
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
        requestUtilityText({} as never, 'hello', {
          providerId: EXTRA_PROVIDER_ID,
          agentKind: 'codex',
          model: MODEL_ID,
          reservePercent: 20,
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
    expect(env.undiciFetch).toHaveBeenCalledTimes(expectOk ? 6 : 0);
  });

  it('still dispatches a 1-second-budget request when WHAM hangs', async () => {
    writeExtraCodexAccount(EXTRA_PROVIDER_ID, {
      subject: 'sub-1s-budget',
      email: 'budget@example.com',
      workspaceId: 'ws-1s-budget',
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
      const result = await requestUtilityText({} as never, 'hello', {
        providerId: EXTRA_PROVIDER_ID,
        agentKind: 'codex',
        model: MODEL_ID,
        reservePercent: 20,
        timeoutMs: 1_000,
      });
      const elapsed = Date.now() - started;
      expect(result).toMatchObject({ ok: true, text: 'ok' });
      expect(env.undiciFetch).toHaveBeenCalledTimes(1);
      expect(elapsed).toBeLessThan(900);
    } finally {
      releaseFetch();
    }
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
      const first = await requestUtilityText({} as never, 'hello', {
        providerId: EXTRA_PROVIDER_ID,
        agentKind: 'codex',
        model: MODEL_ID,
        reservePercent: 20,
      });
      expect(first).toMatchObject({ ok: false, reason: 'no_candidate' });
      expect(env.undiciFetch).not.toHaveBeenCalled();

      now += 11 * 60_000;
      env.whamFetch.mockImplementationOnce(async () =>
        new Response(JSON.stringify({ plan_type: 'plus' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
      const second = await requestUtilityText({} as never, 'hello', {
        providerId: EXTRA_PROVIDER_ID,
        agentKind: 'codex',
        model: MODEL_ID,
        reservePercent: 20,
      });
      expect(second).toMatchObject({ ok: true, text: 'ok' });
      expect(env.undiciFetch).toHaveBeenCalledTimes(1);
      expect(env.whamFetch).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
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
      const pending = requestUtilityText({} as never, 'hello', {
        providerId: EXTRA_PROVIDER_ID,
        agentKind: 'codex',
        model: MODEL_ID,
        reservePercent: 20,
        signal: controller.signal,
      });
      await fetchStartedPromise;
      controller.abort();
      const result = await pending;
      const elapsed = Date.now() - started;
      expect(result.ok).toBe(false);
      expect(elapsed).toBeLessThan(500);
      expect(env.undiciFetch).not.toHaveBeenCalled();
      expect(env.whamFetch).toHaveBeenCalledTimes(1);
      expect(whamSignalAborted).toBe(false);
    } finally {
      releaseFetch();
    }
  });

  it('does not misattribute an unattributed prior web window after merging a windowless plan_type response', async () => {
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

      const result = await requestUtilityText({} as never, 'hello', {
        providerId: EXTRA_PROVIDER_ID,
        agentKind: 'codex',
        model: MODEL_ID,
        reservePercent: 20,
      });

      expect(result).toMatchObject({ ok: true, text: 'ok' });
      expect(env.undiciFetch).toHaveBeenCalledTimes(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('still blocks via memory peek when WHAM returns 95% before timeout but disk write crosses the wait cap', async () => {
    writeExtraCodexAccount(EXTRA_PROVIDER_ID, {
      subject: 'sub-slow-write',
      email: 'slow-write@example.com',
      workspaceId: 'ws-slow-write',
    });
    let writeStarted = false;
    let releaseDisk!: () => void;
    const diskGate = new Promise<void>((resolve) => { releaseDisk = resolve; });
    env.onWriteUsage = async (payload) => {
      if (payload !== null) writeStarted = true;
      await diskGate;
    };
    env.whamFetch.mockImplementation(async () => makeWhamResponse(95));

    try {
      const result = await requestUtilityText({} as never, 'hello', {
        providerId: EXTRA_PROVIDER_ID,
        agentKind: 'codex',
        model: MODEL_ID,
        reservePercent: 20,
        timeoutMs: 1_000,
      });
      expect(writeStarted).toBe(true);
      expect(result).toMatchObject({ ok: false, reason: 'no_candidate' });
      expect(env.undiciFetch).not.toHaveBeenCalled();
    } finally {
      releaseDisk();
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
      const firstPromise = requestUtilityText({} as never, 'hello', {
        providerId: EXTRA_PROVIDER_ID,
        agentKind: 'codex',
        model: MODEL_ID,
        reservePercent: 20,
        timeoutMs: 1_000,
      });
      await clearStartedPromise;

      const secondPromise = requestUtilityText({} as never, 'hello', {
        providerId: EXTRA_PROVIDER_ID,
        agentKind: 'codex',
        model: MODEL_ID,
        reservePercent: 20,
        timeoutMs: 1_000,
      });

      await vi.waitFor(() => {
        expect(peekCodexAccountUsageSnapshot(EXTRA_PROVIDER_ID)?.webSnapshot?.primary?.usedPercent).toBe(95);
      });

      const [first, second] = await Promise.all([firstPromise, secondPromise]);
      expect(first).toMatchObject({ ok: false, reason: 'no_candidate' });
      expect(second).toMatchObject({ ok: false, reason: 'no_candidate' });
      expect(env.whamFetch).toHaveBeenCalledTimes(1);
      expect(env.undiciFetch).not.toHaveBeenCalled();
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

    const first = await requestUtilityText({} as never, 'hello', {
      providerId: EXTRA_PROVIDER_ID,
      agentKind: 'codex',
      model: MODEL_ID,
      reservePercent: 20,
    });
    expect(first).toMatchObject({ ok: false, reason: 'no_candidate' });

    const resetsAt = Math.floor(Date.now() / 1000) + 7200;
    await recordCodexAccountUsageSnapshot(
      {
        source: 'codex-app-server',
        updatedAt: Date.now(),
        primary: { usedPercent: 10, windowMinutes: 300, resetsAt },
      },
      EXTRA_PROVIDER_ID,
    );

    const second = await requestUtilityText({} as never, 'hello', {
      providerId: EXTRA_PROVIDER_ID,
      agentKind: 'codex',
      model: MODEL_ID,
      reservePercent: 20,
    });
    expect(second).toMatchObject({ ok: false, reason: 'no_candidate' });
    expect(env.whamFetch).toHaveBeenCalledTimes(1);
    expect(env.undiciFetch).not.toHaveBeenCalled();
  });
});
