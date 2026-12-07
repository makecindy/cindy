/**
 * OrcaWorkerPanel —— 右侧栏「协同」tab 内的 worker-only 面板。
 *
 * 只承载 Worker 侧能力:worker 列表 / focus 切换 / 新建 / 归档 / 当前 focused worker
 * 会话流。Lead 主会话仍由普通 CCAgentSessionView 渲染,这里不复用 OrcaSplitView 的
 * 双栏布局与独立 resize/maximize。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Columns2, X } from 'lucide-react';

import { isSharedTaskPeer } from '@cindy/device-link';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { BotAvatar } from '@/features/bots/BotAvatar';
import { cn } from '@/lib/utils';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { isAgentIslandSupported } from '@/hooks/useAgentIslandSettings';
import { useAgentCapabilities } from '@/hooks/useAgentCapabilities';
import { toast } from '@/lib/toast';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { CCAgentSessionView } from './CCAgentSessionView';
import { CreateWorkerPopover, type WorkerLeadModelDefault } from './CreateWorkerPopover';
import { EditWorkerPopover } from './EditWorkerPopover';
import { RemoteWorkerSessionPane } from './RemoteWorkerSessionPane';
import { WorkerListToolbar } from './RolePillDropdown';
import { useOrcaWorkerSelection } from './hooks/useOrcaWorkerSelection';
import { useWorkerAgentDevices } from './hooks/useWorkerAgentDevices';
import { subscribeNewWorkerShortcut } from './lib/newWorkerShortcut';
import type { ConversationSearchJump } from '../../../shared/conversationSearchJump';
import { isActiveWorkerStatus } from '../../../shared/orca-worker-status';

export interface OrcaWorkerPanelProps {
  leadSessionId: string;
  /** Lead 本身是伙伴时传入其 botId，用于新建 Worker 时从伙伴列表排除自己。 */
  leadBotId?: string | null;
  /**
   * device-link 受控设备：string = 被控设备(远程)，null = 已确认本机，undefined = 归属尚未解析。
   * 本地设置跳转只在归属解析为 null(本机)时启用，未解析时 fail closed，
   * 避免冷启动 / relay 重连竞态把远端上限误当成本机可调。
   */
  deviceId?: string | null;
  /** Lead 的 Agent 运行设备：null = 已确认本机，undefined = 任务信息尚未解析。 */
  agentDeviceId?: string | null;
  /** Lead 当前权限档；完全访问时新建 Worker 弹窗默认完全访问。 */
  leadPermissionMode?: string | null;
  /** Lead 当前模型配置；尚无上次 Worker 模型记忆时默认跟随它。 */
  leadModel?: WorkerLeadModelDefault | null;
  /** SSH 远程 Lead:worker 创建面板的模型清单按 SSH 口径过滤(见 CreateWorkerPopover.sshRemote)。 */
  sshRemote?: boolean;
  /** tab active && RSB 未折叠 && 窗口可见。挂载但不可见时不能清红点 / ack 消息。 */
  viewVisible: boolean;
  /** 重型聊天 snapshot 是否实时刷新；隐藏 keep-alive worker pane 会冻结 messages。 */
  chatRealtime?: boolean;
  focusWorkerSessionId?: string | null;
  focusWorkerHintRevision?: number;
  searchJump?: ConversationSearchJump | null;
  onFocusWorkerSessionIdConsumed?: (revision: number) => void;
  onSelectionIntentCleared?: (revision: number) => void;
  onSearchJumpConsumed?: () => void;
  /**
   * 分离侧栏窗口专用：合并回主窗口并在主窗协同 tab 选中该 Worker。分离窗只有收窄的
   * preload 和轻量入口，撑不起完整聊天视图，所以这里不嵌入 Worker 对话。
   */
  onViewWorkerInMainWindow?: (workerSessionId: string) => void;
}

/**
 * Lead 在被控设备上时,与它同机运行的 worker(没有单独的运行设备)也在那台设备。
 * 在工具栏、任务视图发出任何读取之前,把这些 worker 的归属钉到 Lead 的设备。
 *
 * 设备列表尚未跟上时(唤醒 / 重连后首拉还没落地,或 worker 晚于上一次快照创建),
 * worker 不在镜像分片里,路由会回落本机:2026-11-17 协同面板显示「找不到这条任务」,
 * main 日志是本机 `local-db:sessions:get` NOT_FOUND 与 `maker:worker:project-label`
 * 「Local project required」。远程 worker 的读取不得回退到本机。
 *
 * 只登记路由;访问仍由 main 的 invoke 边界按设备与任务授权。已归属其他设备的不改。
 * 返回值:选中的 worker 是否已经有归属,没有时任务视图先不挂载。
 */
function useLeadDeviceWorkerOrigins(
  leadDeviceId: string | null,
  workerSessionIds: readonly string[],
  selectedSessionId: string | null,
): boolean {
  // 数组引用每次渲染都会变:用内容键驱动,effect 内从键还原输入。
  const key = leadDeviceId
    ? JSON.stringify([leadDeviceId, [...workerSessionIds, ...(selectedSessionId ? [selectedSessionId] : [])]])
    : null;
  useLayoutEffect(() => {
    if (!key) return;
    const [deviceId, sessionIds] = JSON.parse(key) as [string, string[]];
    for (const sessionId of new Set(sessionIds)) {
      if (remoteProjectsStore.getSessionDeviceId(sessionId) === undefined) {
        remoteProjectsStore.pinSessionOrigin(deviceId, sessionId);
      }
    }
  }, [key]);
  const selectedOrigin = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    () => (selectedSessionId ? remoteProjectsStore.getSessionDeviceId(selectedSessionId) : undefined),
  );
  return !leadDeviceId || !selectedSessionId || selectedOrigin !== undefined;
}

function sameVisibleSessionPayload(
  a: string | string[] | null,
  b: string | string[] | null,
): boolean {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export function OrcaWorkerPanel({
  leadSessionId,
  leadBotId,
  deviceId,
  agentDeviceId,
  leadPermissionMode,
  leadModel,
  sshRemote,
  viewVisible,
  chatRealtime = true,
  focusWorkerSessionId,
  focusWorkerHintRevision,
  searchJump,
  onFocusWorkerSessionIdConsumed,
  onSelectionIntentCleared,
  onSearchJumpConsumed,
  onViewWorkerInMainWindow,
}: OrcaWorkerPanelProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  // 分离窗只显示占位、不显示 Worker 对话：不能当作用户在看这个 Worker，
  // 否则「已完成」会被自动确认、提醒也会被清掉。
  const workerConversationVisible = viewVisible && !isSidebarWindow();
  // Worker 可以放 Agent 的其他电脑与分享；Lead 的 Agent 位置未解析时不提供，Worker 跟 Lead。
  const workerAgentDevices = useWorkerAgentDevices({
    controlledDeviceId: agentDeviceId === undefined ? undefined : deviceId,
    leadAgentDeviceId: agentDeviceId,
    sshRemote,
  });
  const {
    workers,
    focusedWorker,
    activeWorkerCount,
    softLimit,
    hardLimit,
    refreshCreationState,
    selectedWorkerRecord,
    selectedWorkerId,
    workerSessionId,
    createOpen,
    setCreateOpen,
    editWorker,
    handleCloseEditWorker,
    handleOpenEditWorker,
    handleUpdateWorker,
    handleCreateWorker,
    handleSwitchFocus,
    handleArchiveWorker,
  } = useOrcaWorkerSelection({
    leadSessionId,
    deviceId: deviceId ?? undefined,
    viewVisible: workerConversationVisible,
    focusWorkerSessionId,
    focusWorkerHintRevision,
    searchJump,
    onFocusWorkerSessionIdConsumed,
    onSelectionIntentCleared,
  });
  const lastAgentIslandPayloadRef = useRef<string | string[] | null>(null);
  const [splitWorkerId, setSplitWorkerId] = useState<string | null>(null);
  useEffect(() => {
    setSplitWorkerId(null);
  }, [leadSessionId]);
  const shownWorker = selectedWorkerRecord ?? focusedWorker;
  const secondaryWorker = useMemo(() => {
    if (isSidebarWindow() || !splitWorkerId || !shownWorker || workers.length < 2) return null;
    const pinned = workers.find((w) => w.workerId === splitWorkerId && w.workerId !== shownWorker.workerId);
    if (pinned) return pinned;
    return workers.find((w) => w.workerId !== shownWorker.workerId) ?? null;
  }, [shownWorker, splitWorkerId, workers]);
  const handleToggleSplitWorker = useCallback(() => {
    if (secondaryWorker) {
      setSplitWorkerId(null);
      return;
    }
    const candidate = workers.find((w) => w.workerId !== shownWorker?.workerId);
    if (candidate) setSplitWorkerId(candidate.workerId);
  }, [secondaryWorker, shownWorker?.workerId, workers]);
  // 在另一台电脑运行的 Worker：本机代理任务不跑 Agent，展示运行设备上的真实任务。
  const remoteDevice =
    shownWorker && shownWorker.sessionId === workerSessionId
      ? shownWorker.executionDevice
      : undefined;
  const secondaryRemoteDevice = secondaryWorker?.executionDevice;
  const workerOriginReady = useLeadDeviceWorkerOrigins(
    typeof deviceId === 'string' ? deviceId : null,
    workers.filter((worker) => !worker.executionDevice && worker.sessionId).map((worker) => worker.sessionId),
    workerSessionId && !remoteDevice ? workerSessionId : null,
  );

  // 改名入口的远程兼容门:归属已确认本机时始终可编辑；device-link 被控端必须显式
  // 声明支持 maker:worker:update(旧被控端 allowlist 不认该 channel)。
  // 归属未解析(undefined)与「设置」入口同口径 fail closed。
  const editingRemote = typeof deviceId === 'string';
  const editWorkerAgent = (selectedWorkerRecord ?? focusedWorker)?.agent;
  // 这里只读整台电脑的协议位；插件引擎不是内置 Agent，按默认的 Codex 读。
  const editCapabilities = useAgentCapabilities(
    editWorkerAgent && editWorkerAgent !== 'acp' ? editWorkerAgent : 'codex',
    editingRemote ? deviceId : undefined,
  );
  const canEditWorker =
    deviceId !== undefined &&
    (!editingRemote || editCapabilities.capabilities?.supportsOrcaWorkerUpdate === true);

  const handleOpenCreate = useCallback(async () => {
    const result = await refreshCreationState();
    if (result.status !== 'applied') {
      toast.error(t('newChat.collaboration.createWorkerRefreshFailed'));
      return;
    }
    const activeCount = result.workers.filter((worker) =>
      isActiveWorkerStatus(worker.status),
    ).length;
    if (result.hardLimit !== null && activeCount >= result.hardLimit) return;
    setCreateOpen(true);
  }, [refreshCreationState, setCreateOpen, t]);

  // 硬上限时 + 按钮不再只是 disabled no-op，而是跳转到协同设置去调高上限（codex P1 逃生口）。
  // 但两类面板不接线跳转（onOpenSettings 传 undefined，+ 按钮回退为 disabled）：
  // 1) 分离侧栏窗口固定在 /sidebar-window 壳路由，本地 navigate 会把辅助窗口整壳替换成主设置
  //    路由，与 CreateWorkerPopover 的 onNavigateToProviders 同口径；
  // 2) device-link 受控 Lead（deviceId 面板）：其 worker 上限走 device-link Orca 路径，
  //    本地 /settings?section=collaboration 读写的是本机 localDb.orcaWorkflows，改不动远程上限。
  const handleOpenSettings = useCallback(() => {
    navigate('/settings?section=collaboration');
  }, [navigate]);

  const activeTeamBotIds = useMemo(() => {
    const keys: string[] = [];
    if (leadBotId) keys.push(`local:${leadBotId}`);
    for (const worker of workers) {
      if (isActiveWorkerStatus(worker.status) && worker.bot?.id) {
        const scope = worker.executionDevice?.deviceId ?? 'local';
        keys.push(`${scope}:${worker.bot.id}`);
      }
    }
    return keys;
  }, [leadBotId, workers]);

  useEffect(() => {
    if (!viewVisible) return;
    let active = true;
    const unsubscribe = subscribeNewWorkerShortcut(async () => {
      // Refresh both worker status and authoritative collaboration settings so the shortcut
      // cannot bypass a newly reached or newly lowered hard limit.
      const result = await refreshCreationState();
      if (!active) return true;
      if (result.status !== 'applied') {
        toast.error(t('newChat.collaboration.createWorkerRefreshFailed'));
        return true;
      }
      const activeCount = result.workers.filter((worker) =>
        isActiveWorkerStatus(worker.status),
      ).length;
      if (result.hardLimit !== null && activeCount < result.hardLimit) setCreateOpen(true);
      return true;
    });
    return () => {
      // Prevent an in-flight refresh from opening the dialog after this panel stopped owning the
      // visible collaboration context. No intent is retained for a later mount.
      active = false;
      unsubscribe();
    };
  }, [refreshCreationState, setCreateOpen, t, viewVisible]);

  useEffect(() => {
    if (!isAgentIslandSupported()) return;
    // 可见性归属契约:协同 tab 真正可见时由 worker panel 上报 [lead, worker]；
    // 隐藏、切 tab 或折叠 RSB 时回落为 lead,避免和主 Lead 视图靠 effect 时序抢归属。
    // 分离窗只显示占位,Worker 对话不可见,同样回落为 lead。
    const visibleSessionIds =
      workerConversationVisible && workerSessionId && workerSessionId !== leadSessionId
        ? [leadSessionId, workerSessionId]
        : leadSessionId;
    if (!sameVisibleSessionPayload(lastAgentIslandPayloadRef.current, visibleSessionIds)) {
      lastAgentIslandPayloadRef.current = visibleSessionIds;
      void window.electronAPI.agentIsland?.setVisibleSession?.(visibleSessionIds);
    }
  }, [leadSessionId, workerConversationVisible, workerSessionId]);

  useEffect(() => {
    return () => {
      if (!isAgentIslandSupported()) return;
      if (lastAgentIslandPayloadRef.current !== leadSessionId) {
        lastAgentIslandPayloadRef.current = leadSessionId;
        void window.electronAPI.agentIsland?.setVisibleSession?.(leadSessionId);
      }
    };
  }, [leadSessionId]);

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-content-area">
      <div className="flex h-8 shrink-0 items-center border-b border-border/40 px-3 text-11 font-medium leading-none text-muted-foreground">
        <WorkerListToolbar
          leadSessionId={leadSessionId}
          worker={selectedWorkerRecord ?? focusedWorker}
          workers={workers}
          selectedWorkerId={selectedWorkerId}
          activeWorkerCount={activeWorkerCount}
          softLimit={softLimit}
          hardLimit={hardLimit}
          onSwitchFocus={handleSwitchFocus}
          onOpenCreate={() => void handleOpenCreate()}
          onOpenSettings={isSidebarWindow() || deviceId !== null ? undefined : handleOpenSettings}
          pluginEngineDeviceId={typeof deviceId === 'string' ? deviceId : undefined}
          onArchiveWorker={handleArchiveWorker}
          onEditWorker={canEditWorker ? handleOpenEditWorker : undefined}
          clearAttentionWhenVisible={workerConversationVisible}
          trailingActions={
            !isSidebarWindow() && workers.length >= 2 ? (
              <Tip
                text={
                  secondaryWorker
                    ? t('orca.split.collapseSplitWorkers')
                    : t('orca.split.expandSplitWorkers')
                }
              >
                <button
                  type="button"
                  aria-label={
                    secondaryWorker
                      ? t('orca.split.collapseSplitWorkers')
                      : t('orca.split.expandSplitWorkers')
                  }
                  aria-pressed={Boolean(secondaryWorker)}
                  className={cn(
                    'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border transition-colors',
                    secondaryWorker
                      ? 'border-[var(--accent-cta-bg)] bg-[var(--accent-cta-bg)] text-[var(--accent-pure-cta-fg)]'
                      : 'border-[var(--border-default)] bg-[var(--surface-elevated)] text-[var(--text-secondary)] hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]',
                  )}
                  onClick={handleToggleSplitWorker}
                >
                  <Columns2 size={13} aria-hidden />
                </button>
              </Tip>
            ) : undefined
          }
        />
      </div>
      <div className={cn(
        'chat-rail-compact min-h-0 flex-1',
        secondaryWorker && 'grid grid-cols-2 divide-x divide-border/40',
      )}>
        {workerSessionId && isSidebarWindow() ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-3 px-6 text-center">
            <p className="text-sm text-muted-foreground">
              {t('orca.split.workerHiddenInSeparateWindow')}
            </p>
            {onViewWorkerInMainWindow && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => onViewWorkerInMainWindow(workerSessionId)}
              >
                {t('orca.split.viewWorkerInMainWindow')}
              </Button>
            )}
          </div>
        ) : workerSessionId && remoteDevice ? (
          <div className="flex h-full min-h-0 min-w-0 flex-col">
            {secondaryWorker && shownWorker ? (
              <div className="flex h-7 shrink-0 items-center gap-1.5 border-b border-border/40 px-2.5 text-11 font-medium text-[var(--text-secondary)]">
                {shownWorker.bot ? (
                  <BotAvatar
                    bot={shownWorker.executionDevice?.deviceId ? { ...shownWorker.bot, deviceId: shownWorker.executionDevice.deviceId } : shownWorker.bot}
                    size="xs"
                    className="h-4 w-4 text-10"
                  />
                ) : null}
                <span className="min-w-0 truncate">{shownWorker.bot?.name ?? shownWorker.role}</span>
                {shownWorker.executionDevice?.deviceName ? (
                  <span className="shrink-0 truncate text-10 font-normal text-[var(--text-tertiary)]">
                    · {shownWorker.executionDevice.deviceName}
                  </span>
                ) : null}
              </div>
            ) : null}
            <div className="min-h-0 flex-1">
              <RemoteWorkerSessionPane
                key={workerSessionId}
                leadSessionId={leadSessionId}
                device={remoteDevice}
                viewVisible={viewVisible}
                chatRealtime={chatRealtime}
                searchJumpProp={searchJump}
                onSearchJumpConsumed={onSearchJumpConsumed}
              />
            </div>
          </div>
        ) : workerSessionId && !workerOriginReady ? null : workerSessionId ? (
          <div className="flex h-full min-h-0 min-w-0 flex-col">
            {secondaryWorker && shownWorker ? (
              <div className="flex h-7 shrink-0 items-center gap-1.5 border-b border-border/40 px-2.5 text-11 font-medium text-[var(--text-secondary)]">
                {shownWorker.bot ? (
                  <BotAvatar
                    bot={shownWorker.executionDevice?.deviceId ? { ...shownWorker.bot, deviceId: shownWorker.executionDevice.deviceId } : shownWorker.bot}
                    size="xs"
                    className="h-4 w-4 text-10"
                  />
                ) : null}
                <span className="min-w-0 truncate">{shownWorker.bot?.name ?? shownWorker.role}</span>
                {shownWorker.executionDevice?.deviceName ? (
                  <span className="shrink-0 truncate text-10 font-normal text-[var(--text-tertiary)]">
                    · {shownWorker.executionDevice.deviceName}
                  </span>
                ) : null}
              </div>
            ) : null}
            <div className="min-h-0 flex-1">
              <CCAgentSessionView
                key={workerSessionId}
                sessionIdProp={workerSessionId}
                compact
                orcaMode
                compactToolbar
                viewVisible={viewVisible}
                chatRealtime={chatRealtime}
                searchJumpProp={searchJump}
                onSearchJumpConsumed={onSearchJumpConsumed}
                navigationMode="sidebar-embedded"
                sidebarTargetSessionId={leadSessionId}
              />
            </div>
          </div>
        ) : (
          <div className="flex h-full w-full items-center justify-center px-6 text-center text-sm text-muted-foreground">
            {t('orca.split.waitingForWorker')}
          </div>
        )}
        {secondaryWorker ? (
          <div className="flex min-h-0 min-w-0 flex-col">
            <div className="flex h-7 shrink-0 items-center justify-between gap-1.5 border-b border-border/40 px-2.5 text-11 font-medium text-[var(--text-secondary)]">
              <span className="flex min-w-0 items-center gap-1.5 truncate">
                {secondaryWorker.bot ? (
                  <BotAvatar
                    bot={secondaryWorker.executionDevice?.deviceId ? { ...secondaryWorker.bot, deviceId: secondaryWorker.executionDevice.deviceId } : secondaryWorker.bot}
                    size="xs"
                    className="h-4 w-4 text-10"
                  />
                ) : null}
                <span className="min-w-0 truncate">{secondaryWorker.bot?.name ?? secondaryWorker.role}</span>
                {secondaryWorker.executionDevice?.deviceName ? (
                  <span className="shrink-0 truncate text-10 font-normal text-[var(--text-tertiary)]">
                    · {secondaryWorker.executionDevice.deviceName}
                  </span>
                ) : null}
              </span>
              <button
                type="button"
                aria-label={t('orca.split.collapseSplitWorkers')}
                className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]"
                onClick={() => setSplitWorkerId(null)}
              >
                <X size={12} aria-hidden />
              </button>
            </div>
            <div className="min-h-0 flex-1">
              {secondaryRemoteDevice ? (
                <RemoteWorkerSessionPane
                  key={secondaryWorker.sessionId}
                  leadSessionId={leadSessionId}
                  device={secondaryRemoteDevice}
                  viewVisible={viewVisible}
                  chatRealtime={chatRealtime}
                />
              ) : (
                <CCAgentSessionView
                  key={secondaryWorker.sessionId}
                  sessionIdProp={secondaryWorker.sessionId}
                  compact
                  orcaMode
                  compactToolbar
                  viewVisible={viewVisible}
                  chatRealtime={chatRealtime}
                  navigationMode="sidebar-embedded"
                  sidebarTargetSessionId={leadSessionId}
                />
              )}
            </div>
          </div>
        ) : null}
      </div>
      <CreateWorkerPopover
        leadSessionId={leadSessionId}
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreate={handleCreateWorker}
        deviceId={deviceId ?? undefined}
        sshRemote={sshRemote}
        // 工作电脑与 Lead 的 Agent 位置独立；SSH 沿用原限制。
        executionDevicesEnabled={deviceId !== undefined && !sshRemote && !isSharedTaskPeer(deviceId ?? '')}
        projectSelectionEnabled={deviceId !== undefined}
        // Worker 的模型目录默认跟 Lead 的 Agent 所在电脑；远控时由任务所在电脑代读。
        leadAgentDeviceId={workerAgentDevices.leadAgentDeviceId}
        actualLeadAgentDeviceId={agentDeviceId === undefined ? 'unknown' : agentDeviceId}
        remoteAgentDevices={workerAgentDevices.devices}
        catalogHostDeviceId={workerAgentDevices.catalogHostDeviceId}
        // 本机与 Device Link 远端 Lead 均可选插件引擎；未解析、SSH 与共享访客保持关闭。
        pluginEnginesEnabled={deviceId !== undefined && !sshRemote && !isSharedTaskPeer(deviceId ?? '')}
        leadPermissionMode={leadPermissionMode}
        leadModel={leadModel}
        excludeBotId={leadBotId}
        excludeBotIds={activeTeamBotIds}
      />
      <EditWorkerPopover
        open={!!editWorker}
        worker={editWorker}
        onClose={handleCloseEditWorker}
        onSave={handleUpdateWorker}
      />
    </div>
  );
}
