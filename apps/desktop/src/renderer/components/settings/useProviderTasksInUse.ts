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
import { selectProviderTasks, rankProviderTasks, providerTaskSummary, attributeProviderTask, providerTaskKey, type ProviderTaskAttribution, type ProviderTaskRow, type ProviderTaskRouteIndex, type ProviderTaskUsage } from './providerTaskRows';

function subscribeExtraStatus(notify: () => void) {
  const offChat = makerChatStore.subscribeAll(notify);
  const offWorktree = worktreeCreationStore.subscribe(notify);
  return () => { offChat(); offWorktree(); };
}

export function useProviderTasksInUse(providerId: string, providers: readonly ProviderView[], index?: ProviderTaskRouteIndex) {
  const key = index ? providerId : providerTaskKey(null, providerId);
  const { usages, truncated } = useProviderTaskUsages(index, key, providers, providerId);
  return useMemo(() => usages.get(key) ?? { rows: [], summary: providerTaskSummary([], truncated) }, [usages, key, truncated]);
}

export function useRouteProviderTasks(routeId: string, index: ProviderTaskRouteIndex) {
  return useProviderTaskUsages(index, null, index.local, routeId).usages;
}

function useProviderTaskUsages(
  index: ProviderTaskRouteIndex | undefined,
  providerKey: string | null,
  providers: readonly ProviderView[],
  providerOrRouteId: string,
) {
  const { sessions } = useCCSessions({ includeArchived: 'active' });
  const selfDeviceId = useCurrentAuthDeviceId();
  const { displayRunningSessionIds, localActivities } = useLocalSessionDisplayActivity(sessions);
  const attention = useSessionAttentionKindsWithOrcaLeads();
  const schedules = usePublishedAutomationScheduleSessionIndex();
  const { candidates, attributions } = useMemo(() => {
    const attributions = new Map<string, ProviderTaskAttribution>();
    if (!index && providerKey !== null) {
      const candidates = selectProviderTasks(sessions, providers, providerOrRouteId, selfDeviceId);
      for (const session of candidates) attributions.set(session.id, { key: providerKey });
      return { candidates, attributions };
    }
    const candidates: typeof sessions = [];
    if (!index) return { candidates, attributions };
    const currentIndex = { ...index, selfDeviceId };
    for (const session of sessions) {
      if (providerKey === null) {
        const binding = session.modelGroupBinding;
        if (!binding || (binding.selection.deviceId && binding.selection.deviceId !== selfDeviceId)) continue;
        if ((binding.parentId ?? binding.selection.id) !== providerOrRouteId) continue;
      }
      const attribution = attributeProviderTask(session, currentIndex);
      if (!attribution || (providerKey !== null && attribution.key !== providerKey)) continue;
      candidates.push(session);
      attributions.set(session.id, attribution);
    }
    return { candidates, attributions };
  }, [sessions, providers, providerKey, providerOrRouteId, selfDeviceId, index]);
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
  const rowsByProvider = useMemo(() => {
    const rowsByProvider = new Map<string, ProviderTaskRow[]>();
    const rows = rankProviderTasks(candidates, displayRunningSessionIds, localActivities, attention, schedules, localStatus);
    for (const row of rows) {
      const attribution = attributions.get(row.session.id);
      if (!attribution) continue;
      const entry = { ...row, modelName: attribution.modelName };
      const providerRows = rowsByProvider.get(attribution.key);
      if (providerRows) providerRows.push(entry);
      else rowsByProvider.set(attribution.key, [entry]);
    }
    return rowsByProvider;
  }, [candidates, displayRunningSessionIds, localActivities, attention, schedules, localStatus, attributions]);
  const truncated = sessionsStore.isAtLimit('active');
  const usages = useMemo(() => new Map<string, ProviderTaskUsage>(
    Array.from(rowsByProvider, ([key, rows]) => [key, { rows, summary: providerTaskSummary(rows, truncated) }]),
  ), [rowsByProvider, truncated]);
  return { usages, truncated };
}
