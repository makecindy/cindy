import { useCallback, useMemo, useState } from 'react';

import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { WorktreeProvider } from '../../../src/renderer/contexts/WorktreeContext';
import { ProjectNode } from '../../../src/renderer/features/cc-agent/sidebar/sections/ProjectNode';
import type { Session } from '../../../src/renderer/lib/ccAgent.types';
import { mountPage, subscription } from '../../ui-page/harness';

setDataOwnerGeneration('fixture', 1);

const noop = () => {};

const now = '2026-12-15T02:00:00.000Z';
const at = (minutesAgo: number) =>
  new Date(Date.parse(now) - minutesAgo * 60_000).toISOString();

const session = (id: string, title: string, minutesAgo: number, workingDir: string): Session =>
  ({
    id,
    title,
    status: 'active',
    source: 'manual',
    createdAt: at(minutesAgo + 30),
    updatedAt: at(minutesAgo),
    agentKind: 'codex',
    pinnedAt: null,
    sdkSessionId: null,
    remoteHostId: null,
    deviceLinkDeviceId: null,
    workspaceKind: 'project',
    workingDir,
    _count: { messages: 4 },
  }) as Session;

const cindyDir = '/Projects/Cindy';
const mobileDir = '/Projects/移动客户端';

const initialProjects = [
  {
    projectKey: `local:${cindyDir}`,
    workingDir: cindyDir,
    displayName: 'Cindy',
    scope: 'local' as const,
    remoteHostId: null,
    deviceLinkDeviceId: null,
    deviceLinkDeviceName: null,
    deviceLinkConnectionStatus: null,
    segments: 1,
    latestActivityAt: at(3),
    sessions: [
      session('cindy-release', '整理发版检查清单', 3, cindyDir),
      session('cindy-sidebar', '侧栏标签固定与滚轮横移', 12, cindyDir),
      session('cindy-guards', '补齐工程门禁检查', 41, cindyDir),
      session('cindy-i18n', '校对 13 个语言包文案', 95, cindyDir),
      session('cindy-issue', '回复社区 issue 反馈', 220, cindyDir),
      session('cindy-notes', '整理周会行动项', 1400, cindyDir),
    ],
  },
  {
    projectKey: `local:${mobileDir}`,
    workingDir: mobileDir,
    displayName: '移动客户端',
    scope: 'local' as const,
    remoteHostId: null,
    deviceLinkDeviceId: null,
    deviceLinkDeviceName: null,
    deviceLinkConnectionStatus: null,
    segments: 1,
    latestActivityAt: at(30),
    sessions: [
      session('mobile-home', '首页列表加载骨架', 30, mobileDir),
      session('mobile-widget', '小组件额度卡片', 300, mobileDir),
    ],
  },
];

function applyVisibleOrder(
  sessions: readonly Session[],
  visibleOrder: readonly string[],
): Session[] {
  const byKey = new Map(sessions.map((item) => [item.id, item]));
  const ordered = visibleOrder.flatMap((visibleKey) => {
    const id = visibleKey.startsWith(':') ? visibleKey.slice(1) : visibleKey;
    const hit = byKey.get(id);
    if (!hit) return [];
    byKey.delete(id);
    return [hit];
  });
  return [...ordered, ...sessions.filter((item) => byKey.has(item.id))];
}

function Preview() {
  const [projects, setProjects] = useState(initialProjects);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [order, setOrder] = useState<Record<string, string[]>>({});
  const [dragging, setDragging] = useState(false);

  const onReorderSessions = useCallback(
    (projectKey: string, visibleOrder: readonly string[]) => {
      setOrder((prev) => ({ ...prev, [projectKey]: [...visibleOrder] }));
      setProjects((prev) =>
        prev.map((project) =>
          project.projectKey === projectKey
            ? { ...project, sessions: applyVisibleOrder(project.sessions, visibleOrder) }
            : project,
        ),
      );
    },
    [],
  );

  const allSessions = useMemo(() => projects.flatMap((project) => project.sessions), [projects]);

  return (
    <aside className="bg-sidebar text-foreground min-h-screen p-3" data-ui-page-subject>
      <div className="px-3 pb-2 pt-1 text-13 text-[var(--sidebar-list-muted)]">
        任务排序：手动{dragging ? ' · 拖动中' : ''}
      </div>
      <div className="flex flex-col gap-1">
        {projects.map((project) => (
          <ProjectNode
            key={project.projectKey}
            project={project}
            statusFilter="active"
            isCollapsed={collapsed.has(project.projectKey)}
            parentSectionCollapsed={false}
            activeSessionId="cindy-release"
            runningSessionIds={new Set()}
            attachedSessionIds={new Set()}
            notifications={new Set()}
            scheduleSessionIndex={new Map()}
            disableSessionCollapse={false}
            onToggle={(key) =>
              setCollapsed((prev) => {
                const next = new Set(prev);
                if (next.has(key)) next.delete(key);
                else next.add(key);
                return next;
              })
            }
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
            sessionOrderEnabled
            onReorderSessions={(projectKey, visibleOrder) =>
              onReorderSessions(projectKey, visibleOrder)
            }
          />
        ))}
      </div>
      <div
        data-manual-order-state
        className="px-3 pt-3 text-11 text-[var(--sidebar-list-muted)]"
      >
        {projects
          .map(
            (project) =>
              `${project.displayName}: ${project.sessions.map((item) => item.id).join(' > ')} | saved: ${(order[project.projectKey] ?? []).join(',')}`,
          )
          .join(' | ')}
      </div>
      <div data-session-count={allSessions.length} className="hidden" />
      <div
        data-drag-probe
        onDragStart={() => setDragging(true)}
        onDragEnd={() => setDragging(false)}
        className="hidden"
      />
    </aside>
  );
}

void mountPage({
  route: '/cc-agent',
  host: {
    localDb: {
      sessions: {
        get: async (id: string) => initialProjects.flatMap((p) => p.sessions).find((s) => s.id === id),
      },
      projectAliases: {
        snapshot: async () => ({
          aliases: [],
          icons: {},
          platform: 'win32',
          settingsSupported: true,
          settingsVersion: 11,
          ownerStamp: { dataOwnerId: 'fixture', ownerGeneration: 1 },
        }),
        onChanged: subscription('projectInfoChanged'),
        iconImage: async () => '',
        autoIcon: async () => null,
      },
    },
  },
  render: () => (
    <WorktreeProvider>
      <Preview />
    </WorktreeProvider>
  ),
});
