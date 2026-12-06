import { useMemo, useState } from 'react';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { WorktreeProvider } from '../../../src/renderer/contexts/WorktreeContext';
import { MainViewHistoryProvider } from '../../../src/renderer/contexts/MainViewHistoryContext';
import { SidebarTopNav } from '../../../src/renderer/components/sidebar/SidebarTopNav';
import { ProjectsSection } from '../../../src/renderer/features/cc-agent/sidebar/sections/ProjectsSection';
import { groupSessions } from '../../../src/renderer/features/cc-agent/lib/projectGrouping';
import { useSidebarHierarchy } from '../../../src/renderer/hooks/useSidebarHierarchy';
import { useSidebarFilter } from '../../../src/renderer/features/cc-agent/hooks/useSidebarFilter';
import {
  DIALOGUE_GROUP_ALL_KEY,
  GROUP_AUTOMATION_KEY,
  GROUP_DEVICE_KEY,
  GROUP_DIALOGUE_KEY,
  persistDeviceGroupCollapsedKeys,
  persistDialogueGroupCollapsedKeys,
  persistTaskInfoFields,
} from '../../../src/renderer/features/cc-agent/hooks/helpers/sidebarFilterCore';
import {
  AUTOMATIONS_GROUP_KEY,
  CINDY_MAKE_GROUP_KEY,
} from '../../../src/renderer/features/cc-agent/lib/mainListModel';
import type { Session } from '../../../src/renderer/lib/ccAgent.types';
import type { AutomationScheduleSessionInfo } from '../../../src/renderer/features/cc-agent/lib/automationSidebarGrouping';
import { ctx, mountPage, subscription } from '../../ui-page/harness';

setDataOwnerGeneration('fixture', 1);
const noop = () => {};
const hiddenProjectKeys = new Set<string>();
const sidebarSettingsSnapshot = {
  dataOwnerId: 'fixture',
  ownerGeneration: 1,
  pinnedOrderIsAuthoritative: true,
  pinnedOrder: [],
  hiddenProjectKeys: [],
  hiddenMainViewGhostIds: [],
};
const hierarchyCase = ctx.case === 'hierarchy-text' || ctx.case === 'hierarchy-list';
const isList = ctx.case === 'list' || ctx.case === 'devices-list' || ctx.case === 'hierarchy-list';
const isDevices = ctx.case === 'devices' || ctx.case === 'devices-list' || hierarchyCase;
// 不按设备分组、开启「远程图标」：远端任务行尾画所在电脑自己的设备图标。
const isRemoteRows = ctx.case === 'remote-rows';
const avatarData = typeof ctx.data?.avatarData === 'string' ? ctx.data.avatarData : null;

function seedSidebarStorage() {
  localStorage.setItem('sidebar.mainListMode', isList ? 'list' : 'text');
  localStorage.setItem(GROUP_DIALOGUE_KEY, 'true');
  localStorage.setItem(GROUP_AUTOMATION_KEY, String(!isDevices));
  localStorage.setItem(GROUP_DEVICE_KEY, String(isDevices));

  // Seed collapsed state for automations, dialogue, and Cindy Make groups before render.
  const scopeKey = isDevices ? 'local' : DIALOGUE_GROUP_ALL_KEY;
  persistDialogueGroupCollapsedKeys(
    new Set([
      scopeKey,
      `${AUTOMATIONS_GROUP_KEY}:${scopeKey}`,
      `${CINDY_MAKE_GROUP_KEY}:${scopeKey}`,
      'remote-open',
      `${AUTOMATIONS_GROUP_KEY}:remote-open`,
    ]),
  );
  persistDeviceGroupCollapsedKeys(
    new Set(hierarchyCase ? ['remote-collapsed'] : isDevices ? ['local', 'remote-collapsed'] : []),
  );
  if (hierarchyCase) persistTaskInfoFields(['time', 'harness']);
  else if (isRemoteRows) persistTaskInfoFields(['time', 'project', 'remote']);
}

const now = Date.now();
const makeSession = (
  id: string,
  title: string,
  extra: Partial<Session> = {},
): Session =>
  ({
    id,
    title,
    status: 'active',
    source: 'manual',
    createdAt: new Date(now - 120_000).toISOString(),
    updatedAt: new Date(now - 60_000).toISOString(),
    agentKind: 'codex',
    pinnedAt: null,
    sdkSessionId: null,
    remoteHostId: null,
    deviceLinkDeviceId: null,
    workspaceKind: 'project',
    workingDir: '/Projects/Cindy',
    _count: { messages: 4 },
    ...extra,
  }) as Session;

const localProjectSessions = [
  makeSession('proj-collapsed-done', '整理侧栏对齐细节', {
    agentKind: 'cc',
    preview: hierarchyCase ? '已完成示例图标和间距核对。' : null,
    workingDir: '/Projects/Cindy',
    updatedAt: new Date(now - 10_000).toISOString(),
  }),
  makeSession('proj-open-done', hierarchyCase ? '整理示例项目的长任务标题并检查狭窄侧栏' : '检查所有状态点对齐', {
    agentKind: 'codex',
    preview: hierarchyCase ? '这是一条用于检查浅色和深色主题的示例摘要。' : null,
    workingDir: '/Projects/Toolkit',
    updatedAt: new Date(now - 20_000).toISOString(),
  }),
  ...(hierarchyCase
    ? [
        makeSession('proj-open-second', '核对模型图标与树形缩进对齐', {
          agentKind: 'cc',
          preview: '确认开启模型小图标后整行与摘要仍对齐。',
          workingDir: '/Projects/Toolkit',
          updatedAt: new Date(now - 35_000).toISOString(),
        }),
      ]
    : []),
];

const automationSessions = [
  makeSession('auto-group-1', '每早同步汇报 #1', {
    source: 'schedule',
    workspaceKind: 'dialogue',
    workingDir: '/dialogues/auto-1',
    updatedAt: new Date(now - 5_000).toISOString(),
  }),
  makeSession('auto-group-2', '每早同步汇报 #2', {
    source: 'schedule',
    workspaceKind: 'dialogue',
    workingDir: '/dialogues/auto-2',
    updatedAt: new Date(now - 15_000).toISOString(),
  }),
  makeSession('routine-group-1', '定时同步汇总 #1', {
    source: 'bot',
    workspaceKind: 'project',
    workingDir: '/Projects/Toolkit',
    companion: { id: 'demo-bot', role: 'routine', routineId: 'routine-1', routineName: '定时同步汇总' } as Session['companion'],
    updatedAt: new Date(now - 18_000).toISOString(),
  }),
  makeSession('routine-group-2', '定时同步汇总 #2', {
    source: 'bot',
    workspaceKind: 'project',
    workingDir: '/Projects/Toolkit',
    companion: { id: 'demo-bot', role: 'routine', routineId: 'routine-1', routineName: '定时同步汇总' } as Session['companion'],
    updatedAt: new Date(now - 19_000).toISOString(),
  }),
];

const dialogueSessions = [
  makeSession('dialogue-done', '随手聊一段需求', {
    workspaceKind: 'dialogue',
    workingDir: '/dialogues/d1',
    updatedAt: new Date(now - 30_000).toISOString(),
  }),
  makeSession('make-done', '交互原型页面', {
    source: 'cindy-make',
    workspaceKind: 'dialogue',
    workingDir: '/dialogues/make-1',
    updatedAt: new Date(now - 25_000).toISOString(),
  }),
];

const remoteSessions = isDevices || isRemoteRows
  ? [
      makeSession('remote-collapsed-done', '远端折叠设备任务', {
        deviceLinkDeviceId: 'remote-collapsed',
        deviceLinkDeviceName: 'Studio',
        workingDir: '/Remote/StudioApp',
        updatedAt: new Date(now - 8_000).toISOString(),
      }),
      makeSession('remote-open-dialogue', '远端展开设备的对话', {
        deviceLinkDeviceId: 'remote-open',
        deviceLinkDeviceName: 'Workstation',
        workspaceKind: 'dialogue',
        workingDir: '/Remote/Dialogues',
        updatedAt: new Date(now - 12_000).toISOString(),
      }),
      makeSession('remote-open-proj', '远端项目任务', {
        agentKind: 'pi',
        preview: hierarchyCase ? '跨设备分组下的二级目录与三级任务示例。' : null,
        deviceLinkDeviceId: 'remote-open',
        deviceLinkDeviceName: 'Workstation',
        workingDir: '/Remote/Repo',
        updatedAt: new Date(now - 14_000).toISOString(),
      }),
    ]
  : [];

const allSessions = [
  ...localProjectSessions,
  ...automationSessions,
  ...dialogueSessions,
  ...remoteSessions,
];

const notifications = new Set(allSessions.map((s) => s.id));
if (hierarchyCase) {
  notifications.delete('proj-open-done');
  notifications.delete('proj-open-second');
  notifications.delete('remote-open-proj');
}
const scheduleSessionIndex = new Map<string, AutomationScheduleSessionInfo>([
  [
    'auto-group-1',
    {
      scheduleId: 'sched-1',
      scheduleName: '每日同步汇报',
      scheduleStatus: 'active',
    },
  ],
  [
    'auto-group-2',
    {
      scheduleId: 'sched-1',
      scheduleName: '每日同步汇报',
      scheduleStatus: 'active',
    },
  ],
]);

const remoteDeviceIndex = isDevices || isRemoteRows
  ? new Map([
      ['remote-collapsed', { name: 'Studio', online: true }],
      ['remote-open', { name: 'Workstation', online: true }],
    ])
  : null;

function SidebarSpecimen() {
  const { enabled: strongerHierarchy, guideLine: hierarchyGuideLine } = useSidebarHierarchy();
  const filter = useSidebarFilter(hiddenProjectKeys, sidebarSettingsSnapshot);
  const [collapsed, setCollapsed] = useState<Set<string>>(
    () =>
      new Set(
        hierarchyCase
          ? ['local:/Projects/Cindy']
          : ['local:/Projects/Cindy', 'device-link:remote-open:/Remote/Repo'],
      ),
  );
  const grouped = useMemo(() => groupSessions(allSessions), []);
  const projects = grouped.projects;
  const dialogues = grouped.dialogues;

  return (
    <aside
      data-ui-page-subject
      data-sidebar-stronger-hierarchy={strongerHierarchy || undefined}
      data-sidebar-hierarchy-guides={strongerHierarchy ? hierarchyGuideLine : undefined}
      className="flex h-screen flex-col gap-2 overflow-y-auto bg-sidebar pt-2 pb-4 text-foreground"
      style={{ scrollbarGutter: 'stable' }}
    >
      <SidebarTopNav section="scrollable" />
      <ProjectsSection
        activeSessionId={hierarchyCase ? 'proj-open-done' : undefined}
        unclassified={[]}
        projects={projects}
        dialogues={dialogues}
        allKnownProjects={projects}
        dialogueCount={dialogues.length}
        allProjectKeysForOrder={projects.map((p) => p.projectKey)}
        filter={filter}
        collapsed={collapsed}
        isAllCollapsed={false}
        runningSessionIds={new Set()}
        attachedSessionIds={new Set()}
        notifications={notifications}
        scheduleSessionIndex={scheduleSessionIndex}
        remoteDeviceIndex={remoteDeviceIndex}
        onSessionClick={noop}
        onAction={noop}
        onRename={noop}
        onTogglePin={noop}
        onScheduleAction={noop}
        onToggleProject={(projectKey) =>
          setCollapsed((prev) => {
            const next = new Set(prev);
            if (next.has(projectKey)) next.delete(projectKey);
            else next.add(projectKey);
            return next;
          })
        }
        onSettings={noop}
        onRenameProject={async () => {}}
        onCollapseAll={noop}
        onExpandAll={noop}
        onCreateProject={noop}
        onCreateInProject={noop}
        onOpenConversationSearch={noop}
        onOpenInExplorer={noop}
        onBrowseFiles={noop}
        onArchiveAll={noop}
        onSearchDialogues={noop}
        onArchiveAllDialogues={noop}
        onCreateDialogue={noop}
      />
    </aside>
  );
}

void mountPage({
  route: '/cc-agent',
  host: {
    maker: {
      schedule: {
        list: async () => [],
        onEvent: subscription('schedules'),
      },
    },
    deviceLink: {
      getState: async () => ({ linkStatus: 'online' }),
      listDevices: async () => ({ devices: [] }),
      onPresenceChanged: subscription('presence'),
      onStatusChanged: subscription('linkStatus'),
      onControlTargetChanged: subscription('controlTarget'),
    },
    sidebarSettings: {
      loadSnapshot: () => sidebarSettingsSnapshot,
      claimLegacyRendererOwner: () => ({
        ...sidebarSettingsSnapshot,
        claimed: true,
        canInitialize: true,
        pinnedLegacyConsumed: true,
      }),
      onPinnedOrderChanged: subscription('pinned'),
      onHiddenProjectKeysChanged: subscription('hiddenProjects'),
      onHiddenMainViewGhostIdsChanged: subscription('hiddenMainViews'),
    },
    localDb: {
      sessions: {
        get: async (id: string) => allSessions.find((s) => s.id === id) ?? null,
      },
      projectAliases: {
        snapshot: async () => ({
          aliases: [],
          icons: hierarchyCase
            ? {
                'local:/Projects/Toolkit': 'symbol:Code:purple',
              }
            : {},
          platform: 'darwin',
          settingsSupported: true,
          settingsVersion: 5,
          ownerStamp: { dataOwnerId: 'fixture', ownerGeneration: 1 },
        }),
        iconImage: async () => null,
        autoIcon: async ({ projectKey }: { projectKey: string }) =>
          hierarchyCase && projectKey === 'local:/Projects/Cindy' && avatarData
            ? { image: avatarData, source: 'assets/icon.png', kind: 'local', candidate: false }
            : null,
        onChanged: subscription('projectInfoChanged'),
      },
    },
  },
  render: () => {
    seedSidebarStorage();
    return (
      <MainViewHistoryProvider>
        <WorktreeProvider>
          <SidebarSpecimen />
        </WorktreeProvider>
      </MainViewHistoryProvider>
    );
  },
});
