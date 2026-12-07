import { ctx, mountPage, subscription } from '../../ui-page/harness';
import { PinnedSection } from '../../../src/renderer/features/cc-agent/sidebar/sections/PinnedSection';
import { ProjectNode } from '../../../src/renderer/features/cc-agent/sidebar/sections/ProjectNode';
import type { PinnedSidebarEntry } from '../../../src/renderer/features/cc-agent/lib/pinnedSidebarOrder';
import type { ProjectNode as ProjectNodeData } from '../../../src/renderer/features/cc-agent/lib/projectGrouping';
import { WorktreeProvider } from '../../../src/renderer/contexts/WorktreeContext';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import type { DeviceLinkConnectionStatus, Session } from '../../../src/renderer/lib/ccAgent.types';

const noop = () => {};
const snapshot = {
  dataOwnerId: 'fixture',
  ownerGeneration: 1,
  pinnedOrderIsAuthoritative: true,
  pinnedOrder: [],
  hiddenProjectKeys: [],
  hiddenMainViewGhostIds: [],
};
setDataOwnerGeneration('fixture', 1);

const base = Date.UTC(2026, 11, 7, 8);
function task(
  index: number,
  title: string,
  preview: string,
  workingDir: string | null,
  device?: { id: string; name: string; status: DeviceLinkConnectionStatus },
): Session {
  const timestamp = new Date(base - index * 60000).toISOString();
  return {
    id: 'pin-' + index,
    title,
    preview,
    status: 'active',
    source: 'desktop',
    agentKind: 'codex',
    createdAt: timestamp,
    updatedAt: timestamp,
    pinnedAt: timestamp,
    workspaceKind: workingDir ? 'project' : 'dialogue',
    workingDir,
    deviceLinkDeviceId: device?.id ?? null,
    deviceLinkDeviceName: device?.name,
    deviceLinkConnectionStatus: device?.status,
    _count: { messages: 4 },
  } as Session;
}

const studio = { id: 'studio', name: 'Mac Studio', status: 'connected' as const };
const homePc = { id: 'home-pc', name: 'Home PC', status: 'disconnected' as const };
const laptop = { id: 'mbp', name: 'MacBook Pro', status: 'connected' as const };

const multiDevice = ctx.case !== 'single';
const localTask = task(0, '整理本周的发布说明', '正在汇总本周合入的改动和已知问题。', '/Projects/cindy');
const studioTask = task(
  1,
  '检查夜间构建失败的原因',
  '签名步骤超时，已重试一次并保留了日志。',
  '/Projects/cindy',
  studio,
);
const pcTask = task(2, '同步家里电脑上的设计素材', '素材已整理到共享文件夹，等待确认。', null, homePc);
const laptopTask = task(
  3,
  '修复移动端登录页的布局',
  '窄屏下按钮换行的问题已修复。',
  '/Projects/mobile',
  laptop,
);
const laptopProjectTask = { ...laptopTask, pinnedAt: null } as Session;

const laptopProject: ProjectNodeData = {
  projectKey: 'device:mbp:/Projects/mobile',
  workingDir: '/Projects/mobile',
  displayName: 'mobile',
  scope: 'remote',
  remoteHostId: null,
  deviceLinkDeviceId: laptop.id,
  deviceLinkDeviceName: laptop.name,
  deviceLinkConnectionStatus: laptop.status,
  segments: 1,
  latestActivityAt: laptopTask.updatedAt,
  sessions: [laptopProjectTask],
} as ProjectNodeData;

const sessionEntry = (session: Session): PinnedSidebarEntry => ({
  kind: 'session',
  id: session.id,
  session,
});
const entries: PinnedSidebarEntry[] = multiDevice
  ? [
      sessionEntry(localTask),
      sessionEntry(studioTask),
      sessionEntry(pcTask),
      {
        kind: 'project',
        id: 'project:' + laptopProject.projectKey,
        project: laptopProject,
        displaySessions: laptopProject.sessions,
      },
    ]
  : [
      sessionEntry(localTask),
      sessionEntry(task(4, '检查用量统计中的货币单位', '已核对金额的来源和显示单位。', '/Projects/cindy')),
    ];

const empty = new Set<string>();
const running = new Set(['pin-0']);

function Pinned() {
  return (
    <aside
      className="min-h-screen bg-sidebar pr-2 pt-3 text-foreground"
      style={{ width: 260 }}
      data-ui-page-subject
    >
      <PinnedSection
        sortBy="manual"
        onSortByChange={noop}
        entries={entries}
        allKnownProjects={[laptopProject]}
        renderProject={(project, displaySessions, parentSectionCollapsed, sessionVariant) => (
          <ProjectNode
            project={project}
            displaySessions={displaySessions}
            sessionVariant={sessionVariant}
            statusFilter="active"
            isCollapsed={false}
            parentSectionCollapsed={parentSectionCollapsed}
            showDeviceName
            activeSessionId={undefined}
            runningSessionIds={empty}
            attachedSessionIds={empty}
            notifications={empty}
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
        activeSessionId="pin-1"
        runningSessionIds={running}
        attachedSessionIds={empty}
        notifications={empty}
        onSessionClick={noop}
        onAction={noop}
        onRename={noop}
        onTogglePin={noop}
        onReorder={noop}
      />
    </aside>
  );
}

mountPage({
  route: '/cc-agent',
  host: {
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
        snapshot: async () => ({
          aliases: [],
          icons: {},
          platform: 'darwin',
          settingsSupported: true,
          settingsVersion: 5,
          ownerStamp: { dataOwnerId: 'fixture', ownerGeneration: 1 },
        }),
        onChanged: subscription('projects'),
        autoIcon: async () => ({ image: null, kind: 'local', source: null, candidate: false }),
      },
    },
  },
  render: () => (
    <WorktreeProvider>
      <Pinned />
    </WorktreeProvider>
  ),
});
