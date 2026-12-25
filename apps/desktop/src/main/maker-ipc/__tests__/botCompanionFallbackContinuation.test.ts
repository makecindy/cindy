import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../botDelegationHistory.js', () => ({
  hasExplicitSessionTaskModel: vi.fn(async () => false),
}));
vi.mock('../sendToSessionLock.js', () => ({
  withSendToSessionLock: async <T>(_id: string, fn: () => Promise<T>) => fn(),
}));

import { modelGroupCandidateKey, type ModelGroupCandidate } from '../../../shared/modelGroups.js';
import { selectBotFallbackRoute } from '../../../shared/botModelChain.js';
import { expandBotModelGroups } from '../../model-groups/botRoutes.js';
import { recordRouteSourceFailure, resetRouteSourceCooldownsForTests, routeSourceCooldownUntil } from '../../model-groups/sourceCooldown.js';
import { computeModelGroupSwitchOffer } from '../../model-groups/switchOffer.js';
import { createSessionRuntimeFallback, type FallbackRouteProfile } from '../sessionRuntimeFallback.js';
import {
  acceptSessionRuntimeMutation,
  clearSessionRuntimeControlState,
  getSessionRuntimeControlSnapshot,
  recordFailedSessionRuntimeFallbackCandidate,
} from '../sessionRuntimeControl.js';

const SESSION_ID = 'bot-companion-quota';
const OWNER_SCOPE = 'bot-companion-quota-owner';

describe('bot companion model-group fallback', () => {
  beforeEach(() => {
    clearSessionRuntimeControlState(SESSION_ID);
    resetRouteSourceCooldownsForTests();
  });

  afterEach(() => {
    clearSessionRuntimeControlState(SESSION_ID);
    resetRouteSourceCooldownsForTests();
    vi.useRealTimers();
  });

  it('advances to the next source when the second source also hits the quota in the same turn', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 24, 12, 0, 0));
    const candidates: ModelGroupCandidate[] = [
      { agentKind: 'pi', providerId: 'gateway', model: 'model-a' },
      { agentKind: 'pi', providerId: 'gateway', model: 'model-b' },
      { agentKind: 'pi', providerId: 'gateway', model: 'model-c' },
    ];
    const selection = { type: 'route', id: 'route-1' } as const;
    const config = {
      routes: [{ id: 'route-1', name: 'Route', strategy: 'order' as const, candidates }],
    };
    const botChain = [{
      harness: 'pi' as const,
      model: candidates[0]!.model,
      providerId: candidates[0]!.providerId,
      effort: '',
      fastMode: false as const,
      modelGroup: 'route-1',
    }];
    let current: FallbackRouteProfile = {
      agentKind: 'pi', agentDeviceId: null, model: 'model-a', providerId: 'gateway', effort: null, fastMode: false,
    };
    let binding: { selection: typeof selection; pickedKey: string; at: number } | null = null;
    const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
    const applied: string[] = [];

    const readBotFallbackCandidate = async (_sessionId: string, profile: FallbackRouteProfile) => {
      const chain = expandBotModelGroups(botChain, config, Date.now());
      const control = getSessionRuntimeControlSnapshot(SESSION_ID);
      const currentRoute = {
        harness: 'pi' as const, model: profile.model, providerId: profile.providerId, agentDeviceId: null,
      };
      const select = (visited: readonly string[]) =>
        selectBotFallbackRoute(chain, currentRoute, visited, null, () => undefined);
      const fresh = control.coolingRoutes.length > 0
        ? select([...control.visitedRoutes, ...control.coolingRoutes])
        : null;
      const { route, routeLocked } = fresh?.route ? fresh : select(control.visitedRoutes);
      return {
        isBot: true,
        routeLocked,
        candidate: route
          ? {
              agentKind: 'pi' as const,
              agentDeviceId: null,
              model: route.model,
              providerId: route.providerId,
              effort: null,
              fastMode: false,
            }
          : null,
      };
    };

    const readModelGroupFallbackCandidate = async (
      sessionId: string,
      profile: FallbackRouteProfile,
      visited: readonly string[],
      recovery: {
        accountUnavailable: boolean;
        connectionUnreachable?: true;
        excludeCurrentModel?: true;
        manual?: true;
      },
    ) => {
      const generation = getSessionRuntimeControlSnapshot(sessionId).generation;
      const offer = await computeModelGroupSwitchOffer({
        readBinding: () => binding,
        readSession: async () => ({
          source: 'bot',
          agentKind: 'pi',
          providerId: profile.providerId,
          model: profile.model,
          remoteHostId: null,
          agentDeviceId: null,
          orcaRole: null,
          contextTokens: null,
          effort: null,
          fastMode: false,
        }),
        isShared: () => false,
        hasGoal: async () => false,
        now: () => Date.now(),
        config: () => config,
        candidateFacts: async (route) => route.candidates.map((candidate) => ({
          available: true,
          modelName: candidate.model,
          sourceName: `${candidate.providerId}:${candidate.accountId ?? 'default'}`,
          windows: null,
        })),
      }, sessionId, {
        ...recovery,
        ...(!binding ? { overrideSelection: selection } : {}),
        visited: new Set(visited),
        current: {
          agentKind: 'pi', providerId: profile.providerId ?? '', model: profile.model, effort: null, fastMode: false,
        },
        recordUnavailable: (candidate: ModelGroupCandidate) => {
          recordFailedSessionRuntimeFallbackCandidate(sessionId, generation, {
            ...profile,
            agentKind: 'pi',
            providerId: candidate.providerId,
            model: candidate.model,
            agentDeviceId: candidate.agentDeviceId ?? null,
            accountId: candidate.accountId,
          });
          if (recovery.manual || recovery.excludeCurrentModel) return;
          if (recovery.connectionUnreachable) {
            recordRouteSourceFailure(OWNER_SCOPE, candidate, 'connection', { providerWide: true });
          } else if (recovery.accountUnavailable) {
            recordRouteSourceFailure(OWNER_SCOPE, candidate, 'connection');
          } else {
            recordRouteSourceFailure(OWNER_SCOPE, candidate, 'model');
          }
        },
      });
      if (!offer) return { candidate: null };
      return {
        candidate: {
          agentKind: 'pi' as const,
          providerId: offer.providerId,
          model: offer.model,
          agentDeviceId: null,
          accountId: offer.accountId,
          effort: null,
          fastMode: false,
        } as FallbackRouteProfile,
        labels: { from: offer.fromLabel ?? profile.model, to: `${offer.modelName} · ${offer.sourceName}` },
        bindCommittedRoute: (committed: FallbackRouteProfile) => {
          if (!committed.providerId) return;
          binding = {
            selection,
            pickedKey: modelGroupCandidateKey({
              agentKind: 'pi',
              providerId: committed.providerId,
              model: committed.model,
              agentDeviceId: committed.agentDeviceId || undefined,
              accountId: committed.accountId,
            }),
            at: Date.now(),
          };
        },
      };
    };

    const applySessionRuntimeSelection = vi.fn(async (
      sessionId: string,
      model: string,
      providerId: string | null | undefined,
    ) => {
      applied.push(model);
      const previous = { ...current };
      const next: FallbackRouteProfile = {
        agentKind: 'pi', agentDeviceId: null, model, providerId: providerId ?? null, effort: null, fastMode: false,
      };
      current = next;
      const generation = acceptSessionRuntimeMutation({
        sessionId, source: 'fallback', profile: next, previousProfile: previous, deferred: false,
      });
      return {
        deferred: false,
        superseded: false,
        persistedRoute: true as const,
        generation,
        effectiveModelId: model,
        effectiveProviderId: providerId ?? null,
      };
    });

    const fallback = createSessionRuntimeFallback<{ agentKind: string }>({
      maker: { getSession: () => undefined, closeSession: vi.fn(async () => {}) },
      readSessionRuntimeProfiles: async () => ({
        effective: {
          agentKind: 'pi', agentDeviceId: null, model: current.model, providerId: current.providerId,
          effort: null, fastMode: false,
        },
        control: getSessionRuntimeControlSnapshot(SESSION_ID),
      }),
      canApplyAutomaticRuntimeSelection: (_id, generation) =>
        getSessionRuntimeControlSnapshot(SESSION_ID).generation === generation,
      readBotFallbackCandidate,
      readModelGroupFallbackCandidate,
      readSessionAgentDeviceId: async () => null,
      readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
      getDesktopProviderService: vi.fn() as never,
      pendingSessionRuntimeFallbackRebuilds: new WeakMap(),
      applySessionRuntimeSelection,
      getPendingCredentialSwitchTarget: () => null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(async () => {}),
      agentSwitchDeps: {} as never,
      performSessionAgentSwitch: vi.fn() as never,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      log,
    });

    const recovery = { accountUnavailable: true, hasImages: false };
    const first = await fallback(SESSION_ID, 1, 1, true, () => true, recovery, 'usage-limit');
    expect(first).toMatchObject({ outcome: 'switched' });
    expect(applied).toEqual(['model-b']);

    const second = await fallback(SESSION_ID, 2, 2, true, () => true, recovery, 'usage-limit');
    expect(second).toMatchObject({ outcome: 'switched' });
    expect(applied).toEqual(['model-b', 'model-c']);
    expect(routeSourceCooldownUntil(OWNER_SCOPE, {
      agentKind: 'pi', providerId: 'gateway', model: 'model-c',
    }, Date.now())).toBeNull();
    expect(log.info.mock.calls.filter(([message]) => message === 'automatic session runtime fallback evaluated'))
      .toHaveLength(2);
    expect(log.info).toHaveBeenLastCalledWith('automatic session runtime fallback evaluated', expect.objectContaining({
      episodeAttempt: 2,
      fromModel: 'model-b',
      toModel: 'model-c',
      applied: true,
    }));
  });
});
