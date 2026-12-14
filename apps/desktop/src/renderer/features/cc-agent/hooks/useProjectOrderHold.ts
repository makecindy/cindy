import { useLayoutEffect, useMemo, useState } from 'react';
import type { Session } from '@/lib/ccAgent.types';
import { projectIdentityKeyForSession } from '../lib/projectGrouping';
import { sessionCreatedMs } from '../lib/dateSessionGrouping';
import { getMainListEntrySessions, type MainListEntry } from '../lib/mainListModel';
import { applyProjectOrderHold, getSelectedDraftProjectKey, subscribeProjectOrderHold } from '../lib/projectOrderHold';
import { sessionRowKey } from '../sidebar/sessionRowKey';

interface ProjectOrderHold {
  scope: string;
  heldAt: number;
  heldKeys: string[];
  projectKey: string;
  viewedRowKey: string | undefined;
  rows: Set<string>;
}

function viewedProjectKey(entries: MainListEntry[], sessions: readonly Session[], viewedRowKey: string) {
  for (const entry of entries) {
    if (entry.kind === 'project' && entry.project.sessions.some(row => sessionRowKey(row) === viewedRowKey)) {
      return entry.project.projectKey;
    }
  }
  const session = sessions.find(row => sessionRowKey(row) === viewedRowKey);
  return session && projectIdentityKeyForSession(session);
}

export function useProjectOrderHold(
  entries: MainListEntry[],
  scope: string,
  comparisonKey: (key: string) => string,
  sessions: readonly Session[],
  viewedId?: string,
  viewedDeviceId?: string,
) {
  const viewedRowKey = viewedId && viewedId !== 'new'
    ? sessionRowKey({ id: viewedId, deviceLinkDeviceId: viewedDeviceId })
    : undefined;
  const [hold, setHold] = useState<ProjectOrderHold | null>(null);
  const released = useMemo(() => {
    if (!hold) return false;
    if (scope !== hold.scope) return true;
    const viewedKey = viewedRowKey ? viewedProjectKey(entries, sessions, viewedRowKey) : getSelectedDraftProjectKey();
    if (viewedKey && comparisonKey(viewedKey) !== comparisonKey(hold.projectKey)) return true;
    if (viewedRowKey && !viewedKey && viewedRowKey !== hold.viewedRowKey) return true;
    return entries.some(entry => getMainListEntrySessions(entry).some(row =>
      !hold.rows.has(sessionRowKey(row)) && sessionCreatedMs(row) > hold.heldAt,
    ));
  }, [entries, sessions, hold, scope, viewedRowKey, comparisonKey]);
  if (released) setHold(null);

  useLayoutEffect(() => subscribeProjectOrderHold({
    archive(rowKey) {
      const projects = applyProjectOrderHold(entries, hold?.heldKeys, comparisonKey).filter(entry => entry.kind === 'project');
      const target = projects.find(entry => entry.project.sessions.some(row => sessionRowKey(row) === rowKey));
      if (!target || projects.length < 2) return;
      const activeProjectKey = viewedRowKey ? viewedProjectKey(entries, sessions, viewedRowKey) : getSelectedDraftProjectKey();
      const next = {
        scope,
        heldAt: Date.now(),
        heldKeys: projects.map(entry => entry.project.projectKey),
        projectKey: activeProjectKey ?? hold?.projectKey ?? target.project.projectKey,
        viewedRowKey,
        rows: new Set(entries.flatMap(entry => getMainListEntrySessions(entry).map(sessionRowKey))),
      };
      setHold(next);
      return () => setHold(current => current === next ? hold : current);
    },
    select(projectKey) {
      setHold(current => current && (!projectKey || comparisonKey(current.projectKey) !== comparisonKey(projectKey))
        ? null : current);
    },
  }), [entries, sessions, hold, scope, viewedRowKey, comparisonKey]);
  return released ? undefined : hold?.heldKeys;
}
