import { mountPage, subscription } from '../../ui-page/harness';
import { useState } from 'react';
import { SidebarFilterPopover } from '../../../src/renderer/features/cc-agent/sidebar/SidebarFilterPopover';
import { ProjectsSection } from '../../../src/renderer/features/cc-agent/sidebar/sections/ProjectsSection';
import { WorktreeProvider } from '../../../src/renderer/contexts/WorktreeContext';
import { useSidebarFilter } from '../../../src/renderer/features/cc-agent/hooks/useSidebarFilter';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import type { Session } from '../../../src/renderer/lib/ccAgent.types';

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

const examples = [
  { id: 'uncommitted', title: '给导出页加上进度条', preview: '进度条已经能随导出更新。', worktree: true },
  { id: 'unmerged', title: '修复日历里跨天日程的显示', preview: '测试已经通过，改动都提交好了。', worktree: true },
  { id: 'with-pr', title: '搜索结果支持键盘选择', preview: 'PR 已经打开，等待检查。', worktree: true },
  { id: 'merged', title: '整理设置页的分组标题', preview: '改动已经合入主分支。', worktree: true },
  { id: 'running', title: '缩短首页打开时间', preview: '正在比较两次测量结果。', worktree: true },
  { id: 'plain', title: '解释一下构建脚本的作用', preview: '这个脚本负责打包和生成更新日志。', worktree: false },
];
const base = Date.now() - 3 * 60 * 60_000;
const tasks = examples.map(({ id, title, preview, worktree }, index) => {
  const timestamp = new Date(base - index * 60 * 60_000).toISOString();
  return {
    id,
    title,
    preview,
    status: 'active',
    source: 'desktop',
    agentKind: index % 2 ? 'cc' : 'codex',
    createdAt: timestamp,
    updatedAt: timestamp,
    workspaceKind: 'project',
    workingDir: '/Projects/demo-app',
    worktreePath: worktree ? `/Projects/demo-app/.cindy-worktrees/${id}` : null,
    _count: { messages: 5 },
  } as Session;
});
const projects = [{
  projectKey: 'local:/Projects/demo-app',
  workingDir: '/Projects/demo-app',
  displayName: 'demo-app',
  scope: 'local' as const,
  remoteHostId: null,
  deviceLinkDeviceId: null,
  deviceLinkDeviceName: null,
  deviceLinkConnectionStatus: null,
  segments: 1,
  latestActivityAt: '',
  sessions: tasks,
}];
const states: Record<string, string> = { uncommitted: 'uncommitted', unmerged: 'unmerged' };
const requests: string[][] = [];
(window as unknown as { unmergedRequests: string[][] }).unmergedRequests = requests;
const empty = new Set<string>();
const running = new Set(['running']);

function List() {
  const filter = useSidebarFilter(empty, snapshot);
  return (
    <aside className="min-h-screen max-w-[340px] bg-sidebar pr-2 pt-3 text-foreground" data-ui-page-subject>
      <ProjectsSection
        projects={projects}
        allKnownProjects={projects}
        unclassified={[]}
        dialogues={[]}
        filter={filter}
        collapsed={empty}
        isAllCollapsed={false}
        allProjectKeysForOrder={projects.map((p) => p.projectKey)}
        activeSessionId="unmerged"
        runningSessionIds={running}
        notifications={empty}
        attachedSessionIds={empty}
        scheduleSessionIndex={new Map()}
        onAction={noop}
        onRename={noop}
        onSessionClick={noop}
        onTogglePin={noop}
        onScheduleAction={noop}
        onToggleProject={noop}
        onSettings={noop}
        onRenameProject={async () => {}}
        onCollapseAll={noop}
        onExpandAll={noop}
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

function ListWithSettings() {
  const filter = useSidebarFilter(empty, snapshot);
  const [open, setOpen] = useState(false);
  return (
    <div className="flex bg-sidebar">
      <div className="w-[340px]"><List /></div>
      <div className="p-3" data-testid="display-settings">
        <SidebarFilterPopover filter={filter} allKnownProjects={[]} open={open} onOpenChange={setOpen} />
      </div>
    </div>
  );
}

mountPage({
  route: '/cc-agent',
  host: {
    worktreeUnmergedStatus: async ({ sessionIds }: { sessionIds: string[] }) => {
      requests.push(sessionIds);
      return { items: sessionIds.map((sessionId) => ({ sessionId, state: states[sessionId] ?? 'none' })) };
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
  render: (ctx) => (
    <WorktreeProvider>
      {ctx.case === 'setting' ? <ListWithSettings /> : <List />}
    </WorktreeProvider>
  ),
});
