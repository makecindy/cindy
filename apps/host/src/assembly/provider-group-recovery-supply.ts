import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import type { AgentInputCoordinator } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.js';
import type { HostAutoResumeRecoveryPorts } from '../agent/auto-resume.js';
import { createHostGroupHeldRecovery, type HostGroupHeldPorts } from '../agent/wave4/providerGroup/groupHeldRecoveryCore.js';
import { createHostTurnEvidence, type HostTurnEvidencePorts, type HostTurnEvidenceSession } from '../agent/wave4/providerGroup/groupTurnEvidenceCore.js';
import { createHostHeldTurnEnd, type HostHeldTurnEndPorts } from '../agent/wave4/providerGroup/heldTurnEndCore.js';
import {
  createHostSchedulerRecoveryRegistry,
  type HostSchedulerRecoveryPorts,
} from '../agent/wave4/providerGroup/schedulerRecoveryRegistryCore.js';
import { createHostUsageWait, type HostUsageWaitPorts } from '../agent/wave4/providerGroup/usageLimitWaitCore.js';

type Terminal = { orcaTerminal: unknown; groupTerminal: unknown };

export interface HostGroupRecoverySupplySources<Row, T extends Terminal, S extends HostTurnEvidenceSession> {
  coordinator(): AgentInputCoordinator;
  inputQueue: { profileHoldGeneration(): number };
  usage: Omit<HostUsageWaitPorts, 'coordinator' | 'ownerKey' | 'scheduler'>;
  scheduler: Pick<HostSchedulerRecoveryPorts, 'clearNetworkWait' | 'teardown' | 'failureDetail' | 'log'>;
  held: Omit<HostGroupHeldPorts<Row, T>, 'ownerKey' | 'holdGeneration' | 'releaseHold' | 'runtime'>;
  turnEnd?: Pick<HostHeldTurnEndPorts, 'readMarker' | 'markEnded' | 'log'>;
  evidence: HostTurnEvidencePorts<S>;
  providerGroupService?: HostAutoResumeRecoveryPorts['providerGroupService'];
}

export function createHostGroupRecoverySupply<Row, T extends Terminal, S extends HostTurnEvidenceSession>(
  sources: HostGroupRecoverySupplySources<Row, T, S>,
) {
  const ownerAndHold = () => `${activeOwnerScopeKey()}:${sources.inputQueue.profileHoldGeneration()}`;
  const scheduler = createHostSchedulerRecoveryRegistry({
    coordinator: () => sources.coordinator(),
    clearUsageWait: sessionId => usageWait.usage.clear(sessionId),
    ownerKey: activeOwnerScopeKey,
    isUsageWaitSuspended: () => usageWait.isSuspended(),
    ...sources.scheduler,
  });
  const usageWait = createHostUsageWait({
    ...sources.usage,
    get coordinator() { return sources.coordinator(); },
    ownerKey: ownerAndHold,
    scheduler,
  });
  const turnEnd = createHostHeldTurnEnd({
    coordinator: () => sources.coordinator(),
    hasPendingContinuation: sessionId => held.hasPendingContinuation(sessionId),
    ownerKey: activeOwnerScopeKey,
    readMarker: async sessionId => await sources.turnEnd?.readMarker(sessionId) ?? null,
    markEnded: (sessionId, endedAt, assertCurrent) => sources.turnEnd!.markEnded(sessionId, endedAt, assertCurrent),
    log: sources.turnEnd?.log ?? { warn() {} },
  });
  const held = createHostGroupHeldRecovery<Row, T>({
    ...sources.held,
    settleFailure: sessionId => { turnEnd.reconcile(sessionId); sources.held.settleFailure(sessionId); },
    runtime: () => sources.coordinator(),
    releaseHold: (sessionId, holdId) => sources.coordinator().releaseProviderGroupSwitchHold(sessionId, holdId),
    ownerKey: activeOwnerScopeKey,
    holdGeneration: () => sources.inputQueue.profileHoldGeneration(),
  });
  const evidence = createHostTurnEvidence<S>(sources.evidence);

  const suspend = () => {
    try {
      held.settleAll();
    } finally {
      usageWait.suspend();
    }
  };
  return {
    usageWait,
    scheduler,
    held,
    turnEnd,
    evidence,
    groupSources: {
      canRetry: evidence.canRetry,
      waitForReset: usageWait.waitForReset,
      held: held.held,
      scheduler,
    },
    autoResumeRecovery: {
      usage: {
        noteUserAction: (sessionId: string) => usageWait.usage.noteUserAction(sessionId),
        noteProgress: (sessionId: string) => usageWait.usage.noteProgress(sessionId),
      },
      held: { errors: held.errors, terminals: held.terminals, settleContinuation: held.settleContinuation },
      scheduler,
      providerGroupService: sources.providerGroupService,
    } satisfies HostAutoResumeRecoveryPorts,
    suspend,
    dispose() {
      try {
        held.settleAll();
      } finally {
        try {
          turnEnd.clear();
        } finally {
          try {
            usageWait.dispose();
          } finally {
            scheduler.dispose();
          }
        }
      }
    },
  };
}
