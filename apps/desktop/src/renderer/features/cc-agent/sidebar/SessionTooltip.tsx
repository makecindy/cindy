import { prNumberLabel } from '@cindy/maker-shared';
/**
 * SessionTooltip — sidebar 会话行的统一 hover 浮层。
 *
 * 按优先级二选一渲染同一浮层,避免同一行套多层 tooltip:
 *   1. **PR 引用**(session-git-pr-context):有 PR 引用时显示 owner/repo#N +
 *      状态 + 未解决评论 + 标题;状态按需加载(首次悬停打开触发
 *      fetchStatusesForSession,共享缓存 + main 60s TTL,规则 7 不做 loading 态)。
 *   2. **项目来源**(sourceLabel):无 PR 时展示"Cindy""对话"等来源标签,
 *      与工作空间左下角同口径,orca-lead / 罕见来源走 workingDir basename 回退
 *      (规则见 lib/sessionSourceLabel.ts)。
 *   3. 两者都无 → 直接透传 children,保持"密集列表少挂 Tip"的既有取舍。
 *
 * 视觉:覆盖 Radix 默认的 --tooltip-bg 深黑背景,改用主题 surface-elevated +
 * border-default + --shadow-menu 的浅色胶囊,与侧栏融进同一套调色板(规则 16)。
 */

import { CircleX, GitPullRequest, MessageSquare } from 'lucide-react';
import { isSharedTaskPeer, providerSharePickerState } from '@cindy/device-link';
import { useTranslation } from 'react-i18next';
import { useEffect, useState, type ReactNode } from 'react';

import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import { engineIconKindOf } from '@/components/sidebar/VendorIcon';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { deviceDisplayName } from '@/lib/deviceName';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { useProviderShareReceived } from '@/features/provider-share/providerShareStore';
import { usePluginEngineIdentity } from '@/hooks/usePluginEngines';
import { modelCatalogKey } from '../../../../shared/controlledModelCatalog';
import { pluginEngineKeyFromProviderId } from '../../../../shared/pluginEngines';
import {
  isProviderShareAgentDeviceId,
  providerShareIdOfAgentDeviceId,
} from '../../../../shared/providerShare';
import type { Session } from '@/lib/ccAgent.types';
import type { PrStatusResult, SessionPrRef } from '@/lib/gitContext.types';
import { prStatusKey, MAX_STATUS_QUERIES } from '@/lib/prStatus';
import { usePrStatuses } from '@/contexts/PrRefsContext';
import { prStatusColor, PR_STATUS_ICON, prFailureCopyKey } from '../gitContextPrVisuals';
import { formatSidebarFutureTime } from '../lib/formatSidebarTime';
import { useAutomationScheduleSessionInfo } from '../hooks/useAutomationScheduleSessionIndex';

const META_TOOLTIP_DELAY_MS = 450;

const CONTENT_SURFACE_CLASS = cn(
  'bg-[var(--surface-elevated)] text-[var(--text-primary)]',
  // base Tooltip.Content 默认 border-transparent（深底气泡不要浅描边）。
  // tailwind-merge 不会被无 variant 的 border-[...] 单独覆盖 dark 态，需要显式
  // dark: override 才能让这个浅色浮层在两模式下都看得到边框。
  'border-[var(--border-default)] dark:border-[var(--border-default)] shadow-[shadow:var(--shadow-menu)]',
);

/**
 * 只把 Radix 的**关闭**请求回灌给行级受控开关。
 *
 * 打开仍由行的 `onPointerOver` / `onFocusCapture` 谓词决定:Radix Trigger 自己会在
 * 指针进入时请求打开,写回调用方就绕过了行内动作按钮的排除判断,行级浮层会压在动作
 * 的 Tip 上。关闭请求(点别处 / Esc / 窗口失活)必须回灌,否则受控 open 关不掉。
 */
function closeRequestOnly(onOpenChange?: (open: boolean) => void) {
  return (open: boolean) => {
    if (!open) onOpenChange?.(false);
  };
}

export interface SessionTooltipMeta {
  session: Session;
  sourceLabel?: string;
  workingDir?: string;
  hasAutomation?: boolean;
  followerNames?: readonly string[];
}

export interface SessionTooltipProps {
  sessionId: string;
  /** 该 session 关联的 PR 引用列表;非空时浮层内容切到 PR 视图。 */
  prRefs: readonly SessionPrRef[];
  /** 项目来源标签(项目 displayName / "对话" / workingDir basename),无 PR 时使用。 */
  sourceLabel?: string;
  /** Plain text set by the owner of a plugin page Session. */
  hoverText?: string | null;
  /**
   * 单独渲染的 automation-generated 会话(未被 AutomationSessionGroupItem 吸走)
   * 需要展示下次运行或停止状态浮层。
   * 优先级:PR > automation > sourceLabel(PR 承载工程上下文最重,automation 承载
   * 计划信息次之,sourceLabel 只是「来自哪个项目」的静态标签)。
   */
  isAutomationSession?: boolean;
  /**
   * 行的次级归属上下文（项目名 / 设备名 / Harness / 自动化 / 跟进伙伴）。
   * 仅在浮层实际打开后才在 Tooltip.Content 内挂载解析，零静息订阅成本。
   */
  meta?: SessionTooltipMeta;
  /**
   * 受控开关。普通任务行在指针进入内嵌动作时传 false，避免行级详情与动作 Tip 重叠。
   * 未提供时保持各变体原有的 Radix 非受控行为。
   */
  controlledOpen?: boolean;
  /** 受控开关的关闭请求(点别处 / Esc / 窗口失活),调用方据此复位。 */
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}

export function SessionTooltip({
  sessionId,
  prRefs,
  sourceLabel,
  hoverText,
  isAutomationSession,
  meta,
  controlledOpen,
  onOpenChange,
  children,
}: SessionTooltipProps) {
  if (hoverText) {
    return (
      <SourceTooltip
        sourceLabel={hoverText}
        workingDir={meta?.workingDir}
        controlledOpen={controlledOpen}
        onOpenChange={onOpenChange}
      >
        {children}
      </SourceTooltip>
    );
  }
  if (prRefs.length > 0) {
    return (
      <PrTooltip
        sessionId={sessionId}
        prRefs={prRefs}
        meta={meta}
        controlledOpen={controlledOpen}
        onOpenChange={onOpenChange}
      >
        {children}
      </PrTooltip>
    );
  }
  if (isAutomationSession) {
    return (
      <AutomationTooltip
        sessionId={sessionId}
        meta={meta}
        controlledOpen={controlledOpen}
        onOpenChange={onOpenChange}
      >
        {children}
      </AutomationTooltip>
    );
  }
  if (sourceLabel) {
    return (
      <SourceTooltip
        sourceLabel={sourceLabel}
        workingDir={meta?.workingDir}
        controlledOpen={controlledOpen}
        onOpenChange={onOpenChange}
      >
        {children}
      </SourceTooltip>
    );
  }
  if (meta) {
    return (
      <MetaTooltip meta={meta} controlledOpen={controlledOpen} onOpenChange={onOpenChange}>
        {children}
      </MetaTooltip>
    );
  }
  return <>{children}</>;
}

function PrTooltipBody({
  sessionId,
  prRefs,
  meta,
}: {
  sessionId: string;
  prRefs: readonly SessionPrRef[];
  meta?: SessionTooltipMeta;
}) {
  const { statuses, fetchStatusesForSession } = usePrStatuses(sessionId);

  useEffect(() => {
    fetchStatusesForSession(sessionId);
  }, [fetchStatusesForSession, sessionId]);

  return (
    <Tooltip.Content
      side="right"
      align="start"
      sideOffset={8}
      variant="mono"
      className={CONTENT_SURFACE_CLASS}
    >
      <div className="flex flex-col gap-1">
        {prRefs.slice(0, MAX_STATUS_QUERIES).map((ref) => (
          <PrLine key={ref.id} prRef={ref} status={statuses.get(prStatusKey(ref))} />
        ))}
        {meta && <SessionMetaTooltipBody meta={meta} subtle />}
      </div>
    </Tooltip.Content>
  );
}

function PrTooltip({
  sessionId,
  prRefs,
  meta,
  controlledOpen,
  onOpenChange,
  children,
}: {
  sessionId: string;
  prRefs: readonly SessionPrRef[];
  meta?: SessionTooltipMeta;
  controlledOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const isOpen = controlledOpen ?? localOpen;

  return (
    // 独立 Provider + delayDuration=0:hover 立即弹出,不吃 sidebar 顶层 Provider
    // 的 500ms 默认延迟。skipDelayDuration 也归零,行间移动同样无跳变。
    <Tooltip.Provider delayDuration={0} skipDelayDuration={0}>
      <Tooltip.Root
        open={controlledOpen}
        onOpenChange={(open) => {
          if (controlledOpen === undefined) {
            setLocalOpen(open);
          } else if (localOpen) {
            setLocalOpen(false);
          }
          closeRequestOnly(onOpenChange)(open);
        }}
      >
        <Tooltip.Trigger
          asChild
          // PR tip 是 sidebar 密集列表里的 hover-only 信息。SessionItem 本身可聚焦,
          // 窗口重新 focus 时浏览器会把焦点还给它;阻止 Radix 的 focus-open,避免无 hover 复活。
          onFocus={(event) => event.preventDefault()}
        >
          {children}
        </Tooltip.Trigger>
        {isOpen ? <PrTooltipBody sessionId={sessionId} prRefs={prRefs} meta={meta} /> : null}
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

function AutomationTooltipBody({ sessionId, meta }: { sessionId: string; meta?: SessionTooltipMeta }) {
  const { t } = useTranslation();
  const scheduleInfo = useAutomationScheduleSessionInfo(sessionId);
  const countdownText =
    scheduleInfo?.scheduleStatus === 'active' && typeof scheduleInfo.nextFireAt === 'number'
      ? formatSidebarFutureTime(scheduleInfo.nextFireAt, t)
      : '';
  const isStopped =
    scheduleInfo?.scheduleStatus === 'paused' || scheduleInfo?.scheduleStatus === 'expired';
  const stoppedText = isStopped ? t('ccAgent.sidebar.automationGroup.stopped') : '';
  const hasContent = countdownText || stoppedText;
  if (!hasContent && !meta) return null;

  return (
    <Tooltip.Content side="right" className={CONTENT_SURFACE_CLASS}>
      <div className="flex flex-col gap-0.5">
        {countdownText && <span>{countdownText}</span>}
        {stoppedText && <span>{stoppedText}</span>}
        {meta && <SessionMetaTooltipBody meta={meta} subtle={Boolean(hasContent)} />}
      </div>
    </Tooltip.Content>
  );
}

/**
 * 单独 automation-generated 会话行的 hover 浮层 —— 显示下次运行剩余时间或停止状态。
 * 数据源 = 已发布的实时 schedule 索引(useAutomationScheduleSessionInfo,随 scheduler
 * 事件刷新)。旧实现是「tooltip 首次打开时拉一次 listSidebarIndexRuns 就把
 * 快照留在组件 state 里」,此后永不刷新:用户停用(暂停)自动化后,气泡仍拿停用前的
 * scheduleStatus=active + nextFireAt 继续显示倒计时,直到该行重新挂载。
 * 走实时索引后停用/恢复立刻反映,也不用在密集渲染路径上自己发 IPC。
 * 索引未就绪 / 为空时与组头同源降级(不显示气泡),本浮层不再单独兜底拉取。
 * nextFireAt 用一次性 formatSidebarFutureTime 转成 "N 分钟后运行",不做秒级 tick
 * (tooltip 通常只停留几秒,静态文案够用)。
 */
function AutomationTooltip({
  sessionId,
  meta,
  controlledOpen,
  onOpenChange,
  children,
}: {
  sessionId: string;
  meta?: SessionTooltipMeta;
  controlledOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const isOpen = controlledOpen ?? localOpen;

  return (
    <Tooltip.Provider delayDuration={0} skipDelayDuration={0}>
      <Tooltip.Root
        open={controlledOpen}
        onOpenChange={(open) => {
          if (controlledOpen === undefined) {
            setLocalOpen(open);
          } else if (localOpen) {
            setLocalOpen(false);
          }
          closeRequestOnly(onOpenChange)(open);
        }}
      >
        <Tooltip.Trigger asChild onFocus={(event) => event.preventDefault()}>
          {children}
        </Tooltip.Trigger>
        {isOpen ? <AutomationTooltipBody sessionId={sessionId} meta={meta} /> : null}
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

/**
 * 纯次级上下文浮层：行上默认折叠的项目名 / 远端设备 / Harness / 自动化 / 伙伴信息，
 * 悬停停留 450ms 后平滑浮现，鼠标掠过列表时不频闪；解析 hook 仅在打开后于 Content 内挂载。
 */
function MetaTooltip({
  meta,
  controlledOpen,
  onOpenChange,
  children,
}: {
  meta: SessionTooltipMeta;
  controlledOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  const [delayedOpen, setDelayedOpen] = useState(false);

  useEffect(() => {
    if (controlledOpen === undefined) return undefined;
    if (!controlledOpen) {
      setDelayedOpen(false);
      return undefined;
    }
    const timer = setTimeout(() => setDelayedOpen(true), META_TOOLTIP_DELAY_MS);
    return () => clearTimeout(timer);
  }, [controlledOpen]);

  const open = controlledOpen === undefined ? undefined : delayedOpen;

  return (
    <Tooltip.Provider delayDuration={META_TOOLTIP_DELAY_MS} skipDelayDuration={150}>
      <Tooltip.Root
        open={open}
        onOpenChange={(next) => {
          if (!next) {
            setDelayedOpen(false);
            onOpenChange?.(false);
          }
        }}
      >
        <Tooltip.Trigger
          asChild
          onFocus={(event) => event.preventDefault()}
          onPointerMove={controlledOpen === undefined ? undefined : (event) => event.preventDefault()}
        >
          {children}
        </Tooltip.Trigger>
        <Tooltip.Content side="right" sideOffset={8} className={CONTENT_SURFACE_CLASS}>
          <SessionMetaTooltipBody meta={meta} />
        </Tooltip.Content>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

function DeviceLinkMetaLabel({
  deviceId,
  fallbackName,
}: {
  deviceId: string;
  fallbackName?: string | null;
}) {
  const devices = useDeviceLinkDeviceList() ?? [];
  return <>{deviceDisplayName(deviceId, fallbackName, devices)}</>;
}

function PluginEngineMetaLabel({
  providerId,
  deviceId,
  readRemote,
}: {
  providerId: string | null | undefined;
  deviceId?: string;
  readRemote: boolean;
}) {
  const selfDeviceId = useOptionalAuthDeviceId();
  const effectiveDeviceId = deviceId && deviceId === selfDeviceId ? undefined : deviceId;
  const { name } = usePluginEngineIdentity(providerId, effectiveDeviceId, { readRemote });
  return <>{name}</>;
}

function SharedPluginEngineMetaLabel({
  providerId,
  shareDeviceId,
  taskDeviceId,
  taskDeviceConnected,
}: {
  providerId: string | null | undefined;
  shareDeviceId: string;
  taskDeviceId?: string;
  taskDeviceConnected: boolean;
}) {
  const { received, loaded } = useProviderShareReceived();
  const shareId = providerShareIdOfAgentDeviceId(shareDeviceId);
  const share = shareId ? received.find((entry) => entry.shareId === shareId) : undefined;
  const directReadable = Boolean(
    share &&
      providerSharePickerState(share) === 'available' &&
      share.hostCapable &&
      pluginEngineKeyFromProviderId(share.providerId) !== null,
  );
  const routed = Boolean(taskDeviceId && loaded && !share);
  const effectiveDeviceId = routed ? modelCatalogKey(shareDeviceId, taskDeviceId) : shareDeviceId;
  const readRemote = routed ? taskDeviceConnected : directReadable;
  const { name } = usePluginEngineIdentity(providerId, effectiveDeviceId, { readRemote });
  return <>{name}</>;
}

function SessionMetaTooltipBody({
  meta,
  subtle = false,
}: {
  meta: SessionTooltipMeta;
  subtle?: boolean;
}) {
  const { t } = useTranslation();
  const { session, sourceLabel, workingDir, hasAutomation, followerNames } = meta;
  const vendor = engineIconKindOf(session.agentKind);
  const agentDeviceId =
    session.agentDeviceId && !session.remoteHostId ? session.agentDeviceId : null;
  const taskDeviceId = session.deviceLinkDeviceId ?? undefined;
  const isSharedTask = isSharedTaskPeer(taskDeviceId);
  const taskDeviceConnected =
    session.deviceLinkConnectionStatus !== 'disconnected' &&
    session.deviceLinkConnectionStatus !== 'connecting';
  const sharedPluginDeviceId =
    !isSharedTask && agentDeviceId && isProviderShareAgentDeviceId(agentDeviceId)
      ? agentDeviceId
      : null;

  const segments: ReactNode[] = [];
  if (sourceLabel) {
    segments.push(<span key="source">{sourceLabel}</span>);
  }
  if (session.deviceLinkDeviceId) {
    segments.push(
      <span key="device">
        <DeviceLinkMetaLabel
          deviceId={session.deviceLinkDeviceId}
          fallbackName={session.deviceLinkDeviceName}
        />
      </span>,
    );
  } else if (session.remoteHostId) {
    segments.push(<span key="ssh">{session.remoteHostId}</span>);
  }
  if (vendor === 'acp') {
    segments.push(
      <span key="engine">
        {sharedPluginDeviceId ? (
          <SharedPluginEngineMetaLabel
            providerId={session.providerId}
            shareDeviceId={sharedPluginDeviceId}
            taskDeviceId={taskDeviceId}
            taskDeviceConnected={taskDeviceConnected}
          />
        ) : (
          <PluginEngineMetaLabel
            providerId={session.providerId}
            deviceId={isSharedTask ? taskDeviceId : (agentDeviceId ?? taskDeviceId)}
            readRemote={isSharedTask ? false : agentDeviceId ? true : taskDeviceConnected}
          />
        )}
      </span>,
    );
  } else {
    segments.push(<span key="engine">{t(`ccAgent.sidebar.filterVendor.${vendor}`)}</span>);
  }
  if (hasAutomation) {
    segments.push(<span key="automation">{t('ccAgent.layout.automations')}</span>);
  }
  if (followerNames && followerNames.length > 0) {
    segments.push(<span key="teammates">{followerNames.join(', ')}</span>);
  }

  return (
    <div
      className={cn(
        'flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-sans text-xs',
        subtle ? 'text-[var(--text-tertiary)]' : 'text-[var(--text-secondary)]',
      )}
    >
      {segments.map((segment, index) => (
        <span key={index} className="inline-flex items-center gap-1.5">
          {index > 0 && <span aria-hidden>·</span>}
          {segment}
        </span>
      ))}
      {workingDir && <WorkingDirTooltipLine path={workingDir} />}
    </div>
  );
}

function WorkingDirTooltipLine({ path }: { path: string }) {
  return <span className="block w-full whitespace-pre-wrap break-all font-mono">{path}</span>;
}

function SourceTooltip({
  sourceLabel,
  workingDir,
  controlledOpen,
  onOpenChange,
  children,
}: {
  sourceLabel: string;
  workingDir?: string;
  controlledOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const [contentMounted, setContentMounted] = useState(() => controlledOpen === true);
  const isOpen = controlledOpen ?? localOpen;
  if (isOpen && !contentMounted) setContentMounted(true);

  return (
    // 独立 Provider + delayDuration=0:与 PrTooltip 同规,hover 立即弹出。
    <Tooltip.Provider delayDuration={0} skipDelayDuration={0}>
      <Tooltip.Root
        open={controlledOpen}
        onOpenChange={(open) => {
          if (open) setContentMounted(true);
          if (controlledOpen === undefined) {
            setLocalOpen(open);
          } else if (localOpen) {
            setLocalOpen(false);
          }
          closeRequestOnly(onOpenChange)(open);
        }}
      >
        <Tooltip.Trigger
          asChild
          onFocus={(event) => event.preventDefault()}
          // The row already opens on pointerover. Letting Radix also open on
          // pointermove dispatches tooltip.open against the mounted content.
          onPointerMove={controlledOpen === undefined ? undefined : (event) => event.preventDefault()}
        >
          {children}
        </Tooltip.Trigger>
        {contentMounted || isOpen ? (
          <Tooltip.Content side="right" className={CONTENT_SURFACE_CLASS}>
            {sourceLabel}
            {workingDir && <WorkingDirTooltipLine path={workingDir} />}
          </Tooltip.Content>
        ) : null}
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

function PrLine({ prRef, status }: { prRef: SessionPrRef; status: PrStatusResult | undefined }) {
  const { t } = useTranslation();
  const kind = status?.ok ? status.status : null;
  const Icon = kind ? PR_STATUS_ICON[kind] : GitPullRequest;
  const color = prStatusColor(kind, status?.ok ? status.conflicts : null);
  const unresolved = status?.ok && status.unresolvedCount ? status.unresolvedCount : 0;
  const failedChecks =
    status?.ok && (kind === 'open' || kind === 'draft') && status.checks && status.checks.failed > 0
      ? status.checks.failed
      : 0;
  // 失败态与顶栏徽标同一句原因(gh 未登录 / 未安装 / 404 …),不再静默。
  // 侧栏行本身不承担引导动作,所以只说原因,不说"点击"。
  const failureCopyKey = prFailureCopyKey(status, { readOnly: prRef.provider === 'gitlab' });

  return (
    <div className="flex min-w-0 max-w-80 items-center gap-1.5">
      <Icon size={12} strokeWidth={1.75} className="shrink-0" style={{ color }} />
      <span className="min-w-0 truncate">
        {prRef.owner}/{prRef.repo}
        {prNumberLabel(prRef)}
      </span>
      {kind && (
        <span className="shrink-0 whitespace-nowrap">
          · {t(`ccAgent.gitContext.pr.status.${kind}`)}
        </span>
      )}
      {!kind && failureCopyKey && (
        <span className="min-w-0 truncate text-[var(--text-tertiary)]">· {t(failureCopyKey)}</span>
      )}
      {unresolved > 0 && (
        <span
          className="inline-flex shrink-0 items-center gap-0.5"
          style={{ color: 'var(--status-bar-accent)' }}
        >
          <MessageSquare size={10} strokeWidth={2} />
          {unresolved > 99 ? '99+' : unresolved}
        </span>
      )}
      {failedChecks > 0 && (
        <span
          className="inline-flex shrink-0 items-center gap-0.5"
          style={{ color: 'var(--error-fg)' }}
          aria-label={t('ccAgent.gitContext.pr.checksFailed', { count: failedChecks })}
        >
          <CircleX size={10} strokeWidth={2} />
          {failedChecks > 99 ? '99+' : failedChecks}
        </span>
      )}
      {status?.ok && <span className="min-w-0 truncate">· {status.title}</span>}
    </div>
  );
}
