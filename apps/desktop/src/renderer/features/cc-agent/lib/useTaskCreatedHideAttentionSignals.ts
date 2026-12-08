import { useMemo } from 'react';
import { useRemoteFailedScheduleRows } from '@/features/device-link/remoteProjectsStore';
import {
  remoteActionableActivityKey,
  useActionableRemoteSessionActivities,
} from '@/features/device-link/remoteSessionActivityStore';
import { useFailedWorktreeSessionIds } from '@/lib/worktreeCreationStore';
import { useActionableAgentIslandActivities } from '@/state/agentIslandActivity';
import { useLocalFailedScheduleSessionIds } from '../hooks/useAutomationScheduleSessionIndex';
import { usePendingIssueConfirmSessionIds } from '../sidebar/useSidebarIssueConfirm';
import {
  useActionableAttentionKindsWithOrcaLeads,
  useOrcaLeadWorkerAttention,
  useRemoteOrcaQuestionLeadRows,
} from './orcaLeadWorkerAttention';
import type { SidebarTaskAttentionSignals } from './sidebarTaskFilters';

export function useTaskCreatedHideAttentionSignals(
  enabled: boolean,
): SidebarTaskAttentionSignals | undefined {
  const attentionKinds = useActionableAttentionKindsWithOrcaLeads(enabled);
  const orcaLeadAttentionKinds = useOrcaLeadWorkerAttention(enabled);
  const localFailedSchedules = useLocalFailedScheduleSessionIds(enabled);
  const localActivities = useActionableAgentIslandActivities(enabled);
  const remoteActivities = useActionableRemoteSessionActivities(enabled);
  const remoteWaitingRows = useRemoteOrcaQuestionLeadRows(enabled);
  const remoteFailedScheduleRows = useRemoteFailedScheduleRows(enabled);
  const failedWorktreeSessionIds = useFailedWorktreeSessionIds(enabled);
  const pendingIssueConfirmSessionIds = usePendingIssueConfirmSessionIds(enabled);

  return useMemo<SidebarTaskAttentionSignals | undefined>(() => {
    if (!enabled) return undefined;
    return {
      attentionKinds,
      orcaLeadAttentionKinds,
      urgentSessionIds: localFailedSchedules,
      localActivities,
      remoteActivities: (sessionId, deviceId) =>
        remoteActivities.get(remoteActionableActivityKey(sessionId, deviceId)),
      remoteWaitingRows,
      remoteFailedScheduleRows,
      failedWorktreeSessionIds,
      pendingIssueConfirmSessionIds,
    };
  }, [
    enabled,
    attentionKinds,
    orcaLeadAttentionKinds,
    localFailedSchedules,
    localActivities,
    remoteActivities,
    remoteWaitingRows,
    remoteFailedScheduleRows,
    failedWorktreeSessionIds,
    pendingIssueConfirmSessionIds,
  ]);
}
