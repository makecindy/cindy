import { eq } from 'drizzle-orm';
import { activeOwnerScopeKey } from '../../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { schedules } from '../../../../desktop/src/main/localDb/schema.js';
import { getSessionRowSnapshotStrict } from '../../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import type { AgentInputCoordinator } from '../../../../desktop/src/main/maker-ipc/agent-input-coordinator.js';
import { isQuotaScheduleCurrent } from '../../../../desktop/src/main/maker-ipc/automaticContinueEligibility.js';
import type { OrcaSuppressedTerminal } from '../../../../desktop/src/main/maker-ipc/autoResumeBookkeeping.js';
import { schedulerFailureDetail } from '../../../../desktop/src/main/maker-ipc/schedulerQueueBridge.js';
import { isTerminalTurnErrorEvent } from '../../../../desktop/src/main/maker-ipc/sessionTurnActivityTracker.js';
import type { createUsageLimitRecoveryStore } from '../../../../desktop/src/main/maker-ipc/usageLimitRecoveryStore.js';
import { isLocalAccountPoolTurn } from '../../../../desktop/src/main/subscription-accounts/session.js';
import type { HostAutoResume } from '../../agent/auto-resume.js';
import type { HostTurnEvidenceEvent, HostTurnEvidenceSession } from '../../agent/wave4/providerGroup/groupTurnEvidenceCore.js';
import type { HostGroupTurnExecutor } from '../../agent/wave4/providerGroup/groupTurnRecoveryCore.js';
import { createProviderGroupAutomaticEligibility, type ProviderGroupEligibilitySources } from '../../agent/wave4/providerGroup/ownerLoadCore.js';
import { hostHeldTurnMarkers } from '../provider-group-held-turn-marker.js';
import { hostProviderGroupEligibility } from '../provider-group-inputs.js';
import {
  createHostGroupRecoveryWiring, type HostGroupRecoveryQueue, type HostGroupRecoveryRuntime,
} from '../provider-group-recovery-wiring.js';
import type { createHostGroupStorage } from '../provider-group-storage.js';
import { createHostUsageReset, type HostUsageResetSources } from './provider-group-reset-time.js';
import { activeHostSubscriptionAccounts } from '../../agent/subscriptionAccountsCore.js';

export const HOST_PROVIDER_GROUP_RECOVERY_NOTES = {
  role: '轮次失败后的恢复在生产上的唯一一份接线：撞上限额先换分组成员，没有成员可换就等额度恢复；等待写盘，Host 重启后接着等。',
  scope: '恢复挂在输入队列上，所以不在分组里的任务撞上限额也会等额度恢复后继续，和桌面一样。',
  network: '断网等待还没有接，没有网络来源时协调器收不到网络回调，断网时的行为和接线前相同。',
  childTask: 'Host 没有子任务失败回执，对应的结算口是空的。',
  store: '等待记录和启动恢复共用同一份存储，启动时不会一边等额度一边又把排队的消息发出去。',
  queue: '队列晚于分组接线建立，所有对队列的读取都在用到时才取。',
} as const;

type UsageWaits = ReturnType<typeof createUsageLimitRecoveryStore>;
type RecoverySession = HostTurnEvidenceSession;
type HeldTerminal = { orcaTerminal: OrcaSuppressedTerminal | null; groupTerminal: null };

export interface HostProviderGroupRecoveryQueue extends HostGroupRecoveryQueue {
  heldRecovery(): HostAutoResume['heldRecovery'];
}

export interface HostProviderGroupRecoverySources extends HostUsageResetSources, Pick<ProviderGroupEligibilitySources, 'goal' | 'companionShadow'> {
  queue(): HostProviderGroupRecoveryQueue;
  getSession(sessionId: string): RecoverySession | undefined;
  usageWaits(): Pick<UsageWaits, 'save' | 'take' | 'readAll' | 'flush'>;
  surfaced(sessionId: string, detail: unknown): void;
  log: { info(message: string, meta?: Record<string, unknown>): void; warn(message: string, meta?: Record<string, unknown>): void };
}

export interface HostProviderGroupRecoveryOwner {
  storage: ReturnType<typeof createHostGroupStorage>;
  executor(): HostGroupTurnExecutor | null;
}

export function createHostProviderGroupRecovery(sources: HostProviderGroupRecoverySources, owner: HostProviderGroupRecoveryOwner) {
  const { log } = sources;
  const { bindings, groups } = owner.storage;
  const coordinator = () => sources.queue().orcaCoordinator() as AgentInputCoordinator;
  const held = () => sources.queue().heldRecovery();
  const eligibility = createProviderGroupAutomaticEligibility({
    ...hostProviderGroupEligibility(coordinator, sources), ownerKey: activeOwnerScopeKey,
  });
  const wiring = createHostGroupRecoveryWiring<HeldTerminal, RecoverySession>({
    queue: () => sources.queue(),
    usage: {
      now: () => sources.now?.() ?? Date.now(),
      random: Math.random,
      setTimer(run, delayMs) {
        const timer = setTimeout(run, delayMs);
        timer.unref();
        return timer;
      },
      clearTimer: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
      isEligible: (sessionId, options) => eligibility.usageLimit(sessionId, options),
      resolveResetAt: createHostUsageReset({ ...sources,
        taskUsage: (provider, keys) => activeHostSubscriptionAccounts()?.readTaskUsage(provider, keys) ?? Promise.resolve(undefined) }),
      readRow: getSessionRowSnapshotStrict,
      async isScheduleOriginCurrent(origin, sessionId) {
        const db = getCurrentDbClientSnapshot();
        if (!db || origin.kind !== 'scheduler') return false;
        const [schedule] = await db.client.drizzle
          .select({ status: schedules.status, targetSessionId: schedules.targetSessionId })
          .from(schedules).where(eq(schedules.id, origin.scheduleId)).limit(1);
        return isQuotaScheduleCurrent(schedule, sessionId);
      },
      store: {
        save: (...args) => sources.usageWaits().save(...args),
        take: (...args) => sources.usageWaits().take(...args),
        readAll: () => sources.usageWaits().readAll(),
        flush: () => sources.usageWaits().flush(),
      },
      settleTerminalChildTaskFailure() {},
      log,
    },
    scheduler: {
      clearNetworkWait: sessionId => { coordinator().cancelNetworkRecoveryWait(sessionId); },
      teardown: sessionId => held().teardown(sessionId),
      failureDetail: schedulerFailureDetail,
      log,
    },
    held: {
      surface: (sessionId, detail) => sources.surfaced(sessionId, detail),
      settleFailure: sessionId => held().settleFailure(sessionId),
      deliverTerminal(sessionId, terminal, restored) {
        if (terminal.orcaTerminal) held().deliverOrcaTerminal(sessionId, terminal.orcaTerminal, restored);
      },
      bookkeeping: {
        stashSuppressedError: (sessionId, detail, attemptToken) => held().stashSuppressedError(sessionId, detail, attemptToken),
        stashOrcaSuppressedTerminal: (sessionId, terminal) => held().stashOrcaSuppressedTerminal(sessionId, terminal),
        stashBotGroupSuppressedTerminal() {},
      },
      noteUserAction() {},
      log,
    },
    turnEnd: hostHeldTurnMarkers(),
    evidence: {
      getSession: sessionId => sources.getSession(sessionId),
      isLocalAccountPoolTurn,
      hasLocalAccountGroupBinding(sessionId) {
        const binding = bindings.readProviderGroupBinding(sessionId);
        return !!binding && !binding.groupDeviceId && !!groups.readProviderGroup(binding.providerId)?.localAccountIds?.length;
      },
      isTerminalError: event => isTerminalTurnErrorEvent(event as Parameters<typeof isTerminalTurnErrorEvent>[0]),
    },
    group: {
      executor: () => owner.executor(),
      guard: {
        isBudgetExhausted: sessionId => held().budget.isBudgetExhausted(sessionId),
        claimExternalAutomaticRecovery: sessionId => held().budget.claimExternalAutomaticRecovery(sessionId),
        releaseExternalAutomaticRecovery: sessionId => held().budget.releaseExternalAutomaticRecovery(sessionId),
      },
    },
    log,
  });
  return {
    lease: wiring.groupLease!,
    queuePorts: {
      groupRecovery: { bindRuntime: (runtime: HostGroupRecoveryRuntime) => wiring.bindRuntime(runtime) },
      noteTurnEvidence: (session: RecoverySession, event: HostTurnEvidenceEvent) => wiring.supply.evidence.record(session, event),
      afterProfileReopen: async () => { await wiring.inputQueueHooks.afterProfileReopen(); },
    },
    beforeProfileHold: wiring.inputQueueHooks.beforeProfileHold,
    beforeOwnerChange: wiring.beforeOwnerChange,
    async ownerReady(): Promise<void> {
      try { await wiring.afterOwnerReady(); }
      catch (error) { log.warn('restoring tasks waiting for their limit failed', { error: error instanceof Error ? error.message : String(error) }); }
    },
    close: wiring.beforeExit,
  };
}

export type HostProviderGroupRecovery = ReturnType<typeof createHostProviderGroupRecovery>;
