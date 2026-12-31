import { TeammatesSection } from '../../../src/renderer/features/bots/TeammatesSection';
import { TeammateSearchResults, useTeammateSearchMatches } from '../../../src/renderer/features/bots/TeammateSearchResults';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { WorktreeProvider } from '../../../src/renderer/contexts/WorktreeContext';
import { ctx, mountPage, subscription } from '../../ui-page/harness';
import { ProjectsSection } from '../../../src/renderer/features/cc-agent/sidebar/sections/ProjectsSection';
import { PinnedSection, type PinnedSidebarEntry } from '../../../src/renderer/features/cc-agent/sidebar/sections/PinnedSection';
import { ProjectNode } from '../../../src/renderer/features/cc-agent/sidebar/sections/ProjectNode';
import { useSidebarFilter } from '../../../src/renderer/features/cc-agent/hooks/useSidebarFilter';
import { filterSidebarTasks } from '../../../src/renderer/features/cc-agent/lib/sidebarTaskFilters';
import { groupSessions } from '../../../src/renderer/features/cc-agent/lib/projectGrouping';
import { pinnedProjectRow } from '../../../src/renderer/features/cc-agent/lib/pinnedSidebarOrder';
import { TaskInbox } from '../../../src/renderer/features/cc-agent/sidebar/TaskInbox';
import { useEnvironmentHealthAlerts } from '../../../src/renderer/features/cc-agent/sidebar/useEnvironmentHealthAlerts';
import { useTaskListMode } from '../../../src/renderer/hooks/useTaskListMode';
import {
  buildEnvironmentHealthAlerts,
  shouldDismissEnvironmentHealthAlertOnAction,
  type EnvironmentHealthAlert,
} from '../../../src/renderer/features/cc-agent/sidebar/environmentHealth';
import { useInboxUnread } from '../../../src/renderer/features/cc-agent/sidebar/useInboxUnread';
import { TaskListModeToggle } from '../../../src/renderer/components/sidebar/TaskListModeToggle';
import type { Session } from '../../../src/renderer/lib/ccAgent.types';
import {
  projectSessionWithOfflineInboxIntent,
  type OfflineInboxIntent,
} from '@cindy/maker-shared/offline-inbox-intent';
import {
  getOfflineInboxIntent,
  queueOfflineInboxComplete,
  removeOfflineInboxIntent,
  useOfflineInboxIntentsRevision,
} from '../../../src/renderer/features/device-link/offlineInboxIntentsStore';
setDataOwnerGeneration('fixture', 1);
const noop = () => {};
const hidden = new Set<string>();
const snapshot = {
  dataOwnerId: 'fixture',
  ownerGeneration: 1,
  pinnedOrderIsAuthoritative: true,
  pinnedOrder: [],
  hiddenProjectKeys: [],
  hiddenMainViewGhostIds: [],
};
const now = Date.now();
const sessions = [
  ['ready', '本周工作总结，等你看一眼'],
  ['waiting', '需要你确认发布范围'],
  ['running', '正在整理调研结果'],
  ['following', '自动跟进 PR，等待下次检查'],
  ['later', '明天继续的设计方案'],
  ['done', '已确认的会议记录'],
].map(([id, title]) => ({
  id,
  title,
  status: id === 'done' ? 'archived' : 'active',
  source: 'desktop',
  createdAt: new Date(now - 60000).toISOString(),
  updatedAt: new Date(now).toISOString(),
  snoozedAt: id === 'later' ? new Date(now).toISOString() : null,
  snoozedUntil: id === 'later' ? new Date(now + 3600000).toISOString() : null,
  agentKind: 'codex',
  pinnedAt: id === 'waiting' ? new Date(now).toISOString() : null,
  sdkSessionId: null,
  remoteHostId: null,
  deviceLinkDeviceId: null,
  workspaceKind: id === 'waiting' ? 'dialogue' : 'project',
  workingDir: id === 'waiting' ? '/dialogue/runtime' : (id === 'ready' || id === 'done' ? '/workspace/Cindy/.cindy-worktrees/topic' : '/workspace/Website'),
  _count: { messages: 5 },
})) as Session[];
const runningSessionIds = new Set(['running', 'waiting']);
const priorityContext = {
  runningSessionIds,
  waitingSessionIds: new Set(['waiting']),
  attentionSessionIds: new Set(['ready', 'waiting']),
};
declare global {
  interface Window {
    __replyToReady?: () => void;
    __hideEmptyProjects?: (hide: boolean) => void;
    __addPinnedChild?: () => void;
  }
}
const replySessions = ctx.case === 'bound-im'
  ? [{ ...sessions[0], id: 'im-task', title: '飞书 · 本周项目进度', source: 'feishu' as const, imInboxBound: true,
      lastActivityAt: new Date(now - 5000).toISOString(), inboxHandledAt: null }, ...sessions.slice(1)]
  : ctx.case === 'reply'
  ? [...sessions, ...[1, 2, 3, 4, 5].map((n) => ({ ...sessions[0], id: `note-${n}`, title: `待看的结果 ${n}` }))]
  : ctx.case === 'cleared'
    ? sessions.filter((s) => s.id === 'ready' || s.id === 'done')
    : sessions;
function Specimen() {
  const [items, setItems] = useState(replySessions);
  const [selected, setSelected] = useState<string>();
  const [replied, setReplied] = useState(false);
  window.__replyToReady = () => setReplied(true);
  const running = replied ? new Set([...runningSessionIds, 'ready']) : runningSessionIds;
  const context = replied
    ? { ...priorityContext, runningSessionIds: running, attentionSessionIds: new Set(['waiting']) }
    : priorityContext;
  return (
    <div
      data-inbox-scroller=""
      className={ctx.case === 'reply' ? 'h-[260px] overflow-y-auto bg-sidebar text-foreground p-2' : 'min-h-screen bg-sidebar text-foreground p-2'}
    >
      <TaskInbox
        sessionVariant={ctx.case === 'list' ? 'list' : 'text'}
        sessions={items}
        priorityContext={context}
        runningSessionIds={running}
        attachedSessionIds={new Set()}
        notifications={replied ? new Set<string>() : new Set(['ready'])}
        activeSessionId={selected}
        onSessionClick={setSelected}
        onRename={noop}
        onTogglePin={noop}
        onScheduleAction={noop}
        onAction={(id, action) => {
          if (id === 'im-task' && (action === 'complete' || action === 'unarchive')) {
            setItems(previous => previous.map(s => s.id === id
              ? { ...s, inboxHandledAt: action === 'complete' ? new Date().toISOString() : null } : s));
            return action === 'complete' ? 'marked-read' : 'handled';
          }
          setItems((previous) =>
            previous.map((s) =>
              s.id === id
                ? {
                    ...s,
                    status: action === 'unarchive' ? 'active' : 'archived',
                    archivedAt: action === 'unarchive' ? null : new Date().toISOString(),
                  }
                : s,
            ),
          );
          return action === 'complete' || action === 'archive' || action === 'archive-now' ? 'handled' : undefined;
        }}
      />
    </div>
  );
}
function OfflineSpecimen() {
  useOfflineInboxIntentsRevision();
  const [selected, setSelected] = useState<string>();
  const offlineRaw: Session[] = [
    {
      ...sessions[0],
      id: 'offline-done-target',
      title: '离线电脑上的发布整理',
      deviceLinkDeviceId: 'offline-mac',
      deviceLinkDeviceName: '书房的 Mac',
      deviceLinkConnectionStatus: 'disconnected',
    },
    {
      ...sessions[0],
      id: 'offline-snooze-target',
      title: '离线电脑上的周报初稿',
      deviceLinkDeviceId: 'offline-mac',
      deviceLinkDeviceName: '书房的 Mac',
      deviceLinkConnectionStatus: 'disconnected',
    },
  ];
  const projected = offlineRaw.map((session) => {
    const intent = getOfflineInboxIntent(session.deviceLinkDeviceId, session.id);
    return intent ? projectSessionWithOfflineInboxIntent(session, intent) : session;
  });
  const offlinePriority = {
    runningSessionIds: new Set<string>(),
    waitingSessionIds: new Set<string>(),
    attentionSessionIds: new Set(['offline-done-target', 'offline-snooze-target']),
  };
  return (
    <div data-inbox-scroller="" className="min-h-screen bg-sidebar text-foreground p-2">
      <TaskInbox
        sessionVariant="text"
        sessions={projected}
        priorityContext={offlinePriority}
        runningSessionIds={new Set()}
        attachedSessionIds={new Set()}
        notifications={offlinePriority.attentionSessionIds}
        activeSessionId={selected}
        onSessionClick={setSelected}
        onRename={noop}
        onTogglePin={noop}
        onScheduleAction={noop}
        onAction={(id, action) => {
          const target = offlineRaw.find((s) => s.id === id);
          if (!target?.deviceLinkDeviceId) return;
          if (action === 'complete' || action === 'archive') {
            void queueOfflineInboxComplete(target.deviceLinkDeviceId, target.id, target);
          } else if (action === 'unarchive') {
            void removeOfflineInboxIntent(target.deviceLinkDeviceId, target.id);
          }
        }}
      />
    </div>
  );
}

function IntroSpecimen() {
  return (
    <div className="min-h-screen w-[280px] bg-sidebar text-foreground">
      <div className="flex h-[46px] items-center justify-end pr-2">
        <TaskListModeToggle hasUnread={false} />
      </div>
    </div>
  );
}

function OrganizationSearch({ value }: { value: string }) {
  const matches = useTeammateSearchMatches(value, null);
  return value ? <TeammateSearchResults matches={matches} /> : null;
}

function StructureSpecimen() {
  const { mode } = useTaskListMode();
  const health = useEnvironmentHealthAlerts({
    enabled: ctx.case === 'worktree-roundtrip' && mode === 'inbox',
    localSessions: sessions,
  });
  const filter = useSidebarFilter(hidden, snapshot);
  const [query, setQuery] = useState('');
  const [activityArrived, setActivityArrived] = useState(false);
  const showTeammates = ctx.case.startsWith('buddy-folders');
  const compact = ctx.case === 'buddy-folders-compact';
  const task = {
    ...sessions[0],
    workingDir: '/workspace/Cindy',
    workspaceKind: 'project' as const,
  };
  const report: Session = { ...task, id: 'report', title: '每日自动巡检', source: 'scheduler' };
  const teammate: Session = { ...task, id: 'teammate', title: '伙伴的例行整理', source: 'bot',
    companion: { id: 'demo', role: 'routine', taskProjectDir: task.workingDir } };
  const source = [task, report, teammate];
  const inboxSessions = filterSidebarTasks([task, ...sessions.slice(1), report], filter.inbox, new Map());
  const inboxPriority = { ...priorityContext, attentionSessionIds: new Set(['report', 'waiting']) };
  const { hasUnread, now: inboxNow } = useInboxUnread(inboxSessions, inboxPriority, () => false);
  const allProjects = groupSessions(source).projects;
  const projects = groupSessions(filterSidebarTasks(source, filter, new Map())).projects;
  const [projectCollapsed, setProjectCollapsed] = useState(true);
  return (
    <div data-buddy-folders-frame={showTeammates || undefined} className={
      compact ? 'h-[240px] max-w-full overflow-y-auto bg-sidebar text-foreground p-2' : 'min-h-screen max-w-full bg-sidebar text-foreground p-2'
    } style={{ width: Number(ctx.data.sidebarWidth) || 320 }}>
      <div data-fixture-top-row="" className="flex h-[46px] items-center justify-end pr-2">
        <TaskListModeToggle hasUnread={hasUnread} />
      </div>
      {showTeammates && <>
        {compact && <button type="button" data-ui-page-control className="fixed top-0 right-0" onClick={() => {
          ctx.data.unread = { free: 1 };
          setActivityArrived(true);
          window.dispatchEvent(new Event('focus'));
        }} disabled={activityArrived}>Simulate new activity</button>}
        {!compact && <>
          <input data-ui-page-control aria-label="Search roster" value={query} onChange={event => setQuery(event.target.value)} />
          <OrganizationSearch value={query} />
        </>}
        <TeammatesSection />
        <PinnedSection
          inboxMode={mode === 'inbox'} sortBy="manual" onSortByChange={noop}
          entries={[{ kind: 'session', id: 'waiting', session: sessions[1]! }]}
          allKnownProjects={allProjects} renderProject={() => null} runningSessionIds={runningSessionIds}
          attachedSessionIds={new Set()} notifications={inboxPriority.attentionSessionIds}
          onSessionClick={noop} onAction={noop} onRename={noop} onTogglePin={noop} onReorder={noop}
        />
      </>}
      <ProjectsSection
        unclassified={[]}
        projects={projects}
        dialogues={[]}
        inboxSessions={inboxSessions}
        inboxHealthAlerts={health.alerts}
        onInboxHealthAlertAction={health.onAction}
        onDismissInboxHealthAlert={health.onDismiss}
        inboxNow={inboxNow}
        allKnownProjects={allProjects}
        allProjectKeysForOrder={projects.map((p) => p.projectKey)}
        filter={{ ...filter, groupBy: 'project', groupDevice: true, groupDialogue: true }}
        collapsed={new Set(projectCollapsed ? projects.map((p) => p.projectKey) : [])}
        isAllCollapsed={projectCollapsed}
        priorityContext={inboxPriority}
        runningSessionIds={runningSessionIds}
        attachedSessionIds={new Set()}
        notifications={inboxPriority.attentionSessionIds}
        scheduleSessionIndex={new Map()}
        onSessionClick={noop}
        onAction={noop}
        onRename={noop}
        onTogglePin={noop}
        onScheduleAction={noop}
        onToggleProject={() => setProjectCollapsed(closed => !closed)}
        onToggleProjectPin={noop}
        onRenameProject={async () => {}}
        onRemoveFromSidebar={noop}
        onCollapseAll={noop}
        onExpandAll={noop}
        onCreateInProject={noop}
        onOpenConversationSearch={noop}
        onOpenInExplorer={noop}
        onImportFromTools={noop}
        onBrowseFiles={noop}
        onArchiveAll={noop}
        onCreateDialogue={noop}
        onSearchDialogues={noop}
        onArchiveAllDialogues={noop}
      />
    </div>
  );
}
function PinnedInboxSpecimen() {
  const filter = useSidebarFilter(hidden, snapshot);
  const [hasChild, setHasChild] = useState(ctx.case !== 'pinned-empty');
  window.__hideEmptyProjects = filter.setHideEmptyProjects;
  window.__addPinnedChild = () => setHasChild(true);
  const pinnedProjectTask: Session = {
    ...sessions[0],
    id: 'pinned-ready',
    title: '置顶的发版检查清单',
    pinnedAt: new Date(now).toISOString(),
    source: 'scheduler',
    workingDir: '/workspace/Cindy',
    workspaceKind: 'project',
    preview: '已同步最新的发布步骤和回滚预案。',
  };
  const pinnedDialogueTask: Session = {
    ...sessions[1],
    id: 'pinned-dialogue',
    title: '置顶的日常备忘对话',
    pinnedAt: new Date(now - 30_000).toISOString(),
    workspaceKind: 'dialogue',
    workingDir: '/dialogue/runtime',
    preview: '整理下周评审前要确认的几个问题。',
  };
  const projectTask: Session = {
    ...sessions[2],
    id: 'pinned-project-child',
    title: '置顶项目里的构建跟进',
    workingDir: '/workspace/Website',
    workspaceKind: 'project',
    preview: '等待 CI 跑完静态资源检查。',
  };
  const archivedTask: Session = { ...projectTask, id: 'previous-child', status: 'archived' };
  const allProjects = groupSessions([
    pinnedProjectTask,
    ...(ctx.case === 'pinned-empty' ? [archivedTask] : []),
    ...(hasChild ? [projectTask] : []),
  ]).projects;
  const websiteProject = allProjects.find((p) => p.workingDir === '/workspace/Website')!;
  const row = pinnedProjectRow(websiteProject, 'inbox', Boolean(filter.hideEmptyProjects));
  const pinnedEntries: PinnedSidebarEntry[] = [
    { kind: 'session', id: pinnedProjectTask.id, session: pinnedProjectTask },
    { kind: 'session', id: pinnedDialogueTask.id, session: pinnedDialogueTask },
  ];
  if (row) pinnedEntries.push({ kind: 'project', id: `project:${websiteProject.projectKey}`, ...row });
  return (
    <div className="min-h-screen bg-sidebar text-foreground p-2 flex flex-col gap-3">
      <PinnedSection
        inboxMode
        sortBy="manual"
        onSortByChange={noop}
        entries={pinnedEntries}
        allKnownProjects={allProjects}
        renderProject={(project, displaySessions, parentSectionCollapsed, sessionVariant) => (
          <ProjectNode
            project={project}
            displaySessions={displaySessions}
            inboxMode
            hideInboxActions
            sessionVariant={sessionVariant}
            statusFilter="active"
            isCollapsed={false}
            parentSectionCollapsed={parentSectionCollapsed}
            runningSessionIds={new Set()}
            attachedSessionIds={new Set()}
            notifications={new Set()}
            scheduleSessionIndex={new Map()}
            disableSessionCollapse={false}
            onToggle={noop}
            onSettings={noop}
            onRenameProject={async () => {}}
            onSessionClick={noop}
            onAction={noop}
            onRename={noop}
            onTogglePin={noop}
            onScheduleAction={noop}
            onCreateInProject={noop}
            onOpenConversationSearch={noop}
            onOpenInExplorer={noop}
            onBrowseFiles={noop}
            onArchiveAll={noop}
          />
        )}
        runningSessionIds={new Set()}
        attachedSessionIds={new Set()}
        notifications={new Set(['pinned-ready'])}
        onSessionClick={noop}
        onAction={noop}
        onRename={noop}
        onTogglePin={noop}
        onReorder={noop}
      />
      <TaskInbox
        sessionVariant="list"
        sessions={sessions.slice(0, 2)}
        priorityContext={priorityContext}
        runningSessionIds={runningSessionIds}
        attachedSessionIds={new Set()}
        notifications={new Set(['ready'])}
        onSessionClick={noop}
        onAction={noop}
        onRename={noop}
        onTogglePin={noop}
        onScheduleAction={noop}
      />
    </div>
  );
}
function HealthSpecimen({ mode }: { mode: 'single' | 'multi' | 'worktree' | 'worktree-missing' | 'worktree-locked' | 'automation-quota' }) {
  const { i18n } = useTranslation();
  const fixtureNow = 1_796_165_000_000;
  const initialAlerts: EnvironmentHealthAlert[] = mode === 'automation-quota'
    ? buildEnvironmentHealthAlerts({
        now: fixtureNow,
        locale: i18n.resolvedLanguage ?? i18n.language,
        scheduleRuns: [
          {
            runId: 'run-drift',
            scheduleId: '7fcbb72f',
            scheduleName: '测试服代码漂移检查（账号服务、大厅）',
            scheduleStatus: 'active',
            status: 'failed',
            failureKind: 'execution',
            errorMsg: '[SUBSCRIPTION_ACCOUNT_LIMITED] waiting for reset\nresetAtMs=1796320800000',
            firedAt: fixtureNow - 10_000,
          },
          {
            runId: 'run-pr',
            scheduleId: '854a6ea6',
            scheduleName: 'PR #9838',
            scheduleStatus: 'active',
            status: 'failed',
            failureKind: 'execution',
            errorMsg: '[SUBSCRIPTION_ACCOUNT_LIMITED] waiting for reset\nresetAtMs=1796490000000',
            firedAt: fixtureNow - 5_000,
          },
          {
            runId: 'run-catalog',
            scheduleId: 'd618d09d',
            scheduleName: '模型目录补登记',
            scheduleStatus: 'active',
            status: 'failed',
            failureKind: 'execution',
            errorMsg: '[SUBSCRIPTION_POOL_MODEL_LIMITED] limit\nresetAtMs=1796320800000',
            firedAt: fixtureNow - 2_000,
          },
        ],
      })
    : mode === 'worktree' || mode === 'worktree-missing' || mode === 'worktree-locked'
    ? buildEnvironmentHealthAlerts({
        worktreeRecycles: [
          {
            id: 'a'.repeat(64),
            generation: 'g1',
            name: 'clever-turing',
            path: '/workspace/Cindy/.cindy-worktrees/clever-turing',
            state: 'paused',
            failures: mode === 'worktree-missing' || mode === 'worktree-locked' ? 3 : 1,
            reason: mode === 'worktree-missing' ? 'missing' : mode === 'worktree-locked' ? 'locked' : 'conflict',
          },
        ],
      })
    : mode === 'multi'
    ? [
        {
          id: 'provider-auth',
          kind: 'provider-auth',
          severity: 'error',
          fingerprint: 'provider-auth:openai',
          titleKey: 'ccAgent.sidebar.inbox.health.providerAuthSingleTitle',
          titleParams: { name: 'Codex' },
          descriptionKey: 'ccAgent.sidebar.inbox.health.providerAuthSingleDesc',
          actionLabelKey: 'ccAgent.sidebar.inbox.health.actions.reconnect',
          action: { type: 'navigate', path: '/settings?tab=providers&connect=openai' },
        },
        {
          id: 'github-auth',
          kind: 'github-auth',
          severity: 'warning',
          fingerprint: 'github-auth:gh-not-logged-in:3',
          titleKey: 'ccAgent.sidebar.inbox.health.githubNotLoggedInTitle',
          descriptionKey: 'ccAgent.sidebar.inbox.health.prAffectedDesc',
          descriptionParams: { count: 3 },
          actionLabelKey: 'ccAgent.sidebar.inbox.health.actions.connectGithub',
          action: { type: 'open-github-connect' },
        },
        {
          id: 'automation-stalled',
          kind: 'automation-stalled',
          severity: 'warning',
          fingerprint: 'automation-stalled:pr-patrol:run-9',
          titleKey: 'ccAgent.sidebar.inbox.health.automationSingleTitle',
          titleParams: { name: 'PR 每日巡检' },
          descriptionKey: 'ccAgent.sidebar.inbox.health.automationMissingPluginDesc',
          descriptionParams: { plugin: 'GitHub' },
          actionLabelKey: 'ccAgent.sidebar.inbox.health.actions.resolveWithAi',
          action: {
            type: 'resolve-automations-with-ai',
            failures: [
              {
                scheduleId: 'pr-patrol',
                scheduleName: 'PR 每日巡检',
                runId: 'run-9',
                reasonCategory: 'missing-plugin',
                missingPlugin: { ghostId: 'cindy-github', name: 'GitHub', installed: false },
              },
            ],
          },
          secondaryActionLabelKey: 'ccAgent.sidebar.inbox.health.actions.inspectAutomation',
          secondaryAction: { type: 'navigate', path: '/cc-agent/scheduled?focus=pr-patrol' },
        },
      ]
    : [
        {
          id: 'github-auth',
          kind: 'github-auth',
          severity: 'warning',
          fingerprint: 'github-auth:gh-not-logged-in:3',
          titleKey: 'ccAgent.sidebar.inbox.health.githubNotLoggedInTitle',
          descriptionKey: 'ccAgent.sidebar.inbox.health.prAffectedDesc',
          descriptionParams: { count: 3 },
          actionLabelKey: 'ccAgent.sidebar.inbox.health.actions.connectGithub',
          action: { type: 'open-github-connect' },
        },
      ];
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const [lastAction, setLastAction] = useState<string>('');
  const visibleAlerts = initialAlerts.filter((a) => !dismissed.has(a.fingerprint));
  return (
    <div data-inbox-scroller="" data-last-health-action={lastAction} className="min-h-screen bg-sidebar text-foreground p-2">
      <TaskInbox
        sessionVariant="text"
        sessions={sessions}
        priorityContext={priorityContext}
        runningSessionIds={runningSessionIds}
        attachedSessionIds={new Set()}
        notifications={new Set(['ready'])}
        onSessionClick={noop}
        onAction={noop}
        onRename={noop}
        onTogglePin={noop}
        onScheduleAction={noop}
        healthAlerts={visibleAlerts}
        onHealthAlertAction={(action, alert) => {
          if (shouldDismissEnvironmentHealthAlertOnAction(alert)) {
            setDismissed((prev) => new Set(prev).add(alert.fingerprint));
          }
          setLastAction(
            action.type === 'navigate'
              ? action.path
              : action.type === 'resolve-automations-with-ai'
                ? `ai-resolve:${action.failures.length}`
                : 'github:connect',
          );
        }}
        onDismissHealthAlert={(fp) => setDismissed((prev) => new Set(prev).add(fp))}
      />
    </div>
  );
}

if (ctx.case !== 'intro') localStorage.setItem('featureIntro.taskInbox.seen', '1');
if (ctx.case === 'pinned') localStorage.setItem('sidebar.cardMode', 'list');

let fixtureOfflineIntents: OfflineInboxIntent[] = [];
const fixtureOfflineListeners = new Set<(payload: { intents: OfflineInboxIntent[] }) => void>();
const notifyFixtureOfflineIntents = () => {
  const snapshot = fixtureOfflineIntents.slice();
  for (const listener of fixtureOfflineListeners) listener({ intents: snapshot });
};

void mountPage({
  route: '/cc-agent',
  host: {
    worktreeRecycle: {
      list: async () => ['cedar', 'maple'].map((id) => ({
        id, generation: '1', name: id, path: id, state: 'paused', failures: 1, reason: 'storage',
      })),
    },
    maker: {
      schedule: {
        list: async () => [
          { id: 'follow-pr', name: 'PR 跟进', status: 'active', targetSessionId: 'following', cronExpr: '*/5 * * * *', manual: false,
            preRunHook: { command: 'node pr-heartbeat-gate.mjs https://github.com/example/app/pull/42' } },
          { id: 'routine', name: '例行巡检', status: 'active', targetSessionId: 'ready', cronExpr: '0 * * * *', manual: false },
        ],
        onEvent: subscription('schedules'),
      },
    },
    deviceLink: {
      getState: async () => ({ linkStatus: 'online' }),
      listDevices: async () => ({ devices: [] }),
      onPresenceChanged: subscription('presence'),
      onStatusChanged: subscription('linkStatus'),
      onControlTargetChanged: subscription('controlTarget'),
      offlineInboxIntents: {
        list: async () => fixtureOfflineIntents.slice(),
        upsert: async (intent: OfflineInboxIntent) => {
          fixtureOfflineIntents = [
            ...fixtureOfflineIntents.filter((x) => !(x.deviceId === intent.deviceId && x.sessionId === intent.sessionId)),
            intent,
          ];
          notifyFixtureOfflineIntents();
          return fixtureOfflineIntents.slice();
        },
        remove: async (deviceId: string, sessionId: string) => {
          fixtureOfflineIntents = fixtureOfflineIntents.filter(
            (x) => !(x.deviceId === deviceId && x.sessionId === sessionId),
          );
          notifyFixtureOfflineIntents();
          return fixtureOfflineIntents.slice();
        },
        clearDevice: async (deviceId: string) => {
          fixtureOfflineIntents = fixtureOfflineIntents.filter((x) => x.deviceId !== deviceId);
          notifyFixtureOfflineIntents();
          return fixtureOfflineIntents.slice();
        },
        onChanged: (cb: (payload: { intents: OfflineInboxIntent[] }) => void) => {
          fixtureOfflineListeners.add(cb);
          return () => { fixtureOfflineListeners.delete(cb); };
        },
      },
    },
    sidebarSettings: {
      loadSnapshot: () => snapshot,
      claimLegacyRendererOwner: () => ({
        ...snapshot,
        claimed: true,
        canInitialize: true,
        pinnedLegacyConsumed: true,
      }),
      onPinnedOrderChanged: subscription('pinned'),
    },
    localDb: {
      projectAliases: {
        snapshot: async () => ({ aliases: [], icons: { 'local:/workspace/Cindy': 'symbol:Code:purple', 'local:/workspace/Website': 'text:WS:teal' },
          platform: 'darwin', settingsVersion: 3, ownerStamp: { dataOwnerId: 'fixture', ownerGeneration: 1 } }),
        onChanged: subscription('projectAliases'),
      },
      sessions: {
        get: async (id: string) => sessions.find((s) => s.id === id),
        update: async (id: string, patch: Partial<Session>) => {
          document.documentElement.dataset.snoozedUntil = patch.snoozedUntil ?? '';
          document.documentElement.dataset.snoozedSession = id;
          document.documentElement.dataset.patchKeys = Object.keys(patch).join(',');
          return { ...sessions.find((s) => s.id === id), ...patch };
        },
      },
    },
  },
  render: () => (
    <WorktreeProvider>
      {ctx.case === 'intro'
        ? <IntroSpecimen />
        : ctx.case === 'structure' || ctx.case === 'worktree-roundtrip' || ctx.case.startsWith('buddy-folders')
          ? <StructureSpecimen />
          : ctx.case === 'offline'
            ? <OfflineSpecimen />
            : ctx.case === 'pinned' || ctx.case === 'pinned-icons' || ctx.case === 'pinned-empty'
              ? <PinnedInboxSpecimen />
              : ctx.case === 'health-single'
                ? <HealthSpecimen mode="single" />
                : ctx.case === 'health-multi'
                  ? <HealthSpecimen mode="multi" />
                  : ctx.case === 'health-worktree'
                    ? <HealthSpecimen mode="worktree" />
                    : ctx.case === 'health-worktree-missing'
                      ? <HealthSpecimen mode="worktree-missing" />
                      : ctx.case === 'health-worktree-locked'
                        ? <HealthSpecimen mode="worktree-locked" />
                        : ctx.case === 'health-automation-quota'
                          ? <HealthSpecimen mode="automation-quota" />
                          : <Specimen />}
    </WorktreeProvider>
  ),
});
