import { useEffect, useState } from 'react';

import { NotificationSection } from '../../../src/renderer/components/settings/NotificationSection';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { WorktreeProvider } from '../../../src/renderer/contexts/WorktreeContext';
import { SplitGroup } from '../../../src/renderer/features/cc-agent/SplitGroup';
import { splitGroupStore } from '../../../src/renderer/features/cc-agent/splitGroupStore';
import { SessionCard } from '../../../src/renderer/features/cc-agent/sidebar/SessionCard';
import { SessionItem } from '../../../src/renderer/features/cc-agent/sidebar/SessionItem';
import { remoteProjectsStore } from '../../../src/renderer/features/device-link/remoteProjectsStore';
import { applyRemoteSessionActivity } from '../../../src/renderer/features/device-link/remoteSessionActivityStore';
import type { Session } from '../../../src/renderer/lib/ccAgent.types';
import {
  addSessionAttention,
  clearSessionAttention,
  useSessionAttentionSnapshot,
} from '../../../src/renderer/lib/sessionAttentionStore';
import { markSessionStarting } from '../../../src/renderer/lib/sessionStartingStore';
import { setStrongReminderEnabled } from '../../../src/renderer/lib/strongReminder';
import { ctx, mountPage, subscription } from '../../ui-page/harness';

setDataOwnerGeneration('fixture', 1);

const fixtureWindow = window as unknown as {
  __fixtureSessions: Session[];
  __fixtureMessages: Record<string, string[]>;
  __setFixturePhase: (id: string, phase: string | null) => void;
  __finishFixtureTasks: () => void;
  __clearFixtureAttention: (id: string) => void;
  __startFixtureTask: (id: string) => void;
  __setFixtureWorkerQuestion: (id: string, pending: boolean) => void;
  __failFixtureTask: (id: string) => void;
  __openRemoteCopy: (id: string, phase: 'error' | 'running') => void;
  __openFixtureTask: (id: string | null) => void;
};

const titles: [string, string][] = [
  ['running-a', '整理季度复盘文档'],
  ['selected', '修复登录页闪退'],
  ['review', '竞品调研：定价页'],
  ['export', '导出用户反馈表'],
  ['report', '生成周报初稿'],
  ['running-b', '迁移旧版配置'],
  ['idle-a', '翻译帮助中心文章'],
  ['idle-b', '清理测试数据'],
];
const now = Date.now();
const sessions = titles.map(([id, title], index) => {
  const at = new Date(now - (index + 1) * 1_800_000).toISOString();
  return {
    id, title, userId: 'fixture', source: 'desktop', status: 'active',
    workspaceKind: 'dialogue', workingDir: '/fixture/tasks', agentKind: 'cc',
    model: 'fixture-model', effort: 'medium', permissionMode: 'default', sdkSessionId: null,
    totalTokenUsage: 0, totalCostUsd: 0, contextTokens: 0, contextWindow: 0, fastMode: false,
    clearedAt: null, pinnedAt: null, userSendAt: at, createdAt: at, updatedAt: at,
    extraDirs: [], _count: { messages: 2 },
  } as unknown as Session;
});
fixtureWindow.__fixtureSessions = sessions;
fixtureWindow.__fixtureMessages = {
  selected: ['登录页在恢复会话时会闪退，帮我查一下原因。', '正在检查启动流程和最近的改动…'],
  review: ['对比三家产品的定价页。', '已整理好初稿，需要你确认要不要加入企业版价格。'],
  report: ['根据本周记录写一份周报。', '周报初稿已完成，共四个部分。'],
};

const running = ['running-a', 'selected', 'review', 'export', 'report', 'running-b'];
fixtureWindow.__finishFixtureTasks = () => {
  for (const id of ['review', 'export', 'report']) fixtureWindow.__setFixturePhase(id, null);
  addSessionAttention('review', 'awaiting');
  addSessionAttention('export', 'error');
  addSessionAttention('report', 'done');
};

fixtureWindow.__clearFixtureAttention = (id) => clearSessionAttention(id, { intent: 'explicit' });
fixtureWindow.__startFixtureTask = (id) => markSessionStarting(id);

const remoteDevice = 'fixture-device';
const remoteRow = (id: string, title: string, extra: Partial<Session>) =>
  ({ ...sessions[0], id, title, ...extra }) as Session;
if (ctx.case === 'viewed') {
  remoteProjectsStore.setDeviceSessions(remoteDevice, 'Studio', [
    remoteRow('remote-lead', '整理发布清单', { orcaRole: 'lead' }),
    remoteRow('worker-a', '核对文案', { orcaRole: 'worker', orcaLeadSessionId: 'remote-lead' }),
    remoteRow('worker-b', '核对截图', { orcaRole: 'worker', orcaLeadSessionId: 'remote-lead' }),
  ]);
}
const remoteLeads = remoteProjectsStore
  .getVisibleMergedRemoteSessions()
  .filter((session) => session.id === 'remote-lead');
fixtureWindow.__setFixtureWorkerQuestion = (id, orcaHasPendingQuestion) =>
  remoteProjectsStore.applyPatch(remoteDevice, id, { orcaHasPendingQuestion });

fixtureWindow.__failFixtureTask = (id) => addSessionAttention(id, 'error');
fixtureWindow.__openRemoteCopy = (id, phase) => {
  remoteProjectsStore.setDeviceSessions('fixture-laptop', 'Laptop', [remoteRow(id, '生成周报初稿', {})]);
  applyRemoteSessionActivity('fixture-laptop', {
    sessionId: id, phase, attention: phase === 'error', compactDetail: '', lastActivityAtMs: Date.now(),
  });
};

if (ctx.case === 'strong' || ctx.case === 'list' || ctx.case === 'viewed') setStrongReminderEnabled(true);
const showPanes = ctx.case !== 'list';
if (showPanes && ctx.case !== 'settings') {
  splitGroupStore.addSession('review', 'selected', 'right');
  splitGroupStore.addSession('report', 'review', 'bottom');
}

const noop = () => {};

function Surface() {
  const notifications = useSessionAttentionSnapshot();
  const [ready, setReady] = useState(false);
  const [openId, setOpenId] = useState<string | null>('selected');
  fixtureWindow.__openFixtureTask = setOpenId;
  useEffect(() => {
    for (const id of running) fixtureWindow.__setFixturePhase(id, 'running');
    setReady(true);
  }, []);
  const Row = ctx.case === 'list' ? SessionCard : SessionItem;
  return (
    <div data-fixture-ready={ready ? '' : undefined} className="flex h-screen bg-sidebar">
      <aside className="flex w-[280px] shrink-0 flex-col gap-0.5 p-2">
        {[...sessions, ...remoteLeads].map((session) => (
          <Row
            key={session.id}
            {...(ctx.case === 'list' ? { variant: 'list' as const } : {})}
            session={session}
            isActive={session.id === openId}
            isRunning={false}
            hasAttentionNotification={notifications.has(session.id)}
            onClick={noop}
            onAction={noop}
            onRename={noop}
            onTogglePin={noop}
          />
        ))}
      </aside>
      {showPanes && openId && openId !== 'remote-lead' && (
        <main className="flex min-w-0 flex-1 flex-col bg-content-area">
          <SplitGroup activeSessionId={openId}>{null}</SplitGroup>
        </main>
      )}
    </div>
  );
}

void mountPage({
  route: '/cc-agent/selected',
  host: {
    localDb: {
      messages: { list: async () => [], onCreated: subscription('message-created') },
      sessions: { get: async (id: string) => sessions.find((session) => session.id === id) },
    },
  },
  render: () =>
    ctx.case === 'settings' ? (
      <div data-fixture-ready data-fixture-settings className="bg-surface p-6">
        <NotificationSection />
      </div>
    ) : (
      <WorktreeProvider>
        <Surface />
      </WorktreeProvider>
    ),
});
