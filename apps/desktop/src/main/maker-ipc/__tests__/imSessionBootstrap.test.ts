import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: (name: string) => `/tmp/cindy-im-bootstrap-${name}` },
}));

const log = vi.hoisted(() => ({
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(),
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => log,
}));

vi.mock('../../maker-host/override-settings-file.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../maker-host/override-settings-file.js')>(),
  createOverrideSettingsFile: () => ({
    read: () => ({ activeMode: 'signed-out' }),
    writePatch: vi.fn(),
  }),
}));

import { commitActiveAppSession } from '../../appSessionState.js';
import {
  activateImAccountBoundary,
  deactivateImAccountBoundary,
  ImAccountScopeClosedError,
  isImAccountScopeClosedError,
} from '../../im/accountBoundary.js';
import { ProviderGroupMemberBlockedError } from '../../provider-group/service.js';
import { createScheduledSessionBootstrap, type ScheduledSessionStarter } from '../scheduledSessionBootstrap.js';
import {
  captureImSessionOwnerGuard,
  createImSessionBootstrap,
  runProviderGroupBeforeSend,
  startImSessionFromHolder,
  type ImSessionBootstrap,
} from '../imSessionBootstrap.js';
import { prepareImFreshStart, type ImFreshStartPreparationDeps } from '../imFreshStartPreparation.js';
import { enterImBootstrapSession } from '../imStartupDiagnostics.js';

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

type StartupEvent = {
  kind: string;
  sessionId?: string;
  stage: string;
  outcome: 'success' | 'failure' | 'cancelled';
  at: number;
  errorCode?: string;
};

function startupEvents(): StartupEvent[] {
  const events: StartupEvent[] = [];
  for (const call of log.debug.mock.calls) {
    const line = call[0];
    if (typeof line !== 'string' || !line.startsWith('im-session-startup ')) continue;
    events.push(JSON.parse(line.slice('im-session-startup '.length)) as StartupEvent);
  }
  return events;
}

function expectNoStartupDiagnosticsAtInfo(): void {
  const infoCalls = JSON.stringify(log.info.mock.calls);
  expect(infoCalls).not.toContain('im-session-startup');
  expect(infoCalls).not.toContain('PRIVATE_EXCEPTION');
}

function makeFreshStartDeps(
  overrides: Partial<ImFreshStartPreparationDeps> = {},
): ImFreshStartPreparationDeps {
  return {
    hasLiveSession: () => undefined,
    getSessionRowSnapshotStrict: async () => null,
    prepareUnhealthySessionForSend: async () => false,
    remoteBackgroundInvoke: vi.fn() as unknown as ImFreshStartPreparationDeps['remoteBackgroundInvoke'],
    prepareSubscriptionAccountForSend: async () => false,
    prepareSubscriptionAccountFailover: async () => false,
    ...overrides,
  };
}

function expectSanitizedEvents(events: StartupEvent[], rawSessionId: string): void {
  const serialized = JSON.stringify(events);
  expect(serialized).not.toContain(rawSessionId);
  expect(serialized).not.toContain('PRIVATE_EXCEPTION');
  expect(serialized).not.toContain('account-alice');
  expect(serialized).not.toContain('user-ou-private');
  expect(serialized).not.toContain('custom-model');
  for (const event of events) {
    expect(event.kind).toBe('im-session-startup');
    expect(event.sessionId).toMatch(/^session:[a-f0-9]{12}$/);
    expect(Number.isFinite(event.at)).toBe(true);
  }
}

describe('createImSessionBootstrap', () => {
  beforeEach(() => {
    vi.clearAllMocks();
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

describe('IM startup diagnostics', () => {
  const rawSessionId = 'feishu_bot-secret_user-ou-private_account-alice';

  beforeEach(() => {
    vi.clearAllMocks();
    commitActiveAppSession('cloud', 'owner-a');
    deactivateImAccountBoundary();
    activateImAccountBoundary();
  });

  function makePrivateChatBootstrap(
    starter: ScheduledSessionStarter,
    prepareOverrides: Partial<ImFreshStartPreparationDeps> = {},
  ): ImSessionBootstrap {
    const scheduled = createScheduledSessionBootstrap(
      starter,
      (options, assertAccess) => prepareImFreshStart(options, assertAccess, makeFreshStartDeps(prepareOverrides)),
    );
    return createImSessionBootstrap({
      getLiveSession: () => undefined,
      wireLiveSession: vi.fn(),
      bootstrap: scheduled,
    });
  }

  it('records ordered success stages for a new private chat task with hashed session id', async () => {
    const started = makeLiveSession(rawSessionId);
    const starter = vi.fn<ScheduledSessionStarter>(async (_options, assertAccess) => {
      enterImBootstrapSession();
      assertAccess();
      return { session: started };
    });
    const startImSession = makePrivateChatBootstrap(starter);

    const session = await startImSessionFromHolder(
      startImSession,
      makeCreateOpts({ id: rawSessionId, model: 'custom-model', providerId: 'custom-provider', resumeSessionId: undefined }),
      undefined,
      () => {},
    );

    expect(session).toBe(started);
    const events = startupEvents();
    expect(events.map(event => [event.stage, event.outcome])).toEqual([
      ['im.bootstrap.init', 'success'],
      ['im.bootstrap.guard', 'success'],
      ['im.bootstrap.snapshot', 'success'],
      ['im.bootstrap.account-precheck', 'success'],
      ['im.bootstrap.prepare', 'success'],
      ['im.bootstrap.session-entry', 'success'],
      ['im.bootstrap.start-session', 'success'],
    ]);
    expectSanitizedEvents(events, rawSessionId);
    expectNoStartupDiagnosticsAtInfo();
  });

  it('records active reuse without preparing or starting a new bootstrap', async () => {
    const live = makeLiveSession(rawSessionId);
    const wireLiveSession = vi.fn();
    const bootstrap = vi.fn();
    const startImSession = createImSessionBootstrap({
      getLiveSession: id => (id === rawSessionId ? live : undefined),
      wireLiveSession,
      bootstrap,
    });

    const session = await startImSessionFromHolder(
      startImSession,
      makeCreateOpts({ id: rawSessionId, model: 'custom-model', providerId: 'custom-provider', resumeSessionId: undefined }),
      undefined,
      () => {},
    );

    expect(session).toBe(live);
    expect(wireLiveSession).toHaveBeenCalledWith(live);
    expect(bootstrap).not.toHaveBeenCalled();
    const events = startupEvents();
    expect(events.map(event => [event.stage, event.outcome])).toEqual([
      ['im.bootstrap.init', 'success'],
      ['im.bootstrap.guard', 'success'],
      ['im.bootstrap.active-reuse', 'success'],
    ]);
    expectSanitizedEvents(events, rawSessionId);
    expectNoStartupDiagnosticsAtInfo();
  });

  it('records the init stage when IM session startup is not initialized and rethrows the original error', () => {
    let caught: unknown;
    try {
      startImSessionFromHolder(null, makeCreateOpts({ id: rawSessionId, model: 'custom-model', resumeSessionId: undefined }));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe('IM session startup is not initialized');
    const events = startupEvents();
    expect(events).toEqual([
      expect.objectContaining({
        stage: 'im.bootstrap.init',
        outcome: 'failure',
        errorCode: 'PRECONDITION_FAILED',
        at: expect.any(Number),
      }),
    ]);
    expectSanitizedEvents(events, rawSessionId);
    expectNoStartupDiagnosticsAtInfo();
  });

  it('records the snapshot stage when the strict snapshot throws without leaking the original error', async () => {
    const secretError = new Error(
      'PRIVATE_EXCEPTION snapshot body raw-session-id account-alice user-ou-private',
    );
    const startImSession = makePrivateChatBootstrap(
      vi.fn<ScheduledSessionStarter>(async () => ({ session: makeLiveSession('never') })),
      { getSessionRowSnapshotStrict: async () => { throw secretError; } },
    );

    await expect(startImSessionFromHolder(
      startImSession,
      makeCreateOpts({ id: rawSessionId, model: 'custom-model', resumeSessionId: undefined }),
      undefined,
      () => {},
    )).rejects.toBe(secretError);

    const events = startupEvents();
    const firstFailure = events.find(event => event.outcome === 'failure');
    expect(firstFailure).toEqual(expect.objectContaining({
      stage: 'im.bootstrap.snapshot',
      outcome: 'failure',
      errorCode: 'unknown_startup_failure',
      at: expect.any(Number),
    }));
    expectSanitizedEvents(events, rawSessionId);
    expectNoStartupDiagnosticsAtInfo();
  });

  it('records the account precheck stage when the new account precheck throws', async () => {
    const secretError = new Error(
      'PRIVATE_EXCEPTION precheck body raw-session-id account-alice user-ou-private',
    );
    const startImSession = makePrivateChatBootstrap(
      vi.fn<ScheduledSessionStarter>(async () => ({ session: makeLiveSession('never') })),
      { prepareSubscriptionAccountForSend: async () => { throw secretError; } },
    );

    await expect(startImSessionFromHolder(
      startImSession,
      makeCreateOpts({ id: rawSessionId, model: 'custom-model', resumeSessionId: undefined }),
      undefined,
      () => {},
    )).rejects.toBe(secretError);

    const events = startupEvents();
    const firstFailure = events.find(event => event.outcome === 'failure');
    expect(firstFailure).toEqual(expect.objectContaining({
      stage: 'im.bootstrap.account-precheck',
      outcome: 'failure',
      errorCode: 'unknown_startup_failure',
      at: expect.any(Number),
    }));
    expectSanitizedEvents(events, rawSessionId);
    expectNoStartupDiagnosticsAtInfo();
  });

  it('records the startup stage and allowed error code when session bootstrap throws', async () => {
    const secretError = Object.assign(
      new Error('PRIVATE_EXCEPTION start body raw-session-id account-alice user-ou-private'),
      { code: 'SESSION_CLOSING' },
    );
    const starter = vi.fn<ScheduledSessionStarter>(async () => {
      enterImBootstrapSession();
      throw secretError;
    });
    const startImSession = makePrivateChatBootstrap(starter);

    await expect(startImSessionFromHolder(
      startImSession,
      makeCreateOpts({ id: rawSessionId, model: 'custom-model', resumeSessionId: undefined }),
      undefined,
      () => {},
    )).rejects.toBe(secretError);

    const events = startupEvents();
    const firstFailure = events.find(event => event.outcome === 'failure');
    expect(firstFailure).toEqual(expect.objectContaining({
      stage: 'im.bootstrap.start-session',
      outcome: 'failure',
      errorCode: 'SESSION_CLOSING',
      at: expect.any(Number),
    }));
    expect(events.some(event => event.stage === 'im.bootstrap.session-entry' && event.outcome === 'success')).toBe(true);
    expectSanitizedEvents(events, rawSessionId);
    expectNoStartupDiagnosticsAtInfo();
  });

  it('does not emit IM startup diagnostics for the non-IM scheduled bootstrap path', async () => {
    const started = makeLiveSession('scheduled-session');
    const starter = vi.fn<ScheduledSessionStarter>(async (_options, assertAccess) => {
      assertAccess();
      return { session: started };
    });
    const scheduled = createScheduledSessionBootstrap(
      starter,
      (options, assertAccess) => prepareImFreshStart(options, assertAccess, makeFreshStartDeps()),
    );

    const session = await scheduled(
      makeCreateOpts({ id: 'scheduled-session', resumeSessionId: undefined }),
      undefined,
      () => {},
    );

    expect(session).toBe(started);
    expect(starter).toHaveBeenCalledOnce();
    expect(startupEvents()).toEqual([]);
    expectNoStartupDiagnosticsAtInfo();
  });

  it('keeps cancellation and ownership failures unchanged while recording fixed stages', async () => {
    const startImSession = makePrivateChatBootstrap(
      vi.fn<ScheduledSessionStarter>(async () => ({ session: makeLiveSession('never') })),
    );
    const controller = new AbortController();
    const cancelReason = new Error('PRIVATE_EXCEPTION cancelled raw-session-id account-alice');
    controller.abort(cancelReason);

    await expect(startImSession(
      makeCreateOpts({ id: rawSessionId, resumeSessionId: undefined }),
      controller.signal,
      () => {},
    )).rejects.toBe(cancelReason);
    expect(startupEvents()).toEqual([
      expect.objectContaining({ stage: 'im.bootstrap.guard', outcome: 'cancelled' }),
    ]);

    log.info.mockClear();
    log.debug.mockClear();
    const startWithOwner = createImSessionBootstrap({
      getLiveSession: () => undefined,
      wireLiveSession: vi.fn(),
      bootstrap: createScheduledSessionBootstrap(async () => ({ session: makeLiveSession('never') })),
    });
    const guard = vi.fn(() => {
      throw new ImAccountScopeClosedError();
    });
    await expect(startWithOwner(makeCreateOpts({ id: rawSessionId, resumeSessionId: undefined }), undefined, guard))
      .rejects.toThrow(ImAccountScopeClosedError);
    const events = startupEvents();
    expect(events).toEqual([
      expect.objectContaining({
        stage: 'im.bootstrap.guard',
        outcome: 'failure',
        errorCode: 'IM_ACCOUNT_SCOPE_CLOSED',
      }),
    ]);
    expectSanitizedEvents(events, rawSessionId);
    expectNoStartupDiagnosticsAtInfo();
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
