import { makerToDbEngineKind } from '../../shared/agentKindConversion';
import {
  modelGroupCandidateAccountId, modelGroupCandidateBaseKey, modelGroupCandidateKey,
  type ModelGroupCandidate, type ModelGroupSelection,
} from '../../shared/modelGroups';
import { ScheduledModelSelectionBusyError } from '../maker-ipc/modelSelectionBusyError.js';
import { targetMatchesPickedKey, type ModelGroupPendingAlignment, type ModelGroupSessionBinding } from './sessionBindings';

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
  nativeSessionId?: string | null;
  readTaskAccount: (providerId: string, nativeSessionId?: string | null) => string | undefined;
  readNativeAccount?: (providerId: string, nativeSessionId: string) => string | undefined;
  retire: (
    sessionId: string,
    expectedBaseline: string,
    target: {
      agentKind: ReturnType<typeof makerToDbEngineKind>;
      providerId: string;
      model: string;
      agentDeviceId: string | null;
    },
    assertCurrent?: () => void,
  ) => Promise<boolean>;
  assertCurrent?: () => void;
  bind: (
    sessionId: string,
    selection: ModelGroupSelection,
    pickedKey: string,
    now: number,
    options: {
      taskEffort?: boolean;
      taskEffortLevel?: string;
      completeAlignment?: ModelGroupPendingAlignment;
      preserveAlignment?: ModelGroupPendingAlignment;
    },
  ) => boolean;
  readBinding?: () => ModelGroupSessionBinding | null;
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
  const readAccount = (providerId: string) => ports.nativeSessionId && ports.readNativeAccount
    ? ports.readNativeAccount(providerId, ports.nativeSessionId)
    : ports.readTaskAccount(providerId, ports.nativeSessionId);
  const markedAccountId = modelGroupCandidateAccountId(marked);
  if (markedAccountId && (profile.agentDeviceId || !profile.providerId
    || readAccount(profile.providerId) !== markedAccountId)) return false;
  if (!targetMatchesPickedKey(marked, {
    agentKind: profile.agentKind,
    providerId: profile.providerId,
    model: profile.model,
    agentDeviceId: profile.agentDeviceId ?? null,
    ...(markedAccountId ? { accountId: markedAccountId } : {}),
  })) return false;
  if (!markedAccountId && profile.providerId) {
    const rawKind = profile.agentKind === 'claude-code' ? 'cc' : profile.agentKind;
    const kind = rawKind === 'cc' || rawKind === 'codex' || rawKind === 'pi' || rawKind === 'acp' ? rawKind : null;
    const liveAccountId = readAccount(profile.providerId);
    if (kind && modelGroupCandidateKey({
      agentKind: kind,
      providerId: profile.providerId,
      model: profile.model,
      agentDeviceId: profile.agentDeviceId || undefined,
      accountId: liveAccountId,
    }) === binding.pickedKey) return false;
  }
  const owner = ports.captureOwner();
  let retired = false;
  try {
    retired = await ports.retire(sessionId, rawBaseline, {
      agentKind: makerToDbEngineKind(profile.agentKind),
      providerId: profile.providerId ?? '',
      model: profile.model,
      agentDeviceId: profile.agentDeviceId ?? null,
    }, ports.assertCurrent);
  } catch (error) {
    ports.logWarn('model group recovery marker reconcile failed', {
      sessionId, error: error instanceof Error ? error.message : String(error),
    });
    throw new ScheduledModelSelectionBusyError('Scheduled model recovery is pending; retry the send');
  }
  ports.assertCurrent?.();
  if (!retired) throw new ScheduledModelSelectionBusyError('Scheduled model recovery is pending; retry the send');
  if (!ports.ownerMatches(owner)) throw new Error('Account changed during scheduled model selection');
  const latest = ports.readBinding ? ports.readBinding() : binding;
  if (!latest || latest.recoveryTargetKey !== marked || latest.pickedKey !== binding.pickedKey) {
    throw new ScheduledModelSelectionBusyError('Scheduled model recovery is pending; retry the send');
  }
  const alignment = latest.alignment;
  const completes = !!alignment && (alignment.targetKey === marked
    || (modelGroupCandidateAccountId(alignment.targetKey) === undefined
      && modelGroupCandidateBaseKey(marked) === alignment.targetKey));
  const bound = ports.bind(sessionId, latest.selection, marked, Date.now(), {
    ...(completes ? { completeAlignment: alignment } : {}),
    ...(alignment && !completes ? { preserveAlignment: alignment } : {}),
    ...(latest.taskEffort ? { taskEffort: true, taskEffortLevel: latest.taskEffortLevel } : {}),
  });
  if (!bound) throw new ScheduledModelSelectionBusyError('Scheduled model recovery is pending; retry the send');
  return true;
}

export function reconcileAlignmentOptions(
  binding: Pick<ModelGroupSessionBinding, 'alignment'>,
  targetKey: string,
): { completeAlignment?: ModelGroupPendingAlignment; preserveAlignment?: ModelGroupPendingAlignment } {
  const alignment = binding.alignment;
  if (!alignment) return {};
  const completes = alignment.targetKey === targetKey
    || (modelGroupCandidateAccountId(alignment.targetKey) === undefined
      && modelGroupCandidateBaseKey(targetKey) === alignment.targetKey);
  return completes ? { completeAlignment: alignment } : { preserveAlignment: alignment };
}

export function reconcileScheduledBindingTarget(args: {
  binding: ModelGroupSessionBinding | null;
  baseline: {
    agentKind: string;
    providerId: string | null;
    model: string;
    agentDeviceId?: string | null;
    accountId?: string | null;
  };
  profile: { agentDeviceId?: string | null };
  candidates: () => ModelGroupCandidate[];
}): string | null {
  const { binding, baseline, profile } = args;
  if (!binding || !baseline.providerId) return null;
  const target = {
    agentKind: baseline.agentKind,
    providerId: baseline.providerId,
    model: baseline.model,
    agentDeviceId: baseline.agentDeviceId !== undefined
      ? baseline.agentDeviceId : (profile.agentDeviceId ?? null),
    ...(baseline.accountId ? { accountId: baseline.accountId } : {}),
  };
  if (targetMatchesPickedKey(binding.pickedKey, target)
    && (baseline.accountId !== null || modelGroupCandidateAccountId(binding.pickedKey) === undefined)) return null;
  const kind = makerToDbEngineKind(baseline.agentKind);
  const canonicalKey = modelGroupCandidateKey({
    agentKind: kind,
    providerId: baseline.providerId,
    model: baseline.model,
    agentDeviceId: target.agentDeviceId ?? undefined,
  });
  let key = canonicalKey;
  if (baseline.accountId) {
    const matches = args.candidates().filter(candidate =>
      modelGroupCandidateBaseKey(modelGroupCandidateKey(candidate)) === modelGroupCandidateBaseKey(canonicalKey));
    const explicitAccount = matches.some(candidate => candidate.accountId === baseline.accountId);
    const accountless = matches.some(candidate => !candidate.accountId);
    if (explicitAccount && (binding.pickedKey !== canonicalKey || !!binding.undoneAlignmentId)) {
      key = modelGroupCandidateKey({
        agentKind: kind,
        providerId: baseline.providerId,
        model: baseline.model,
        agentDeviceId: target.agentDeviceId ?? undefined,
        accountId: baseline.accountId,
      });
    } else if (!accountless && matches.length === 0) {
      key = modelGroupCandidateKey({
        agentKind: kind,
        providerId: baseline.providerId,
        model: baseline.model,
        agentDeviceId: target.agentDeviceId ?? undefined,
        accountId: baseline.accountId,
      });
    }
  }
  return binding.pickedKey === key ? null : key;
}
