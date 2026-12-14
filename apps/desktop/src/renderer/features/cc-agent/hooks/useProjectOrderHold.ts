import { useLayoutEffect, useMemo, useState } from 'react';
import { getMainListEntrySessions, type MainListEntry } from '../lib/mainListModel';
import { applyProjectOrderHold, subscribeProjectOrderHold } from '../lib/projectOrderHold';
import { sessionRowKey } from '../sidebar/sessionRowKey';

interface ProjectOrderHold {
  scope: string;
  heldKeys: string[];
  projectKey: string;
  viewedId: string | undefined;
  rows: Set<string>;
}

function viewedProjectKey(entries: MainListEntry[], viewedId?: string) {
  if (!viewedId || viewedId === 'new') return;
  for (const entry of entries) {
    if (entry.kind === 'project' && entry.project.sessions.some(row => row.id === viewedId)) {
      return entry.project.projectKey;
    }
  }
}

export function useProjectOrderHold(entries: MainListEntry[], scope: string, viewedId?: string) {
  const [hold, setHold] = useState<ProjectOrderHold | null>(null);
  const released = useMemo(() => {
    if (!hold) return false;
    if (scope !== hold.scope) return true;
    if (viewedId && viewedId !== 'new' && viewedId !== hold.viewedId &&
      viewedProjectKey(entries, viewedId) !== hold.projectKey) return true;
    return entries.some(entry => getMainListEntrySessions(entry).some(row => !hold.rows.has(sessionRowKey(row))));
  }, [entries, hold, scope, viewedId]);
  if (released) setHold(null);

  useLayoutEffect(() => subscribeProjectOrderHold({
    archive(rowKey) {
      const projects = applyProjectOrderHold(entries, hold?.heldKeys).filter(entry => entry.kind === 'project');
      const target = projects.find(entry => entry.project.sessions.some(row => sessionRowKey(row) === rowKey));
      if (!target || projects.length < 2) return;
      const next = {
        scope,
        heldKeys: projects.map(entry => entry.project.projectKey),
        projectKey: viewedProjectKey(entries, viewedId) ?? hold?.projectKey ?? target.project.projectKey,
        viewedId,
        rows: new Set(entries.flatMap(entry => getMainListEntrySessions(entry).map(sessionRowKey))),
      };
      setHold(next);
      return () => setHold(current => current === next ? hold : current);
    },
    select(projectKey) {
      setHold(current => current && current.projectKey !== projectKey ? null : current);
    },
  }), [entries, hold, scope, viewedId]);
  return released ? undefined : hold?.heldKeys;
}
