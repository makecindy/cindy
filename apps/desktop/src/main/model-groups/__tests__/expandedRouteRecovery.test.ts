import { describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import { modelGroupCandidateKey } from '../../../shared/modelGroups.js';
import { decideChannelFallbackRecovery } from '../../im/shared/overloadAutoRetry.js';
import { InterruptedTurnAutoResumeGuard } from '../../maker-ipc/interruptedTurnAutoResume.js';
import {
  createInterruptedTurnAutoResumeHooks,
  type InterruptedTurnAutoResumeHookPorts,
} from '../../maker-ipc/interruptedTurnAutoResumeHooks.js';
import type { RuntimeFallbackResult } from '../../maker-ipc/botCandidateRecovery.js';
import { effectiveModelGroupsConfig } from '../sourceRoutes.js';
import { computeModelGroupSwitchOffer } from '../switchOffer.js';

function desktopRecovery(switchSource: () => Promise<boolean>) {
  let scheduled: (() => Promise<void>) | undefined;
  let resumed = false;
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  const guard = new InterruptedTurnAutoResumeGuard({ isEnabled: () => true, log, now: () => 0 });
  const ports: InterruptedTurnAutoResumeHookPorts<object> = {
    inputCoordinator: {
      isExecutionPaused: () => false,
      isAutoResumeAttemptCurrent: () => true,
      autoRetryLastError: async (sessionId, token) => {
        guard.noteAttemptEvent(sessionId, token);
        resumed = true;
        return 'resumed';
      },
    },
    interruptedTurnAutoResumeGuard: guard,
    autoResumeBookkeeping: {
      takeDeferredError: () => null,
      surfaceSuppressedError: () => false,
      flushSuppressedError: () => false,
      beginAttempt: () => {},
      schedule: (_id, _token, delayOrRun, run) => {
        const callback = typeof delayOrRun === 'function' ? delayOrRun : run;
        if (callback) scheduled = async () => { await callback({ isCurrent: () => true }); };
      },
      finalizeSuppressedError: () => true,
      abandonUnconfirmedPersistedResume: () => false,
      surfaceSuppressedErrorForRetry: () => false,
    },
    botFallbackInputs: { has: () => false },
    modelGroupInputs: { get: () => 'enabled', isInterruptedTurnAutoResumeEnabled: () => true },
    saveTurnStartedAtForDeferred: () => {},
    beginSchedulerAutoResume: () => {},
    getStableSessionForTurnBoundary: () => null,
    pendingContinuationOnlyAutoResumeRebuilds: new WeakMap(),
    pendingSessionRuntimeFallbackRebuilds: new WeakMap(),
    maybeApplySessionRuntimeFallback: async (_id, _episode, _token, requireRouteChange): Promise<RuntimeFallbackResult<object>> => ({
      session: null,
      outcome: requireRouteChange ? await switchSource() ? 'switched' : 'exhausted' : 'unchanged',
    }),
    providerGroupHeldErrors: { stash: () => {} },
    providerGroupHeldTerminals: { stash: () => {} },
    pendingSchedulerAutoResumeRunBySession: new Map(),
    notifySchedulerAutoResumeFailed: () => {},
    autoResumeAttemptToken: () => null,
    log,
  };
  const hooks = createInterruptedTurnAutoResumeHooks(ports);
  return async () => {
    resumed = false;
    const progress = hooks.onResumableTurnError('s', { errorStatus: 503 }, {
      clientId: 'input', text: 'hello', persistedContent: 'hello', model: 'first/gpt',
      effort: 'medium', permissionMode: 'default', workingDir: '/work',
      chatMessage: { clientId: 'input', role: 'user', content: 'hello' },
      createOpts: { agentKind: 'codex', workingDir: '/work', model: 'first/gpt' },
    });
    if (progress) await scheduled!();
    return resumed;
  };
}

describe('expanded route recovery', () => {
  it.each(['desktop', 'im-transient', 'im-overload'] as const)('reaches the tenth provider and exhausts all failed channels through %s', async mode => {
    const views = Array.from({ length: 10 }, (_, index) => ({
      id: `p${index}`, name: `P${index}`, source: 'builtin', agents: ['codex'],
      auth: { method: 'api-key' }, connected: true, routing: { codex: {} },
      models: { codex: ['first/gpt', 'second/gpt'].map(id => ({ id, name: 'GPT' })) },
    })) as unknown as ProviderView[];
    const config = effectiveModelGroupsConfig({ routes: [], sourceRoutes: [{
      id: 'many', name: 'Many', strategy: 'order', sources: views.map(({ id }) => ({ providerId: id })),
    }] }, { views, agents: ['codex'], available: () => true });
    const route = config.routes.find(item => item.parent?.id === 'many')!;
    expect(route.candidates).toHaveLength(20);
    let current = route.candidates[0];
    const selected = [modelGroupCandidateKey(current)];
    const visited = new Set<string>();
    const switchSource = async () => {
      const offer = await computeModelGroupSwitchOffer({
        readBinding: () => ({ selection: { type: 'route', id: route.id }, pickedKey: modelGroupCandidateKey(current), at: 0 }),
        readSession: async () => ({ source: 'desktop', ...current }),
        isShared: () => false, hasGoal: async () => false, config: () => config, now: () => 0,
        candidateFacts: async () => route.candidates.map(candidate => ({
          available: true, windows: null, modelName: candidate.model, sourceName: candidate.providerId,
        })),
      }, 's', { current, visited, accountUnavailable: false, recordUnavailable: candidate => { visited.add(modelGroupCandidateKey(candidate)); } });
      if (!offer) return false;
      current = route.candidates.find(candidate => modelGroupCandidateKey(candidate) === modelGroupCandidateKey(offer))!;
      selected.push(modelGroupCandidateKey(current));
      return true;
    };
    const recoverDesktop = desktopRecovery(switchSource);
    let sameSourceAttempt = 0;
    let resumes = 0;
    let reachedTenthAt: number | undefined;
    for (; resumes < 100; resumes += 1) {
      if (current.providerId === 'p9') reachedTenthAt ??= resumes;
      if (mode === 'desktop') {
        if (!await recoverDesktop()) break;
      } else {
        const decision = decideChannelFallbackRecovery({
          errorData: mode === 'im-overload' ? { reason: 'acp-overloaded' } : { errorStatus: 503 },
          modelGroupAutoSwitch: true, hasOutput: false, hadInTurnOverloadRetry: false, canSwitchAccount: false,
          sameSourceAttempt, totalAttempt: resumes,
        });
        if (decision.action === 'stop') break;
        if (decision.action === 'switch-model-group') {
          expect(decision.accountUnavailable).toBe(false);
          if (!await switchSource()) break;
          sameSourceAttempt = 0;
        } else {
          sameSourceAttempt = decision.attempt;
        }
      }
    }
    expect(reachedTenthAt).toBe(54);
    expect(resumes).toBe(59);
    expect(selected).toEqual(route.candidates.map(modelGroupCandidateKey));
    expect(visited.size).toBe(20);
  });

  it.each(['desktop', 'im-transient', 'im-overload'] as const)('stops at the expanded recovery ceiling through %s even if switching never exhausts', async mode => {
    const recoverDesktop = desktopRecovery(async () => true);
    let sameSourceAttempt = 0;
    let resumes = 0;
    for (; resumes < 1600; resumes += 1) {
      if (mode === 'desktop') {
        if (!await recoverDesktop()) break;
      } else {
        const decision = decideChannelFallbackRecovery({
          errorData: mode === 'im-overload' ? { reason: 'acp-overloaded' } : { errorStatus: 503 },
          modelGroupAutoSwitch: true, hasOutput: false, hadInTurnOverloadRetry: false, canSwitchAccount: false,
          sameSourceAttempt, totalAttempt: resumes,
        });
        if (decision.action === 'stop') break;
        sameSourceAttempt = decision.action === 'retry-same-source' ? decision.attempt : 0;
      }
    }
    expect(resumes).toBe(1536);
  });
});
