import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: (name: string) => `/tmp/cindy-im-bootstrap-${name}` },
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock('../../maker-host/override-settings-file.js', () => ({
  createOverrideSettingsFile: () => ({
    read: () => ({ activeMode: 'signed-out' }),
    writePatch: vi.fn(),
  }),
}));

import { commitActiveAppSession } from '../../appSessionState.js';
import {
  activateImAccountBoundary,
  deactivateImAccountBoundary,
  isImAccountScopeClosedError,
} from '../../im/accountBoundary.js';
import { ProviderGroupMemberBlockedError } from '../../provider-group/service.js';
import { createScheduledSessionBootstrap, type ScheduledSessionStarter } from '../scheduledSessionBootstrap.js';
import {
  captureImSessionOwnerGuard,
  createImSessionBootstrap,
  runProviderGroupBeforeSend,
} from '../imSessionBootstrap.js';

type LiveSession = NonNullable<ReturnType<Parameters<typeof createImSessionBootstrap>[0]['getLiveSession']>>;
type CreateOpts = Parameters<ScheduledSessionStarter>[0];

function makeLiveSession(
  id: string,
  overrides: { status?: string; closing?: boolean } = {},
): LiveSession {
  return {
    id,
    getStatus: () => overrides.status ?? 'active',
    hasStartedClosing: () => overrides.closing ?? false,
  } as unknown as LiveSession;
}

function makeCreateOpts(overrides: Partial<CreateOpts> = {}): CreateOpts {
  return {
    id: 'telegram_8484645992_g--1001313889252',
    agentKind: 'claude-code',
    workingDir: '/tmp/im-work',
    model: 'claude-opus-5-5',
    providerId: 'anthropic',
    agentDeviceId: 'remote-mac-mini',
    resumeSessionId: 'native-session-1',
    ...overrides,
  } as CreateOpts;
}

describe('createImSessionBootstrap', () => {
  beforeEach(() => {
    commitActiveAppSession('cloud', 'owner-a');
    deactivateImAccountBoundary();
    activateImAccountBoundary();
  });

  it('reuses an already-live active session without invoking full bootstrap', async () => {
    const live = makeLiveSession('sess-live');
    const wireLiveSession = vi.fn();
    const bootstrap = vi.fn();
    const startImSession = createImSessionBootstrap({
      getLiveSession: id => (id === 'sess-live' ? live : undefined),
      wireLiveSession,
      bootstrap,
    });

    const result = await startImSession(makeCreateOpts({ id: 'sess-live' }));

    expect(result).toBe(live);
    expect(wireLiveSession).toHaveBeenCalledWith(live);
    expect(bootstrap).not.toHaveBeenCalled();
  });

  it.each([
    ['closing', { status: 'active', closing: true }],
    ['error', { status: 'error', closing: false }],
  ] as const)('falls through to bootstrap when the existing session is %s', async (_label, state) => {
    const stale = makeLiveSession('sess-stale', state);
    const replacement = makeLiveSession('sess-stale');
    const wireLiveSession = vi.fn();
    const bootstrap = vi.fn(async () => replacement);
    const startImSession = createImSessionBootstrap({
      getLiveSession: () => stale,
      wireLiveSession,
      bootstrap,
    });

    const result = await startImSession(makeCreateOpts({ id: 'sess-stale' }));

    expect(result).toBe(replacement);
    expect(wireLiveSession).not.toHaveBeenCalled();
    expect(bootstrap).toHaveBeenCalledOnce();
  });

  it('routes cold IM sessions through scheduled bootstrap so provider-group failover updates route metadata', async () => {
    const started = makeLiveSession('telegram_8484645992_g--1001313889252');
    const starter = vi.fn<ScheduledSessionStarter>(async (options, assertAccess) => {
      assertAccess();
      options.agentDeviceId = undefined;
      options.providerId = 'anthropic';
      return { session: started };
    });
    const scheduledBootstrap = createScheduledSessionBootstrap(starter);
    const startImSession = createImSessionBootstrap({
      getLiveSession: () => undefined,
      wireLiveSession: vi.fn(),
      bootstrap: scheduledBootstrap,
    });
    const opts = makeCreateOpts();

    const session = await startImSession(opts);

    expect(session).toBe(started);
    expect(starter).toHaveBeenCalledOnce();
    expect(opts.agentDeviceId).toBeUndefined();
    expect(opts.providerId).toBe('anthropic');
  });

  it('throws ImAccountScopeClosedError when the IM account boundary is inactive before start', async () => {
    deactivateImAccountBoundary();
    const bootstrap = vi.fn();
    const startImSession = createImSessionBootstrap({
      getLiveSession: () => undefined,
      wireLiveSession: vi.fn(),
      bootstrap,
    });

    let caught: unknown;
    try {
      await startImSession(makeCreateOpts());
    } catch (error) {
      caught = error;
    }

    expect(isImAccountScopeClosedError(caught)).toBe(true);
    expect(bootstrap).not.toHaveBeenCalled();
  });

  it('throws ImAccountScopeClosedError when the IM account boundary or data owner changes mid-bootstrap', async () => {
    const startImSession = createImSessionBootstrap({
      getLiveSession: () => undefined,
      wireLiveSession: vi.fn(),
      bootstrap: createScheduledSessionBootstrap(async (_options, assertAccess) => {
        commitActiveAppSession('cloud', 'owner-b');
        assertAccess();
        return { session: makeLiveSession('never') };
      }),
    });

    let caught: unknown;
    try {
      await startImSession(makeCreateOpts());
    } catch (error) {
      caught = error;
    }

    expect(isImAccountScopeClosedError(caught)).toBe(true);
  });

  it('aborts before touching live sessions or bootstrap when signal is already aborted', async () => {
    const getLiveSession = vi.fn();
    const bootstrap = vi.fn();
    const startImSession = createImSessionBootstrap({
      getLiveSession,
      wireLiveSession: vi.fn(),
      bootstrap,
    });
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));

    await expect(startImSession(makeCreateOpts(), controller.signal)).rejects.toThrow('cancelled');
    expect(getLiveSession).not.toHaveBeenCalled();
    expect(bootstrap).not.toHaveBeenCalled();
  });

  it('detects IM account rotation in captureImSessionOwnerGuard', () => {
    const guard = captureImSessionOwnerGuard();
    expect(() => guard()).not.toThrow();

    deactivateImAccountBoundary();
    activateImAccountBoundary();

    let caught: unknown;
    try {
      guard();
    } catch (error) {
      caught = error;
    }
    expect(isImAccountScopeClosedError(caught)).toBe(true);
  });
});

describe('runProviderGroupBeforeSend', () => {
  it('returns false when providerGroupService is unavailable', async () => {
    const warn = vi.fn();
    await expect(
      runProviderGroupBeforeSend({
        providerGroupService: null,
        sessionId: 'sess-1',
        log: { warn },
      }),
    ).resolves.toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('invokes providerGroupService.beforeSend with signal and scheduled flags', async () => {
    const beforeSend = vi.fn(async () => undefined);
    const controller = new AbortController();
    const warn = vi.fn();

    await expect(
      runProviderGroupBeforeSend({
        providerGroupService: { beforeSend },
        sessionId: 'sess-1',
        signal: controller.signal,
        scheduled: true,
        log: { warn },
      }),
    ).resolves.toBe(true);
    expect(beforeSend).toHaveBeenCalledWith('sess-1', {
      signal: controller.signal,
      scheduled: true,
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it('rethrows ProviderGroupMemberBlockedError so callers surface or fail over blocked members', async () => {
    const blocked = new ProviderGroupMemberBlockedError('paused');
    const warn = vi.fn();

    await expect(
      runProviderGroupBeforeSend({
        providerGroupService: { beforeSend: async () => { throw blocked; } },
        sessionId: 'sess-1',
        log: { warn },
      }),
    ).rejects.toBe(blocked);
    expect(warn).toHaveBeenCalledWith('provider group: pre-send check failed', {
      sessionId: 'sess-1',
      error: blocked.message,
    });
  });

  it('propagates a reserve rejection to direct send callers', async () => {
    const blocked = new Error('[MODEL_SELECTION_UNAVAILABLE] Route unavailable: {"name":"Daily","reasons":["belowReserve"]}');
    await expect(runProviderGroupBeforeSend({
      providerGroupService: { beforeSend: async () => { throw blocked; } },
      sessionId: 'sess-1',
      log: { warn: vi.fn() },
    })).rejects.toBe(blocked);
  });

  it('blocks an ordinary queued send when its assigned member reaches the reserve', async () => {
    const blocked = new Error('[MODEL_SELECTION_UNAVAILABLE] Route unavailable: {"name":"Daily","reasons":["belowReserve"]}');
    const beforeSend = vi.fn().mockRejectedValue(blocked);
    const progress = vi.fn();
    await expect(runProviderGroupBeforeSend({
      providerGroupService: { beforeSend },
      sessionId: 'sess-1',
      clientId: 'queued-input',
      progress,
      rejectProbeFailure: false,
      log: { warn: vi.fn() },
    })).rejects.toBe(blocked);
    expect(beforeSend).toHaveBeenCalledWith('sess-1', { clientId: 'queued-input', progress });
  });

  it('rethrows when aborted during beforeSend', async () => {
    const controller = new AbortController();
    const abortError = new Error('aborted');
    const warn = vi.fn();

    await expect(
      runProviderGroupBeforeSend({
        providerGroupService: {
          beforeSend: async () => {
            controller.abort(abortError);
            throw abortError;
          },
        },
        sessionId: 'sess-1',
        signal: controller.signal,
        log: { warn },
      }),
    ).rejects.toBe(abortError);
  });

  it('logs and continues on non-fatal probe errors so startup failover can still recover', async () => {
    const warn = vi.fn();

    await expect(
      runProviderGroupBeforeSend({
        providerGroupService: {
          beforeSend: async () => { throw new Error('probe timed out'); },
        },
        sessionId: 'sess-1',
        log: { warn },
      }),
    ).resolves.toBe(false);
    expect(warn).toHaveBeenCalledWith('provider group: pre-send check failed', {
      sessionId: 'sess-1',
      error: 'probe timed out',
    });
  });
});
