import { useLayoutEffect, useMemo, useState } from 'react';
import type { Session } from '@/lib/ccAgent.types';
import { projectIdentityKeyForSession } from '../lib/projectGrouping';
import { sessionCreatedMs } from '../lib/dateSessionGrouping';
import { getMainListEntrySessions, type MainListEntry } from '../lib/mainListModel';
import { applyProjectOrderHold, getSelectedDraftProjectKey, subscribeProjectOrderHold } from '../lib/projectOrderHold';
import { sessionRowKey } from '../sidebar/sessionRowKey';

interface ProjectOrderHold {
  holdId: number;
  rowKey: string;
  scope: string;
  heldAt: number;
  heldKeys: string[];
  activeProjectKey: string | null;
  viewedRowKey: string | undefined;
  rows: Set<string>;
}

function viewedProjectKey(entries: MainListEntry[], sessions: readonly Session[], viewedRowKey: string) {
  for (const entry of entries) {
    if (entry.kind === 'automations-group' || entry.kind === 'automation-group') continue;
    if (getMainListEntrySessions(entry).some(row => sessionRowKey(row) === viewedRowKey)) {
      return entry.kind === 'project' ? entry.project.projectKey : null;
    }
  }
  const session = sessions.find(row => sessionRowKey(row) === viewedRowKey);
  if (!session) return undefined;
  if (!session.companion?.taskProjectDir && (session.workspaceKind === 'dialogue' || ('dialogueId' in session && session.dialogueId))) return null;
  return projectIdentityKeyForSession(session);
}

function shouldRelease(
  hold: ProjectOrderHold,
  projectKey: string | null | undefined,
  comparisonKey: (key: string) => string,
  scope: string,
  entries: MainListEntry[],
) {
  if (scope !== hold.scope) return true;
  if (projectKey !== undefined) {
    const baseline = hold.activeProjectKey;
    const changed = projectKey === null || baseline === null
      ? projectKey !== baseline
      : comparisonKey(projectKey) !== comparisonKey(baseline);
    if (changed) return true;
  }
  return entries.some(entry => getMainListEntrySessions(entry).some(row =>
    !hold.rows.has(sessionRowKey(row)) && (row.deviceLinkDeviceId || sessionCreatedMs(row) > hold.heldAt),
  ));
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
    const projectKey = viewedRowKey ? viewedProjectKey(entries, sessions, viewedRowKey) : undefined;
    if (viewedRowKey && viewedRowKey !== hold.viewedRowKey && projectKey === undefined) return true;
    return shouldRelease(hold, projectKey, comparisonKey, scope, entries);
  }, [entries, sessions, hold, scope, viewedRowKey, comparisonKey]);
  if (released) setHold(null);
  else if (hold && viewedRowKey !== hold.viewedRowKey) setHold({ ...hold, viewedRowKey });

  useLayoutEffect(() => subscribeProjectOrderHold({
    archive(rowKey, holdId) {
      const target = entries.find(entry => entry.kind === 'project' && entry.project.sessions.some(row => sessionRowKey(row) === rowKey));
      if (target?.kind !== 'project') return;
      const viewedKey = viewedRowKey ? viewedProjectKey(entries, sessions, viewedRowKey) : undefined;
      const draftKey = viewedRowKey ? undefined : getSelectedDraftProjectKey();
      const heldAt = Date.now();
      const rows = new Set(entries.flatMap(entry => getMainListEntrySessions(entry).map(sessionRowKey)));
      setHold(current => {
        const projects = applyProjectOrderHold(entries, current?.heldKeys, comparisonKey).filter(entry => entry.kind === 'project');
        if (projects.length < 2) return current;
        const initialProjectKey = draftKey !== undefined ? draftKey : target.project.projectKey;
        const activeProjectKey = viewedKey !== undefined
          ? viewedKey
          : current ? current.activeProjectKey : initialProjectKey;
        return {
          holdId,
          rowKey,
          scope,
          heldAt,
          heldKeys: projects.map(entry => entry.project.projectKey),
          activeProjectKey,
          viewedRowKey,
          rows,
        };
      });
    },
    rollback(holdId) {
      setHold(current => current?.holdId === holdId ? null : current);
    },
    release(rowKey) {
      setHold(current => current?.rowKey === rowKey ? null : current);
    },
    select(projectKey, explicit) {
      setHold(current => {
        if (!current) return null;
        if (!explicit) return { ...current, activeProjectKey: projectKey };
        return shouldRelease(current, projectKey, comparisonKey, scope, entries) ? null : current;
      });
    },
  }), [entries, sessions, scope, viewedRowKey, comparisonKey]);
  return released ? undefined : hold?.heldKeys;
}
