import { makerToDbEngineKind } from '../../shared/agentKindConversion';
import { modelGroupCandidateAccountId, type ModelGroupSelection } from '../../shared/modelGroups';
import { targetMatchesPickedKey, type ModelGroupSessionBinding } from './sessionBindings';

export interface ScheduledBindingRecoveryPorts {
  sessionId: string;
  rawBaseline: string;
  profile: {
    agentKind: string;
    providerId: string | null;
    model: string;
    agentDeviceId?: string | null;
  };
  binding: ModelGroupSessionBinding | null;
  readTaskAccount: (providerId: string) => string | undefined;
  retire: (
    sessionId: string,
    expectedBaseline: string,
    target: {
      agentKind: ReturnType<typeof makerToDbEngineKind>;
      providerId: string;
      model: string;
      agentDeviceId: string | null;
    },
  ) => Promise<boolean>;
  bind: (
    sessionId: string,
    selection: ModelGroupSelection,
    pickedKey: string,
    now: number,
    options: { taskEffort?: boolean; taskEffortLevel?: string },
  ) => boolean;
  captureOwner: () => string;
  ownerMatches: (owner: string) => boolean;
  logWarn: (message: string, detail: { sessionId: string; error: string }) => void;
}

export async function recoverScheduledCommittedBinding(
  ports: ScheduledBindingRecoveryPorts,
): Promise<boolean> {
  const { sessionId, rawBaseline, profile, binding } = ports;
  const marked = binding?.recoveryTargetKey;
  if (!binding || !marked) return false;
  const markedAccountId = modelGroupCandidateAccountId(marked);
  if (markedAccountId && (profile.agentDeviceId || !profile.providerId
    || ports.readTaskAccount(profile.providerId) !== markedAccountId)) return false;
  if (!targetMatchesPickedKey(marked, {
    agentKind: profile.agentKind,
    providerId: profile.providerId,
    model: profile.model,
    agentDeviceId: profile.agentDeviceId ?? null,
    ...(markedAccountId ? { accountId: markedAccountId } : {}),
  })) return false;
  const owner = ports.captureOwner();
  let retired = false;
  try {
    retired = await ports.retire(sessionId, rawBaseline, {
      agentKind: makerToDbEngineKind(profile.agentKind),
      providerId: profile.providerId ?? '',
      model: profile.model,
      agentDeviceId: profile.agentDeviceId ?? null,
    });
  } catch (error) {
    ports.logWarn('model group recovery marker reconcile failed', {
      sessionId, error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
  if (retired) {
    if (!ports.ownerMatches(owner)) throw new Error('Account changed during scheduled model selection');
    ports.bind(sessionId, binding.selection, marked, Date.now(), {
      ...(binding.taskEffort ? { taskEffort: true, taskEffortLevel: binding.taskEffortLevel } : {}),
    });
  }
  return true;
}
