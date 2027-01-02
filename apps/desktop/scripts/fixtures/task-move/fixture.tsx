import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Bot, Folder, GitBranch, GitPullRequest, MessagesSquare, MoreHorizontal, PanelLeft, SquarePen } from 'lucide-react';
import { mountPage, subscription } from '../../ui-page/harness';
import type { Session } from '../../../src/renderer/lib/ccAgent.types';
import type { ChatMessage } from '../../../src/renderer/lib/makerChatStore';
import { SystemCard } from '../../../src/renderer/components/chat/SystemCard';
import { ChatInput } from '../../../src/renderer/components/new-chat/ChatInput';
import { PluginUiProvider } from '../../../src/renderer/cindy-brain/PluginUiContributions';
import { useAttachments } from '../../../src/renderer/hooks/useAttachments';
import {
  RunningStatusBar,
  SessionMessageStream,
} from '../../../src/renderer/features/cc-agent/CCAgentSessionView';
import { PendingTaskMoveChip } from '../../../src/renderer/features/cc-agent/PendingTaskMoveChip';
import { TaskMoveBanner } from '../../../src/renderer/features/cc-agent/TaskMoveBanner';
import { TaskMoveDialog } from '../../../src/renderer/features/cc-agent/sidebar/TaskMoveDialog';
import { TaskMoveSubmenu } from '../../../src/renderer/features/cc-agent/sidebar/TaskMoveSubmenu';
import { askRunningTaskMove } from '../../../src/renderer/features/cc-agent/sidebar/runningTaskMove';
import {
  clearPendingLocalTaskMoveNotice,
  setPendingLocalTaskMoveNotice,
  taskMoveKey,
} from '../../../src/renderer/features/cc-agent/sidebar/taskMoveDispatch';
import { ConfirmDialogProvider, useConfirmDialog } from '../../../src/renderer/components/ui/confirm-dialog-provider';
import { getDefaultVoiceInputSettings } from '../../../src/shared/voiceInputData';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../../src/renderer/components/ui/dropdown-menu';

const device = (deviceId: string, name: string, extra: Record<string, unknown> = {}) => ({
  deviceId,
  name,
  online: true,
  isSelf: false,
  controlEnabled: true,
  remoteControlEnabled: true,
  platform: 'darwin',
  ...extra,
});

const caps: Record<string, Record<string, unknown>> = {
  laptop: { taskMove: true, teamMigration: true, anyModel: true, partialMove: true, agents: ['cc'] },
  studio: { taskMove: true, teamMigration: true, anyModel: true, partialMove: true, agents: ['cc'], projects: ['~/Code/cindy'] },
  old: { agents: ['cc'] },
  codex: { taskMove: true, anyModel: true, partialMove: true, agents: ['codex'] },
};

const base = { supported: true, deviceId: 'laptop', moving: true, targetDeviceId: 'studio', targetSessionId: 'moved', targetDeviceName: 'Studio' };
const waitFailures: Record<string, Record<string, unknown>> = {
  offline: { ...base, stage: 'preparing', error: 'MIGRATION_TARGET_UNREACHABLE', cancellable: true },
  maintenance: { ...base, stage: 'preparing', error: 'MIGRATION_HOST_NOT_READY', cancellable: true },
  revoked: { ...base, stage: 'cancelled', error: 'MIGRATION_ACCESS_REVOKED' },
};
const waitingFor: Record<string, Record<string, unknown>> = {
  queue: { ...base, stage: 'preparing', waitingForTurn: true, waitingFor: 'queue' },
  directory: { ...base, stage: 'preparing', waitingForTurn: true, waitingFor: 'directory' },
  confirming: { ...base, stage: 'transferring', confirming: true, error: 'MIGRATION_TIMEOUT' },
};
const statuses: Record<string, Record<string, unknown>> = {
  waiting: { ...base, stage: 'preparing', waitingForTurn: 1 },
  moving: { ...base, stage: 'transferring', running: true, cancellable: true, progress: { phase: 'sending', sentBytes: 37_000_000, totalBytes: 88_000_000, bytesPerSecond: 4_000_000 } },
  moved: { ...base, stage: 'complete', pausedBindings: [{ kind: 'schedule', name: 'Group report' }, { kind: 'share' }, { kind: 'im' }] },
  partial: {
    ...base,
    stage: 'complete',
    left: { files: 'rebuildable', entries: 2, queued: 1 },
    skipped: {
      total: 2,
      entries: [
        { path: 'data/locked.db', code: 'MIGRATION_FILE_UNREADABLE' },
        { path: 'logs/server.log', code: 'MIGRATION_FILE_CHANGED' },
      ],
    },
  },
  failed: { ...base, stage: 'cancelled', error: 'MIGRATION_NO_SPACE', errorSize: { needed: 3_200_000_000, limit: 2_000_000_000 } },
};

function RunningHereQuestion() {
  const { t } = useTranslation();
  const { confirmThree } = useConfirmDialog();
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    void askRunningTaskMove(confirmThree, t, 'website');
  }, [confirmThree, t]);
  return <span hidden data-fixture-view="running-here" />;
}

const CONVERSATION_MESSAGES: ChatMessage[] = [
  {
    clientId: 'u1',
    role: 'user',
    content: '帮我把《烤红薯捏捏》解压互动小游戏的物理形变和烤焦粒子效果补齐，顺便检查一下移动端触控手感。',
    createdAt: '2026-12-30T11:50:00Z',
  },
  {
    clientId: 'a1',
    role: 'assistant',
    turnCompleted: true,
    assistantPhase: 'final_answer',
    content:
      '已经梳理完《烤红薯捏捏》的交互节点与渲染管线：\n\n' +
      '### 当前调整项\n' +
      '- **表皮软体回弹**：用 12 点弹簧网格替换原刚性缩放，按压深度映射到焦糖脆皮裂纹纹理与剥皮音效。\n' +
      '- **热气与碳烤微粒**：在拨开红薯瓣时按压点生成低密度暖光粒子，帧率稳定在 60fps。\n' +
      '- **触控防误触**：在画布边缘增加 12pt 保护区，避免滑动返回误触发。\n\n' +
      '正在整理可运行包并跑完最后一轮触控边界检查，完成后直接输出预览链接。',
    createdAt: '2026-12-30T11:54:00Z',
  },
] as unknown as ChatMessage[];

function WaitingInChatView({ crowded = false }: { crowded?: boolean }) {
  const activeSession = session('in-chat-waiting');
  const attachmentState = useAttachments({ workingDir: '/projects/taptap-play' });
  useEffect(() => {
    const key = taskMoveKey(activeSession.id, null);
    const notice = {
      name: 'TapTap Play',
      cancel: () => clearPendingLocalTaskMoveNotice(key, notice),
    };
    setPendingLocalTaskMoveNotice(key, notice);
    return () => clearPendingLocalTaskMoveNotice(key, notice);
  }, [activeSession.id]);

  return (
    <PluginUiProvider>
      <div className="flex h-screen w-screen overflow-hidden bg-[hsl(var(--content-area))] text-[var(--text-primary)]" data-fixture-view="waiting-in-chat">
        <aside className="flex w-[240px] shrink-0 flex-col border-r border-[var(--border-default)] bg-sidebar px-3 py-3">
          <div className="mb-3 flex items-center justify-between px-1.5 text-[var(--text-secondary)]">
            <PanelLeft size={16} />
            <SquarePen size={15} />
          </div>
          <div className="mb-1.5 px-2 text-11 font-medium text-[var(--text-tertiary)]">TapTap Play</div>
          <div className="flex flex-col gap-1">
            <div className="flex h-8 items-center gap-2 rounded-full bg-sidebar-item-active px-3 text-13 text-sidebar-item-active-foreground shadow-[inset_0_0_0_1px_var(--sidebar-item-active-border)]">
              <span className="size-1.5 shrink-0 rounded-full bg-[var(--focus-ring)]" />
              <span className="truncate" title="复制《烤红薯捏捏》解压互动小游戏">复制《烤红薯捏捏》解压互动小游戏</span>
            </div>
            <div className="flex h-8 items-center gap-2 rounded-full px-3 text-13 text-[var(--text-secondary)]">
              <Folder size={13} className="shrink-0 text-[var(--text-tertiary)]" />
              <span className="truncate">物理材质与音效打磨</span>
            </div>
            <div className="flex h-8 items-center gap-2 rounded-full px-3 text-13 text-[var(--text-secondary)]">
              <Folder size={13} className="shrink-0 text-[var(--text-tertiary)]" />
              <span className="truncate">上线前尺寸与性能核对</span>
            </div>
          </div>
        </aside>
        <main className="relative flex min-w-0 flex-1 flex-col bg-[hsl(var(--content-area))]">
          <header className="flex h-[46px] shrink-0 items-center justify-between gap-2 px-4">
            <div className="flex min-w-0 flex-1 items-center gap-0.5 pl-1">
              <span className="mr-1 inline-flex size-5 shrink-0 items-center justify-center text-[var(--text-secondary)]" aria-hidden="true">
                {crowded ? <Folder size={16} strokeWidth={1.75} /> : <MessagesSquare size={16} strokeWidth={1.75} />}
              </span>
              <span className="min-w-0 max-w-[40vw] truncate text-sm font-medium text-foreground" title="复制《烤红薯捏捏》解压互动小游戏">
                复制《烤红薯捏捏》解压互动小游戏
              </span>
              {crowded && (
                <span className="ml-1.5 inline-flex h-6 min-w-0 max-w-[140px] shrink items-center gap-1 rounded-full px-2 text-12 text-[var(--text-secondary)]" title="由 小助理 发起">
                  <Bot size={13} aria-hidden="true" className="shrink-0" />
                  <span className="truncate">小助理</span>
                </span>
              )}
              <span className="ml-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--cmd-palette-item-meta)]" data-testid="header-more">
                <MoreHorizontal size={15} />
              </span>
              {crowded && (
                <div className="ml-1.5 flex min-w-0 shrink items-center gap-1">
                  <span className="inline-flex min-w-0 max-w-36 items-center gap-1 rounded-full px-1.5 py-0.5 text-12 text-[var(--cmd-palette-item-meta)]" title="feat/sweet-potato-physics">
                    <GitBranch size={12} strokeWidth={1.5} className="shrink-0" />
                    <span className="truncate">feat/sweet-potato-physics</span>
                  </span>
                  <span className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-[var(--border-default)] px-2 text-11 text-[var(--text-secondary)]">
                    <GitPullRequest size={12} className="shrink-0" />
                    #28719
                  </span>
                  <span className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-[var(--border-default)] px-2 text-11 text-[var(--text-secondary)]">
                    <GitPullRequest size={12} className="shrink-0" />
                    #28720
                  </span>
                </div>
              )}
              <PendingTaskMoveChip session={activeSession} />
            </div>
            <div className="flex shrink-0 items-center gap-2 text-[var(--text-secondary)]">
              <span className="text-12">查看所有文件</span>
            </div>
          </header>
          <section className="wallpaper-message-viewport relative min-h-0 flex-1">
            <SessionMessageStream
              switchView="task"
              sessionId={activeSession.id}
              messages={CONVERSATION_MESSAGES}
              workingDir="/projects/taptap-play"
              historyLoaded
              bottomPadding={190}
            />
          </section>
          <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col items-center px-6">
            <div className="pointer-events-none h-8 w-full">
              <div className="wallpaper-composer-fade h-full w-full bg-gradient-to-t from-[hsl(var(--content-area))] to-transparent" />
            </div>
            <div className="wallpaper-composer-zone pointer-events-auto flex w-full flex-col items-center bg-[hsl(var(--content-area))] pb-5">
              <div className="mx-auto w-full max-w-[720px]">
                <RunningStatusBar
                  status="正在生成"
                  visible
                  tokenUsage={77300}
                  startedAt={Date.now() - 265_000}
                  generationReliable={false}
                  inputWidth="100%"
                />
              </div>
              <div className="relative mx-auto flex w-full max-w-[720px] flex-col items-center">
                <ChatInput
                  sessionId={activeSession.id}
                  draftKey={activeSession.id}
                  initialWorkingDir="/projects/taptap-play"
                  runtimeAgentKind="claude-code"
                  vendorKey="cc"
                  attachmentState={attachmentState}
                  onSend={async () => true}
                />
              </div>
            </div>
          </div>
        </main>
        {crowded && (
          <aside className="flex w-[300px] shrink-0 flex-col border-l border-[var(--border-default)] bg-[var(--surface)] px-4 py-3 text-12 text-[var(--text-secondary)]">
            <div className="font-medium text-[var(--text-primary)]">右侧工作区面板</div>
            <div className="mt-2">文件 · 改动 · 终端</div>
          </aside>
        )}
      </div>
    </PluginUiProvider>
  );
}

const session = (id: string) =>
  ({ id, title: 'Refactor sidebar', status: 'active', agentKind: 'cc', workspaceKind: 'project' }) as Session;

mountPage({
  route: '/',
  host: ctx => ({
    onSelectionContextMenuAddToChat: subscription('selection'),
    agentIsland: { onSessionActivity: subscription('activity') },
    maker: {
      polishWorkingStatus: async () => null,
      listDesktopCommands: async () => ({ success: true, commands: [] }),
      listAgentCommands: async () => ({ success: true, commands: [] }),
      listAgentSkills: async () => ({ success: true, skills: [] }),
      onGoalStatusChanged: subscription('goal-status'),
      onDesktopCommandTriggered: subscription('desktop-command'),
      onSessionCredentialSwitchApplied: subscription('credential-applied'),
      onSessionCredentialSwitchFailed: subscription('credential-failed'),
      onPiPackagesChanged: subscription('pi-packages'),
      onPluginUiState: subscription('plugin-ui'),
      getGoalStatus: async () => null,
      getSessionAgentSwitchIntent: async () => null,
    },
    skillhub: {
      onLocalStateChanged: subscription('skillhub-local'),
    },
    ghosts: {
      listSync: () => ({ ghosts: [] }),
      onChanged: subscription('ghosts'),
    },
    voiceInput: {
      getSettings: async () => getDefaultVoiceInputSettings(),
      onSettingsChanged: subscription('voice-settings'),
      getDataSnapshot: () => ({
        settings: { ...getDefaultVoiceInputSettings(ctx.platform === 'win32' ? 'win32' : 'darwin'), playInteractionSound: false },
      }),
      onDataChanged: subscription('voice-data'),
      getMicrophonePermissionCached: () => ({ ok: true, status: 'granted' }),
      onGlobalShortcutTrigger: subscription('voice-shortcut'),
      onEvent: subscription('voice-event'),
    },
    deviceLink: {
      getState: async () => ({ linkStatus: 'online' }),
      onStatusChanged: subscription('deviceLink.status'),
      onRemotePush: subscription('deviceLink.remotePush'),
      listDevices: async () => ({
        devices: [
          device('laptop', 'MacBook Pro', { isSelf: true }),
          device('studio', 'Studio'),
          device('mini', 'Mac mini', { online: false }),
          device('office', 'Office iMac', { remoteControlEnabled: false }),
          device('old', 'Old MacBook'),
          device('codex', 'Build box', { platform: 'linux' }),
          device('phone', 'iPhone', { platform: 'ios' }),
          device('browser', 'Chrome', { platform: 'web' }),
          device('air', 'MacBook Air', { online: false }),
        ],
      }),
      getWolStatus: async () => ({
        offlineTargets: ctx.data.wakeable ? { mini: { deviceId: 'mini', canWake: true } } : {},
      }),
      onPresenceChanged: subscription('deviceLink.presence'),
      wakeDevice: async () => ({ ok: true }),
      taskMigration: async (
        deviceId: string | null,
        command: { action: string; sessionId?: string; changesOnly?: boolean },
      ) => {
        const id = deviceId ?? 'laptop';
        const gitMove = ctx.data.changesOnly === true;
        if (command.action === 'start' && ctx.data.refusal)
          throw new Error('[PRECONDITION_FAILED] ' + ctx.data.refusal);
        if (command.action === 'caps')
          return { supported: true, deviceId: id, ...caps[id], ...(gitMove && id === 'studio' ? { gitMove: true } : {}) };
        if (command.action === 'move-info')
          return {
            supported: true,
            deviceId: id,
            moveInfo: {
              anyModel: true,
              running: ctx.data.running !== false,
              ...(ctx.data.queued ? { queued: true } : {}),
              bindings: [{ kind: 'schedule', name: 'Nightly', moves: true }, { kind: 'goal' }, { kind: 'schedule', name: 'Group report' }, { kind: 'share' }, { kind: 'im' }],
            },
          };
        if (command.action === 'estimate')
          return {
            supported: true,
            deviceId: id,
            estimate:
              gitMove && command.changesOnly
                ? { fileCount: 5, bytes: 23_440, changesOnly: { commits: 1 } }
                : { fileCount: 1284, bytes: 88_000_000, ...(ctx.data.leaves ? { leaves: ctx.data.leaves } : {}) },
          };
        if (ctx.data.view === 'cancel-refused') {
          if (command.action === 'status') return { ...base, stage: 'transferring', cancellable: true };
          if (command.action === 'cancel') throw new Error('[PRECONDITION_FAILED] ' + command.sessionId);
        }
        if (command.action === 'status') {
          const views =
            ctx.data.view === 'wait-failures' ? waitFailures : ctx.data.view === 'waiting-for' ? waitingFor : statuses;
          return views[command.sessionId ?? ''] ?? { supported: true, deviceId: id };
        }
        return { supported: true, deviceId: id };
      },
    },
  }),
  render: ctx =>
    ctx.data.view === 'waiting-in-chat' ? (
      <WaitingInChatView crowded={ctx.data.crowded === true} />
    ) : ctx.data.view === 'running-here' ? (
      <ConfirmDialogProvider>
        <RunningHereQuestion />
      </ConfirmDialogProvider>
    ) : ctx.data.view === 'menu' ? (
      <main className="p-4" data-fixture-view="menu">
        <DropdownMenu defaultOpen modal={false}>
          <DropdownMenuTrigger>More</DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-[240px]">
            <TaskMoveSubmenu
              session={session('menu')}
              disabled={false}
              localProjects={
                <>
                  <DropdownMenuItem className="h-8 gap-2">cindy</DropdownMenuItem>
                  <DropdownMenuItem className="h-8 gap-2">website</DropdownMenuItem>
                </>
              }
              onBrowseRemote={() => {}}
              onContinueElsewhere={() => {}}
            />
          </DropdownMenuContent>
        </DropdownMenu>
      </main>
    ) : ctx.data.view === 'cancel-refused' ? (
      <main className="flex flex-col gap-3 p-4" data-fixture-view="cancel-refused">
        <TaskMoveBanner session={session('MIGRATION_HOST_NOT_READY')} />
        <TaskMoveBanner session={session('MIGRATION_OUTCOME_UNKNOWN')} />
      </main>
    ) : ctx.data.view === 'wait-failures' || ctx.data.view === 'waiting-for' ? (
      <main className="flex flex-col gap-3 p-4">
        {Object.keys(ctx.data.view === 'waiting-for' ? waitingFor : waitFailures).map(id => (
          <TaskMoveBanner key={id} session={session(id)} className="w-full max-w-[720px]" />
        ))}
      </main>
    ) : ctx.data.view === 'banners' ? (
      <main className="flex flex-col gap-3 p-4">
        {Object.keys(statuses).map(id => (
          <TaskMoveBanner key={id} session={session(id)} className="w-full max-w-[720px]" />
        ))}
        <SystemCard cardType="task-move" data={{ direction: 'out', from: 'MacBook Pro', to: 'Studio' }} />
        <SystemCard cardType="task-move" data={{ direction: 'in', from: 'MacBook Pro', to: 'Studio', model: { from: 'Opus 5.5', to: 'Sonnet 5.5' } }} />
        <SystemCard cardType="task-move" data={{ direction: 'in', from: 'MacBook Pro', to: 'Studio', modelHost: 'MacBook Pro' }} />
        <SystemCard cardType="task-move" data={{ direction: 'in', from: 'MacBook Pro', to: 'Studio', needsModel: true }} />
        <SystemCard cardType="task-move" data={{ direction: 'in', from: 'MacBook Pro', to: 'Studio', left: { files: 'rebuildable', entries: 2, queued: 1 } }} />
      </main>
    ) : (
      <>
        {ctx.data.picked ? <span hidden data-fixture-view="picked" /> : null}
        {ctx.data.refusal ? <span hidden data-fixture-view="refusal" /> : null}
        <TaskMoveDialog
          session={session('dialog')}
          initialDeviceId={typeof ctx.data.picked === 'string' ? ctx.data.picked : undefined}
          onDismiss={() => {}}
        />
      </>
    ),
});
