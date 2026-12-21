import fc from 'fast-check';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const feature = vi.hoisted(() => ({ enabled: true }));
vi.mock('@cindy/maker-shared/cindy-make-feature', async (importOriginal) => ({
  ...await importOriginal<typeof import('@cindy/maker-shared/cindy-make-feature')>(),
  get CINDY_MAKE_ENABLED() { return feature.enabled; },
}));
beforeEach(() => { feature.enabled = true; });

import { LIVE_TASK_PRIORITY } from '../../shared/liveTaskPriority';
import type { Session } from '@/lib/ccAgent.types';
import { compareDialogueSessions } from '../features/cc-agent/sidebar/sections/DialogueSection';
import type { ProjectNode } from '../features/cc-agent/lib/projectGrouping';
import {
  advanceViewedPriorityHold,
  buildMainListEntries,
  dialogueGroupActionSessions,
  getMainListEntrySessions,
  holdViewedPriorityRank,
  sessionPriorityRecencyMs,
  sessionNaturalPriorityRank,
  sessionPriorityRank,
  sortSessionsForMainList,
  partitionCindyMakeSessions,
  onlineDeviceSectionIds,
  hasSettledOnlineDeviceSection,
  splitEntriesByDevice,
  type MainListEntry,
  type MainListPriorityContext,
} from '../features/cc-agent/lib/mainListModel';
import {
  getAutomationSidebarGroupInfo,
  groupAutomationSidebarEntries,
} from '../features/cc-agent/lib/automationSidebarGrouping';
import { sessionRowKey } from '../features/cc-agent/sidebar/sessionRowKey';

let seq = 0;
function session(overrides: Partial<Session> & { updatedAt: string }): Session {
  seq += 1;
  return {
    id: `s${seq}`,
    userId: 'u',
    title: `session ${seq}`,
    workingDir: null,
    workspaceKind: 'dialogue',
    model: 'm',
    effort: 'high',
    permissionMode: 'ask',
    providerId: null,
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 0,
    fastMode: false,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: null,
    status: 'active',
    agentKind: 'cc',
    createdAt: overrides.updatedAt,
    ...overrides,
  } as Session;
}

function project(key: string, sessions: Session[]): ProjectNode {
  return {
    projectKey: `local:${key}`,
    workingDir: key,
    displayName: key,
    scope: 'local',
    sessions,
    latestActivityAt: sessions[0]?.updatedAt ?? null,
  } as unknown as ProjectNode;
}

function labels(entries: MainListEntry[]): string[] {
  return entries.map((entry) =>
    entry.kind === 'project'
      ? `p:${entry.project.displayName}`
      : entry.kind === 'dialogue-group'
        ? 'dlg-group'
        : entry.kind === 'automation-group'
          ? `auto:${entry.group.title}`
          : entry.kind === 'cindy-make-group'
            ? 'cindy-make-group'
            : entry.kind === 'automations-group'
              ? `automations:${entry.sessions.map((session) => session.title).join(',')}`
              : entry.kind === 'im-group'
                ? `im:${entry.sessions.map((session) => session.title).join(',')}`
                : entry.kind === 'plugin-group'
                  ? 'plugin-group'
                  : `s:${entry.session.title}`,
  );
}

const NO_PRIORITY = {
  runningSessionIds: new Set<string>(),
  attentionSessionIds: new Set<string>(),
};

describe('Cindy Make sidebar group', () => {
  it('preserves empty saved projects and ordinary tasks in mixed projects while disabled', () => {
    feature.enabled = false;
    const updatedAt = '2026-10-12T00:00:00Z';
    const hidden = session({ id: 'make', source: 'cindy-make', updatedAt });
    const ordinary = session({ id: 'ordinary', source: 'desktop', updatedAt });
    const saved = project('saved', []);
    const mixed = project('mixed', [hidden, ordinary]);
    const entries = buildMainListEntries({
      projects: [saved, mixed], dialogues: [], unclassified: [], groupBy: 'project',
      groupDialogue: false, sortBy: 'recency', manualProjectOrder: [],
    });
    expect(entries.map(entry => entry.kind === 'project' ? entry.project.projectKey : entry.kind).sort()).toEqual(['local:mixed', 'local:saved']);
    expect(entries.flatMap(getMainListEntrySessions)).toEqual([ordinary]);
    expect(mixed.sessions).toEqual([hidden, ordinary]);
  });
  it.each(['project', 'flat'] as const)('hides all Make sources and their projects in %s mode when disabled', (groupBy) => {
    feature.enabled = false;
    const updatedAt = '2026-10-12T00:00:00Z';
    const make = session({ id: 'make', source: 'cindy-make', updatedAt });
    const merge = session({ id: 'merge', source: 'cindy-make-merge', updatedAt });
    const ordinary = session({ id: 'ordinary', title: 'Ordinary', source: 'desktop', updatedAt });
    const entries = buildMainListEntries({
      projects: [project('make', [make])], dialogues: [ordinary], unclassified: [merge],
      groupBy, groupDialogue: false, sortBy: 'recency', manualProjectOrder: [],
    });
    expect(labels(entries)).toEqual(['s:Ordinary']);
    expect(getMainListEntrySessions(entries[0])).toEqual([ordinary]);
  });
  it('groups a distinct upstream-merge source alongside personal-feature tasks', () => {
    const merge = session({ source: 'cindy-make-merge', workingDir: '/managed/merge-worktrees/abcd', workspaceKind: 'project', updatedAt: '2026-09-17T00:00:00Z' });
    const normal = session({ source: 'cindy-make', workingDir: '/managed/worktrees/efgh', workspaceKind: 'project', updatedAt: '2026-09-17T00:00:00Z' });
    const result = partitionCindyMakeSessions({ projects: [], dialogues: [], unclassified: [merge, normal] });
    expect(result.cindyMake).toEqual([merge, normal]);
    expect(result.unclassified).toEqual([]);
    expect(merge.source).toBe('cindy-make-merge');
  });
  const make = (id: string, updatedAt: string, extra: Partial<Session> = {}) =>
    session({
      id,
      updatedAt,
      title: id,
      source: 'cindy-make',
      workspaceKind: 'project',
      workingDir: '/managed/worktrees/' + id,
      ...extra,
    });

  it.each(['project', 'flat'] as const)(
    'collects different worktrees and newly preparing tasks under one root in %s mode',
    (groupBy) => {
      const first = make('first', '2026-09-17T01:00:00Z');
      const second = make('second', '2026-09-17T02:00:00Z');
      const waiting = make('waiting', '2026-09-17T03:00:00Z', { workingDir: null });
      const ordinary = session({ updatedAt: '2026-09-17T00:00:00Z', title: 'Cindy Make' });
      const entries = buildMainListEntries({
        projects: [project('first', [first]), project('second', [second])],
        dialogues: [ordinary],
        unclassified: [waiting],
        groupBy,
        groupDialogue: false,
        sortBy: 'recency',
        manualProjectOrder: [],
      });
      expect(labels(entries)).toEqual(['cindy-make-group', 's:Cindy Make']);
      expect(getMainListEntrySessions(entries[0]).map((value) => value.id)).toEqual([
        'waiting',
        'second',
        'first',
      ]);
      expect(first.workingDir).toBe('/managed/worktrees/first');
      expect(second.workingDir).toBe('/managed/worktrees/second');
    },
  );

  it('preserves ordinary tasks that share a directory and leaves empty saved projects intact', () => {
    const personal = make('make', '2026-09-17T02:00:00Z');
    const ordinary = session({ updatedAt: '2026-09-17T01:00:00Z', title: 'ordinary' });
    const mixed = project('shared', [personal, ordinary]);
    const empty = project('saved', []);
    const result = partitionCindyMakeSessions({
      projects: [mixed, empty],
      dialogues: [],
      unclassified: [],
    });
    expect(result.projects.map((value) => value.projectKey)).toEqual([
      'local:shared',
      'local:saved',
    ]);
    expect(result.projects[0].sessions).toEqual([ordinary]);
    expect(result.projects[1]).toBe(empty);
    expect(result.cindyMake).toEqual([personal]);
    expect(mixed.sessions).toEqual([personal, ordinary]);
  });

  it('keeps the root first while ordering its tasks by the existing attention priorities', () => {
    const waiting = make('waiting', '2026-09-17T01:00:00Z');
    const newer = make('newer', '2026-09-17T02:00:00Z');
    const newest = session({ updatedAt: '2026-09-17T03:00:00Z' });
    const entries = buildMainListEntries({
      projects: [project('waiting', [waiting]), project('newer', [newer])],
      dialogues: [newest],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'priority',
      manualProjectOrder: [],
      priorityContext: {
        ...NO_PRIORITY,
        attentionSessionIds: new Set([waiting.id]),
        waitingSessionIds: new Set([waiting.id]),
      },
    });
    expect(entries[0].kind).toBe('cindy-make-group');
    expect(getMainListEntrySessions(entries[0])).toEqual([waiting, newer]);
  });

  it.each(['recency', 'created', 'priority'] as const)(
    'keeps idle Cindy Make first under %s, custom project order and device grouping',
    (sortBy) => {
      const local = make('local', '2026-09-17T01:00:00Z');
      const remote = make('remote', '2026-09-17T01:00:00Z', { deviceLinkDeviceId: 'remote-device' });
      const newer = session({ updatedAt: '2026-09-18T00:00:00Z' });
      const remoteNewer = session({ updatedAt: '2026-09-18T00:00:00Z', deviceLinkDeviceId: 'remote-device' });
      for (const groupBy of ['project', 'flat'] as const) {
        for (const projectOrder of ['activity', 'custom'] as const) {
          const options = {
            sortBy,
            projectOrder,
            manualProjectOrder: ['local:ordinary'],
            priorityContext: {
              ...NO_PRIORITY,
              attentionSessionIds: new Set([newer.id, remoteNewer.id]),
              waitingSessionIds: new Set([newer.id, remoteNewer.id]),
            },
          };
          const entries = buildMainListEntries({
            projects: [project('ordinary', [newer]), project('make', [local])],
            dialogues: [remoteNewer],
            unclassified: [remote],
            groupBy,
            groupDialogue: false,
            ...options,
          });
          expect(entries[0].kind).toBe('cindy-make-group');
          expect(getMainListEntrySessions(entries[0])).toHaveLength(2);
          const sections = splitEntriesByDevice(entries, ['remote-device'], options);
          expect(sections.map((section) => section.entries[0].kind)).toEqual([
            'cindy-make-group',
            'cindy-make-group',
          ]);
          expect(getMainListEntrySessions(sections[0].entries[0])).toEqual([local]);
          expect(getMainListEntrySessions(sections[1].entries[0])).toEqual([remote]);
        }
      }
    },
  );

  it('separates local and remote Cindy Make roots by device', () => {
    const local = make('local', '2026-09-17T01:00:00Z');
    const remote = make('remote', '2026-09-17T02:00:00Z', { deviceLinkDeviceId: 'remote-device' });
    const sections = splitEntriesByDevice(
      [{ kind: 'cindy-make-group', sessions: [remote, local] }],
      ['remote-device'],
    );
    expect(sections.map((section) => section.deviceId)).toEqual([null, 'remote-device']);
    expect(sections.map((section) => section.entries[0].kind)).toEqual([
      'cindy-make-group',
      'cindy-make-group',
    ]);
    expect(getMainListEntrySessions(sections[0].entries[0])).toEqual([local]);
    expect(getMainListEntrySessions(sections[1].entries[0])).toEqual([remote]);
  });
});

describe('buildMainListEntries — 混排(recency)', () => {
  it('interleaves project rows and stray dialogues by latest activity', () => {
    const projNew = project('alpha', [session({ updatedAt: '2026-08-12T10:00:00Z' })]);
    const projOld = project('beta', [session({ updatedAt: '2026-08-10T10:00:00Z' })]);
    const dlgMid = session({ updatedAt: '2026-08-11T10:00:00Z', title: 'mid-dlg' });
    const entries = buildMainListEntries({
      projects: [projOld, projNew],
      dialogues: [dlgMid],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'recency',
      manualProjectOrder: [],
    });
    expect(labels(entries)).toEqual(['p:alpha', 's:mid-dlg', 'p:beta']);
  });

  it('collects dialogues into one group entry when groupDialogue is on', () => {
    const proj = project('alpha', [session({ updatedAt: '2026-08-12T10:00:00Z' })]);
    const dlgA = session({ updatedAt: '2026-08-12T12:00:00Z', title: 'a' });
    const dlgB = session({ updatedAt: '2026-08-01T00:00:00Z', title: 'b' });
    const entries = buildMainListEntries({
      projects: [proj],
      dialogues: [dlgA, dlgB],
      groupBy: 'project',
      groupDialogue: true,
      sortBy: 'recency',
      manualProjectOrder: [],
    });
    expect(labels(entries)).toEqual(['dlg-group', 'p:alpha']);
    const group = entries[0];
    expect(group.kind === 'dialogue-group' && group.sessions).toHaveLength(2);
  });

  it.each(['project', 'flat'] as const)('groups plugin pages independently of dialogues in %s mode', (groupBy) => {
    const regular = session({ source: 'desktop', title: 'Same title', updatedAt: '2026-11-27T10:00:00Z' });
    const legacy = session({ source: 'plugin', updatedAt: '2026-11-27T09:00:00Z' });
    const page = session({ source: 'plugin-page', title: 'Same title', updatedAt: '2026-11-27T08:00:00Z' });
    const remotePage = session({ source: 'plugin-page', deviceLinkDeviceId: 'remote', updatedAt: '2026-11-27T11:00:00Z' });
    const dialogues = [regular, page, legacy, remotePage];
    const input = { projects: [], dialogues, groupBy, groupDialogue: true,
      groupAutomation: true, sortBy: 'recency' as const, manualProjectOrder: [] };
    const grouped = buildMainListEntries({ ...input, groupPlugin: true });
    expect(grouped.map(entry => [entry.kind, ...getMainListEntrySessions(entry)])).toEqual([
      ['plugin-group', remotePage, page],
      ['dialogue-group', regular, legacy],
    ]);
    expect(splitEntriesByDevice(grouped, ['remote']).map(section => [
      section.deviceId,
      ...section.entries.filter(entry => entry.kind === 'plugin-group').flatMap(getMainListEntrySessions),
    ])).toEqual([[null, page], ['remote', remotePage]]);
    const flat = buildMainListEntries({ ...input, groupPlugin: false });
    expect(flat.map(entry => [entry.kind, ...getMainListEntrySessions(entry)])).toEqual([
      ['session', remotePage],
      ['dialogue-group', regular, legacy],
      ['session', page],
    ]);
    expect(dialogueGroupActionSessions(dialogues)).toEqual([regular, legacy]);
  });

  it('flattens project sessions to top level when groupBy is flat', () => {
    const proj = project('alpha', [
      session({ updatedAt: '2026-08-12T10:00:00Z', title: 'in-proj' }),
    ]);
    const dlg = session({ updatedAt: '2026-08-12T11:00:00Z', title: 'dlg' });
    const entries = buildMainListEntries({
      projects: [proj],
      dialogues: [dlg],
      groupBy: 'flat',
      groupDialogue: false,
      sortBy: 'recency',
      manualProjectOrder: [],
    });
    expect(labels(entries)).toEqual(['s:dlg', 's:in-proj']);
  });

  it('keeps repeated automation runs grouped when project grouping is flat', () => {
    const olderRun = session({
      updatedAt: '2026-08-10T10:00:00Z',
      title: 'automation run 1',
      source: 'scheduler',
      workspaceKind: 'project',
      workingDir: '/repo',
    });
    const newerRun = session({
      updatedAt: '2026-08-12T10:00:00Z',
      title: 'automation run 2',
      source: 'scheduler',
      workspaceKind: 'project',
      workingDir: '/repo',
    });
    const manual = session({
      updatedAt: '2026-08-11T10:00:00Z',
      title: 'manual',
      workspaceKind: 'project',
      workingDir: '/repo',
    });
    const scheduleInfo = {
      scheduleId: 'schedule-cindy-check',
      scheduleName: '自动检查 Cindy',
      unreadRunIds: [],
      hasUnreadRun: false,
      hasUnreadFailedRun: false,
      unreadFailedRunIds: [],
    };

    const entries = buildMainListEntries({
      projects: [project('/repo', [olderRun, manual, newerRun])],
      dialogues: [],
      groupBy: 'flat',
      groupDialogue: false,
      sortBy: 'recency',
      manualProjectOrder: [],
      notifications: new Set(),
      scheduleSessionIndex: new Map([
        [olderRun.id, scheduleInfo],
        [newerRun.id, scheduleInfo],
      ]),
    });

    expect(labels(entries)).toEqual(['auto:自动检查 Cindy', 's:manual']);
    const automationGroup = entries[0];
    expect(automationGroup.kind).toBe('automation-group');
    if (automationGroup.kind !== 'automation-group') throw new Error('expected automation group');
    expect(automationGroup.group.sessions.map((item) => item.id)).toEqual([
      newerRun.id,
      olderRun.id,
    ]);
  });

  it('keeps one schedule grouped after its working directory changes', () => {
    const olderRun = session({
      updatedAt: '2026-08-10T10:00:00Z',
      title: 'automation run 1',
      source: 'scheduler',
      workspaceKind: 'project',
      workingDir: '/old-repo',
    });
    const newerRun = session({
      updatedAt: '2026-08-12T10:00:00Z',
      title: 'automation run 2',
      source: 'scheduler',
      workspaceKind: 'project',
      workingDir: '/new-repo',
    });
    const scheduleInfo = {
      scheduleId: 'schedule-cindy-check',
      scheduleName: '自动检查 Cindy',
      unreadRunIds: [],
      hasUnreadRun: false,
      hasUnreadFailedRun: false,
      unreadFailedRunIds: [],
    };

    const entries = buildMainListEntries({
      projects: [project('/old-repo', [olderRun]), project('/new-repo', [newerRun])],
      dialogues: [],
      groupBy: 'flat',
      groupDialogue: false,
      sortBy: 'recency',
      manualProjectOrder: [],
      scheduleSessionIndex: new Map([
        [olderRun.id, scheduleInfo],
        [newerRun.id, scheduleInfo],
      ]),
    });

    expect(labels(entries)).toEqual(['auto:自动检查 Cindy']);
    const automationGroup = entries[0];
    expect(automationGroup.kind).toBe('automation-group');
    if (automationGroup.kind !== 'automation-group') throw new Error('expected automation group');
    expect(automationGroup.group.sessions.map((item) => item.id)).toEqual([
      newerRun.id,
      olderRun.id,
    ]);
  });

  it('groups one schedule across project and dialogue destinations before grouping dialogues', () => {
    const olderProjectRun = session({
      updatedAt: '2026-08-10T10:00:00Z',
      title: 'project run',
      source: 'scheduler',
      workspaceKind: 'project',
      workingDir: '/repo',
    });
    const newerDialogueRun = session({
      updatedAt: '2026-08-12T10:00:00Z',
      title: 'dialogue run',
      source: 'scheduler',
      workspaceKind: 'dialogue',
      workingDir: null,
    });
    const manualDialogue = session({
      updatedAt: '2026-08-11T10:00:00Z',
      title: 'manual dialogue',
    });
    const scheduleInfo = {
      scheduleId: 'schedule-cindy-check',
      scheduleName: '自动检查 Cindy',
      unreadRunIds: [],
      hasUnreadRun: false,
      hasUnreadFailedRun: false,
      unreadFailedRunIds: [],
    };

    const entries = buildMainListEntries({
      projects: [project('/repo', [olderProjectRun])],
      dialogues: [manualDialogue, newerDialogueRun],
      groupBy: 'flat',
      groupDialogue: true,
      sortBy: 'recency',
      manualProjectOrder: [],
      scheduleSessionIndex: new Map([
        [olderProjectRun.id, scheduleInfo],
        [newerDialogueRun.id, scheduleInfo],
      ]),
    });

    expect(labels(entries)).toEqual(['auto:自动检查 Cindy', 'dlg-group']);
    const automationGroup = entries[0];
    expect(automationGroup.kind).toBe('automation-group');
    if (automationGroup.kind !== 'automation-group') throw new Error('expected automation group');
    expect(automationGroup.group.sessions.map((item) => item.id)).toEqual([
      newerDialogueRun.id,
      olderProjectRun.id,
    ]);
    const dialogueGroup = entries[1];
    expect(dialogueGroup.kind).toBe('dialogue-group');
    if (dialogueGroup.kind !== 'dialogue-group') throw new Error('expected dialogue group');
    expect(dialogueGroup.sessions.map((item) => item.id)).toEqual([manualDialogue.id]);
  });

  it('keeps matching schedule ids isolated by remote device', () => {
    const runs = ['dev-a', 'dev-b'].flatMap((deviceLinkDeviceId, deviceIndex) =>
      [1, 2].map((runIndex) =>
        session({
          updatedAt: `2026-08-${10 + deviceIndex + runIndex}T10:00:00Z`,
          title: `${deviceLinkDeviceId} run ${runIndex}`,
          source: 'scheduler',
          workspaceKind: 'project',
          workingDir: '/repo',
          deviceLinkDeviceId,
        }),
      ),
    );
    const scheduleSessionIndex = new Map(
      runs.map((run) => [
        run.id,
        {
          scheduleId: 'shared-schedule-id',
          scheduleName: '远程自动检查',
          unreadRunIds: [],
          unreadFailedRunIds: [],
          hasUnreadRun: false,
          hasUnreadFailedRun: false,
        },
      ]),
    );

    const entries = buildMainListEntries({
      projects: [project('/repo-a', runs.slice(0, 2)), project('/repo-b', runs.slice(2))],
      dialogues: [],
      groupBy: 'flat',
      groupDialogue: false,
      sortBy: 'recency',
      manualProjectOrder: [],
      scheduleSessionIndex,
    });
    const groups = entries.filter(
      (entry): entry is Extract<MainListEntry, { kind: 'automation-group' }> =>
        entry.kind === 'automation-group',
    );
    expect(groups).toHaveLength(2);
    expect(new Set(groups.map((entry) => entry.group.id)).size).toBe(2);
    expect(groups.map((entry) => entry.group.legacyId)).toEqual([
      'schedule:shared-schedule-id',
      'schedule:shared-schedule-id',
    ]);
    expect(
      groups.map((entry) => new Set(entry.group.sessions.map((item) => item.deviceLinkDeviceId))),
    ).toEqual([new Set(['dev-b']), new Set(['dev-a'])]);

    const sections = splitEntriesByDevice(entries, ['dev-a', 'dev-b'], { sortBy: 'recency' });
    expect(sections.map((section) => section.deviceId)).toEqual(['dev-a', 'dev-b']);
    expect(
      sections.map((section) =>
        section.entries.flatMap((entry) => getMainListEntrySessions(entry).map((item) => item.id)),
      ),
    ).toEqual([
      runs
        .slice(0, 2)
        .map((run) => run.id)
        .reverse(),
      runs
        .slice(2)
        .map((run) => run.id)
        .reverse(),
    ]);
  });
});

describe('automations sidebar group', () => {
  it('folds same-id runs from two computers into one automation subgroup per computer', async () => {
    const { groupAutomationSidebarEntries } = await import('../features/cc-agent/lib/automationSidebarGrouping');
    const run = (id: string, deviceLinkDeviceId: string | null, updatedAt: string) =>
      session({ id, title: 'Nightly', source: 'scheduler', updatedAt, ...(deviceLinkDeviceId ? { deviceLinkDeviceId } : {}) });
    const entries = groupAutomationSidebarEntries([
      run('r1', null, '2026-11-16T00:00:00Z'),
      run('r2', null, '2026-11-15T00:00:00Z'),
      run('r1', 'mac-2', '2026-11-14T00:00:00Z'),
      run('r2', 'mac-2', '2026-11-13T00:00:00Z'),
    ], { notifications: new Set() });
    expect(entries.map((entry) => entry.kind === 'automation-group' ? entry.group.sessions.length : entry.kind)).toEqual([2, 2]);
  });

  it('keeps same-id automation runs from different computers', () => {
    const local = session({ id: 'run', title: 'local', source: 'scheduler', updatedAt: '2026-11-16T00:00:00Z' });
    const remote = session({ id: 'run', title: 'remote', source: 'scheduler', deviceLinkDeviceId: 'mac-2', updatedAt: '2026-11-15T00:00:00Z' });
    const entries = buildMainListEntries({
      projects: [], dialogues: [local, remote], groupBy: 'project', groupDialogue: true,
      groupAutomation: true, sortBy: 'recency', manualProjectOrder: [],
    });
    const group = entries.find((entry) => entry.kind === 'automations-group');
    expect(group && getMainListEntrySessions(group).map((item) => item.title)).toEqual(['local', 'remote']);
  });

  it('keeps chat-group bulk actions off tasks moved into the automations group', () => {
    const digest = session({ title: 'digest', source: 'scheduler', pinnedAt: '2026-11-14T00:00:00Z', updatedAt: '2026-11-14T00:00:00Z' });
    const chat = session({ title: 'chat', pinnedAt: '2026-11-13T00:00:00Z', updatedAt: '2026-11-13T00:00:00Z' });
    const titles = (sessions: readonly Session[]) => sessions.map((item) => item.title);
    expect(titles(dialogueGroupActionSessions([digest, chat], { groupAutomation: true }))).toEqual(['chat']);
    expect(titles(dialogueGroupActionSessions([digest, chat], { groupAutomation: false }))).toEqual(['digest', 'chat']);
  });

  const teammateDir = '/Users/u/Cindy/owners/acct/bots/bot_1/workspace';

  it('collects automation runs out of projects and chats, hiding a teammate project left empty', () => {
    const review = session({
      title: 'review', source: 'scheduler', workspaceKind: 'project',
      workingDir: teammateDir, updatedAt: '2026-11-17T03:30:00Z',
    });
    const report = session({
      title: 'report', source: 'scheduler', workspaceKind: 'project',
      workingDir: '/repo', updatedAt: '2026-11-16T09:00:00Z',
    });
    const work = session({ title: 'work', workspaceKind: 'project', workingDir: '/repo', updatedAt: '2026-11-15T00:00:00Z' });
    const digest = session({ title: 'digest', source: 'scheduler', updatedAt: '2026-11-14T00:00:00Z' });
    const chat = session({ title: 'chat', updatedAt: '2026-11-13T00:00:00Z' });
    const input = {
      projects: [
        project(teammateDir, [review]),
        project('/repo', [report, work]),
        { ...project('/saved', [session({ title: 'nightly', source: 'scheduler', workspaceKind: 'project', workingDir: '/saved', updatedAt: '2026-11-12T00:00:00Z' })]), isPersistentLocal: true },
      ],
      dialogues: [digest, chat],
      groupBy: 'project' as const,
      groupDialogue: true,
      sortBy: 'recency' as const,
      manualProjectOrder: [],
    };

    expect(labels(buildMainListEntries({ ...input, groupAutomation: true }))).toEqual([
      'automations:review,report,digest,nightly',
      'p:/repo',
      'dlg-group',
      'p:/saved',
    ]);
    expect(labels(buildMainListEntries(input))).toEqual([
      `p:${teammateDir}`, 'p:/repo', 'dlg-group', 'p:/saved',
    ]);
  });

  it('splits the automations group by device like the chat group', () => {
    const local = session({ title: 'local', source: 'scheduler', updatedAt: '2026-11-17T00:00:00Z' });
    const remote = session({
      title: 'remote', source: 'scheduler', deviceLinkDeviceId: 'dev-a', updatedAt: '2026-11-16T00:00:00Z',
    });
    const entries = buildMainListEntries({
      projects: [], dialogues: [local, remote], groupBy: 'project', groupDialogue: true,
      groupAutomation: true, sortBy: 'recency', manualProjectOrder: [],
    });
    expect(splitEntriesByDevice(entries, ['dev-a'], { sortBy: 'recency' })
      .map((section) => [section.deviceId, labels(section.entries)])).toEqual([
      [null, ['automations:local']],
      ['dev-a', ['automations:remote']],
    ]);
  });
});

describe('buildMainListEntries — 排序口径', () => {
  it("sorts newest-first under 'recency'", () => {
    const projNew = project('alpha', [session({ updatedAt: '2026-08-12T10:00:00Z' })]);
    const dlgOld = session({ updatedAt: '2026-08-01T10:00:00Z', title: 'old' });
    const entries = buildMainListEntries({
      projects: [projNew],
      dialogues: [dlgOld],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'recency',
      manualProjectOrder: [],
    });
    expect(labels(entries)).toEqual(['p:alpha', 's:old']);
  });

  it("floats waiting > unread > running > rest under 'priority', recency within tiers", () => {
    const waiting = session({ updatedAt: '2026-07-20T00:00:00Z', title: 'needs-input' });
    const unread = session({ updatedAt: '2026-08-01T00:00:00Z', title: 'done-unread' });
    const running = session({ updatedAt: '2026-08-05T00:00:00Z', title: 'running' });
    const idleNewest = session({ updatedAt: '2026-08-12T00:00:00Z', title: 'idle' });
    const ctx = {
      runningSessionIds: new Set([running.id]),
      attentionSessionIds: new Set([waiting.id, unread.id]),
      waitingSessionIds: new Set([waiting.id]),
    };
    expect(sessionPriorityRank(waiting, ctx)).toBe(LIVE_TASK_PRIORITY.waiting);
    expect(sessionPriorityRank(unread, ctx)).toBe(LIVE_TASK_PRIORITY.unread);
    expect(sessionPriorityRank(running, ctx)).toBe(LIVE_TASK_PRIORITY.running);
    expect(sessionPriorityRank(idleNewest, ctx)).toBe(LIVE_TASK_PRIORITY.rest);
    const entries = buildMainListEntries({
      projects: [],
      dialogues: [idleNewest, running, unread, waiting],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'priority',
      manualProjectOrder: [],
      priorityContext: ctx,
    });
    expect(labels(entries)).toEqual(['s:needs-input', 's:done-unread', 's:running', 's:idle']);
  });

  it('keeps a just-sent session at the top of running before the agent is actually live', () => {
    const justSent = session({ updatedAt: '2026-08-12T12:00:00Z', title: 'just-sent' });
    const runningOlder = session({ updatedAt: '2026-08-12T11:00:00Z', title: 'running-older' });
    const idleNewer = session({ updatedAt: '2026-08-12T13:00:00Z', title: 'idle-newer' });
    const entries = buildMainListEntries({
      projects: [],
      dialogues: [idleNewer, runningOlder, justSent],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'priority',
      manualProjectOrder: [],
      priorityContext: {
        runningSessionIds: new Set([justSent.id, runningOlder.id]),
        attentionSessionIds: new Set<string>(),
      },
    });
    expect(labels(entries)).toEqual(['s:just-sent', 's:running-older', 's:idle-newer']);
  });

  it('keeps running tasks in recency order when one also has stale unread attention', () => {
    const newer = session({ updatedAt: '2026-08-12T12:00:00Z', title: 'newer-running' });
    const older = session({ updatedAt: '2026-08-12T11:00:00Z', title: 'older-running' });
    const hold = {
      heldPriorityRanks: new Map<string, number>(),
      recentlyViewedAtMs: new Map<string, number>(),
    };
    const withStaleUnread = {
      runningSessionIds: new Set([newer.id, older.id]),
      attentionSessionIds: new Set([older.id]),
      waitingSessionIds: new Set<string>(),
    };

    expect(sessionPriorityRank(older, withStaleUnread)).toBe(LIVE_TASK_PRIORITY.running);
    holdViewedPriorityRank(hold, older.id, withStaleUnread);
    const runningOnly = {
      ...withStaleUnread,
      attentionSessionIds: new Set<string>(),
    };
    advanceViewedPriorityHold(hold, older.id, runningOnly, 1_000);
    expect(hold.heldPriorityRanks.get(older.id)).toBe(LIVE_TASK_PRIORITY.running);

    const beforeSwitch = buildMainListEntries({
      projects: [],
      dialogues: [older, newer],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'priority',
      manualProjectOrder: [],
      priorityContext: { ...runningOnly, heldPriorityRanks: hold.heldPriorityRanks },
    });
    expect(labels(beforeSwitch)).toEqual(['s:newer-running', 's:older-running']);

    advanceViewedPriorityHold(hold, newer.id, runningOnly, 2_000);
    const afterSwitch = buildMainListEntries({
      projects: [],
      dialogues: [older, newer],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'priority',
      manualProjectOrder: [],
      priorityContext: { ...runningOnly, heldPriorityRanks: hold.heldPriorityRanks },
    });
    expect(labels(afterSwitch)).toEqual(labels(beforeSwitch));
    expect(hold.recentlyViewedAtMs.has(older.id)).toBe(false);
  });

  it('does not restore an old unread hold after the viewed run finishes', () => {
    const viewed = session({ updatedAt: '2026-08-12T12:00:00Z', title: 'viewed' });
    const hold = {
      heldPriorityRanks: new Map<string, number>(),
      recentlyViewedAtMs: new Map<string, number>(),
    };
    holdViewedPriorityRank(hold, viewed.id, {
      runningSessionIds: new Set<string>(),
      attentionSessionIds: new Set([viewed.id]),
      waitingSessionIds: new Set<string>(),
    });
    const running = {
      runningSessionIds: new Set([viewed.id]),
      attentionSessionIds: new Set<string>(),
      waitingSessionIds: new Set<string>(),
    };
    advanceViewedPriorityHold(hold, viewed.id, running, 1_000);
    expect(hold.heldPriorityRanks.get(viewed.id)).toBe(LIVE_TASK_PRIORITY.running);

    const finished = {
      ...running,
      runningSessionIds: new Set<string>(),
      heldPriorityRanks: hold.heldPriorityRanks,
    };
    expect(sessionPriorityRank(viewed, finished)).toBe(LIVE_TASK_PRIORITY.running);

    advanceViewedPriorityHold(hold, undefined, finished, 2_000);
    expect(hold.recentlyViewedAtMs.has(viewed.id)).toBe(false);
    expect(sessionPriorityRank(viewed, finished)).toBe(LIVE_TASK_PRIORITY.rest);
  });

  it('still promotes a viewed running task to waiting and releases it when running resumes', () => {
    const viewed = session({ updatedAt: '2026-08-12T12:00:00Z', title: 'viewed' });
    const hold = {
      heldPriorityRanks: new Map<string, number>(),
      recentlyViewedAtMs: new Map<string, number>(),
    };
    const running = {
      runningSessionIds: new Set([viewed.id]),
      attentionSessionIds: new Set<string>(),
      waitingSessionIds: new Set<string>(),
    };
    holdViewedPriorityRank(hold, viewed.id, running);

    const waiting = {
      ...running,
      attentionSessionIds: new Set([viewed.id]),
      waitingSessionIds: new Set([viewed.id]),
    };
    advanceViewedPriorityHold(hold, viewed.id, waiting, 1_000);
    expect(hold.heldPriorityRanks.get(viewed.id)).toBe(LIVE_TASK_PRIORITY.waiting);
    expect(
      sessionPriorityRank(viewed, { ...waiting, heldPriorityRanks: hold.heldPriorityRanks }),
    ).toBe(LIVE_TASK_PRIORITY.waiting);

    advanceViewedPriorityHold(hold, viewed.id, running, 2_000);
    expect(hold.heldPriorityRanks.get(viewed.id)).toBe(LIVE_TASK_PRIORITY.running);
  });

  it('keeps the open unread task in place, then parks it at the top of the rest tier after leave', () => {
    const unread = session({ updatedAt: '2026-07-01T00:00:00Z', title: 'just-read' });
    const olderRest = session({ updatedAt: '2026-08-12T00:00:00Z', title: 'older-rest' });
    const waiting = session({ updatedAt: '2026-07-20T00:00:00Z', title: 'needs-input' });
    const hold = {
      heldPriorityRanks: new Map<string, number>(),
      recentlyViewedAtMs: new Map<string, number>(),
    };
    const opened = advanceViewedPriorityHold(
      hold,
      unread.id,
      {
        runningSessionIds: new Set<string>(),
        attentionSessionIds: new Set([unread.id, waiting.id]),
        waitingSessionIds: new Set([waiting.id]),
      },
      1_000,
    );
    expect(opened.heldPriorityRanks.get(unread.id)).toBe(1);
    const stillOpen = buildMainListEntries({
      projects: [],
      dialogues: [olderRest, unread, waiting],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'priority',
      manualProjectOrder: [],
      priorityContext: {
        runningSessionIds: new Set<string>(),
        attentionSessionIds: new Set([waiting.id]),
        waitingSessionIds: new Set([waiting.id]),
        heldPriorityRanks: opened.heldPriorityRanks,
        recentlyViewedAtMs: opened.recentlyViewedAtMs,
      },
    });
    expect(labels(stillOpen)).toEqual(['s:needs-input', 's:just-read', 's:older-rest']);

    const leaveAt = Date.parse('2026-08-13T00:00:00Z');
    const left = advanceViewedPriorityHold(
      opened,
      olderRest.id,
      {
        runningSessionIds: new Set<string>(),
        attentionSessionIds: new Set([waiting.id]),
        waitingSessionIds: new Set([waiting.id]),
      },
      leaveAt,
    );
    expect(left.heldPriorityRanks.has(unread.id)).toBe(false);
    expect(left.recentlyViewedAtMs.get(unread.id)).toBe(leaveAt);
    const afterLeave = buildMainListEntries({
      projects: [],
      dialogues: [olderRest, unread, waiting],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'priority',
      manualProjectOrder: [],
      priorityContext: {
        runningSessionIds: new Set<string>(),
        attentionSessionIds: new Set([waiting.id]),
        waitingSessionIds: new Set([waiting.id]),
        heldPriorityRanks: left.heldPriorityRanks,
        recentlyViewedAtMs: left.recentlyViewedAtMs,
      },
    });
    expect(labels(afterLeave)).toEqual(['s:needs-input', 's:just-read', 's:older-rest']);
    expect(
      sessionPriorityRank(unread, {
        runningSessionIds: new Set<string>(),
        attentionSessionIds: new Set([waiting.id]),
        waitingSessionIds: new Set([waiting.id]),
        recentlyViewedAtMs: left.recentlyViewedAtMs,
      }),
    ).toBe(LIVE_TASK_PRIORITY.rest);

    const sunkWithoutViewedAt = buildMainListEntries({
      projects: [],
      dialogues: [olderRest, unread, waiting],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'priority',
      manualProjectOrder: [],
      priorityContext: {
        runningSessionIds: new Set<string>(),
        attentionSessionIds: new Set([waiting.id]),
        waitingSessionIds: new Set([waiting.id]),
      },
    });
    expect(labels(sunkWithoutViewedAt)).toEqual(['s:needs-input', 's:older-rest', 's:just-read']);

    const recencyIgnoresLeave = buildMainListEntries({
      projects: [],
      dialogues: [olderRest, unread],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'recency',
      manualProjectOrder: [],
      priorityContext: {
        runningSessionIds: new Set<string>(),
        attentionSessionIds: new Set<string>(),
        recentlyViewedAtMs: left.recentlyViewedAtMs,
      },
    });
    expect(labels(recencyIgnoresLeave)).toEqual(['s:older-rest', 's:just-read']);
  });

  it('does not reorder already-read rest tasks when browsing among them', () => {
    const olderRest = session({ updatedAt: '2026-07-01T00:00:00Z', title: 'older-rest' });
    const newerRest = session({ updatedAt: '2026-08-12T00:00:00Z', title: 'newer-rest' });
    const hold = {
      heldPriorityRanks: new Map<string, number>(),
      recentlyViewedAtMs: new Map<string, number>(),
    };
    const restCtx = {
      runningSessionIds: new Set<string>(),
      attentionSessionIds: new Set<string>(),
      waitingSessionIds: new Set<string>(),
    };
    const openedOlder = advanceViewedPriorityHold(hold, olderRest.id, restCtx, 1_000);
    expect(openedOlder.heldPriorityRanks.get(olderRest.id)).toBe(LIVE_TASK_PRIORITY.rest);
    const leftOlder = advanceViewedPriorityHold(
      openedOlder,
      newerRest.id,
      restCtx,
      Date.parse('2026-08-13T00:00:00Z'),
    );
    expect(leftOlder.recentlyViewedAtMs.has(olderRest.id)).toBe(false);
    const afterBrowse = buildMainListEntries({
      projects: [],
      dialogues: [olderRest, newerRest],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'priority',
      manualProjectOrder: [],
      priorityContext: {
        ...restCtx,
        heldPriorityRanks: leftOlder.heldPriorityRanks,
        recentlyViewedAtMs: leftOlder.recentlyViewedAtMs,
      },
    });
    expect(labels(afterBrowse)).toEqual(['s:newer-rest', 's:older-rest']);
    const recency = buildMainListEntries({
      projects: [],
      dialogues: [olderRest, newerRest],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'recency',
      manualProjectOrder: [],
    });
    expect(labels(afterBrowse)).toEqual(labels(recency));
  });

  it('holds the unread rank even if attention is cleared before the first viewed render', () => {
    const unread = session({ updatedAt: '2026-07-01T00:00:00Z', title: 'just-read' });
    const olderRest = session({ updatedAt: '2026-08-12T00:00:00Z', title: 'older-rest' });
    const waiting = session({ updatedAt: '2026-07-20T00:00:00Z', title: 'needs-input' });
    const hold = {
      heldPriorityRanks: new Map<string, number>(),
      recentlyViewedAtMs: new Map<string, number>(),
    };
    holdViewedPriorityRank(hold, unread.id, {
      runningSessionIds: new Set<string>(),
      attentionSessionIds: new Set([unread.id, waiting.id]),
      waitingSessionIds: new Set([waiting.id]),
    });
    const afterClear = advanceViewedPriorityHold(
      hold,
      unread.id,
      {
        runningSessionIds: new Set<string>(),
        attentionSessionIds: new Set([waiting.id]),
        waitingSessionIds: new Set([waiting.id]),
      },
      1_000,
    );
    expect(afterClear.heldPriorityRanks.get(unread.id)).toBe(LIVE_TASK_PRIORITY.unread);
    const entries = buildMainListEntries({
      projects: [],
      dialogues: [olderRest, unread, waiting],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'priority',
      manualProjectOrder: [],
      priorityContext: {
        runningSessionIds: new Set<string>(),
        attentionSessionIds: new Set([waiting.id]),
        waitingSessionIds: new Set([waiting.id]),
        heldPriorityRanks: afterClear.heldPriorityRanks,
      },
    });
    expect(labels(entries)).toEqual(['s:needs-input', 's:just-read', 's:older-rest']);
  });

  it('does not apply an earlier visit time while the unread rank is still held', () => {
    const viewed = session({ updatedAt: '2026-07-01T00:00:00Z', title: 'viewed' });
    const hold = {
      heldPriorityRanks: new Map<string, number>(),
      recentlyViewedAtMs: new Map([[viewed.id, Date.parse('2026-08-01T00:00:00Z')]]),
    };
    const unread = { ...NO_PRIORITY, attentionSessionIds: new Set([viewed.id]) };
    holdViewedPriorityRank(hold, viewed.id, unread);
    const beforeRead = sessionPriorityRecencyMs(viewed, { ...unread, ...hold });
    advanceViewedPriorityHold(hold, viewed.id, NO_PRIORITY, 1_000);
    expect(sessionPriorityRecencyMs(viewed, { ...NO_PRIORITY, ...hold })).toBe(beforeRead);
    const leaveAt = Date.parse('2026-09-01T00:00:00Z');
    advanceViewedPriorityHold(hold, undefined, NO_PRIORITY, leaveAt);
    expect(sessionPriorityRecencyMs(viewed, { ...NO_PRIORITY, ...hold })).toBe(leaveAt);
  });

  it('does not let leave time promote a still-waiting or running task', () => {
    const waitingOld = session({ updatedAt: '2026-07-01T00:00:00Z', title: 'waiting-old' });
    const waitingNew = session({ updatedAt: '2026-08-12T00:00:00Z', title: 'waiting-new' });
    const leaveAt = Date.parse('2026-08-13T00:00:00Z');
    const entries = buildMainListEntries({
      projects: [],
      dialogues: [waitingOld, waitingNew],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'priority',
      manualProjectOrder: [],
      priorityContext: {
        runningSessionIds: new Set<string>(),
        attentionSessionIds: new Set([waitingOld.id, waitingNew.id]),
        waitingSessionIds: new Set([waitingOld.id, waitingNew.id]),
        recentlyViewedAtMs: new Map([[waitingOld.id, leaveAt]]),
      },
    });
    expect(labels(entries)).toEqual(['s:waiting-new', 's:waiting-old']);
  });

  it('waitingSessionIds 缺省时全部 attention 落 unread 档(老调用方零迁移)', () => {
    const attention = session({ updatedAt: '2026-08-01T00:00:00Z', title: 'attn' });
    const running = session({ updatedAt: '2026-08-05T00:00:00Z', title: 'running' });
    const ctx = {
      runningSessionIds: new Set([running.id]),
      attentionSessionIds: new Set([attention.id]),
    };
    expect(sessionPriorityRank(attention, ctx)).toBe(LIVE_TASK_PRIORITY.unread);
    expect(sessionPriorityRank(running, ctx)).toBe(LIVE_TASK_PRIORITY.running);
  });

  it('a project inherits its best session priority (group floats with its members)', () => {
    const attention = session({ updatedAt: '2026-08-01T00:00:00Z', title: 'attn-in-proj' });
    const proj = project('alpha', [attention]);
    const idleDlg = session({ updatedAt: '2026-08-12T00:00:00Z', title: 'idle-dlg' });
    const entries = buildMainListEntries({
      projects: [proj],
      dialogues: [idleDlg],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'priority',
      manualProjectOrder: [],
      priorityContext: {
        runningSessionIds: new Set<string>(),
        attentionSessionIds: new Set([attention.id]),
      },
    });
    expect(labels(entries)).toEqual(['p:alpha', 's:idle-dlg']);
  });

  it('re-sorts project and dialogue groups by recency even when input is active-first', () => {
    const archivedNew = session({
      updatedAt: '2026-08-13T00:00:00Z',
      title: 'archived-new',
      status: 'archived',
      workingDir: '/alpha',
      workspaceKind: 'project',
    });
    const activeOld = session({
      updatedAt: '2026-08-01T00:00:00Z',
      title: 'active-old',
      status: 'active',
      workingDir: '/alpha',
      workspaceKind: 'project',
    });
    const dlgArchivedNew = session({
      updatedAt: '2026-08-13T00:00:00Z',
      title: 'dlg-archived-new',
      status: 'archived',
    });
    const dlgActiveOld = session({
      updatedAt: '2026-08-01T00:00:00Z',
      title: 'dlg-active-old',
      status: 'active',
    });
    const entries = buildMainListEntries({
      projects: [project('alpha', [activeOld, archivedNew])],
      dialogues: [dlgActiveOld, dlgArchivedNew],
      groupBy: 'project',
      groupDialogue: true,
      sortBy: 'recency',
      manualProjectOrder: [],
    });
    const projectEntry = entries.find((entry) => entry.kind === 'project');
    const dialogueEntry = entries.find((entry) => entry.kind === 'dialogue-group');
    expect(
      projectEntry?.kind === 'project' && projectEntry.project.sessions.map((item) => item.title),
    ).toEqual(['archived-new', 'active-old']);
    expect(
      dialogueEntry?.kind === 'dialogue-group' && dialogueEntry.sessions.map((item) => item.title),
    ).toEqual(['dlg-archived-new', 'dlg-active-old']);
  });

  it('keeps manual project-row order but still recency-sorts inside each group', () => {
    const archivedNew = session({
      updatedAt: '2026-08-13T00:00:00Z',
      title: 'archived-new',
      status: 'archived',
      workingDir: '/alpha',
      workspaceKind: 'project',
    });
    const activeOld = session({
      updatedAt: '2026-08-01T00:00:00Z',
      title: 'active-old',
      status: 'active',
      workingDir: '/alpha',
      workspaceKind: 'project',
    });
    const dlgArchivedNew = session({
      updatedAt: '2026-08-13T00:00:00Z',
      title: 'dlg-archived-new',
      status: 'archived',
    });
    const dlgActiveOld = session({
      updatedAt: '2026-08-01T00:00:00Z',
      title: 'dlg-active-old',
      status: 'active',
    });
    const entries = buildMainListEntries({
      projects: [project('alpha', [activeOld, archivedNew])],
      dialogues: [dlgActiveOld, dlgArchivedNew],
      groupBy: 'project',
      groupDialogue: true,
      sortBy: 'recency',
      projectOrder: 'custom',
      manualProjectOrder: ['local:alpha'],
    });
    const projectEntry = entries.find((entry) => entry.kind === 'project');
    const dialogueEntry = entries.find((entry) => entry.kind === 'dialogue-group');
    expect(
      projectEntry?.kind === 'project' && projectEntry.project.sessions.map((item) => item.title),
    ).toEqual(['archived-new', 'active-old']);
    expect(
      dialogueEntry?.kind === 'dialogue-group' && dialogueEntry.sessions.map((item) => item.title),
    ).toEqual(['dlg-archived-new', 'dlg-active-old']);
  });

  it('keeps manual sort scoped to project rows; dialogues follow by recency (§9.3)', () => {
    const projA = project('alpha', [session({ updatedAt: '2026-08-01T00:00:00Z' })]);
    const projB = project('beta', [session({ updatedAt: '2026-08-12T00:00:00Z' })]);
    const dlg = session({ updatedAt: '2026-08-13T00:00:00Z', title: 'newest-dlg' });
    const entries = buildMainListEntries({
      projects: [projA, projB],
      dialogues: [dlg],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'recency',
      projectOrder: 'custom',
      manualProjectOrder: ['local:beta', 'local:alpha'],
      priorityContext: NO_PRIORITY,
    });
    expect(labels(entries)).toEqual(['p:beta', 'p:alpha', 's:newest-dlg']);
  });

  it('stacks custom project order with priority sort for tasks after the project block', () => {
    const waitingDlg = session({ id: 'wait', updatedAt: '2026-08-01T00:00:00Z', title: 'wait' });
    const idleDlg = session({ id: 'idle', updatedAt: '2026-08-13T00:00:00Z', title: 'idle' });
    const projA = project('alpha', [session({ updatedAt: '2026-08-12T00:00:00Z' })]);
    const projB = project('beta', [session({ updatedAt: '2026-08-10T00:00:00Z' })]);
    const entries = buildMainListEntries({
      projects: [projA, projB],
      dialogues: [idleDlg, waitingDlg],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'priority',
      projectOrder: 'custom',
      manualProjectOrder: ['local:beta', 'local:alpha'],
      priorityContext: {
        runningSessionIds: new Set<string>(),
        attentionSessionIds: new Set([waitingDlg.id]),
        waitingSessionIds: new Set([waitingDlg.id]),
      },
    });
    expect(labels(entries)).toEqual(['p:beta', 'p:alpha', 's:wait', 's:idle']);
  });
});

describe('splitEntriesByDevice — 拆段后按本段重排', () => {
  it('keeps saved Windows UNC custom positions in mixed and per-device lists when a key changes spelling', () => {
    const makeProject = (workingDir: string) => ({
      ...project(workingDir, []),
      scope: 'remote' as const,
      deviceLinkDeviceId: 'win',
      projectKey: 'device:win:' + workingDir,
      isPersistentRemote: true,
    });
    const repo = makeProject('//SERVER/SHARE/Repo');
    const other = makeProject('//server/share/Other');
    const options = {
      projectOrder: 'custom' as const,
      sortBy: 'recency' as const,
      manualProjectOrder: ['device:win://server/share/Repo', other.projectKey],
      projectKeyScope: {
        localPlatform: 'darwin',
        remotePlatforms: new Map([['win', { platform: 'win32' }]]),
      },
    };
    const mixed = buildMainListEntries({
      ...options, projects: [other, repo], dialogues: [], unclassified: [],
      groupBy: 'project', groupDialogue: true, groupAutomation: true,
    });
    const expected = ['p://SERVER/SHARE/Repo', 'p://server/share/Other'];
    expect(labels(mixed)).toEqual(expected);
    const sections = splitEntriesByDevice([...mixed].reverse(), ['win'], options);
    expect(labels(sections[0].entries)).toEqual(expected);
  });

  it('retains online empty devices in device order and removes them after going offline', () => {
    const devices = new Map([
      ['online', { online: true }],
      ['offline', { online: false }],
    ]);
    const split = () =>
      splitEntriesByDevice([], [...devices.keys()], {
        onlineDeviceIds: onlineDeviceSectionIds(devices, 'all'),
      });
    expect(split()).toEqual([
      { deviceId: null, entries: [] },
      { deviceId: 'online', entries: [] },
    ]);
    devices.set('online', { online: false });
    expect(split()).toEqual([{ deviceId: null, entries: [] }]);
    expect(splitEntriesByDevice([], [...devices.keys()])).toEqual([]);
  });

  it('only retains empty online devices inside the selected machine scope', () => {
    const devices = new Map([
      ['a', { online: true }],
      ['b', { online: true }],
      ['offline', { online: false }],
    ]);
    expect(onlineDeviceSectionIds(devices, ['b', 'offline'])).toEqual(['b']);
    expect(onlineDeviceSectionIds(devices, ['local', 'a'])).toEqual([null, 'a']);
  });

  it('does not count empty sections of remote devices still loading or failed', () => {
    const devices = new Map([
      ['a', { online: true }],
      ['b', { online: true }],
    ]);
    expect(hasSettledOnlineDeviceSection(devices, ['a'], new Set(['a']))).toBe(false);
    expect(hasSettledOnlineDeviceSection(devices, ['a', 'b'], new Set(['a', 'b']))).toBe(false);
    expect(hasSettledOnlineDeviceSection(devices, ['a'], new Set())).toBe(true);
    expect(hasSettledOnlineDeviceSection(devices, ['a', 'b'], new Set(['a']))).toBe(true);
    expect(hasSettledOnlineDeviceSection(devices, ['local'], new Set(['a']))).toBe(true);
    expect(hasSettledOnlineDeviceSection(devices, 'all', new Set(['a', 'b']))).toBe(true);
  });

  it('keeps offline tasks and avoids duplicating populated online device sections', () => {
    const entries: MainListEntry[] = ['online', 'offline'].map((deviceLinkDeviceId) => ({
      kind: 'session',
      session: session({ deviceLinkDeviceId, updatedAt: '2026-09-19T00:00:00Z' }),
    }));
    const sections = splitEntriesByDevice(entries, ['online', 'offline'], {
      onlineDeviceIds: [null, 'online'],
    });
    expect(sections.map(({ deviceId, entries }) => [deviceId, entries.length])).toEqual([
      [null, 0],
      ['online', 1],
      ['offline', 1],
    ]);
  });

  it('re-sorts each device section by its own activity after splitting a dialogue group', () => {
    const localOld = session({
      updatedAt: '2026-08-01T00:00:00Z',
      title: 'local-old',
    });
    const remoteNew = session({
      updatedAt: '2026-08-13T00:00:00Z',
      title: 'remote-new',
      deviceLinkDeviceId: 'dev-a',
    });
    const localProject = project('local-proj', [
      session({
        updatedAt: '2026-08-10T00:00:00Z',
        title: 'local-proj',
        workingDir: '/local',
        workspaceKind: 'project',
      }),
    ]);
    const entries = buildMainListEntries({
      projects: [localProject],
      dialogues: [localOld, remoteNew],
      groupBy: 'project',
      groupDialogue: true,
      sortBy: 'recency',
      manualProjectOrder: [],
    });
    const sections = splitEntriesByDevice(entries, ['dev-a'], { sortBy: 'recency' });
    const local = sections.find((section) => section.deviceId === null);
    expect(local && labels(local.entries)).toEqual(['p:local-proj', 'dlg-group']);
  });

  it('places unclassified drafts into the owning device section', () => {
    const remoteDraft = session({
      updatedAt: '2026-08-13T00:00:00Z',
      title: 'remote-draft',
      deviceLinkDeviceId: 'dev-a',
    });
    const entries = buildMainListEntries({
      projects: [],
      dialogues: [],
      unclassified: [remoteDraft],
      groupBy: 'project',
      groupDialogue: true,
      sortBy: 'recency',
      manualProjectOrder: [],
    });
    const sections = splitEntriesByDevice(entries, ['dev-a'], { sortBy: 'recency' });
    expect(sections.map((section) => section.deviceId)).toEqual(['dev-a']);
    expect(labels(sections[0].entries)).toEqual(['s:remote-draft']);
  });
});

describe('creation-time ordering', () => {
  it.each(['flat', 'project'] as const)(
    'keeps %s tasks and groups in place after activity changes',
    (groupBy) => {
      const older = session({
        id: 'older',
        title: 'older',
        createdAt: '2026-08-01T00:00:00Z',
        updatedAt: '2026-08-20T00:00:00Z',
      });
      const newer = session({
        id: 'newer',
        title: 'newer',
        createdAt: '2026-08-10T00:00:00Z',
        updatedAt: '2026-08-10T00:00:00Z',
      });
      const middle = session({
        title: 'middle',
        createdAt: '2026-08-05T00:00:00Z',
        updatedAt: '2026-08-21T00:00:00Z',
      });
      const input = {
        projects: [project('alpha', [older, newer])],
        dialogues: [middle],
        groupBy,
        groupDialogue: false,
        sortBy: 'created' as const,
        manualProjectOrder: [],
      };
      const before = buildMainListEntries(input);
      expect(labels(before)).toEqual(
        groupBy === 'flat' ? ['s:newer', 's:middle', 's:older'] : ['p:alpha', 's:middle'],
      );
      if (before[0].kind === 'project') {
        expect(before[0].project.sessions.map((s) => s.id)).toEqual(['newer', 'older']);
      }
      older.updatedAt = '2026-09-09T00:00:00Z';
      older.userSendAt = '2026-09-09T00:00:00Z';
      expect(labels(buildMainListEntries(input))).toEqual(labels(before));
      expect(labels(buildMainListEntries({ ...input, sortBy: 'recency' }))).toEqual(
        groupBy === 'flat' ? ['s:older', 's:middle', 's:newer'] : ['p:alpha', 's:middle'],
      );
    },
  );

  it('orders dialogue groups and cached remote device sections by creation time', () => {
    const old = session({
      title: 'old',
      createdAt: '2026-08-01T00:00:00Z',
      updatedAt: '2026-09-09T00:00:00Z',
      deviceLinkDeviceId: 'old-device',
    });
    const recent = session({
      title: 'recent',
      createdAt: '2026-08-10T00:00:00Z',
      updatedAt: '2026-08-10T00:00:00Z',
      deviceLinkDeviceId: 'new-device',
    });
    const entries = buildMainListEntries({
      projects: [],
      dialogues: [old, recent],
      groupBy: 'flat',
      groupDialogue: true,
      sortBy: 'created',
      manualProjectOrder: [],
    });
    expect(getMainListEntrySessions(entries[0]).map((s) => s.title)).toEqual(['recent', 'old']);
    const sections = splitEntriesByDevice(entries, [], { sortBy: 'created' });
    expect(sections.map((section) => section.deviceId)).toEqual(['new-device', 'old-device']);
  });
});

it('keeps manual project order while creation-time tasks stay stable inside each project', () => {
  const old = session({
    id: 'old',
    title: 'old',
    createdAt: '2026-08-01T00:00:00Z',
    updatedAt: '2026-08-20T00:00:00Z',
  });
  const recent = session({
    id: 'recent',
    title: 'recent',
    createdAt: '2026-08-10T00:00:00Z',
    updatedAt: '2026-08-10T00:00:00Z',
  });
  const alpha = project('alpha', [old, recent]);
  const beta = project('beta', [session({ updatedAt: '2026-07-01T00:00:00Z' })]);
  const input = {
    projects: [alpha, beta],
    dialogues: [],
    groupBy: 'project' as const,
    groupDialogue: false,
    sortBy: 'created' as const,
    projectOrder: 'custom' as const,
    manualProjectOrder: ['local:beta', 'local:alpha'],
  };
  const before = buildMainListEntries(input);
  expect(labels(before)).toEqual(['p:beta', 'p:alpha']);
  expect(getMainListEntrySessions(before[1]).map((s) => s.id)).toEqual(['recent', 'old']);
  old.userSendAt = '2026-09-09T00:00:00Z';
  old.updatedAt = '2026-09-09T00:00:00Z';
  const after = buildMainListEntries(input);
  expect(labels(after)).toEqual(['p:beta', 'p:alpha']);
  expect(getMainListEntrySessions(after[1]).map((s) => s.id)).toEqual(['recent', 'old']);
  const activityOrder = buildMainListEntries({ ...input, sortBy: 'recency' });
  expect(labels(activityOrder)).toEqual(['p:beta', 'p:alpha']);
  expect(getMainListEntrySessions(activityOrder[1]).map((s) => s.id)).toEqual(['old', 'recent']);
});

describe('per-sort numeric keys', () => {
  it.each(['recency', 'created', 'priority'] as const)('reads group %s keys at most once per sort and refreshes on the next sort', (sortBy) => {
    let reads = 0;
    const field = sortBy === 'created' ? 'createdAt' : 'updatedAt';
    const projects = [3, 1, 5, 2, 4].map((day) => project(String(day),
      Array.from({ length: 10 }, (_, index) => {
        const row = session({ updatedAt: new Date(Date.UTC(2026, 0, day, index)).toISOString() });
        let value = row.updatedAt;
        Object.defineProperty(row, field, {
          get: () => { reads++; return value; },
          set: (next: string) => { value = next; },
        });
        return row;
      }),
    ));
    const sort = () => labels(buildMainListEntries({
      projects, dialogues: [], groupBy: 'project', groupDialogue: false, sortBy, manualProjectOrder: [],
    }));
    reads = 0;
    expect(sort()).toEqual(['p:5', 'p:4', 'p:3', 'p:2', 'p:1']);
    const taskCount = projects.reduce((sum, p) => sum + p.sessions.length, 0);
    expect(reads).toBeLessThanOrEqual(2 * taskCount);
    projects[1].sessions[0][field] = '2030-01-01T00:00:00Z';
    expect(sort()[0]).toBe('p:1');
  });

  it.each(['recency', 'priority'] as const)('reads each %s key once and observes later in-place updates', (sortBy) => {
    let reads = 0;
    const rows = Array.from({ length: 100 }, (_, i) => {
      const row = session({ id: String(i), updatedAt: new Date(i * 1000).toISOString() });
      let value = row.updatedAt;
      Object.defineProperty(row, 'updatedAt', {
        get: () => {
          reads++;
          return value;
        },
        set: (v) => {
          value = v;
        },
      });
      return row;
    });
    expect(sortSessionsForMainList(rows, sortBy)[0].id).toBe('99');
    expect(reads).toBe(100);
    rows[0].updatedAt = '2030-01-01T00:00:00Z';
    expect(sortSessionsForMainList(rows, sortBy)[0].id).toBe('0');
  });
  it('preserves stable ties, created-id ties and invalid userSendAt semantics', () => {
    const a = session({ id: 'z', updatedAt: '2026-01-01T00:00:00Z' });
    const b = session({ id: 'a', updatedAt: a.updatedAt });
    const invalid = session({
      id: 'invalid',
      updatedAt: '2030-01-01T00:00:00Z',
      userSendAt: 'invalid',
    });
    expect(sortSessionsForMainList([a, b, invalid], 'recency').map((x) => x.id)).toEqual([
      'z',
      'a',
      'invalid',
    ]);
    expect(sortSessionsForMainList([a, b], 'created').map((x) => x.id)).toEqual(['a', 'z']);
    expect(sortSessionsForMainList([a, b], 'priority').map((x) => x.id)).toEqual(['z', 'a']);
  });
});

describe('properties from fix history', () => {
  const HOUR = 3_600_000;
  const BASE = Date.UTC(2026, 10, 1);
  const iso = (hours: number) => new Date(BASE + hours * HOUR).toISOString();
  type Place = 'p1' | 'p2' | 'dialogue' | 'unclassified';
  interface Spec {
    id: string;
    device: string | undefined;
    activity: number;
    created: number;
    source: 'desktop' | 'scheduler' | 'plugin-page';
    title: string;
    place: Place;
  }
  const specArb: fc.Arbitrary<Spec> = fc.record({
    id: fc.constantFrom('a', 'b', 'c', 'd'),
    device: fc.constantFrom<string | undefined>(undefined, 'd1', 'd2'),
    activity: fc.integer({ min: 0, max: 5 }),
    created: fc.integer({ min: 0, max: 5 }),
    source: fc.constantFrom<Spec['source']>('desktop', 'scheduler', 'plugin-page'),
    title: fc.constantFrom('x', 'y'),
    place: fc.constantFrom<Place>('p1', 'p2', 'dialogue', 'unclassified'),
  }).map((spec) => (spec.place === 'p1' || spec.place === 'p2' ? { ...spec, device: undefined } : spec));
  const specsArb = fc.uniqueArray(specArb, { maxLength: 10, selector: (spec) => `${spec.device ?? ''}:${spec.id}` });
  const toSession = (spec: Spec) =>
    session({
      id: spec.id,
      title: spec.title,
      source: spec.source,
      updatedAt: iso(spec.activity),
      createdAt: iso(spec.created),
      workspaceKind: spec.place === 'p1' || spec.place === 'p2' ? 'project' : 'dialogue',
      workingDir: spec.place === 'p1' || spec.place === 'p2' ? `/${spec.place}` : null,
      ...(spec.device ? { deviceLinkDeviceId: spec.device } : {}),
    });
  const build = (specs: Spec[]) => {
    const sessions = specs.map(toSession);
    const at = (place: Place) => sessions.filter((_, i) => specs[i].place === place);
    const projects = (['p1', 'p2'] as const).filter((key) => at(key).length > 0).map((key) => project(key, at(key)));
    return { sessions, projects, dialogues: at('dialogue'), unclassified: at('unclassified') };
  };
  const rowKeys = (sessions: readonly Session[]) => sessions.map(sessionRowKey).sort();
  const sortByArb = fc.constantFrom('recency' as const, 'created' as const, 'priority' as const);

  it('sortSessionsForMainList is a permutation ordered by the selected clock', () => {
    fc.assert(
      fc.property(specsArb, sortByArb, (specs, sortBy) => {
        const sessions = specs.map(toSession);
        const sorted = sortSessionsForMainList(sessions, sortBy, NO_PRIORITY);
        expect(rowKeys(sorted)).toEqual(rowKeys(sessions));
        for (let i = 1; i < sorted.length; i += 1) {
          const [prev, next] = [sorted[i - 1], sorted[i]];
          const clock = (s: Session) => Date.parse(sortBy === 'created' ? s.createdAt as string : s.updatedAt as string);
          expect(clock(prev)).toBeGreaterThanOrEqual(clock(next));
          if (sortBy === 'recency' && clock(prev) === clock(next)) {
            expect(sessions.indexOf(prev)).toBeLessThan(sessions.indexOf(next));
          }
        }
      }),
      { seed: 0x9a01, numRuns: 200 },
    );
  });

  it('buildMainListEntries and splitEntriesByDevice partition the rows for any switch combination', () => {
    fc.assert(
      fc.property(
        specsArb,
        fc.record({
          groupBy: fc.constantFrom('project' as const, 'flat' as const),
          groupDialogue: fc.boolean(),
          groupAutomation: fc.boolean(),
          groupPlugin: fc.boolean(),
          sortBy: sortByArb,
        }),
        (specs, flags) => {
          const { sessions, projects, dialogues, unclassified } = build(specs);
          const entries = buildMainListEntries({
            projects, dialogues, unclassified, manualProjectOrder: [], ...flags,
          });
          expect(rowKeys(entries.flatMap(getMainListEntrySessions))).toEqual(rowKeys(sessions));
          for (const entry of entries) expect(getMainListEntrySessions(entry).length).toBeGreaterThan(0);

          const automations = entries.filter((entry) => entry.kind === 'automations-group');
          if (flags.groupAutomation) {
            expect(rowKeys(automations.flatMap(getMainListEntrySessions))).toEqual(
              rowKeys(sessions.filter((s) => getAutomationSidebarGroupInfo(s) !== null)),
            );
          } else {
            expect(automations).toEqual([]);
          }
          const dialogueGroup = entries.filter((entry) => entry.kind === 'dialogue-group').flatMap(getMainListEntrySessions);
          if (flags.groupDialogue && flags.groupBy === 'project') {
            expect(rowKeys(dialogueGroup)).toEqual(
              rowKeys(dialogueGroupActionSessions(dialogues, { groupAutomation: flags.groupAutomation })),
            );
          }
          const dialogueRows = new Set(dialogues.map(sessionRowKey));
          for (const row of dialogueGroup) expect(dialogueRows.has(sessionRowKey(row))).toBe(true);

          const sections = splitEntriesByDevice(entries, ['d1', 'd2'], { sortBy: flags.sortBy });
          expect(rowKeys(sections.flatMap((section) => section.entries.flatMap(getMainListEntrySessions)))).toEqual(
            rowKeys(sessions),
          );
          for (const section of sections) {
            for (const row of section.entries.flatMap(getMainListEntrySessions)) {
              expect(row.deviceLinkDeviceId ?? null).toBe(section.deviceId);
            }
          }
        },
      ),
      { seed: 0x9a02, numRuns: 300 },
    );
  });

  it('groupAutomationSidebarEntries partitions rows into single-key, single-device groups', () => {
    fc.assert(
      fc.property(specsArb, (specs) => {
        const sessions = specs.map(toSession);
        const entries = groupAutomationSidebarEntries(sessions, { notifications: new Set() });
        const members = entries.flatMap((entry) => (entry.kind === 'session' ? [entry.session] : entry.group.sessions));
        expect(rowKeys(members)).toEqual(rowKeys(sessions));
        let lastFirstIndex = -1;
        for (const entry of entries) {
          const group = entry.kind === 'session' ? [entry.session] : entry.group.sessions;
          if (entry.kind === 'automation-group') {
            expect(group.length).toBeGreaterThan(1);
            const keys = new Set(group.map((s) => getAutomationSidebarGroupInfo(s)?.key));
            expect(keys.size).toBe(1);
            expect(new Set(group.map((s) => s.deviceLinkDeviceId ?? null)).size).toBe(1);
          }
          const firstIndex = Math.min(...group.map((s) => sessions.indexOf(s)));
          expect(firstIndex).toBeGreaterThan(lastFirstIndex);
          lastFirstIndex = firstIndex;
        }
      }),
      { seed: 0x9a03, numRuns: 300 },
    );
  });

  type PriorityEvent =
    | { kind: 'notify'; id: string; waiting: boolean }
    | { kind: 'run'; id: string; on: boolean }
    | { kind: 'open'; id: string }
    | { kind: 'leave' };
  const ids = ['a', 'b', 'c', 'd'];
  const eventsOver = (idArb: fc.Arbitrary<string>, maxLength: number): fc.Arbitrary<PriorityEvent[]> =>
    fc.array(
      fc.oneof(
        fc.record({ kind: fc.constant('notify' as const), id: idArb, waiting: fc.boolean() }),
        fc.record({ kind: fc.constant('run' as const), id: idArb, on: fc.boolean() }),
        fc.record({ kind: fc.constant('open' as const), id: idArb }),
        fc.record({ kind: fc.constant('leave' as const) }),
      ),
      { maxLength },
    );
  const eventsArb = eventsOver(fc.constantFrom(...ids), 25);
  const focusedId = fc.constantFrom('a', 'b');
  const focusedEventsArb: fc.Arbitrary<PriorityEvent[]> = fc.array(
    fc.oneof(
      { arbitrary: fc.record({ kind: fc.constant('notify' as const), id: focusedId, waiting: fc.boolean() }), weight: 3 },
      { arbitrary: fc.record({ kind: fc.constant('open' as const), id: focusedId }), weight: 3 },
      { arbitrary: fc.record({ kind: fc.constant('leave' as const) }), weight: 1 },
    ),
    { maxLength: 8 },
  );
  const runPriorityModel = (activity: number[], events: PriorityEvent[], quiet: boolean) => {
    const sessions = ids.map((id, i) => session({ id, updatedAt: iso(activity[i]) }));
    const running = new Set<string>();
    const attention = new Set<string>();
    const waiting = new Set<string>();
    const state = { heldPriorityRanks: new Map<string, number>(), recentlyViewedAtMs: new Map<string, number>() } as Parameters<typeof advanceViewedPriorityHold>[0];
    let viewing: string | undefined;
    let now = BASE + 100 * HOUR;
    const ctx = () => ({
      runningSessionIds: running, attentionSessionIds: attention, waitingSessionIds: waiting,
      heldPriorityRanks: state.heldPriorityRanks, recentlyViewedAtMs: state.recentlyViewedAtMs,
    });
    const order = () => sortSessionsForMainList(sessions, 'priority', ctx()).map((s) => s.id);
    for (const event of events) {
      now += 60_000;
      if (event.kind === 'notify' && !quiet) {
        attention.add(event.id);
        if (event.waiting) waiting.add(event.id);
      } else if (event.kind === 'run' && !quiet) {
        if (event.on) running.add(event.id);
        else running.delete(event.id);
      } else if (event.kind === 'leave') {
        advanceViewedPriorityHold(state, undefined, ctx(), now);
        viewing = undefined;
      } else if (event.kind === 'open') {
        advanceViewedPriorityHold(state, undefined, ctx(), now);
        holdViewedPriorityRank(state, event.id, ctx());
        const before = order();
        attention.delete(event.id);
        waiting.delete(event.id);
        advanceViewedPriorityHold(state, event.id, ctx(), now);
        viewing = event.id;
        if (!running.has(event.id)) expect(order()).toEqual(before);
      }
      for (const s of sessions) {
        if (running.has(s.id)) expect(sessionPriorityRank(s, ctx())).toBe(sessionNaturalPriorityRank(s, ctx()));
      }
      if (quiet) expect(order()).toEqual(sortSessionsForMainList(sessions, 'recency').map((s) => s.id));
    }
    return viewing;
  };
  const activityArb = fc.array(fc.integer({ min: 0, max: 50 }), { minLength: 4, maxLength: 4 });

  it('opening a task never reorders the priority list before leaving, and running ignores old holds', () => {
    fc.assert(
      fc.property(activityArb, eventsArb, (activity, events) => {
        runPriorityModel(activity, events, false);
      }),
      { seed: 0x9a04, numRuns: 300 },
    );
    fc.assert(
      fc.property(activityArb, focusedEventsArb, (activity, events) => {
        runPriorityModel(activity, events, false);
      }),
      { seed: 0x9a06, numRuns: 1500 },
    );
  });

  it('browsing tasks that never need attention keeps the priority list equal to recency', () => {
    fc.assert(
      fc.property(activityArb, eventsArb, (activity, events) => {
        runPriorityModel(activity, events, true);
      }),
      { seed: 0x9a05, numRuns: 200 },
    );
  });
});

describe('IM sidebar group (groupIm)', () => {
  it('preserves a cloud project row when its only task is moved into the IM section', () => {
    const task = session({ id: 'cloud-im', source: 'desktop', imChannel: 'slack',
      deviceLinkDeviceId: 'cloud', updatedAt: '2026-12-03T08:00:00Z' });
    const cloud = {
      ...project('Cloud workspace', [task]),
      projectKey: 'device:cloud:/workspace',
      scope: 'remote' as const,
      deviceLinkDeviceId: 'cloud',
      isPersistentRemote: true,
    };
    const entries = buildMainListEntries({
      projects: [cloud], dialogues: [], groupBy: 'project', groupDialogue: true,
      groupIm: true, sortBy: 'recency', manualProjectOrder: [],
    });
    expect(entries.find(entry => entry.kind === 'project')).toMatchObject({
      project: { projectKey: cloud.projectKey, sessions: [] },
    });
  });

  it('groups IM sessions from projects and dialogues while leaving desktop, ordinary plugin, and bot groups intact', () => {
    const wechatPlugin = session({ id: 'im-plugin', title: 'WeChat group', source: 'plugin', imChannel: 'wechat', updatedAt: '2026-12-03T10:00:00Z' });
    const officialX = session({ id: 'im-x', title: 'X mention', source: 'x', updatedAt: '2026-12-03T09:00:00Z' });
    const officialSlack = session({ id: 'im-slack', title: 'Slack thread', source: 'desktop', imChannel: 'slack', updatedAt: '2026-12-03T08:00:00Z' });
    const companionIm = session({ id: 'im-bot', title: 'Bot Telegram', source: 'bot', companion: { id: 'b1', role: 'channel', channel: 'telegram' }, updatedAt: '2026-12-03T07:00:00Z' });
    const botGroup = session({ id: 'bot-group', title: 'Internal group', source: 'bot', companion: { id: 'b1', role: 'group' }, updatedAt: '2026-12-03T06:00:00Z' });
    const ordinaryPlugin = session({ id: 'plugin-plain', title: 'Plain plugin', source: 'plugin', updatedAt: '2026-12-03T05:00:00Z' });
    const desktopTask = session({ id: 'desktop', title: 'Desktop task', source: 'desktop', updatedAt: '2026-12-03T04:00:00Z' });

    const imOnlyProject = project('ImOnly', [wechatPlugin]);
    const persistentImOnlyProject = { ...project('Saved', [officialSlack]), isPersistentLocal: true };
    const mixedProject = project('Mixed', [desktopTask, ordinaryPlugin, botGroup]);

    const entries = buildMainListEntries({
      projects: [imOnlyProject, persistentImOnlyProject, mixedProject],
      dialogues: [officialX, companionIm],
      groupBy: 'project',
      groupDialogue: true,
      groupIm: true,
      sortBy: 'recency',
      manualProjectOrder: [],
    });

    expect(labels(entries)).toEqual([
      'im:WeChat group,X mention,Slack thread,Bot Telegram',
      'p:Mixed',
      'p:Saved',
    ]);
    expect(dialogueGroupActionSessions([officialX, companionIm, desktopTask], { groupIm: true }).map((s) => s.id)).toEqual(['desktop']);
    expect(dialogueGroupActionSessions([officialX, companionIm, desktopTask], { groupIm: false }).map((s) => s.id)).toEqual([
      'im-x',
      'im-bot',
      'desktop',
    ]);
  });

  it('keeps WeCom project tasks under their project when both groupings are enabled', () => {
    const updatedAt = '2026-12-07T03:00:00Z';
    const bound = session({ id: 'bound', title: 'Bound', source: 'wecom', workspaceKind: 'project', workingDir: '/repos/Cindy', updatedAt });
    const dm = session({ id: 'dm', title: 'DM', source: 'wecom', workspaceKind: 'dialogue', updatedAt });
    const input = { projects: [project('Cindy', [bound])], dialogues: [dm], groupDialogue: true,
      groupIm: true, sortBy: 'recency' as const, manualProjectOrder: [] };
    const grouped = buildMainListEntries({ ...input, groupBy: 'project' });
    expect(grouped.find(e => e.kind === 'project')?.project.sessions).toEqual([bound]);
    expect(grouped.find(e => e.kind === 'im-group')?.sessions).toEqual([dm]);
    const flat = buildMainListEntries({ ...input, groupBy: 'flat' });
    expect(flat.find(e => e.kind === 'im-group')?.sessions).toHaveLength(2);
  });

  it('splits im-group sessions by device when device grouping is active', () => {
    const localIm = session({ id: 'local-im', title: 'Local IM', source: 'feishu', updatedAt: '2026-12-03T10:00:00Z' });
    const remoteIm = session({
      id: 'remote-im',
      title: 'Remote IM',
      source: 'plugin',
      imChannel: 'wechat',
      deviceLinkDeviceId: 'studio',
      updatedAt: '2026-12-03T09:00:00Z',
    });
    const entries = buildMainListEntries({
      projects: [],
      dialogues: [localIm, remoteIm],
      groupBy: 'project',
      groupDialogue: true,
      groupIm: true,
      sortBy: 'recency',
      manualProjectOrder: [],
    });
    const sections = splitEntriesByDevice(entries, ['studio']);
    expect(sections.map((section) => [section.deviceId, labels(section.entries)])).toEqual([
      [null, ['im:Local IM']],
      ['studio', ['im:Remote IM']],
    ]);
  });

  it('omits projects left empty after automation grouping when hideEmptyProjects is enabled', () => {
    const scheduled = session({ id: 'sched-1', title: 'Daily', source: 'scheduler', updatedAt: '2026-12-03T10:00:00Z' });
    const base = {
      projects: [
        { ...project('AutoOnly', [scheduled]), isPersistentLocal: true },
        { ...project('Empty', []), isPersistentLocal: true },
      ],
      dialogues: [],
      groupBy: 'project' as const,
      groupDialogue: true,
      groupAutomation: true,
      sortBy: 'recency' as const,
      manualProjectOrder: [],
    };
    expect(buildMainListEntries({ ...base, hideEmptyProjects: false }).filter((e) => e.kind === 'project')).toHaveLength(2);
    const hidden = buildMainListEntries({ ...base, hideEmptyProjects: true });
    expect(hidden.filter((e) => e.kind === 'project')).toEqual([]);
    expect(hidden.find((e) => e.kind === 'automations-group')?.sessions.map((s) => s.id)).toEqual(['sched-1']);
  });
});

describe('live running-progress recency sorting', () => {
  it('promotes an actively progressing long-running task and its project in recency sort without mutating updatedAt or affecting created sort', () => {
    const longRunning = session({
      id: 'long-run',
      title: 'Long run',
      createdAt: '2026-12-01T08:00:00Z',
      updatedAt: '2026-12-01T08:05:00Z',
    });
    const newerIdle = session({
      id: 'newer-idle',
      title: 'Newer idle',
      createdAt: '2026-12-03T10:00:00Z',
      updatedAt: '2026-12-03T10:00:00Z',
    });
    const progressMs = Date.parse('2026-12-03T12:00:00Z');
    const runningCtx: MainListPriorityContext = {
      runningSessionIds: new Set(['long-run']),
      attentionSessionIds: new Set(),
      runningActivityAtByRow: new Map([[':long-run', progressMs]]),
    };

    const flatRecency = buildMainListEntries({
      projects: [],
      dialogues: [newerIdle, longRunning],
      groupBy: 'flat',
      groupDialogue: false,
      sortBy: 'recency',
      manualProjectOrder: [],
      priorityContext: runningCtx,
    });
    expect(labels(flatRecency)).toEqual(['s:Long run', 's:Newer idle']);
    expect(longRunning.updatedAt).toBe('2026-12-01T08:05:00Z');
    expect(
      [newerIdle, longRunning]
        .sort((a, b) => compareDialogueSessions(a, b, 'recency', runningCtx))
        .map((s) => s.title),
    ).toEqual(['Long run', 'Newer idle']);
    expect(
      [newerIdle, longRunning]
        .sort((a, b) => compareDialogueSessions(a, b, 'time', runningCtx))
        .map((s) => s.title),
    ).toEqual(['Long run', 'Newer idle']);
    expect(
      [longRunning, newerIdle]
        .sort((a, b) => compareDialogueSessions(a, b, 'recency'))
        .map((s) => s.title),
    ).toEqual(['Newer idle', 'Long run']);

    const groupedRecency = buildMainListEntries({
      projects: [project('IdleProject', [newerIdle]), project('RunningProject', [longRunning])],
      dialogues: [],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'recency',
      manualProjectOrder: [],
      priorityContext: runningCtx,
    });
    expect(labels(groupedRecency)).toEqual(['p:RunningProject', 'p:IdleProject']);

    const byCreated = buildMainListEntries({
      projects: [project('IdleProject', [newerIdle]), project('RunningProject', [longRunning])],
      dialogues: [],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'created',
      manualProjectOrder: [],
      priorityContext: runningCtx,
    });
    expect(labels(byCreated)).toEqual(['p:IdleProject', 'p:RunningProject']);

    const stoppedRecency = buildMainListEntries({
      projects: [project('IdleProject', [newerIdle]), project('RunningProject', [longRunning])],
      dialogues: [],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'recency',
      manualProjectOrder: [],
      priorityContext: {
        runningSessionIds: new Set(),
        attentionSessionIds: new Set(),
        runningActivityAtByRow: new Map([[':long-run', progressMs]]),
      },
    });
    expect(labels(stoppedRecency)).toEqual(['p:IdleProject', 'p:RunningProject']);
  });

  it('isolates live running recency by device row key and breaks ties between running tasks in priority sort', () => {
    const devARunning = session({
      id: 'shared',
      title: 'DevA',
      deviceLinkDeviceId: 'dev-a',
      updatedAt: '2026-12-01T01:00:00Z',
    });
    const devBIdle = session({
      id: 'shared',
      title: 'DevB',
      deviceLinkDeviceId: 'dev-b',
      updatedAt: '2026-12-02T01:00:00Z',
    });
    const localRunningOlderProgress = session({
      id: 'local-run',
      title: 'LocalRun',
      updatedAt: '2026-12-03T01:00:00Z',
    });
    const ctx: MainListPriorityContext = {
      runningSessionIds: new Set(['shared', 'local-run']),
      attentionSessionIds: new Set(),
      remotePriorityByRow: new Map([
        ['dev-a:shared', LIVE_TASK_PRIORITY.running],
        ['dev-b:shared', LIVE_TASK_PRIORITY.rest],
      ]),
      runningActivityAtByRow: new Map([
        ['dev-a:shared', Date.parse('2026-12-04T02:00:00Z')],
        [':local-run', Date.parse('2026-12-04T01:00:00Z')],
      ]),
    };

    expect(
      sortSessionsForMainList([devBIdle, localRunningOlderProgress, devARunning], 'recency', ctx).map((s) => s.title),
    ).toEqual(['DevA', 'LocalRun', 'DevB']);

    expect(
      sortSessionsForMainList([localRunningOlderProgress, devARunning, devBIdle], 'priority', ctx).map((s) => s.title),
    ).toEqual(['DevA', 'LocalRun', 'DevB']);

    const entries = buildMainListEntries({
      projects: [],
      dialogues: [devBIdle, devARunning],
      groupBy: 'flat',
      groupDialogue: false,
      sortBy: 'recency',
      manualProjectOrder: [],
      priorityContext: ctx,
    });
    const deviceSections = splitEntriesByDevice(entries, [], {
      sortBy: 'recency',
      priorityContext: ctx,
    });
    expect(deviceSections.map((section) => section.deviceId)).toEqual(['dev-a', 'dev-b']);
  });

  it('sorts each device section using its own host projectOrder override in grouped view', () => {
    const localA = project('/a', [session({ id: 'la', updatedAt: '2026-12-20T05:00:00Z' })]);
    const localB = project('/b', [session({ id: 'lb', updatedAt: '2026-12-20T01:00:00Z' })]);
    const remoteA = {
      ...project('/ra', [session({ id: 'ra', deviceLinkDeviceId: 'dev-b', updatedAt: '2026-12-20T06:00:00Z' })]),
      projectKey: 'device:dev-b:/ra',
      deviceLinkDeviceId: 'dev-b',
      scope: 'device',
    } as unknown as ProjectNode;
    const remoteB = {
      ...project('/rb', [session({ id: 'rb', deviceLinkDeviceId: 'dev-b', updatedAt: '2026-12-20T02:00:00Z' })]),
      projectKey: 'device:dev-b:/rb',
      deviceLinkDeviceId: 'dev-b',
      scope: 'device',
    } as unknown as ProjectNode;
    const entries = buildMainListEntries({
      projects: [localA, localB, remoteA, remoteB],
      dialogues: [],
      groupBy: 'project',
      groupDialogue: false,
      sortBy: 'recency',
      manualProjectOrder: [],
    });
    const deviceSections = splitEntriesByDevice(entries, ['dev-b'], {
      sortBy: 'recency',
      projectOrder: 'activity',
      deviceProjectOrders: new Map([
        [null, { projectOrder: 'custom', manualProjectOrder: ['local:/b', 'local:/a'] }],
        ['dev-b', { projectOrder: 'custom', manualProjectOrder: ['device:dev-b:/rb', 'device:dev-b:/ra'] }],
      ]),
    });
    const keysFor = (deviceId: string | null) =>
      deviceSections
        .find((section) => section.deviceId === deviceId)
        ?.entries.flatMap((entry) => (entry.kind === 'project' ? [entry.project.projectKey] : []));
    expect(keysFor(null)).toEqual(['local:/b', 'local:/a']);
    expect(keysFor('dev-b')).toEqual(['device:dev-b:/rb', 'device:dev-b:/ra']);
  });
});
