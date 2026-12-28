import { useContext, useEffect } from 'react';
import { UNSAFE_DataRouterContext, UNSAFE_LocationContext, UNSAFE_NavigationContext } from 'react-router-dom';
import { isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { isTeamEnableRunForSession, orcaTeamEnableRuns } from './orcaTeamEnableRun';

export type OrcaTeamRestoreTarget =
  | { kind: 'new-task'; draftKey: string }
  | { kind: 'enable-team'; leadSessionId: string }
  | { kind: 'append-team'; leadSessionId: string; teamId: string }
  | { kind: 'progress'; leadSessionId: string; runId: string; teamId?: string };

type OrcaTeamRestore = OrcaTeamRestoreTarget & { owner: DataOwnerGeneration };
const consumed = new WeakSet<OrcaTeamRestore>();

export function useOrcaTeamSettingsRestore(
  matches: (target: OrcaTeamRestoreTarget) => boolean,
  restore: (target: OrcaTeamRestoreTarget) => void,
) {
  const location = useContext(UNSAFE_LocationContext)?.location;
  const router = useContext(UNSAFE_DataRouterContext)?.router;
  const navigation = useContext(UNSAFE_NavigationContext);
  useEffect(() => {
    const target = location?.state?.restoreOrcaTeam as OrcaTeamRestore | undefined;
    if (!location || !target?.owner || consumed.has(target) || !navigation || isSidebarWindow()
      || !matches(target)) return;
    if (router && (router.state.location.key !== location.key || router.state.navigation.state !== 'idle')) return;

    consumed.add(target);
    const state = { ...location.state, restoreOrcaTeam: undefined };
    const path = { pathname: location.pathname, search: location.search, hash: location.hash };
    if (router) void router.navigate(path, { replace: true, state });
    else navigation.navigator.replace(path, state);

    if (isDataOwnerGenerationCurrent(target.owner)) restore(target);
  }, [location, router, navigation, matches, restore]);
}

export function restoreRunningOrcaTeam(target: Extract<OrcaTeamRestoreTarget, { kind: 'progress' }>, viewId: string) {
  const run = orcaTeamEnableRuns.getSnapshot().runs.find(run => run.id === target.runId
    && isTeamEnableRunForSession(run, target.leadSessionId, null) && run.appendTeam?.id === target.teamId
    && run.queue.getSnapshot().status === 'running' && !run.queue.isStopped());
  if (run) orcaTeamEnableRuns.view(run, viewId);
}
