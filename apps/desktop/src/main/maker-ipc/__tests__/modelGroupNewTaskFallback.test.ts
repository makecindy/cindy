import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  hasExplicitSessionTaskModel: vi.fn(async () => false),
  db: null as ReturnType<typeof drizzle> | null,
}));

vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({ drizzle: mocks.db }),
}));
vi.mock('../botDelegationHistory.js', () => ({
  hasExplicitSessionTaskModel: () => mocks.hasExplicitSessionTaskModel(),
}));
vi.mock('../sendToSessionLock.js', () => ({
  withSendToSessionLock: async <T>(_id: string, fn: () => Promise<T>) => fn(),
}));
vi.mock('../../maker-host/rehydrateCloseSuppression.js', () => ({
  withRehydrateCloseSuppressed: async <T>(_id: string, fn: () => Promise<T>) => fn(),
}));

import { sessions } from '../../localDb/schema.js';
import { dbToMakerEngineKind, makerToDbEngineKind } from '../../../shared/agentKindConversion.js';
import { modelGroupCandidateKey, type ModelGroupCandidate } from '../../../shared/modelGroups.js';
import { computeModelGroupSwitchOffer } from '../../model-groups/switchOffer.js';
import { createSessionRuntimeFallback, type FallbackRouteProfile } from '../sessionRuntimeFallback.js';
import { getSessionRuntimeControlSnapshot } from '../sessionRuntimeControl.js';
import {
  createInterruptedTurnAutoResumeHooks,
  type InterruptedTurnAutoResumeHookPorts,
} from '../interruptedTurnAutoResumeHooks.js';
import { InterruptedTurnAutoResumeGuard } from '../interruptedTurnAutoResume.js';
import { modelGroupFailureScope } from '../botCandidateRecovery.js';

function createMemoryDb() {
  const sqlite = new Database(':memory:');
  const table = getTableConfig(sessions);
  sqlite.exec(`CREATE TABLE ${table.name} (
    id TEXT PRIMARY KEY,
    source TEXT DEFAULT 'desktop',
    status TEXT NOT NULL DEFAULT 'active',
    agent_kind TEXT NOT NULL DEFAULT 'cc',
    model TEXT NOT NULL DEFAULT '',
    provider_id TEXT,
    agent_device_id TEXT,
    effort TEXT NOT NULL DEFAULT ''
  )`);
  return { sqlite, db: drizzle(sqlite) };
}

const exhausted: ModelGroupCandidate = { agentKind: 'pi', providerId: 'gw-x', model: 'model-a' };
const healthy: ModelGroupCandidate = { agentKind: 'pi', providerId: 'gw-y', model: 'model-b' };
const reserve: ModelGroupCandidate = { agentKind: 'pi', providerId: 'gw-z', model: 'model-c' };
const gatewaySources: ModelGroupCandidate[] = [
  { agentKind: 'pi', providerId: 'gw-x', model: 'model-a' },
  { agentKind: 'pi', providerId: 'gw-x', model: 'model-b' },
  { agentKind: 'pi', providerId: 'gw-x', model: 'model-c' },
];

function offerDepsFor(candidates: ModelGroupCandidate[], currentAccountId?: string) {
  return {
    readBinding: () => ({
      selection: { type: 'route' as const, id: 'r1' },
      pickedKey: modelGroupCandidateKey({
        agentKind: 'pi', providerId: 'gw-x', model: 'model-a',
        ...(currentAccountId ? { accountId: currentAccountId } : {}),
      }),
      at: 1,
    }),
    readSession: async () => ({
      source: 'desktop' as const,
      agentKind: 'pi' as const,
      providerId: 'gw-x',
      model: 'model-a',
      agentDeviceId: null,
      remoteHostId: null,
      orcaRole: null,
    }),
    isShared: () => false,
    hasGoal: async () => false,
    config: () => ({
      routes: [{
        id: 'r1',
        name: 'route',
        strategy: 'order' as const,
        candidates,
      }],
    }),
    candidateFacts: async () => candidates.map((candidate) => ({
      available: true, modelName: candidate.model, sourceName: candidate.providerId, windows: null,
    })),
    now: () => 1,
  };
}

describe('model group recovery for a task created on a route', () => {
  let sqlite: Database.Database;

  beforeEach(() => {
    const mem = createMemoryDb();
    sqlite = mem.sqlite;
    mocks.db = mem.db;
    mocks.hasExplicitSessionTaskModel.mockResolvedValue(false);
    sqlite.prepare(
      `INSERT INTO sessions (id, source, status, agent_kind, model, provider_id, effort)
       VALUES (?, 'desktop', 'active', 'pi', 'model-a', 'gw-x', '')`,
    ).run('s-new');
  });

  afterEach(() => {
    sqlite.close();
  });

  it('offers the next source when the first turn of a new task exhausts the quota', async () => {
    const offer = await computeModelGroupSwitchOffer(offerDepsFor([exhausted, healthy, reserve]), 's-new', {
      current: { agentKind: 'pi', providerId: 'gw-x', model: 'model-a' },
      visited: new Set(),
      accountUnavailable: true,
      recordUnavailable: vi.fn(),
    });
    expect(offer).toMatchObject({ providerId: 'gw-y', model: 'model-b' });
  });

  it('offers the next source when every source sits behind the same gateway', async () => {
    const offer = await computeModelGroupSwitchOffer(offerDepsFor(gatewaySources), 's-new', {
      current: { agentKind: 'pi', providerId: 'gw-x', model: 'model-a' },
      visited: new Set(),
      accountUnavailable: true,
      recordUnavailable: vi.fn(),
    });
    expect(offer).toMatchObject({ providerId: 'gw-x', model: 'model-b' });
  });

  it('offers no candidate when the only same-gateway backup belongs to the known same account', async () => {
    const sameAccountSources: ModelGroupCandidate[] = [
      { agentKind: 'pi', providerId: 'gw-x', model: 'model-a', accountId: 'acct-x' },
      { agentKind: 'pi', providerId: 'gw-x', model: 'model-b', accountId: 'acct-x' },
    ];
    const offer = await computeModelGroupSwitchOffer(offerDepsFor(sameAccountSources, 'acct-x'), 's-new', {
      current: { agentKind: 'pi', providerId: 'gw-x', model: 'model-a' },
      visited: new Set(),
      accountUnavailable: true,
      recordUnavailable: vi.fn(),
    });
    expect(offer).toBeNull();
  });

  it('offers a same-gateway backup from a different known account', async () => {
    const otherAccountSources: ModelGroupCandidate[] = [
      { agentKind: 'pi', providerId: 'gw-x', model: 'model-a', accountId: 'acct-x' },
      { agentKind: 'pi', providerId: 'gw-x', model: 'model-b', accountId: 'acct-y' },
    ];
    const offer = await computeModelGroupSwitchOffer(offerDepsFor(otherAccountSources, 'acct-x'), 's-new', {
      current: { agentKind: 'pi', providerId: 'gw-x', model: 'model-a' },
      visited: new Set(),
      accountUnavailable: true,
      recordUnavailable: vi.fn(),
    });
    expect(offer).toMatchObject({ providerId: 'gw-x', model: 'model-b', accountId: 'acct-y' });
  });

  it('offers a same-gateway backup when the current account is unknown', async () => {
    const accountKnownBackup: ModelGroupCandidate[] = [
      { agentKind: 'pi', providerId: 'gw-x', model: 'model-a' },
      { agentKind: 'pi', providerId: 'gw-x', model: 'model-b', accountId: 'acct-x' },
    ];
    const offer = await computeModelGroupSwitchOffer(offerDepsFor(accountKnownBackup), 's-new', {
      current: { agentKind: 'pi', providerId: 'gw-x', model: 'model-a' },
      visited: new Set(),
      accountUnavailable: true,
      recordUnavailable: vi.fn(),
    });
    expect(offer).toMatchObject({ providerId: 'gw-x', model: 'model-b' });
  });

  it('offers the next source when the runtime resolves the picked model to another id', async () => {
    const offer = await computeModelGroupSwitchOffer(offerDepsFor([exhausted, healthy, reserve]), 's-new', {
      current: { agentKind: 'pi', providerId: 'gw-x', model: 'model-a@pi' },
      visited: new Set(),
      accountUnavailable: true,
      recordUnavailable: vi.fn(),
    });
    expect(offer).toMatchObject({ providerId: 'gw-y', model: 'model-b' });
  });

  it('switches the runtime to the healthy source when the first turn of a new task exhausts the quota', async () => {
    const current: FallbackRouteProfile = {
      agentKind: 'pi', agentDeviceId: null, model: 'model-a', providerId: 'gw-x', effort: null, fastMode: false,
    };
    const readCandidate = vi.fn(async (sessionId: string, profile: FallbackRouteProfile, visited: readonly string[]) => {
      const picked = await computeModelGroupSwitchOffer(offerDepsFor(gatewaySources), sessionId, {
        current: {
          agentKind: makerToDbEngineKind(profile.agentKind),
          providerId: profile.providerId ?? '',
          model: profile.model,
        },
        visited: new Set(visited),
        accountUnavailable: true,
        recordUnavailable: vi.fn(),
      });
      return picked
        ? {
          candidate: {
            agentKind: dbToMakerEngineKind(picked.agentKind),
            providerId: picked.providerId,
            model: picked.model,
            agentDeviceId: picked.agentDeviceId ?? null,
            effort: null,
            fastMode: false,
          },
          labels: { from: 'A', to: 'B' },
        }
        : { candidate: null };
    });
    const applySessionRuntimeSelection = vi.fn(async () => ({
      deferred: false, superseded: false, persistedRoute: true as const,
      effectiveModelId: 'model-b', effectiveProviderId: 'gw-y',
    }));
    const fallback = createSessionRuntimeFallback({
      maker: { getSession: () => undefined, closeSession: vi.fn(async () => {}) },
      readSessionRuntimeProfiles: async () => ({
        effective: current,
        control: getSessionRuntimeControlSnapshot('s-new'),
      }),
      canApplyAutomaticRuntimeSelection: () => true,
      readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
      readModelGroupFallbackCandidate: readCandidate,
      readSessionAgentDeviceId: async () => null,
      readSessionRuntimeFallbackSettings: () => ({ enabled: true }),
      getDesktopProviderService: () => ({ listProviders: async () => [] }) as never,
      pendingSessionRuntimeFallbackRebuilds: new WeakMap(),
      applySessionRuntimeSelection: applySessionRuntimeSelection as never,
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(async () => undefined),
      agentSwitchDeps: {} as never,
      performSessionAgentSwitch: vi.fn(async () => ({ switched: false, engineReady: false })) as never,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });
    const result = await fallback('s-new', 1, 1, true, () => true, {
      retrySameSource: false,
      accountUnavailable: true,
      hasImages: false,
    }, 'usage-limit');
    expect(result.outcome).toBe('switched');
    expect(applySessionRuntimeSelection).toHaveBeenCalledWith(
      's-new',
      'model-b',
      'gw-x',
      expect.anything(),
      expect.objectContaining({ source: 'fallback', persistRoute: true }),
    );
  });

  it('hands the first turn of a new task to the healthy source and replays the message once', async () => {
    const createOpts = { agentKind: 'pi' as const, model: 'model-a', providerId: 'gw-x' };
    const current: FallbackRouteProfile = {
      agentKind: 'pi', agentDeviceId: null, model: 'model-a', providerId: 'gw-x', effort: null, fastMode: false,
    };
    const offerDeps = offerDepsFor(gatewaySources);
    const fallback = createSessionRuntimeFallback({
      maker: { getSession: () => undefined, closeSession: vi.fn(async () => {}) },
      readSessionRuntimeProfiles: async () => ({
        effective: current,
        control: getSessionRuntimeControlSnapshot('s-new'),
      }),
      canApplyAutomaticRuntimeSelection: () => true,
      readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
      readModelGroupFallbackCandidate: async (sessionId, profile, visited, recovery) => {
        const picked = await computeModelGroupSwitchOffer(offerDeps, sessionId, {
          current: {
            agentKind: makerToDbEngineKind(profile.agentKind),
            providerId: profile.providerId ?? '',
            model: profile.model,
          },
          visited: new Set(visited),
          accountUnavailable: recovery.accountUnavailable,
          recordUnavailable: vi.fn(),
        });
        return picked
          ? {
            candidate: {
              agentKind: dbToMakerEngineKind(picked.agentKind),
              providerId: picked.providerId,
              model: picked.model,
              agentDeviceId: picked.agentDeviceId ?? null,
              effort: null,
              fastMode: false,
            },
            labels: { from: 'model-a', to: 'model-b' },
          }
          : { candidate: null };
      },
      readSessionAgentDeviceId: async () => null,
      readSessionRuntimeFallbackSettings: () => ({ enabled: true }),
      getDesktopProviderService: () => ({ listProviders: async () => [] }) as never,
      pendingSessionRuntimeFallbackRebuilds: new WeakMap(),
      applySessionRuntimeSelection: vi.fn(async () => ({
        deferred: false, superseded: false, persistedRoute: true as const,
        effectiveModelId: 'model-b', effectiveProviderId: 'gw-y',
      })) as never,
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(async () => undefined),
      agentSwitchDeps: {} as never,
      performSessionAgentSwitch: vi.fn(async () => ({ switched: false, engineReady: false })) as never,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });
    const autoRetryLastError = vi.fn(async () => 'resumed' as const);
    const fallbackSpy = vi.fn(fallback);
    const finalizeSuppressedError = vi.fn(() => true);
    const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
    const guard = new InterruptedTurnAutoResumeGuard({ isEnabled: () => true, log, random: () => 0.5 });
    let scheduled: ((attempt: { isCurrent(): boolean }) => Promise<void>) | undefined;
    const hooks = createInterruptedTurnAutoResumeHooks({
      inputCoordinator: {
        isExecutionPaused: () => false,
        isAutoResumeAttemptCurrent: () => true,
        autoRetryLastError,
      },
      interruptedTurnAutoResumeGuard: guard,
      maybeApplySessionRuntimeFallback: fallbackSpy,
      autoResumeBookkeeping: {
        beginAttempt: vi.fn(),
        finalizeSuppressedError,
        schedule: (_id: string, _token: number, _delay: number, run: (attempt: { isCurrent(): boolean }) => Promise<void>) => {
          scheduled = run;
        },
      },
      botFallbackInputs: new WeakSet<object>(),
      modelGroupInputs: {
        get: (opts: object) => (opts === createOpts ? 'enabled' : undefined),
        isInterruptedTurnAutoResumeEnabled: () => true,
      },
      saveTurnStartedAtForDeferred: vi.fn(),
      beginSchedulerAutoResume: vi.fn(),
      pendingSessionRuntimeFallbackRebuilds: new WeakMap(),
      getStableSessionForTurnBoundary: () => ({}),
      pendingContinuationOnlyAutoResumeRebuilds: new WeakMap(),
      providerGroupHeldErrors: { stash: vi.fn() },
      providerGroupHeldTerminals: { stash: vi.fn() },
      pendingSchedulerAutoResumeRunBySession: new Map(),
      notifySchedulerAutoResumeFailed: vi.fn(),
      autoResumeAttemptToken: () => null,
      log,
    } as unknown as InterruptedTurnAutoResumeHookPorts<object>);
    const signals = {
      reason: 'turn-failed',
      errorStatus: 429,
      usageLimit: true,
      message: '429: {"code":"insufficient_quota","message":"You exceeded your current quota"}',
    };
    const groupScope = modelGroupFailureScope(signals);
    const progress = hooks.onResumableTurnError('s-new', signals, {
      clientId: 'input',
      createOpts,
    } as never);
    expect(progress).toBeTruthy();
    expect(groupScope).toBe('connection');
    await scheduled?.({ isCurrent: () => true });
    expect(fallbackSpy).toHaveBeenCalledTimes(1);
    const fallbackCall = fallbackSpy.mock.calls[0] as unknown as [
      string, number, number, boolean, () => boolean, { accountUnavailable: boolean } | undefined,
    ];
    expect(fallbackCall[3]).toBe(true);
    expect(fallbackCall[5]?.accountUnavailable).toBe(true);
    expect(autoRetryLastError).toHaveBeenCalledTimes(1);
    expect(finalizeSuppressedError).not.toHaveBeenCalled();
  });
});
