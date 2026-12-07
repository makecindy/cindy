import { useMemo, useSyncExternalStore } from 'react';
import { useCCSessions } from '@/hooks/useCCSessions';
import { sessionsStore } from '@/lib/sessionsStore';
import { useCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { useLocalSessionDisplayActivity } from '@/features/cc-agent/hooks/useLocalSessionDisplayActivity';
import { useSessionAttentionKindsWithOrcaLeads } from '@/features/cc-agent/lib/orcaLeadWorkerAttention';
import { usePublishedAutomationScheduleSessionIndex } from '@/features/cc-agent/hooks/useAutomationScheduleSessionIndex';
import { makerChatStore } from '@/lib/makerChatStore';
import { worktreeCreationStore } from '@/lib/worktreeCreationStore';
import type { ProviderView } from '@cindy/model-providers';
import { selectProviderTasks, rankProviderTasks, providerTaskSummary, attributeProviderTask, type ProviderTaskRouteIndex } from './providerTaskRows';

function subscribeExtraStatus(notify: () => void) {
  const offChat = makerChatStore.subscribeAll(notify);
  const offWorktree = worktreeCreationStore.subscribe(notify);
  return () => { offChat(); offWorktree(); };
}

export function useProviderTasksInUse(providerId: string, providers: readonly ProviderView[], index?: ProviderTaskRouteIndex) {
  const { sessions } = useCCSessions({ includeArchived: 'active' });
  const selfDeviceId = useCurrentAuthDeviceId();
  const { displayRunningSessionIds, localActivities } = useLocalSessionDisplayActivity(sessions);
  const attention = useSessionAttentionKindsWithOrcaLeads();
  const schedules = usePublishedAutomationScheduleSessionIndex();
  const matches = useMemo(() => {
    if (!index) return { candidates: selectProviderTasks(sessions, providers, providerId, selfDeviceId), names: new Map<string, string>() };
    const candidates: typeof sessions = [];
    const names = new Map<string, string>();
    const currentIndex = { ...index, selfDeviceId };
    for (const session of sessions) {
      const attribution = attributeProviderTask(session, currentIndex);
      if (attribution?.key !== providerId) continue;
      candidates.push(session);
      if (attribution.modelName) names.set(session.id, attribution.modelName);
    }
    return { candidates, names };
  }, [sessions, providers, providerId, selfDeviceId, index]);
  const { candidates, names } = matches;
  // The sidebar also projects pending issue cards and worktree creation/failure.
  // Subscribe once for the selected provider rather than mounting a listener per row.
  const getExtraStatus = useMemo(() => {
    let previous = '';
    let result = new Map<string, { pendingIssueConfirm: boolean; worktreeStatus?: 'creating' | 'failed' }>();
    return () => {
      const values = candidates.map(session => {
        const issue = !session.remoteHostId && makerChatStore.hasPendingIssueConfirm(session.id);
        const worktree = worktreeCreationStore.get(session.id)?.status;
        return (issue ? 1 : 0) + (worktree === 'creating' ? 2 : worktree === 'failed' ? 4 : 0);
      });
      const fingerprint = values.join('');
      if (fingerprint !== previous) {
        previous = fingerprint;
        result = new Map(candidates.flatMap((session, index) => {
          const value = values[index];
          return value ? [[session.id, { pendingIssueConfirm: Boolean(value & 1), worktreeStatus: value & 2 ? 'creating' : value & 4 ? 'failed' : undefined }]] : [];
        }));
      }
      return result;
    };
  }, [candidates]);
  const localStatus = useSyncExternalStore(subscribeExtraStatus, getExtraStatus, getExtraStatus);
  const rows = useMemo(() => rankProviderTasks(candidates, displayRunningSessionIds, localActivities, attention, schedules, localStatus).map(row => ({ ...row, modelName: names.get(row.session.id) })), [candidates, displayRunningSessionIds, localActivities, attention, schedules, localStatus, names]);
  // The hook already subscribes to this bucket. Check the raw cache, not the
  // filtered provider candidates or the snapshot with optimistic creation previews.
  const truncated = sessionsStore.isAtLimit('active');
  return useMemo(() => ({ rows, summary: providerTaskSummary(rows, truncated) }), [rows, truncated]);
}
