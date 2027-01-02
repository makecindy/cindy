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
import { dbToMakerEngineKind } from '../../../shared/agentKindConversion.js';
import { modelGroupCandidateKey, type ModelGroupCandidate } from '../../../shared/modelGroups.js';
import { decideChannelFallbackRecovery } from '../../im/shared/overloadAutoRetry.js';
import { computeModelGroupSwitchOffer } from '../../model-groups/switchOffer.js';
import {
  performSessionAgentSwitch as realPerformSessionAgentSwitch,
  type MakerSessionAgentSwitchHandlerDeps,
  type performSessionAgentSwitch as switchImplementation,
} from '../sessionAgentSwitchHandler.js';
import { recoveryCandidateFailure } from '../botCandidateRecovery.js';
import { modelGroupRecoveryCooldownDiagnostic } from '../../model-groups/sourceCooldown.js';
import { createSessionRuntimeFallback, type FallbackRouteProfile } from '../sessionRuntimeFallback.js';
import { throwContextUsageUnknownError } from '../contextUsageUnknownError.js';
import {
  FAILED_ROUTE_COOLDOWN_MS, getSessionRuntimeControlSnapshot, recordFailedSessionRuntimeFallbackCandidate,
  startSessionRuntimeFallbackTurn, type SessionRuntimeProfile,
} from '../sessionRuntimeControl.js';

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
    effort TEXT NOT NULL DEFAULT '',
    fast_mode INTEGER
  )`);
  return { sqlite, db: drizzle(sqlite) };
}

describe('createSessionRuntimeFallback with plugin engine model groups', () => {
  let sqlite: Database.Database;

  beforeEach(() => {
    const mem = createMemoryDb();
    sqlite = mem.sqlite;
    mocks.db = mem.db;
    mocks.hasExplicitSessionTaskModel.mockResolvedValue(false);
  });

  afterEach(() => {
    sqlite.close();
  });

  it('applies the verified manual banner source despite visitedRoutes and never advances on failure', async () => {
    sqlite.prepare(
      `INSERT INTO sessions (id, source, status, agent_kind, model, provider_id, effort)
       VALUES (?, 'desktop', 'active', 'codex', 'gpt-a', 'acct-a', '')`,
    ).run('s-manual');
    const current: FallbackRouteProfile = {
      agentKind: 'codex', agentDeviceId: null, model: 'gpt-a', providerId: 'acct-a', effort: null, fastMode: false,
    };
    const offered: ModelGroupCandidate = { agentKind: 'cc', providerId: 'anthropic', model: 'opus' };
    const next: ModelGroupCandidate = { agentKind: 'codex', providerId: 'acct-b', model: 'gpt-b' };
    const selection = { type: 'route', id: 'r1' } as const;
    const offerDeps = {
      readBinding: () => ({ selection, pickedKey: modelGroupCandidateKey({
        agentKind: 'codex', providerId: 'acct-a', model: 'gpt-a',
      }), at: 1 }),
      readSession: async () => ({ source: 'desktop' as const, agentKind: 'codex' as const,
        providerId: 'acct-a', model: 'gpt-a', agentDeviceId: null, remoteHostId: null, orcaRole: null }),
      isShared: () => false,
      hasGoal: async () => false,
      config: () => ({ routes: [{ id: 'r1', name: 'route', strategy: 'order' as const,
        candidates: [{ agentKind: 'codex' as const, providerId: 'acct-a', model: 'gpt-a' }, offered, next] }] }),
      candidateFacts: async () => [
        { available: true, modelName: 'A', sourceName: 'A', windows: null },
        { available: true, modelName: 'Opus', sourceName: 'Claude', windows: null },
        { available: true, modelName: 'B', sourceName: 'B', windows: null },
      ],
      now: () => 1,
    };
    const banner = await computeModelGroupSwitchOffer(offerDeps, 's-manual');
    expect(banner).toMatchObject(offered);
    const generation = getSessionRuntimeControlSnapshot('s-manual').generation;
    recordFailedSessionRuntimeFallbackCandidate('s-manual', generation, {
      ...offered, agentKind: 'claude-code', agentDeviceId: null,
    });
    expect(getSessionRuntimeControlSnapshot('s-manual').visitedRoutes).toContain('claude-code\u0000anthropic\u0000opus');
    const readCandidate = vi.fn(async (sessionId: string, _current: FallbackRouteProfile, visited: readonly string[]) => {
      const picked = await computeModelGroupSwitchOffer(offerDeps, sessionId, {
        current: { agentKind: 'codex', providerId: 'acct-a', model: 'gpt-a' },
        visited: new Set(visited), accountUnavailable: true, manual: true, recordUnavailable: vi.fn(),
      });
      return picked ? { candidate: { agentKind: dbToMakerEngineKind(picked.agentKind),
        providerId: picked.providerId, model: picked.model, agentDeviceId: picked.agentDeviceId ?? null,
        effort: null, fastMode: false } } : { candidate: null };
    });
    const performSwitch = vi.fn(async () => ({ switched: false, engineReady: false }));
    const fallback = createSessionRuntimeFallback({
      maker: { getSession: () => undefined, closeSession: vi.fn(async () => {}) },
      readSessionRuntimeProfiles: async () => ({ effective: current, control: getSessionRuntimeControlSnapshot('s-manual') }),
      canApplyAutomaticRuntimeSelection: () => true,
      readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
      readModelGroupFallbackCandidate: readCandidate,
      readSessionAgentDeviceId: async () => null,
      readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      getDesktopProviderService: vi.fn() as never,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      applySessionRuntimeSelection: vi.fn() as never,
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(async () => {}),
      agentSwitchDeps: {} as never,
      performSessionAgentSwitch: performSwitch as never,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });
    const result = await fallback('s-manual', 1, 1, true, () => true, {
      accountUnavailable: true, hasImages: false, manual: true, manualOffer: banner!,
    });
    expect(result.outcome).toBe('exhausted');
    expect(readCandidate).toHaveBeenCalledTimes(1);
    expect(readCandidate.mock.calls[0]?.[2]).toEqual([]);
    expect(performSwitch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      targetAgentKind: 'claude-code', model: 'opus', providerId: 'anthropic',
    }));
  });

  it('hands the first failure classification to the model group recovery', async () => {
    const id = 'cooldown-trigger';
    sqlite.prepare('INSERT INTO sessions (id, source) VALUES (?, ?)').run(id, 'desktop');
    const current: FallbackRouteProfile = {
      agentKind: 'codex', agentDeviceId: null, model: 'gpt-a', providerId: 'acct-a', effort: null, fastMode: false,
    };
    const readGroup = vi.fn(async () => ({ candidate: null }));
    const fallback = createSessionRuntimeFallback({
      maker: { getSession: () => undefined, closeSession: vi.fn() },
      readSessionRuntimeProfiles: async () => ({ effective: current, control: getSessionRuntimeControlSnapshot(id) }),
      canApplyAutomaticRuntimeSelection: () => true,
      readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
      readModelGroupFallbackCandidate: readGroup,
      readSessionAgentDeviceId: async () => null,
      readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      getDesktopProviderService: vi.fn() as never,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      applySessionRuntimeSelection: vi.fn(),
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(),
      agentSwitchDeps: {} as never,
      performSessionAgentSwitch: vi.fn() as never,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });
    await fallback(id, 1, 1, true, () => true, { accountUnavailable: true, hasImages: false }, 'auth');
    expect(readGroup).toHaveBeenCalledWith(id, current, expect.any(Array),
      expect.objectContaining({ cooldownTrigger: 'auth' }), expect.any(Number));
  });

  it.each([true, false])('reaches the third companion source after the second hits its limit (bound=%s)', async bound => {
    const id = `companion-quota-${bound}`;
    sqlite.prepare('INSERT INTO sessions (id, source) VALUES (?, ?)').run(id, 'bot');
    const first: FallbackRouteProfile = {
      agentKind: 'claude-code', providerId: 'claude', agentDeviceId: 'first', model: 'opus', effort: null, fastMode: false,
    };
    const second = { ...first, agentDeviceId: 'second' };
    const third: FallbackRouteProfile = { ...first, agentKind: 'codex', providerId: 'openai', agentDeviceId: null, model: 'gpt' };
    const control = () => getSessionRuntimeControlSnapshot(id);
    const eligible = () => [second, third].find(route => !control().visitedRoutes.includes(modelGroupCandidateKey({
      ...route, providerId: route.providerId ?? '',
    }))) ?? null;
    const switchAgent = vi.fn<typeof switchImplementation>(async (_deps, target) => ({
      switched: true,
      agentKind: target.model === second.model ? second.agentKind : third.agentKind,
      model: String(target.model),
      engineReady: target.model === third.model,
      ...(target.model === second.model ? { bootstrapError: '[REMOTE_AGENT_GROUP_USAGE_LIMIT] exhausted' } : {}),
    }));
    const readGroup = vi.fn(async () => ({ candidate: eligible() }));
    const fallback = createSessionRuntimeFallback({
      maker: { getSession: () => undefined, closeSession: vi.fn() },
      readSessionRuntimeProfiles: async () => ({ effective: first, control: control() }),
      canApplyAutomaticRuntimeSelection: (_id, generation) => control().generation === generation,
      readBotFallbackCandidate: async () => ({ isBot: true, candidate: eligible() }),
      readModelGroupFallbackCandidate: readGroup,
      readSessionAgentDeviceId: async () => null,
      readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      getDesktopProviderService: vi.fn() as never,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      applySessionRuntimeSelection: vi.fn(),
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(),
      agentSwitchDeps: {} as never,
      performSessionAgentSwitch: switchAgent,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });
    expect(await fallback(id, 1, 1, true, () => true, bound ? { accountUnavailable: true, hasImages: false } : undefined))
      .toMatchObject({ outcome: 'switched' });
    expect(switchAgent.mock.calls.map(([, target]) => [target.model, target.agentDeviceId]))
      .toEqual([['opus', 'second'], ['gpt', null]]);
    if (bound) expect(readGroup).toHaveBeenLastCalledWith(id, second, expect.any(Array),
      expect.objectContaining({ providerGroupExhausted: true }), 1);
    expect(control().effectiveOverride).toMatchObject({ model: 'gpt', providerId: 'openai' });
  });

  it('advances past a cooling provider group candidate during bootstrap without marking the whole group exhausted', async () => {
    const id = 'companion-cooling-bootstrap';
    sqlite.prepare('INSERT INTO sessions (id, source) VALUES (?, ?)').run(id, 'bot');
    const first: FallbackRouteProfile = {
      agentKind: 'claude-code', providerId: 'claude', agentDeviceId: 'first', model: 'claude-fable-5-2', effort: null, fastMode: false,
    };
    const second = { ...first, agentDeviceId: 'second' };
    const third: FallbackRouteProfile = { ...first, agentKind: 'codex', providerId: 'openai', agentDeviceId: null, model: 'gpt' };
    const control = () => getSessionRuntimeControlSnapshot(id);
    const eligible = () => [second, third].find(route => !control().visitedRoutes.includes(modelGroupCandidateKey({
      ...route, providerId: route.providerId ?? '',
    }))) ?? null;
    const switchAgent = vi.fn<typeof switchImplementation>(async (_deps, target) => ({
      switched: true,
      agentKind: target.model === second.model ? second.agentKind : third.agentKind,
      model: String(target.model),
      engineReady: target.model === third.model,
      ...(target.model === second.model
        ? { bootstrapError: '[REMOTE_AGENT_GROUP_COOLING] provider group members for this model are cooling down\nmodel=claude-fable-5-2\nresetAtMs=1900000000000' }
        : {}),
    }));
    const readGroup = vi.fn(async () => ({ candidate: eligible() }));
    const fallback = createSessionRuntimeFallback({
      maker: { getSession: () => undefined, closeSession: vi.fn() },
      readSessionRuntimeProfiles: async () => ({ effective: first, control: control() }),
      canApplyAutomaticRuntimeSelection: (_id, generation) => control().generation === generation,
      readBotFallbackCandidate: async () => ({ isBot: true, candidate: eligible() }),
      readModelGroupFallbackCandidate: readGroup,
      readSessionAgentDeviceId: async () => null,
      readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      getDesktopProviderService: vi.fn() as never,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      applySessionRuntimeSelection: vi.fn(),
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(),
      agentSwitchDeps: {} as never,
      performSessionAgentSwitch: switchAgent,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });
    expect(await fallback(id, 1, 1, true, () => true, { accountUnavailable: false, hasImages: false }))
      .toMatchObject({ outcome: 'switched' });
    expect(switchAgent.mock.calls.map(([, target]) => [target.model, target.agentDeviceId]))
      .toEqual([['claude-fable-5-2', 'second'], ['gpt', null]]);
    expect(readGroup).toHaveBeenLastCalledWith(id, second, expect.any(Array),
      expect.objectContaining({ accountUnavailable: false, providerGroupExhausted: undefined }), 1);
    expect(control().effectiveOverride).toMatchObject({ model: 'gpt', providerId: 'openai' });
  });

  it.each([
    ['an authorization failure', 'auth', 'auth'],
    ['an unclassified start', undefined, 'unspecified'],
  ] as const)('attributes each recovery cooldown to the failure that caused it after %s', async (_name, firstReason, firstTrigger) => {
    const sessionId = `cooldown-attribution-${firstTrigger}`;
    sqlite.prepare('INSERT INTO sessions (id) VALUES (?)').run(sessionId);
    const first: ModelGroupCandidate = { agentKind: 'codex', providerId: 'source-a', model: 'gpt', agentDeviceId: 'device-a' };
    const candidates = ['a', 'b', 'c', 'd', 'e'].map(name => ({ ...first, providerId: `source-${name}`, agentDeviceId: `device-${name}` }));
    const selection = { type: 'route', id: 'r1' } as const;
    let pickedKey = modelGroupCandidateKey(first);
    const control = () => getSessionRuntimeControlSnapshot(sessionId);
    const written: Array<[string, string | undefined]> = [];
    const errors: Record<string, string> = {
      'source-b': '[SUBSCRIPTION_ACCOUNT_LIMITED] exhausted',
      'source-c': '401 unauthorized',
      'source-d': '[SUBSCRIPTION_ACCOUNT_LIMITED] exhausted',
    };
    const offerDeps = {
      readBinding: () => ({ selection, pickedKey, at: 1 }),
      readSession: async () => ({ ...first, source: 'desktop' as const, remoteHostId: null, orcaRole: null }),
      isShared: () => false,
      hasGoal: async () => false,
      config: () => ({ routes: [{ id: 'r1', name: 'route', strategy: 'order' as const, candidates }] }),
      candidateFacts: async () => candidates.map(({ providerId }) => ({
        available: true, modelName: 'GPT', sourceName: providerId, windows: null,
      })),
      now: () => 1,
    };
    const fallback = createSessionRuntimeFallback({
      maker: { getSession: () => undefined, closeSession: vi.fn() },
      readSessionRuntimeProfiles: async () => ({
        effective: { ...first, agentKind: 'codex', agentDeviceId: 'device-a', effort: null, fastMode: false }, control: control(),
      }),
      canApplyAutomaticRuntimeSelection: (_id, generation) => control().generation === generation,
      readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
      readModelGroupFallbackCandidate: async (_id, current, visited, recovery) => {
        const picked = await computeModelGroupSwitchOffer(offerDeps, sessionId, {
          ...recovery,
          current: { ...current, agentKind: 'codex', providerId: current.providerId! },
          visited: new Set(visited),
          recordUnavailable: (candidate) => {
            written.push([candidate.providerId, modelGroupRecoveryCooldownDiagnostic(recovery).trigger]);
            recordFailedSessionRuntimeFallbackCandidate(sessionId, control().generation, {
              ...candidate, agentKind: dbToMakerEngineKind(candidate.agentKind), agentDeviceId: candidate.agentDeviceId ?? null,
            });
          },
        });
        if (!picked) return { candidate: null };
        return {
          candidate: {
            ...picked, agentKind: 'codex', agentDeviceId: picked.agentDeviceId ?? null, effort: null, fastMode: false,
          },
          bindCommittedRoute: () => { pickedKey = modelGroupCandidateKey(picked); },
        };
      },
      readSessionAgentDeviceId: async () => null,
      readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      getDesktopProviderService: vi.fn() as never,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      applySessionRuntimeSelection: vi.fn(),
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(),
      agentSwitchDeps: {} as never,
      performSessionAgentSwitch: vi.fn<typeof switchImplementation>(async (_deps, target) => ({
        switched: true,
        agentKind: 'codex',
        model: 'gpt',
        engineReady: !errors[String(target.providerId)],
        ...(errors[String(target.providerId)] ? { bootstrapError: errors[String(target.providerId)] } : {}),
      })),
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });
    const result = await fallback(
      sessionId, 1, 1, true, () => true,
      { accountUnavailable: true, hasImages: false }, firstReason,
    );
    expect(result.outcome).toBe('switched');
    expect(written.map(([providerId, trigger]) => [providerId, trigger ?? 'unspecified'])).toEqual([
      ['source-a', firstTrigger], ['source-b', 'usage-limit'], ['source-c', 'auth'], ['source-d', 'usage-limit'],
    ]);
  });

  it('keeps the original offline device excluded after a different device refuses bootstrap for quota', async () => {
    const sessionId = 'offline-device-then-quota';
    sqlite.prepare('INSERT INTO sessions (id) VALUES (?)').run(sessionId);
    const offline: ModelGroupCandidate = { agentKind: 'codex', providerId: 'offline-primary', model: 'gpt', agentDeviceId: 'offline' };
    const offlineBackup = { ...offline, providerId: 'offline-backup' };
    const quota = { ...offline, providerId: 'quota-provider', agentDeviceId: 'online' };
    const onlineBackup = { ...quota, providerId: 'online-backup' };
    const candidates = [offline, offlineBackup, quota, onlineBackup];
    const selection = { type: 'route', id: 'r1' } as const;
    let pickedKey = modelGroupCandidateKey(offline);
    const control = () => getSessionRuntimeControlSnapshot(sessionId);
    const recorded: string[] = [];
    const offerDeps = {
      readBinding: () => ({ selection, pickedKey, at: 1 }),
      readSession: async () => ({ ...offline, source: 'desktop' as const, remoteHostId: null, orcaRole: null }),
      isShared: () => false,
      hasGoal: async () => false,
      config: () => ({ routes: [{ id: 'r1', name: 'route', strategy: 'order' as const, candidates }] }),
      candidateFacts: async () => candidates.map(({ providerId }) => ({
        available: true, modelName: 'GPT', sourceName: providerId, windows: null,
      })),
      now: () => 1,
    };
    const switchAgent = vi.fn<typeof switchImplementation>(async (_deps, target) => ({
      switched: true,
      agentKind: 'codex',
      model: 'gpt',
      engineReady: target.providerId === onlineBackup.providerId,
      ...(target.providerId === quota.providerId ? { bootstrapError: '[SUBSCRIPTION_ACCOUNT_LIMITED] exhausted' } : {}),
    }));
    const applyRuntimeSelection = vi.fn(async () => ({ deferred: false, superseded: false }));
    const fallback = createSessionRuntimeFallback({
      maker: { getSession: () => undefined, closeSession: vi.fn() },
      readSessionRuntimeProfiles: async () => ({
        effective: { ...offline, agentKind: 'codex', agentDeviceId: 'offline', effort: null, fastMode: false }, control: control(),
      }),
      canApplyAutomaticRuntimeSelection: (_id, generation) => control().generation === generation,
      readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
      readModelGroupFallbackCandidate: async (_id, current, visited, recovery) => {
        const picked = await computeModelGroupSwitchOffer(offerDeps, sessionId, {
          ...recovery,
          current: { ...current, agentKind: 'codex', providerId: current.providerId! },
          visited: new Set(visited),
          recordUnavailable: (candidate) => {
            recorded.push(candidate.providerId);
            recordFailedSessionRuntimeFallbackCandidate(sessionId, control().generation, {
              ...candidate, agentKind: dbToMakerEngineKind(candidate.agentKind), agentDeviceId: candidate.agentDeviceId ?? null,
            });
          },
        });
        if (!picked) return { candidate: null };
        return {
          candidate: {
            ...picked, agentKind: 'codex', agentDeviceId: picked.agentDeviceId ?? null, effort: null, fastMode: false,
          },
          bindCommittedRoute: () => { pickedKey = modelGroupCandidateKey(picked); },
        };
      },
      readSessionAgentDeviceId: async () => null,
      readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      getDesktopProviderService: vi.fn() as never,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      applySessionRuntimeSelection: applyRuntimeSelection,
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(),
      agentSwitchDeps: {} as never,
      performSessionAgentSwitch: switchAgent,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });
    const result = await fallback(sessionId, 1, 1, true, () => true, {
      accountUnavailable: true, hasImages: false, locationUnavailable: true,
    });
    expect(result.outcome).toBe('switched');
    expect(switchAgent.mock.calls.map(([, target]) => target.providerId)).toEqual([quota.providerId]);
    expect(applyRuntimeSelection).toHaveBeenCalledExactlyOnceWith(
      sessionId, onlineBackup.model, onlineBackup.providerId, expect.anything(), expect.anything(),
    );
    expect(recorded).toContain(offlineBackup.providerId);
    expect(recorded).not.toContain(onlineBackup.providerId);
  });

  it('switches a built-in model-group session onto a plugin engine candidate and updates group binding', async () => {
    const committed: FallbackRouteProfile[] = [];
    const performSessionAgentSwitch = vi.fn(async () => ({ switched: true, engineReady: true }));
    const fallback = createSessionRuntimeFallback({
      maker: { getSession: () => undefined, closeSession: vi.fn(async () => {}) },
      readSessionRuntimeProfiles: async () => ({
        effective: {
          agentKind: 'codex',
          agentDeviceId: null,
          model: 'gpt-5.4',
          providerId: 'openai',
          effort: 'high',
          fastMode: false,
        },
        control: { pending: null, generation: 1, visitedRoutes: [], fallbackHop: 0 },
      }),
      canApplyAutomaticRuntimeSelection: () => true,
      readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
      readModelGroupFallbackCandidate: async () => ({
        candidate: {
          agentKind: 'acp',
          agentDeviceId: null,
          model: 'deepseek-v4',
          providerId: 'acp-plugin:dsh:dsh',
          effort: null,
          fastMode: false,
        },
        labels: { from: 'GPT-5.4', to: 'DeepSeek V4 · DSH' },
        bindCommittedRoute: (profile) => { committed.push(profile); },
      }),
      readSessionAgentDeviceId: async () => null,
      readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      getDesktopProviderService: vi.fn() as never,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      applySessionRuntimeSelection: vi.fn() as never,
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(async () => {}),
      agentSwitchDeps: {} as never,
      performSessionAgentSwitch: performSessionAgentSwitch as never,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });

    const result = await fallback('s-builtin-to-acp', 1, 1, true, () => true, {
      accountUnavailable: true,
      retrySameSource: false,
      hasImages: false,
    });
    expect(result).toMatchObject({
      outcome: 'switched',
      sourceSwitch: { from: 'GPT-5.4', to: 'DeepSeek V4 · DSH' },
    });
    expect(performSessionAgentSwitch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionId: 's-builtin-to-acp',
        targetAgentKind: 'acp',
        providerId: 'acp-plugin:dsh:dsh',
        model: 'deepseek-v4',
        applyNow: true,
      }),
    );
    expect(committed).toEqual([
      expect.objectContaining({ agentKind: 'acp', providerId: 'acp-plugin:dsh:dsh', model: 'deepseek-v4' }),
    ]);
  });

  it('recovers an active desktop plugin-engine session across plugin engines and within the same plugin engine', async () => {
    sqlite.prepare(
      `INSERT INTO sessions (id, source, status, agent_kind, model, provider_id, effort)
       VALUES (?, 'desktop', 'active', 'acp', 'deepseek-v4', 'acp-plugin:dsh:dsh', '')`,
    ).run('s-acp-cross');
    sqlite.prepare(
      `INSERT INTO sessions (id, source, status, agent_kind, model, provider_id, effort)
       VALUES (?, 'desktop', 'active', 'acp', 'deepseek-v4', 'acp-plugin:dsh:dsh', '')`,
    ).run('s-acp-same');

    const committedCross: FallbackRouteProfile[] = [];
    const performSessionAgentSwitch = vi.fn(async () => ({ switched: true, engineReady: true }));
    const crossFallback = createSessionRuntimeFallback({
      maker: { getSession: () => undefined, closeSession: vi.fn(async () => {}) },
      readSessionRuntimeProfiles: async () => null,
      canApplyAutomaticRuntimeSelection: () => true,
      readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
      readModelGroupFallbackCandidate: async (_id, current) => {
        expect(current).toMatchObject({ agentKind: 'acp', providerId: 'acp-plugin:dsh:dsh', model: 'deepseek-v4' });
        return {
          candidate: {
            agentKind: 'acp',
            agentDeviceId: null,
            model: 'gemini-3-pro',
            providerId: 'acp-plugin:agy:agy',
            effort: null,
            fastMode: false,
          },
          labels: { from: 'DeepSeek V4', to: 'Gemini 3 Pro · AGY' },
          bindCommittedRoute: (profile) => { committedCross.push(profile); },
        };
      },
      readSessionAgentDeviceId: async () => null,
      readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      getDesktopProviderService: vi.fn() as never,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      applySessionRuntimeSelection: vi.fn() as never,
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(async () => {}),
      agentSwitchDeps: {} as never,
      performSessionAgentSwitch: performSessionAgentSwitch as never,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });

    const crossRes = await crossFallback('s-acp-cross', 1, 1, true, () => true, {
      accountUnavailable: true,
      retrySameSource: false,
      hasImages: false,
    });
    expect(crossRes).toMatchObject({ outcome: 'switched' });
    expect(performSessionAgentSwitch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionId: 's-acp-cross',
        targetAgentKind: 'acp',
        providerId: 'acp-plugin:agy:agy',
        model: 'gemini-3-pro',
        applyNow: true,
      }),
    );
    expect(committedCross).toEqual([
      expect.objectContaining({ agentKind: 'acp', providerId: 'acp-plugin:agy:agy', model: 'gemini-3-pro' }),
    ]);

    const committedSame: FallbackRouteProfile[] = [];
    const applySessionRuntimeSelection = vi.fn(async () => ({
      deferred: false,
      superseded: false,
      persistedRoute: true as const,
      effectiveModelId: 'deepseek-r1',
      effectiveProviderId: 'acp-plugin:dsh:dsh',
    }));
    const sameFallback = createSessionRuntimeFallback({
      maker: { getSession: () => undefined, closeSession: vi.fn(async () => {}) },
      readSessionRuntimeProfiles: async () => null,
      canApplyAutomaticRuntimeSelection: () => true,
      readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
      readModelGroupFallbackCandidate: async () => ({
        candidate: {
          agentKind: 'acp',
          agentDeviceId: null,
          model: 'deepseek-r1',
          providerId: 'acp-plugin:dsh:dsh',
          effort: null,
          fastMode: false,
        },
        labels: { from: 'DeepSeek V4', to: 'DeepSeek R1 · DSH' },
        bindCommittedRoute: (profile) => { committedSame.push(profile); },
      }),
      readSessionAgentDeviceId: async () => null,
      readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      getDesktopProviderService: vi.fn() as never,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      applySessionRuntimeSelection: applySessionRuntimeSelection as never,
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(async () => {}),
      agentSwitchDeps: {} as never,
      performSessionAgentSwitch: vi.fn() as never,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });

    const sameRes = await sameFallback('s-acp-same', 1, 1, true, () => true, {
      accountUnavailable: false,
      retrySameSource: false,
      hasImages: false,
    });
    expect(sameRes).toMatchObject({ outcome: 'switched' });
    expect(applySessionRuntimeSelection).toHaveBeenCalledWith(
      's-acp-same',
      'deepseek-r1',
      'acp-plugin:dsh:dsh',
      { effort: null, fastMode: false },
      expect.objectContaining({ source: 'fallback', sessionLockHeld: true }),
    );
    expect(committedSame).toEqual([
      expect.objectContaining({ agentKind: 'acp', providerId: 'acp-plugin:dsh:dsh', model: 'deepseek-r1' }),
    ]);
  });

  it.each([
    { alternateFirst: false, limited: false },
    { alternateFirst: true, limited: false },
    { alternateFirst: true, limited: true },
    { alternateFirst: true, limited: false, switchFails: 'unchanged' },
    { alternateFirst: true, limited: false, switchFails: 'quota' },
  ])('recovers ordered ACP quota failures %j', async ({ alternateFirst, limited, switchFails }) => {
    const sessionId = `s-ordered-${alternateFirst}-${limited}-${switchFails}`;
    const first = { agentKind: 'acp' as const, providerId: 'acp-plugin:a:a', model: 'one' };
    const alternate = { ...first, providerId: 'acp-plugin:b:b', model: 'two' };
    const unavailable = { agentKind: 'pi' as const, providerId: 'pi', model: 'three' };
    const last = { ...first, model: 'four' };
    const candidates = [first, alternate, unavailable, last];
    const profile = (candidate: ModelGroupCandidate): FallbackRouteProfile => ({
      ...candidate, agentKind: dbToMakerEngineKind(candidate.agentKind), agentDeviceId: null, effort: 'high', fastMode: false,
    });
    let pickedKey = modelGroupCandidateKey(first);
    let current = profile(first);
    let lastAvailable = !alternateFirst;
    const selected: string[] = [];
    const failed: string[] = [];
    sqlite.prepare("INSERT INTO sessions (id, agent_kind, model, provider_id, effort) VALUES (?, 'acp', ?, ?, 'high')")
      .run(sessionId, first.model, first.providerId);
    const offerDeps = {
      readBinding: () => ({ selection: { type: 'route' as const, id: 'r1' }, pickedKey, at: 1 }),
      readSession: async () => ({ ...current, effort: 'high' }),
      isShared: () => false,
      hasGoal: async () => false,
      config: () => ({ routes: [{ id: 'r1', name: 'route', strategy: 'order' as const, candidates }] }),
      candidateFacts: async () => candidates.map(candidate => ({
        available: candidate !== unavailable && (candidate !== last || lastAvailable),
        modelName: candidate.model, sourceName: candidate.providerId, effort: 'high',
        windows: limited && candidate === last ? [{ usedPercent: 100, resetAtMs: 1000, windowMs: 1000 }] : null,
      })),
      now: () => 1,
    };
    const completeSwitch = (model: string) => {
      const candidate = candidates.find(item => item.model === model)!;
      current = profile(candidate);
      pickedKey = modelGroupCandidateKey(candidate);
      sqlite.prepare("UPDATE sessions SET model = ?, provider_id = ? WHERE id = ?")
        .run(model, candidate.providerId, sessionId);
      selected.push(model);
    };
    const fallback = createSessionRuntimeFallback({
      maker: { getSession: () => undefined, closeSession: vi.fn(async () => {}) },
      readSessionRuntimeProfiles: async () => null,
      canApplyAutomaticRuntimeSelection: () => true,
      readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
      readModelGroupFallbackCandidate: async (id, _current, visited, recovery, generation) => {
        const offer = await computeModelGroupSwitchOffer(offerDeps, id, {
          ...recovery,
          current: { agentKind: 'acp', providerId: current.providerId!, model: current.model!, effort: current.effort },
          visited: new Set(visited),
          recordUnavailable: candidate => {
            failed.push(candidate.model);
            recordFailedSessionRuntimeFallbackCandidate(id, generation, profile(candidate));
          },
        });
        return { candidate: offer ? profile(offer) : null };
      },
      readSessionAgentDeviceId: async () => null,
      readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      getDesktopProviderService: vi.fn() as never,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      applySessionRuntimeSelection: (async (_id: string, model: string) => {
        completeSwitch(model);
        return { deferred: false, superseded: false, persistedRoute: true,
          effectiveModelId: model, effectiveProviderId: current.providerId };
      }) as never,
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(async () => {}),
      agentSwitchDeps: {} as never,
      performSessionAgentSwitch: (async (_deps: unknown, { model }: { model: string }) => {
        if (model === last.model) {
          if (switchFails === 'quota') throw new Error('[SUBSCRIPTION_ACCOUNT_LIMITED] quota exhausted');
          if (switchFails === 'unchanged') return { switched: false, engineReady: false };
        }
        completeSwitch(model);
        return { switched: true, engineReady: true };
      }) as never,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });
    const decide = (reason: string, message: string, sameSourceAttempt: number) => decideChannelFallbackRecovery({
      errorData: { reason, message }, providerId: current.providerId, sameSourceAttempt,
      hasOutput: false, hadInTurnOverloadRetry: false, canSwitchAccount: false, modelGroupAutoSwitch: true,
    });
    const recover = async (decision: ReturnType<typeof decide>, retried = false) => {
      expect(decision.action).toBe('switch-model-group');
      if (decision.action !== 'switch-model-group') throw new Error('Missing recovery decision');
      expect(await fallback(sessionId, 1, 1, true, () => true, {
        accountUnavailable: decision.accountUnavailable, hasImages: false,
        failureReason: recoveryCandidateFailure(decision.cause, retried),
      })).toMatchObject({ outcome: 'switched' });
    };

    await recover(decide('acp-usage-limit', 'ACP session/prompt failed (-32003): Quota exceeded: 429 个人额度已耗尽', 0));
    expect(failed).toEqual(['one']);
    expect(getSessionRuntimeControlSnapshot(sessionId).visitedRoutes).not.toContain(modelGroupCandidateKey(last));
    if (alternateFirst) {
      expect(selected).toEqual(['two']);
      lastAvailable = true;
      const transient = (attempt: number) => decide('acp-request-failed', 'Temporary upstream failure', attempt);
      expect(transient(0)).toMatchObject({ action: 'retry-same-source', attempt: 1, maxAttempts: 2 });
      expect(transient(1)).toMatchObject({ action: 'retry-same-source', attempt: 2, maxAttempts: 2 });
      if (limited || switchFails) {
        expect(transient(2)).toMatchObject({ action: 'switch-model-group', accountUnavailable: false });
        const result = await fallback(sessionId, 4, 4, true, () => true, {
          accountUnavailable: false, hasImages: false, failureReason: 'retryLimit',
        });
        expect(result).toEqual({ session: null, outcome: switchFails === 'quota' ? 'failed' : 'exhausted', modelGroupRecoveryStop: {
          stop: 'candidates-exhausted',
          candidates: [
            { modelName: 'one', reason: 'limited' },
            { modelName: 'two', reason: 'retryLimit' },
            { modelName: 'three', reason: 'unavailable' },
            { modelName: 'four', reason: switchFails === 'unchanged' ? 'failed' : 'limited' },
          ],
        } });
        expect(selected).toEqual(['two']);
        expect(failed).toEqual(switchFails ? ['one', 'two', 'two'] : ['one', 'two']);
        startSessionRuntimeFallbackTurn(sessionId);
        expect(await fallback(sessionId, 1, 5, true, () => true, {
          accountUnavailable: false, hasImages: false, failureReason: 'limited',
        })).toMatchObject({ outcome: 'switched' });
        expect(selected).toEqual(['two', 'one']);
        return;
      }
      await recover(transient(2), true);
    }
    expect(selected).toEqual(alternateFirst ? ['two', 'four'] : ['four']);
    expect(failed).toEqual(alternateFirst ? ['one', 'two'] : ['one']);
  });

  it('moves between local accounts of one provider through a real switch and commits the account that took over', async () => {
    sqlite.prepare(
      `INSERT INTO sessions (id, source, status, agent_kind, model, provider_id, effort)
       VALUES (?, 'desktop', 'active', 'codex', 'gpt-5.4', 'openai', '')`,
    ).run('s-accounts');
    const generation = getSessionRuntimeControlSnapshot('s-accounts').generation;
    const profile: FallbackRouteProfile = {
      agentKind: 'codex', agentDeviceId: null, model: 'gpt-5.4', providerId: 'openai', effort: null, fastMode: false,
    };
    const selection = { type: 'route', id: 'openai-route' } as const;
    const source = { agentKind: 'codex', providerId: 'openai', model: profile.model } as const;
    const candidates: ModelGroupCandidate[] = ['first', 'second', 'third'].map(accountId => ({ ...source, accountId }));
    const attempts: string[] = [];
    let routedAccount = 'first';
    let boundAccount = 'first';
    const bootstrap = vi.fn(() => [routedAccount, boundAccount]);
    const performSessionAgentSwitch = vi.fn<typeof switchImplementation>(async (_deps, params) => {
      await params.localSubscriptionAccount?.commit();
      bootstrap();
      return { switched: true, engineReady: true } as Awaited<ReturnType<typeof switchImplementation>>;
    }).mockRejectedValueOnce(new Error('second account rejected before commit'));
    const applySessionRuntimeSelection = vi.fn();
    const fallback = createSessionRuntimeFallback({
      maker: { getSession: () => undefined, closeSession: vi.fn(async () => {}) },
      readSessionRuntimeProfiles: async () => ({
        effective: profile,
        control: getSessionRuntimeControlSnapshot('s-accounts'),
      }),
      canApplyAutomaticRuntimeSelection: () => true,
      readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
      readModelGroupFallbackCandidate: async (sessionId, _current, visited, recovery) => {
        const offer = await computeModelGroupSwitchOffer({
          readBinding: () => ({ selection, pickedKey: modelGroupCandidateKey(candidates[0]!), at: 1 }),
          readSession: async () => source,
          isShared: () => false,
          hasGoal: async () => false,
          config: () => ({ routes: [{ ...selection, name: 'OpenAI', strategy: 'order', candidates }] }),
          candidateFacts: async () => candidates.map(c => ({
            available: true, modelName: 'GPT-5.4', sourceName: c.accountId!, windows: null,
          })),
          now: () => 1,
        }, sessionId, {
          ...recovery,
          current: source,
          visited: new Set(visited),
          recordUnavailable: c => recordFailedSessionRuntimeFallbackCandidate(
            sessionId, generation, { ...c, agentKind: dbToMakerEngineKind(c.agentKind) },
          ),
        });
        const accountId = offer?.accountId;
        if (!accountId) return { candidate: null };
        attempts.push(accountId);
        return {
          candidate: { ...profile, accountId },
          labels: { from: 'GPT-5.4 · OpenAI', to: `GPT-5.4 · ${accountId}` },
          bindCommittedRoute: selected => { routedAccount = selected.accountId!; },
          localAccount: { changes: true, commit: async () => { boundAccount = accountId; } },
        };
      },
      readSessionAgentDeviceId: async () => null,
      readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      getDesktopProviderService: vi.fn() as never,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      applySessionRuntimeSelection: applySessionRuntimeSelection as never,
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(async () => {}),
      agentSwitchDeps: {} as never,
      performSessionAgentSwitch: performSessionAgentSwitch as never,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });

    const result = await fallback('s-accounts', 1, 1, true, () => true, {
      accountUnavailable: true,
      retrySameSource: false,
      hasImages: false,
    });

    expect(result).toMatchObject({ outcome: 'switched', sourceSwitch: { to: 'GPT-5.4 · third' } });
    expect(applySessionRuntimeSelection).not.toHaveBeenCalled();
    expect(attempts).toEqual(['second', 'third']);
    expect(bootstrap.mock.results).toEqual([{ type: 'return', value: ['third', 'third'] }]);
    const control = getSessionRuntimeControlSnapshot('s-accounts');
    expect(control.visitedRoutes).toEqual(expect.arrayContaining(candidates.map(modelGroupCandidateKey)));
    expect(control.effectiveOverride).not.toHaveProperty('accountId');
  });

  it.each([
    { name: 'skips a source that failed this task recently', cOff: false, visionSources: [], expected: 'src-c' },
    { name: 'returns to it when nothing else can serve', cOff: true, visionSources: [], expected: 'src-a' },
    { name: 'uses a cooling source when only it accepts images', cOff: false, visionSources: ['A'], expected: 'src-a' },
    { name: 'skips a cooling source when another source accepts images', cOff: false, visionSources: ['A', 'C'], expected: 'src-c' },
  ])('model-group takeover $name', async ({ name, cOff, visionSources, expected }) => {
    const id = `s-cooling-${name}`;
    sqlite.prepare(
      `INSERT INTO sessions (id, source, status, agent_kind, model, provider_id, effort)
       VALUES (?, 'bot', 'active', 'pi', 'kimi-k2', 'src-b', '')`,
    ).run(id);
    const pi = (providerId: string): SessionRuntimeProfile => ({
      agentKind: 'pi', agentDeviceId: null, model: 'kimi-k2', providerId, effort: null, fastMode: false,
    });
    const generation = getSessionRuntimeControlSnapshot(id).generation;
    recordFailedSessionRuntimeFallbackCandidate(id, generation, pi('src-a'));
    startSessionRuntimeFallbackTurn(id);
    expect(getSessionRuntimeControlSnapshot(id)).toMatchObject({ visitedRoutes: [], coolingRoutes: ['pi\u0000src-a\u0000kimi-k2'] });
    const selection = { type: 'route', id: 'kimi' } as const;
    const offerDeps = {
      readBinding: () => ({ selection, pickedKey: modelGroupCandidateKey({ agentKind: 'pi', providerId: 'src-b', model: 'kimi-k2' }), at: 1 }),
      readSession: async () => ({ source: 'bot' as const, agentKind: 'pi' as const,
        providerId: 'src-b', model: 'kimi-k2', agentDeviceId: null, remoteHostId: null, orcaRole: null }),
      isShared: () => false,
      hasGoal: async () => false,
      config: () => ({ routes: [{ id: 'kimi', name: 'Kimi', strategy: 'order' as const, candidates: [
        { agentKind: 'pi' as const, providerId: 'src-a', model: 'kimi-k2' },
        { agentKind: 'pi' as const, providerId: 'src-b', model: 'kimi-k2' },
        { agentKind: 'pi' as const, providerId: 'src-c', model: 'kimi-k2', ...(cOff ? { off: true } : {}) },
      ] }] }),
      candidateFacts: async () => ['A', 'B', 'C'].map((sourceName) => ({
        available: true,
        acceptsImage: visionSources.includes(sourceName),
        modelName: 'kimi-k2',
        sourceName,
        windows: null,
      })),
      now: () => 1,
    };
    const apply = vi.fn(async () => ({ deferred: false, superseded: false }));
    const fallback = createSessionRuntimeFallback({
      maker: { getSession: () => undefined, closeSession: vi.fn(async () => {}) },
      readSessionRuntimeProfiles: async () => ({ effective: pi('src-b'), control: getSessionRuntimeControlSnapshot(id) }),
      canApplyAutomaticRuntimeSelection: () => true,
      readBotFallbackCandidate: async () => ({ isBot: true, candidate: null }),
      readModelGroupFallbackCandidate: async (sessionId, _current, visited, recovery) => {
        const picked = await computeModelGroupSwitchOffer(offerDeps, sessionId, {
          current: { agentKind: 'pi', providerId: 'src-b', model: 'kimi-k2' },
          visited: new Set(visited),
          ...recovery,
          recordUnavailable: vi.fn(),
        });
        return { candidate: picked ? pi(picked.providerId) : null };
      },
      readSessionAgentDeviceId: async () => null,
      readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      getDesktopProviderService: vi.fn() as never,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      applySessionRuntimeSelection: apply as never,
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(async () => {}),
      agentSwitchDeps: {} as never,
      performSessionAgentSwitch: vi.fn() as never,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });
    const result = await fallback(id, 1, 1, true, () => true, {
      accountUnavailable: true,
      hasImages: visionSources.length > 0,
    });
    expect(result.outcome).toBe('switched');
    expect(apply).toHaveBeenCalledExactlyOnceWith(id, 'kimi-k2', expected, expect.anything(), expect.anything());
  });

  it('forgets a failed source once its cooldown has passed', () => {
    vi.useFakeTimers();
    try {
      const id = 's-cooling-expiry';
      recordFailedSessionRuntimeFallbackCandidate(id, getSessionRuntimeControlSnapshot(id).generation, {
        agentKind: 'pi', agentDeviceId: null, model: 'kimi-k2', providerId: 'src-a',
      });
      vi.advanceTimersByTime(FAILED_ROUTE_COOLDOWN_MS - 1);
      expect(getSessionRuntimeControlSnapshot(id).coolingRoutes).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(getSessionRuntimeControlSnapshot(id).coolingRoutes).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('forwards retryClientId from groupRecovery to cross-engine performSessionAgentSwitch', async () => {
    const id = 's-retry-client-id';
    sqlite.prepare(
      `INSERT INTO sessions (id, source, status, agent_kind, model, provider_id, effort)
       VALUES (?, 'telegram', 'active', 'codex', 'gpt-6.2-astra', 'openai-byok', '')`,
    ).run(id);
    const performSwitch = vi.fn(async () => ({ switched: true, engineReady: true }));
    const fallback = createSessionRuntimeFallback({
      maker: { getSession: () => undefined, closeSession: vi.fn(async () => {}) },
      readSessionRuntimeProfiles: async () => ({
        effective: {
          agentKind: 'codex',
          agentDeviceId: null,
          model: 'gpt-6.2-astra',
          providerId: 'openai-byok',
          effort: null,
          fastMode: false,
        },
        control: getSessionRuntimeControlSnapshot(id),
      }),
      canApplyAutomaticRuntimeSelection: () => true,
      readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
      readModelGroupFallbackCandidate: async () => ({
        candidate: {
          agentKind: 'acp',
          agentDeviceId: null,
          model: 'claude-opus-5-5',
          providerId: 'plugin-engine:claude-acp',
          effort: null,
          fastMode: false,
        },
        labels: { from: 'gpt-6.2-astra · OpenAI-Codex', to: 'claude-opus-5-5 · Claude' },
      }),
      readSessionAgentDeviceId: async () => null,
      readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      getDesktopProviderService: vi.fn() as never,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      applySessionRuntimeSelection: vi.fn() as never,
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(async () => {}),
      agentSwitchDeps: {} as never,
      performSessionAgentSwitch: performSwitch as never,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });

    const result = await fallback(
      id,
      1,
      1,
      true,
      () => true,
      {
        retrySameSource: false,
        accountUnavailable: false,
        hasImages: false,
        retryClientId: 'user-msg-anchor-1',
      },
      'overload',
    );

    expect(result).toMatchObject({
      outcome: 'switched',
      sourceSwitch: { from: 'gpt-6.2-astra · OpenAI-Codex', to: 'claude-opus-5-5 · Claude' },
    });
    expect(performSwitch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionId: id,
        targetAgentKind: 'acp',
        model: 'claude-opus-5-5',
        providerId: 'plugin-engine:claude-acp',
        preserveModelGroupBinding: true,
        retryClientId: 'user-msg-anchor-1',
        routeChangeAttribution: { by: 'model-group', reason: 'overload' },
      }),
    );
  });

  it.each(['no-offer', 'bootstrap', 'deferred'] as const)('preserves group exhaustion when fallback stops at %s', async mode => {
    const id = `group-exhausted-${mode}`;
    const current: FallbackRouteProfile = {
      agentKind: 'pi', model: 'one', providerId: 'src-a', effort: null, fastMode: false,
    };
    const stop = { stop: 'candidates-exhausted', candidates: [{ modelName: 'one', reason: 'limited' }] } as const;
    const fallback = createSessionRuntimeFallback({
      maker: { getSession: () => undefined, closeSession: vi.fn() },
      readSessionRuntimeProfiles: async () => ({ effective: current, control: getSessionRuntimeControlSnapshot(id) }),
      canApplyAutomaticRuntimeSelection: () => true,
      readBotFallbackCandidate: async () => mode === 'no-offer' ? { isBot: false, candidate: null } : {
        isBot: true, candidate: { ...current, agentKind: mode === 'bootstrap' ? 'codex' : 'pi', model: 'backup' },
      },
      readModelGroupFallbackCandidate: async (_id, _current, _visited, recovery) => {
        recovery.diagnostics?.recordStop(stop);
        return mode === 'no-offer' ? null : { candidate: null };
      },
      readSessionAgentDeviceId: async () => null,
      readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      getDesktopProviderService: vi.fn() as never,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      applySessionRuntimeSelection: async () => ({ deferred: true, superseded: false }),
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(),
      agentSwitchDeps: {} as never,
      performSessionAgentSwitch: async () => ({
        switched: true, agentKind: 'codex', model: 'backup', engineReady: false, bootstrapError: 'Cannot start',
      }),
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });
    expect(await fallback(id, 1, 1, true, () => true, {
      accountUnavailable: true, hasImages: false, failureReason: 'limited',
    })).toEqual({ session: null, outcome: mode === 'no-offer' ? 'exhausted' : 'failed', modelGroupRecoveryStop: stop });
  });

  it.each(['empty-group-initially', 'exhausted-after-group-candidate-fails'] as const)(
    'falls back to companion static backup chain when Smart Routing is %s',
    async (mode) => {
      const id = `bot-group-exhaust-${mode}`;
      sqlite.prepare(
        `INSERT INTO sessions (id, source, status, agent_kind, model, provider_id, effort)
         VALUES (?, 'bot', 'active', 'pi', 'group-a', 'src-a', '')`,
      ).run(id);
      const current: FallbackRouteProfile = {
        agentKind: 'pi', agentDeviceId: null, model: 'group-a', providerId: 'src-a', effort: null, fastMode: false,
      };
      const groupCandidate: FallbackRouteProfile = {
        agentKind: 'pi', agentDeviceId: null, model: 'group-b', providerId: 'src-b', effort: null, fastMode: false,
      };
      const botBackup: FallbackRouteProfile = {
        agentKind: 'pi', agentDeviceId: null, model: 'bot-backup', providerId: 'src-c', effort: null, fastMode: false,
      };
      let groupCalls = 0;
      const readGroup = vi.fn(async () => {
        groupCalls += 1;
        if (mode === 'exhausted-after-group-candidate-fails' && groupCalls === 1) {
          return { candidate: groupCandidate, labels: { from: 'A', to: 'B' } };
        }
        return { candidate: null };
      });
      const readBot = vi.fn(async () => ({ isBot: true, candidate: botBackup }));
      const apply = vi.fn(async (_sid: string, model: string, ..._rest: unknown[]) => {
        if (model === 'group-b') throw new Error('group source B failed to apply');
        return { deferred: false, superseded: false };
      });
      const fallback = createSessionRuntimeFallback({
        maker: { getSession: () => undefined, closeSession: vi.fn(async () => {}) },
        readSessionRuntimeProfiles: async () => ({ effective: current, control: getSessionRuntimeControlSnapshot(id) }),
        canApplyAutomaticRuntimeSelection: () => true,
        readBotFallbackCandidate: readBot,
        readModelGroupFallbackCandidate: readGroup,
        readSessionAgentDeviceId: async () => null,
        readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
        getDesktopProviderService: vi.fn() as never,
        pendingSessionRuntimeFallbackRebuilds: new Map(),
        applySessionRuntimeSelection: apply as never,
        getPendingCredentialSwitchTarget: () => null,
        clearPendingCredentialSwitchForSession: vi.fn(),
        broadcastSessionRuntimeProjection: vi.fn(async () => {}),
        agentSwitchDeps: {} as never,
        performSessionAgentSwitch: vi.fn() as never,
        runtimeSelectionRequiresModelWindowConfirmation: () => false,
        log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      });

      const result = await fallback(id, 1, 1, true, () => true, {
        accountUnavailable: true,
        hasImages: false,
      });
      expect(result).toEqual({ session: null, outcome: 'switched', sourceSwitch: { from: 'group-a', to: 'bot-backup' } });
      expect(apply).toHaveBeenLastCalledWith(
        id,
        'bot-backup',
        'src-c',
        expect.anything(),
        expect.objectContaining({
          routeChangeAttribution: expect.objectContaining({ by: 'fallback' }),
        }),
      );
      expect(apply.mock.calls.at(-1)?.[4]).not.toHaveProperty('persistRoute', true);
    },
  );

  it('forwards standalone retryClientId during cross-engine companion static fallback when groupRecovery is undefined', async () => {
    const id = 'bot-static-cross-engine-retry-id';
    const current: FallbackRouteProfile = {
      agentKind: 'pi', agentDeviceId: null, model: 'claude-sonnet', providerId: 'anthropic', effort: null, fastMode: false,
    };
    const backup: FallbackRouteProfile = {
      agentKind: 'codex', agentDeviceId: null, model: 'gpt-5.4', providerId: 'openai-backup', effort: null, fastMode: false,
    };
    const performSwitch = vi.fn(async () => ({ switched: true, engineReady: true })) as unknown as typeof switchImplementation;
    const fallback = createSessionRuntimeFallback({
      maker: { getSession: () => undefined, closeSession: vi.fn(async () => {}) },
      readSessionRuntimeProfiles: async () => ({ effective: current, control: getSessionRuntimeControlSnapshot(id) }),
      canApplyAutomaticRuntimeSelection: () => true,
      readBotFallbackCandidate: async () => ({ isBot: true, candidate: backup }),
      readSessionAgentDeviceId: async () => null,
      readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      getDesktopProviderService: vi.fn() as never,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      applySessionRuntimeSelection: vi.fn() as never,
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(async () => {}),
      agentSwitchDeps: {} as never,
      performSessionAgentSwitch: performSwitch as never,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });

    const result = await fallback(id, 1, 1, true, () => true, undefined, 'auth', 'bot-replay-1');
    expect(result).toEqual({ session: null, outcome: 'switched', sourceSwitch: { from: 'claude-sonnet', to: 'gpt-5.4' } });
    expect(performSwitch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionId: id,
        targetAgentKind: 'codex',
        retryClientId: 'bot-replay-1',
        routeChangeAttribution: { by: 'fallback', reason: 'auth' },
      }),
    );
  });

  it('releases a foreign provider-group binding after in-place fallback detachment on the same remote computer', async () => {
    const id = 'remote-inplace-detach-provider-group';
    const current: FallbackRouteProfile = {
      agentKind: 'claude-code', agentDeviceId: 'studio', model: 'claude-opus-5-5', providerId: 'anthropic', effort: null, fastMode: false,
    };
    const bindCommittedRoute = vi.fn();
    const releaseProviderGroup = vi.fn(async () => {});
    const apply = vi.fn(async () => ({
      deferred: false,
      superseded: false,
      persistedRoute: true as const,
      effectiveModelId: 'claude-opus-5-5',
      effectiveProviderId: 'anthropic',
    }));
    const fallback = createSessionRuntimeFallback({
      maker: { getSession: () => undefined, closeSession: vi.fn(async () => {}) },
      readSessionRuntimeProfiles: async () => ({ effective: current, control: getSessionRuntimeControlSnapshot(id) }),
      canApplyAutomaticRuntimeSelection: () => true,
      readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
      readModelGroupFallbackCandidate: async () => ({
        candidate: current,
        labels: { from: 'Mac mini', to: 'Mac Studio' },
        bindCommittedRoute,
      }),
      readSessionAgentDeviceId: async () => 'studio',
      readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      getDesktopProviderService: vi.fn() as never,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      applySessionRuntimeSelection: apply as never,
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(async () => {}),
      agentSwitchDeps: {} as never,
      performSessionAgentSwitch: vi.fn() as never,
      releaseProviderGroup,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });

    const result = await fallback(id, 1, 1, true, () => true, {
      retrySameSource: false,
      accountUnavailable: true,
      providerGroupMemberBlocked: true,
      hasImages: false,
    }, 'fallback');

    expect(result).toEqual({ session: null, outcome: 'switched', sourceSwitch: { from: 'Mac mini', to: 'Mac Studio' } });
    expect(bindCommittedRoute).toHaveBeenCalledWith(expect.objectContaining({
      agentDeviceId: 'studio',
      providerId: 'anthropic',
      model: 'claude-opus-5-5',
    }));
    expect(releaseProviderGroup).toHaveBeenCalledExactlyOnceWith(id, {
      agentDeviceId: 'studio',
      providerId: 'anthropic',
    });
  });

  it('rebuilds cleanly via performSessionAgentSwitch on same-engine safety-refusal switches', async () => {
    const id = 'same-engine-safety-rebuild';
    const current: FallbackRouteProfile = {
      agentKind: 'pi', agentDeviceId: null, model: 'openai/gpt-5.4', providerId: 'xd', effort: null, fastMode: false,
    };
    const next: FallbackRouteProfile = {
      agentKind: 'pi', agentDeviceId: null, model: 'claude-opus-4-6', providerId: 'xd', effort: null, fastMode: false,
    };
    const performSwitch = vi.fn(async () => ({ switched: true, engineReady: true })) as unknown as typeof switchImplementation;
    const apply = vi.fn();
    const fallback = createSessionRuntimeFallback({
      maker: { getSession: () => undefined, closeSession: vi.fn(async () => {}) },
      readSessionRuntimeProfiles: async () => ({ effective: current, control: getSessionRuntimeControlSnapshot(id) }),
      canApplyAutomaticRuntimeSelection: () => true,
      readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
      readModelGroupFallbackCandidate: async () => ({
        candidate: next,
        labels: { from: 'GPT-5.4 · XD', to: 'Claude Opus 4.6 · XD' },
      }),
      readSessionAgentDeviceId: async () => null,
      readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      getDesktopProviderService: vi.fn() as never,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      applySessionRuntimeSelection: apply as never,
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(async () => {}),
      agentSwitchDeps: {} as never,
      performSessionAgentSwitch: performSwitch as never,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });

    const result = await fallback(id, 1, 1, true, () => true, {
      retrySameSource: false,
      accountUnavailable: false,
      excludeCurrentModel: true,
      retryClientId: 'refused-user-msg',
      hasImages: false,
    }, 'provider_safety_refusal');

    expect(result).toEqual({ session: null, outcome: 'switched', sourceSwitch: { from: 'GPT-5.4 · XD', to: 'Claude Opus 4.6 · XD' } });
    expect(apply).not.toHaveBeenCalled();
    expect(performSwitch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionId: id,
        targetAgentKind: 'pi',
        model: 'claude-opus-4-6',
        applyNow: true,
        cleanSafetyRebuild: true,
        retryClientId: 'refused-user-msg',
        routeChangeAttribution: { by: 'model-group', reason: 'provider_safety_refusal' },
      }),
    );
  });

  it.each([
    ['offline remote device', '[REMOTE_AGENT_OFFLINE] remote computer offline'],
    ['out of credit', 'HTTP 402 Payment Required: insufficient_balance'],
    ['unreachable codex account service', '[CODEX_ACCOUNT_SERVICE_UNREACHABLE] account/rateLimits/read timed out'],
    ['missing model on backup', 'model_not_found: gpt-6.2-sol unavailable'],
  ])('advances past a recoverable bootstrap failure (%s) on Candidate #2 to Candidate #3 and notifies onCandidateFailed', async (_label, bootstrapError) => {
    const id = `multi-hop-bootstrap-${_label.replace(/\s+/g, '-')}`;
    sqlite.prepare('INSERT INTO sessions (id, source) VALUES (?, ?)').run(id, 'desktop');
    const first: FallbackRouteProfile = {
      agentKind: 'codex', providerId: 'openai', agentDeviceId: null, model: 'gpt-6.2-sol', effort: null, fastMode: false,
    };
    const second: FallbackRouteProfile = {
      agentKind: 'codex', providerId: 'openai', agentDeviceId: 'studio-a', model: 'gpt-6.2-sol', effort: null, fastMode: false,
    };
    const third: FallbackRouteProfile = {
      agentKind: 'claude-code', providerId: 'anthropic', agentDeviceId: null, model: 'claude-opus-5-5', effort: null, fastMode: false,
    };
    const control = () => getSessionRuntimeControlSnapshot(id);
    const eligible = () => [second, third].find((route) => !control().visitedRoutes.includes(modelGroupCandidateKey({
      agentKind: route.agentKind === 'claude-code' ? 'cc' : route.agentKind,
      providerId: route.providerId ?? '',
      model: route.model,
      agentDeviceId: route.agentDeviceId ?? undefined,
    }))) ?? null;
    const onCandidateFailed = vi.fn();
    const switchAgent = vi.fn<typeof switchImplementation>(async (_deps, target) => ({
      switched: true,
      agentKind: target.model === second.model ? second.agentKind : third.agentKind,
      model: String(target.model),
      engineReady: target.model === third.model,
      ...(target.model === second.model ? { bootstrapError } : {}),
    }));
    const fallback = createSessionRuntimeFallback({
      maker: { getSession: () => undefined, closeSession: vi.fn() },
      readSessionRuntimeProfiles: async () => ({ effective: first, control: control() }),
      canApplyAutomaticRuntimeSelection: (_id, generation) => control().generation === generation,
      readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
      readModelGroupFallbackCandidate: async () => ({ candidate: eligible() }),
      readSessionAgentDeviceId: async () => null,
      readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      getDesktopProviderService: vi.fn() as never,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      applySessionRuntimeSelection: vi.fn() as never,
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(),
      agentSwitchDeps: {} as never,
      performSessionAgentSwitch: switchAgent,
      onCandidateFailed,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });

    const result = await fallback(id, 1, 1, true, () => true, {
      accountUnavailable: true,
      hasImages: false,
    });
    expect(result).toMatchObject({ outcome: 'switched' });
    expect(switchAgent.mock.calls.map(([, target]) => [target.model, target.agentDeviceId])).toEqual([
      ['gpt-6.2-sol', 'studio-a'],
      ['claude-opus-5-5', null],
    ]);
    expect(onCandidateFailed).toHaveBeenCalledWith(
      second,
      expect.objectContaining({ reason: 'LAZY_CREATE_FAILED', message: bootstrapError }),
    );
  });

  it('never falls through to unfiltered companion fallback chains during safety-refusal recovery', async () => {
    const id = 'companion-safety-no-bot-fallback';
    sqlite.prepare(
      `INSERT INTO sessions (id, source, status, agent_kind, model, provider_id, effort)
       VALUES (?, 'bot', 'active', 'codex', 'gpt-5.4', 'openai-a', '')`,
    ).run(id);
    const current: FallbackRouteProfile = {
      agentKind: 'codex', agentDeviceId: null, model: 'gpt-5.4', providerId: 'openai-a', effort: null, fastMode: false,
    };
    const sameModelOnOtherAccount: FallbackRouteProfile = {
      agentKind: 'codex', agentDeviceId: 'studio', model: 'gpt-5.4', providerId: 'openai-b', effort: null, fastMode: false,
    };
    const readBot = vi.fn(async () => ({ isBot: true, candidate: sameModelOnOtherAccount }));
    const performSwitch = vi.fn(async () => ({ switched: true, engineReady: true })) as unknown as typeof switchImplementation;
    const apply = vi.fn();
    const fallback = createSessionRuntimeFallback({
      maker: { getSession: () => undefined, closeSession: vi.fn(async () => {}) },
      readSessionRuntimeProfiles: async () => ({ effective: current, control: getSessionRuntimeControlSnapshot(id) }),
      canApplyAutomaticRuntimeSelection: () => true,
      readBotFallbackCandidate: readBot,
      readModelGroupFallbackCandidate: async () => ({ candidate: null }),
      readSessionAgentDeviceId: async () => null,
      readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      getDesktopProviderService: vi.fn() as never,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      applySessionRuntimeSelection: apply as never,
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(async () => {}),
      agentSwitchDeps: {} as never,
      performSessionAgentSwitch: performSwitch as never,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });

    const result = await fallback(id, 1, 1, true, () => true, {
      retrySameSource: false,
      accountUnavailable: false,
      excludeCurrentModel: true,
      retryClientId: 'u-refused',
      refusedTurnClientId: 'u-refused',
      hasImages: false,
    }, 'provider_safety_refusal');

    expect(result).toEqual({ session: null, outcome: 'exhausted' });
    expect(readBot).not.toHaveBeenCalled();
    expect(performSwitch).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();

    const failingGroupCandidate: FallbackRouteProfile = {
      agentKind: 'claude-code', agentDeviceId: null, model: 'claude-opus-4-6', providerId: 'anthropic', effort: null, fastMode: false,
    };
    let groupCalls = 0;
    const fallbackAfterGroupFailure = createSessionRuntimeFallback({
      maker: { getSession: () => undefined, closeSession: vi.fn(async () => {}) },
      readSessionRuntimeProfiles: async () => ({ effective: current, control: getSessionRuntimeControlSnapshot(id) }),
      canApplyAutomaticRuntimeSelection: () => true,
      readBotFallbackCandidate: readBot,
      readModelGroupFallbackCandidate: async () => {
        groupCalls += 1;
        return groupCalls === 1 ? { candidate: failingGroupCandidate } : { candidate: null };
      },
      readSessionAgentDeviceId: async () => null,
      readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      getDesktopProviderService: vi.fn() as never,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      applySessionRuntimeSelection: apply as never,
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(async () => {}),
      agentSwitchDeps: {} as never,
      performSessionAgentSwitch: vi.fn(async () => ({ switched: false, engineReady: false })) as never,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });

    const afterGroupFailure = await fallbackAfterGroupFailure(id, 1, 1, true, () => true, {
      retrySameSource: false,
      accountUnavailable: false,
      excludeCurrentModel: true,
      retryClientId: 'u-refused',
      refusedTurnClientId: 'u-refused',
      hasImages: false,
    }, 'provider_safety_refusal');

    expect(afterGroupFailure).toEqual({ session: null, outcome: 'exhausted' });
    expect(readBot).not.toHaveBeenCalled();
  });

  it('recovers same-engine SSH safety refusals via clean safety rebuild without SSH_HARNESS_SWITCH_UNSUPPORTED', async () => {
    const id = 'ssh-same-engine-safety-rebuild';
    const current: FallbackRouteProfile = {
      agentKind: 'claude-code', agentDeviceId: null, model: 'claude-opus-4-6', providerId: 'anthropic', effort: null, fastMode: false,
    };
    const next: FallbackRouteProfile = {
      agentKind: 'claude-code', agentDeviceId: null, model: 'claude-sonnet-4-6', providerId: 'anthropic', effort: null, fastMode: false,
    };
    const assertModelRouteUsable = vi.fn(async () => undefined);
    const closeSession = vi.fn(async () => {});
    const applyAgentSwitchToDb = vi.fn(async () => {});
    const setPendingHandoff = vi.fn();
    const bootstrapSwitchedSession = vi.fn(async () => {});
    const agentSwitchDeps: MakerSessionAgentSwitchHandlerDeps = {
      assertModelRouteUsable,
      getSessionRow: async () => ({
        id,
        agentKind: 'cc',
        model: 'claude-opus-4-6',
        providerId: 'anthropic',
        effort: null,
        status: 'active',
        remoteHostId: 'ssh-host-1',
        orcaRole: null,
        orcaRemoteLead: null,
        sdkSessionId: 'ssh-sdk-1',
        contextTokens: 1200,
        planModeEnabled: false,
        workingDir: '/remote/repo',
        source: 'desktop',
        agentDeviceId: null,
        permissionMode: 'ask',
        scheduledModelBaseline: null,
      }),
      getLiveSession: () => ({
        isTurnRunning: () => false,
        getUsageSnapshot: () => ({ contextTokens: 1200, contextWindow: 200_000 }),
      }),
      closeSession,
      listMessagesForHandoff: async () => [
        { role: 'user', clientId: 'u1', content: 'Normal request', createdAt: 1 },
        { role: 'assistant', content: 'Normal answer', createdAt: 2 },
        { role: 'user', clientId: 'u2', content: 'Refused request', createdAt: 3 },
        { role: 'assistant', content: 'Blocked partial reply', createdAt: 4 },
      ],
      applyAgentSwitchToDb,
      setSessionProvider: vi.fn(),
      insertBoundaryMessage: vi.fn(async () => 'boundary-1'),
      applyResumeFallbackAtomically: vi.fn(async () => {}),
      setPendingHandoff,
      bootstrapSwitchedSession,
      withCloseSuppressed: async (_sessionId, fn) => fn(),
      log: { info: vi.fn(), warn: vi.fn() },
    };

    const fallback = createSessionRuntimeFallback({
      maker: { getSession: () => undefined, closeSession: vi.fn(async () => {}) },
      readSessionRuntimeProfiles: async () => ({ effective: current, control: getSessionRuntimeControlSnapshot(id) }),
      canApplyAutomaticRuntimeSelection: () => true,
      readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
      readModelGroupFallbackCandidate: async () => ({
        candidate: next,
        labels: { from: 'Claude Opus 4.6 · Anthropic', to: 'Claude Sonnet 4.6 · Anthropic' },
      }),
      readSessionAgentDeviceId: async () => null,
      readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      getDesktopProviderService: vi.fn() as never,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      applySessionRuntimeSelection: vi.fn() as never,
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(async () => {}),
      agentSwitchDeps,
      performSessionAgentSwitch: realPerformSessionAgentSwitch,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });

    const result = await fallback(id, 1, 1, true, () => true, {
      retrySameSource: false,
      accountUnavailable: false,
      excludeCurrentModel: true,
      retryClientId: 'u2',
      refusedTurnClientId: 'u2',
      hasImages: false,
    }, 'provider_safety_refusal');

    expect(result).toEqual({
      session: null,
      outcome: 'switched',
      sourceSwitch: { from: 'Claude Opus 4.6 · Anthropic', to: 'Claude Sonnet 4.6 · Anthropic' },
    });
    expect(assertModelRouteUsable).toHaveBeenCalledWith('claude-code', 'claude-sonnet-4-6', 'anthropic', id, null, 'ssh-host-1');
    expect(closeSession).toHaveBeenCalledWith(id);
    expect(applyAgentSwitchToDb).toHaveBeenCalledWith(id, expect.objectContaining({
      agentKind: 'cc',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
      sdkSessionId: null,
    }));
    expect(setPendingHandoff).toHaveBeenCalledWith(
      id,
      expect.not.stringContaining('Blocked partial reply'),
      undefined,
      expect.anything(),
      { cleanSafetyRebuild: true },
    );
    expect(bootstrapSwitchedSession).toHaveBeenCalledTimes(1);
  });

  it('uses clean handoff rebuild when same-engine smart-route fallback hits MODEL_CONTEXT_USAGE_UNKNOWN without cooling the healthy target', async () => {
    const id = 's-pi-window-gate';
    sqlite.prepare(
      `INSERT INTO sessions (id, source, status, agent_kind, model, provider_id, effort)
       VALUES (?, 'desktop', 'active', 'pi', 'broke-model', 'fallback-broke', '')`,
    ).run(id);
    const generation = getSessionRuntimeControlSnapshot(id).generation;
    const onCandidateFailed = vi.fn();
    const applySessionRuntimeSelection = vi.fn(async () => {
      throw Object.assign(
        new Error('[MODEL_CONTEXT_USAGE_UNKNOWN] current context usage is unknown and the target window cannot be verified to retain it'),
        { code: 'MODEL_CONTEXT_USAGE_UNKNOWN' },
      );
    });
    const closeSession = vi.fn(async () => {});
    const applyAgentSwitchToDb = vi.fn(async () => {});
    const setPendingHandoff = vi.fn();
    const bootstrapSwitchedSession = vi.fn(async () => {});
    const agentSwitchDeps = {
      getSessionRow: async () => ({
        id,
        source: 'desktop',
        status: 'active',
        agentKind: 'pi',
        model: 'broke-model',
        providerId: 'fallback-broke',
        sdkSessionId: 'pi-session-1',
        effort: '',
        fastMode: false,
        permissionMode: 'default',
        remoteHostId: null,
        agentDeviceId: null,
        orcaRole: null,
        orcaRemoteLead: null,
        contextTokens: 0,
        scheduledModelBaseline: null,
      }),
      getLiveSession: () => ({ agentKind: 'pi', isTurnRunning: () => false }),
      listMessagesForHandoff: async () => [
        { id: 'm1', clientId: 'u1', role: 'user', content: { text: 'Reply OK' }, createdAt: '2026-12-21T00:00:00Z' },
      ],
      withCloseSuppressed: async <T,>(_sid: string, fn: () => Promise<T>) => fn(),
      closeSession,
      applyAgentSwitchToDb,
      setSessionProvider: vi.fn(),
      insertBoundaryMessage: vi.fn(async () => 'b1'),
      setPendingHandoff,
      bootstrapSwitchedSession,
      broadcastSessionPatched: vi.fn(),
      broadcastRuntimeProjection: vi.fn(async () => {}),
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as Parameters<typeof realPerformSessionAgentSwitch>[0];

    const fallback = createSessionRuntimeFallback({
      maker: { getSession: () => ({ agentKind: 'pi', remoteHostId: null }), closeSession: vi.fn(async () => {}) },
      readSessionRuntimeProfiles: async () => ({
        effective: {
          agentKind: 'pi',
          agentDeviceId: null,
          model: 'broke-model',
          providerId: 'fallback-broke',
          effort: null,
          fastMode: false,
        },
        control: { pending: null, generation, visitedRoutes: [], fallbackHop: 0 },
      }),
      canApplyAutomaticRuntimeSelection: () => true,
      readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
      readModelGroupFallbackCandidate: async () => ({
        candidate: {
          agentKind: 'pi',
          agentDeviceId: null,
          model: 'healthy-model',
          providerId: 'fallback-healthy',
          effort: null,
          fastMode: false,
        },
        labels: { from: 'broke-model · Fallback-Broke', to: 'healthy-model · Fallback-Healthy' },
      }),
      readSessionAgentDeviceId: async () => null,
      readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      getDesktopProviderService: vi.fn() as never,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      applySessionRuntimeSelection: applySessionRuntimeSelection as never,
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(async () => {}),
      agentSwitchDeps,
      performSessionAgentSwitch: realPerformSessionAgentSwitch,
      onCandidateFailed,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });

    const result = await fallback(id, 1, 1, true, () => true, {
      retrySameSource: false,
      accountUnavailable: true,
      hasImages: false,
    }, 'usage-limit');

    expect(result).toMatchObject({
      outcome: 'switched',
      sourceSwitch: { from: 'broke-model · Fallback-Broke', to: 'healthy-model · Fallback-Healthy' },
    });
    expect(applySessionRuntimeSelection).toHaveBeenCalledTimes(1);
    expect(onCandidateFailed).not.toHaveBeenCalled();
    expect(closeSession).toHaveBeenCalledWith(id);
    expect(applyAgentSwitchToDb).toHaveBeenCalledWith(id, expect.objectContaining({
      agentKind: 'pi',
      model: 'healthy-model',
      providerId: 'fallback-healthy',
      sdkSessionId: null,
    }));
    expect(setPendingHandoff).toHaveBeenCalledTimes(1);
    expect(bootstrapSwitchedSession).toHaveBeenCalledTimes(1);
  });

  it('refuses a marked context-usage-unknown fallback failure without handoff rebuild or advancing', async () => {
    const id = 's-pi-marked-usage-unknown';
    sqlite.prepare(
      `INSERT INTO sessions (id, source, status, agent_kind, model, provider_id, effort)
       VALUES (?, 'bot', 'active', 'pi', 'backup-a', 'openai', '')`,
    ).run(id);
    const current: FallbackRouteProfile = {
      agentKind: 'pi', agentDeviceId: null, model: 'backup-a', providerId: 'openai', effort: null, fastMode: false,
    };
    const next: FallbackRouteProfile = {
      agentKind: 'pi', agentDeviceId: null, model: 'backup-b', providerId: 'openai', effort: null, fastMode: false,
    };
    const applySessionRuntimeSelection = vi.fn(async () => {
      throwContextUsageUnknownError(
        'MODEL_CONTEXT_USAGE_UNKNOWN',
        'current context usage is unknown and the target window cannot be verified to retain it',
      );
    });
    const performSessionAgentSwitch = vi.fn(async () => ({ switched: true, engineReady: true }));
    const closeSession = vi.fn(async () => {});
    const onCandidateFailed = vi.fn();
    const readModelGroupFallbackCandidate = vi.fn(async () => ({ candidate: next }));
    const fallback = createSessionRuntimeFallback({
      maker: { getSession: () => ({ agentKind: 'pi', remoteHostId: null }), closeSession },
      readSessionRuntimeProfiles: async () => ({
        effective: current,
        control: getSessionRuntimeControlSnapshot(id),
      }),
      canApplyAutomaticRuntimeSelection: () => true,
      readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
      readModelGroupFallbackCandidate,
      readSessionAgentDeviceId: async () => null,
      readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      getDesktopProviderService: vi.fn() as never,
      pendingSessionRuntimeFallbackRebuilds: new Map(),
      applySessionRuntimeSelection: applySessionRuntimeSelection as never,
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(async () => {}),
      agentSwitchDeps: {} as never,
      performSessionAgentSwitch: performSessionAgentSwitch as never,
      onCandidateFailed,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    });

    const result = await fallback(id, 1, 1, true, () => true, {
      accountUnavailable: true,
      hasImages: false,
    });

    expect(result).toMatchObject({ outcome: 'failed' });
    expect(applySessionRuntimeSelection).toHaveBeenCalledOnce();
    expect((applySessionRuntimeSelection.mock.calls[0] as readonly unknown[] | undefined)?.[4]).toMatchObject({
      source: 'fallback', sessionLockHeld: true,
    });
    expect(performSessionAgentSwitch).not.toHaveBeenCalled();
    expect(readModelGroupFallbackCandidate).toHaveBeenCalledOnce();
    expect(onCandidateFailed).not.toHaveBeenCalled();
    expect(closeSession).not.toHaveBeenCalled();
  });
});
