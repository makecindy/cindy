import { useMemo, useSyncExternalStore } from 'react';
import { useCCSessions } from '@/hooks/useCCSessions';
import { useMinuteClock } from '@/hooks/useMinuteClock';
import { useWindowShown } from '@/hooks/useWindowVisible';
import { useModelGroups } from '@/features/model-groups/modelGroupsClient';
import { sessionsStore } from '@/lib/sessionsStore';
import { useCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { useLocalSessionDisplayActivity } from '@/features/cc-agent/hooks/useLocalSessionDisplayActivity';
import { useSessionAttentionKindsWithOrcaLeads } from '@/features/cc-agent/lib/orcaLeadWorkerAttention';
import { usePublishedAutomationScheduleSessionIndex } from '@/features/cc-agent/hooks/useAutomationScheduleSessionIndex';
import { makerChatStore, type AgentSwitchIntentRecord } from '@/lib/makerChatStore';
import { worktreeCreationStore } from '@/lib/worktreeCreationStore';
import type { ProviderView } from '@cindy/model-providers';
import { modelGroupSourceKey, type ModelGroupSourceRoute } from '../../../shared/modelGroups';
import { localProviderTaskIndex, rankProviderTasks, providerTaskSummary, attributeProviderTask, providerTaskKey, providerTaskAutoRouteSelection, providerTaskPendingLocalRouteSelection, providerTaskModels, resolveProviderTaskNextTurn, type ProviderTaskAttribution, type ProviderTaskRow, type ProviderTaskRouteIndex, type ProviderTaskUsage } from './providerTaskRows';

interface ProviderTaskLocalDetails {
  pendingIssueConfirm: boolean;
  worktreeStatus?: 'creating' | 'failed';
  switchIntent: AgentSwitchIntentRecord | null;
}

const unsubscribeNothing = () => () => undefined;

function subscribeExtraStatus(notify: () => void) {
  const offChat = makerChatStore.subscribeAll(notify);
  const offWorktree = worktreeCreationStore.subscribe(notify);
  return () => { offChat(); offWorktree(); };
}

export function useProviderTasksInUse(providerId: string, providers: readonly ProviderView[], index?: ProviderTaskRouteIndex) {
  const key = index ? providerId : providerTaskKey(null, providerId);
  const { usages, truncated } = useProviderTaskUsages(index, key, providers);
  return useMemo(() => usages.get(key) ?? { rows: [], summary: providerTaskSummary([], truncated) }, [usages, key, truncated]);
}

export function useRouteProviderTasks(route: ModelGroupSourceRoute, index: ProviderTaskRouteIndex) {
  const { usages, rows, truncated } = useProviderTaskUsages(index, null, index.local, route);
  const total = useMemo(() => ({ rows, summary: providerTaskSummary(rows, truncated) }), [rows, truncated]);
  return { usages, total };
}

function useProviderTaskUsages(
  index: ProviderTaskRouteIndex | undefined,
  providerKey: string | null,
  providers: readonly ProviderView[],
  route?: ModelGroupSourceRoute,
) {
  const { sessions } = useCCSessions({ includeArchived: 'active' });
  const selfDeviceId = useCurrentAuthDeviceId();
  const { displayRunningSessionIds, localActivities } = useLocalSessionDisplayActivity(sessions);
  const attention = useSessionAttentionKindsWithOrcaLeads();
  const schedules = usePublishedAutomationScheduleSessionIndex();
  const shown = useWindowShown();
  const currentIndex = useMemo(() => index ? { ...index, selfDeviceId }
    : localProviderTaskIndex(providers, providerKey ?? '', selfDeviceId), [index, providers, providerKey, selfDeviceId]);
  const routeSources = useMemo(() => route ? new Set(route.sources.map(modelGroupSourceKey)) : undefined, [route?.sources]);
  const { candidates, attributions } = useMemo(() => {
    const attributions = new Map<string, ProviderTaskAttribution>();
    const candidates: typeof sessions = [];
    if (providerKey === '') return { candidates, attributions };
    for (const session of sessions) {
      if (providerKey === null) {
        const binding = session.modelGroupBinding;
        if (!binding || (binding.selection.deviceId && binding.selection.deviceId !== selfDeviceId)) continue;
        if ((binding.parentId ?? binding.selection.id) !== route?.id) continue;
      }
      const attribution = attributeProviderTask(session, currentIndex, routeSources);
      if (!attribution || (providerKey !== null && attribution.key !== providerKey)) continue;
      candidates.push(session);
      attributions.set(session.id, attribution);
    }
    return { candidates, attributions };
  }, [sessions, providerKey, route?.id, routeSources, selfDeviceId, currentIndex]);
  const watchRoutes = shown && candidates.some(session => providerTaskAutoRouteSelection(session, selfDeviceId)
    || providerTaskPendingLocalRouteSelection(session, selfDeviceId));
  const { config } = useModelGroups(watchRoutes, { includeHidden: true });
  const routeTime = useMinuteClock(watchRoutes && config.routes.some(route => route.exceptions?.some(exception => exception.when.type === 'hours')));
  const getLocalDetails = useMemo(() => {
    let previous = new Map<string, ProviderTaskLocalDetails>();
    return () => {
      const details = candidates.map(session => {
        const worktree = worktreeCreationStore.get(session.id)?.status;
        return {
          pendingIssueConfirm: !session.remoteHostId && makerChatStore.hasPendingIssueConfirm(session.id),
          worktreeStatus: worktree === 'creating' || worktree === 'failed' ? worktree : undefined,
          switchIntent: makerChatStore.getAgentSwitchIntent(session.id),
        };
      });
      const changed = candidates.length !== previous.size || candidates.some((session, position) => {
        const before = previous.get(session.id);
        const after = details[position];
        return !before || before.pendingIssueConfirm !== after.pendingIssueConfirm
          || before.worktreeStatus !== after.worktreeStatus || before.switchIntent !== after.switchIntent;
      });
      if (changed) previous = new Map(candidates.map((session, position) => [session.id, details[position]]));
      return previous;
    };
  }, [candidates]);
  const localDetails = useSyncExternalStore(shown && candidates.length > 0 ? subscribeExtraStatus : unsubscribeNothing, getLocalDetails, getLocalDetails);
  const { rowsByProvider, rows } = useMemo(() => {
    const rowsByProvider = new Map<string, ProviderTaskRow[]>();
    const rows: ProviderTaskRow[] = [];
    for (const row of rankProviderTasks(candidates, displayRunningSessionIds, localActivities, attention, schedules, localDetails)) {
      const attribution = attributions.get(row.session.id);
      if (!attribution) continue;
      const nextTurn = resolveProviderTaskNextTurn(row.session, currentIndex, config, localDetails.get(row.session.id)?.switchIntent ?? null, routeTime || undefined);
      const entry: ProviderTaskRow = {
        ...row, pluginEngine: attribution.pluginEngine,
        ...(routeSources ? { routeSourceKey: attribution.key } : {}),
        ...providerTaskModels(row.session, attribution.modelName, nextTurn),
      };
      rows.push(entry);
      const providerRows = rowsByProvider.get(attribution.key);
      if (providerRows) providerRows.push(entry);
      else rowsByProvider.set(attribution.key, [entry]);
    }
    return { rowsByProvider, rows };
  }, [candidates, displayRunningSessionIds, localActivities, attention, schedules, localDetails, attributions, currentIndex, config, routeTime, routeSources]);
  const truncated = sessionsStore.isAtLimit('active');
  const usages = useMemo(() => new Map<string, ProviderTaskUsage>(
    Array.from(rowsByProvider, ([key, rows]) => [key, { rows, summary: providerTaskSummary(rows, truncated) }]),
  ), [rowsByProvider, truncated]);
  return { usages, rows, truncated };
}
