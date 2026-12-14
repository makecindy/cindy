import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
import type { Session } from '@/lib/ccAgent.types';
import {
  groupSessions,
  type GroupSessionsOptions,
  type PersistentLocalProject,
  type ProjectGroupsResult,
  type ProjectNode,
} from './projectGrouping';

const ROW_ONLY_FIELDS = new Set([
  'title',
  'preview',
  'summary',
  'totalCostUsd',
  'totalMoney',
  'totalTokenUsage',
  'contextTokens',
  'contextWindow',
  'updatedAt',
  '_count',
]);

function sameGroupingInput(a: Session, b: Session): boolean {
  if (getSessionListActivityAt(a) !== getSessionListActivityAt(b)) return false;
  if (((a._count?.messages ?? 0) === 0) !== ((b._count?.messages ?? 0) === 0)) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (!ROW_ONLY_FIELDS.has(key) && a[key as keyof Session] !== b[key as keyof Session]) {
      return false;
    }
  }
  return true;
}

function samePersistentProjects(
  a: readonly PersistentLocalProject[] | undefined,
  b: readonly PersistentLocalProject[] | undefined,
): boolean {
  return (
    a === b ||
    (!!a &&
      !!b &&
      a.length === b.length &&
      a.every((p, i) => {
        const next = b[i];
        return (
          p.workingDir === next.workingDir &&
          p.lastUsedAt === next.lastUsedAt &&
          p.knownAgentKinds.length === next.knownAgentKinds.length &&
          p.knownAgentKinds.every((kind, j) => kind === next.knownAgentKinds[j])
        );
      }))
  );
}

function sameOptions(a: GroupSessionsOptions, b: GroupSessionsOptions): boolean {
  return (
    a.projectAliases === b.projectAliases &&
    a.remoteProjectAliases === b.remoteProjectAliases &&
    (a.projectAliasMembers === b.projectAliasMembers ||
      (!!a.projectAliasMembers && !!b.projectAliasMembers &&
        a.projectAliasMembers.length === b.projectAliasMembers.length &&
        a.projectAliasMembers.every((member, i) =>
          member === b.projectAliasMembers![i] || sameGroupingInput(member, b.projectAliasMembers![i]),
        ))) &&
    a.includePinnedInProjects === b.includePinnedInProjects &&
    a.includeDraftsInProjects === b.includeDraftsInProjects &&
    a.provisionalDraftTaskId === b.provisionalDraftTaskId &&
    a.localPlatform === b.localPlatform &&
    a.persistentRemoteProjects === b.persistentRemoteProjects &&
    a.includeEmptyRemoteProjects === b.includeEmptyRemoteProjects &&
    samePersistentProjects(a.persistentLocalProjects, b.persistentLocalProjects) &&
    samePersistentProjects(a.registeredLocalProjects, b.registeredLocalProjects)
  );
}

function sameItems(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((item, index) => Object.is(item, b[index]));
}

function sameProject(a: ProjectNode, b: ProjectNode): boolean {
  const keys = Object.keys(a) as (keyof ProjectNode)[];
  return keys.length === Object.keys(b).length && keys.every(key => {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    const before = a[key];
    const after = b[key];
    return Object.is(before, after) ||
      (Array.isArray(before) && Array.isArray(after) && sameItems(before, after));
  });
}

function reuseUnchangedGroups(previous: ProjectGroupsResult, next: ProjectGroupsResult): ProjectGroupsResult {
  const byKey = new Map(previous.projects.map(project => [project.projectKey, project]));
  const projects = next.projects.map(project => {
    const old = byKey.get(project.projectKey);
    return old && sameProject(old, project) ? old : project;
  });
  const result = {
    pinned: sameItems(previous.pinned, next.pinned) ? previous.pinned : next.pinned,
    dialogues: sameItems(previous.dialogues, next.dialogues) ? previous.dialogues : next.dialogues,
    unclassified: sameItems(previous.unclassified, next.unclassified) ? previous.unclassified : next.unclassified,
    projects: sameItems(previous.projects, projects) ? previous.projects : projects,
  };
  return result.projects === previous.projects && result.pinned === previous.pinned &&
    result.dialogues === previous.dialogues && result.unclassified === previous.unclassified
    ? previous
    : result;
}

export function createProjectGroupsSelector() {
  let previous:
    | {
        sessions: readonly Session[];
        options: GroupSessionsOptions;
        result: ProjectGroupsResult;
      }
    | undefined;

  return (
    sessions: readonly Session[],
    options: GroupSessionsOptions = {},
  ): ProjectGroupsResult => {
    let result: ProjectGroupsResult | undefined;
    if (
      previous &&
      sameOptions(previous.options, options) &&
      previous.sessions.length === sessions.length
    ) {
      const replacements = new Map<Session, Session>();
      const reusable = sessions.every((session, i) => {
        const old = previous!.sessions[i];
        if (old === session) return true;
        if (!sameGroupingInput(old, session)) return false;
        replacements.set(old, session);
        return true;
      });
      if (reusable) {
        const replaceRows = (rows: Session[]): Session[] =>
          rows.some((row) => replacements.has(row))
            ? rows.map((row) => replacements.get(row) ?? row)
            : rows;
        const replaceGroups = <T extends { sessions: Session[] }>(groups: T[]): T[] => {
          let changed = false;
          const next = groups.map((group) => {
            const rows = replaceRows(group.sessions);
            if (rows === group.sessions) return group;
            changed = true;
            return { ...group, sessions: rows };
          });
          return changed ? next : groups;
        };
        result =
          replacements.size === 0
            ? previous.result
            : {
                pinned: replaceRows(previous.result.pinned),
                dialogues: replaceRows(previous.result.dialogues),
                unclassified: replaceRows(previous.result.unclassified),
                projects: replaceGroups(previous.result.projects),
              };
      }
    }
    if (!result) {
      const grouped = groupSessions(sessions, options);
      result = previous ? reuseUnchangedGroups(previous.result, grouped) : grouped;
    }
    previous = { sessions, options, result };
    return result;
  };
}
