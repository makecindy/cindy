/**
 * RunHistoryCard — 单条 run 卡片
 * ---------------------------------------------------------------------------
 * 设计稿：12px 圆角，padding [14, 16]，gap 8。
 *   Row 1: 品牌 mark + 时间戳 + status chip（右对齐）
 *   Row 2: 'Took Xm Ys · Open session ↗'（running 走 'Started Xs ago'）
 *          interrupted/aborted 且 sessionId 为空时，把 'Open session' 位置换成
 *          'Restart' —— 此时没有可恢复的现场，点击等价于 schedule.runNow，
 *          重新 fire 一次；带 sessionId 的 interrupted run 仍走 Open session。
 *   Row 3: failed/aborted 且有 errorMsg → mono 错误摘要
 *
 * Card bg 走 --cmd-palette-bg 主题 token，与 dialog Card 层保持一致。
 * 状态 chip：success/running 实色 grayscale；failed/aborted 描边。
 */

import { ChevronDown, ExternalLink, MoreHorizontal, RotateCw, Sparkles, Trash2 } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import * as sessionService from '@/lib/sessionService';
import { toast } from '@/lib/toast';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import {
  classifyScheduleFailure,
  classifyScheduleFailureReason,
  isOneTimeModelRebuildFailure,
  isScheduleActionExpired,
  isScheduleModelOverloaded,
  localizeScheduleSubscriptionError,
  readPrCheckDiagnosis,
  scheduleFailureDetails,
  scheduleFailureMessageKey,
  scheduleFailureMessageParams,
  scheduleRunMissingPlugin,
} from '@cindy/maker-shared/schedule-model';
import { parseAgentErrorCode } from '@cindy/maker-shared/error-redaction';
import type { RunStatus, ScheduleAgentKind, ScheduleRun } from '@cindy/maker-scheduler';
import type { SessionReference } from '../../../../shared/sessionReference';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

import { buildErrorDiagnosisPrompt, prefillErrorDiagnosisDraft } from '@/lib/errorDiagnosisPrompt';
import { buildSessionDeepLink } from '@/lib/deepLink';
import { confirmSessionOrigin } from '@/features/device-link/confirmSessionOrigin';
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { openAutomationAiResolve } from '../lib/automationAiResolve';
import { AgentMark } from './AgentMark';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { formatDuration, formatRunTimestamp, formatStartedAgo } from '../lib/formatters';
import { formatCompactTokens, formatTurnCostMoney } from '@/lib/usageFormat';
import { legacyUsdMoney } from '../../../../shared/regionalMoney';
import { isUnreadScheduleRun } from '../lib/runUnread';
import { markScheduleRunReadAndSync } from '../lib/scheduleRunReadSync';

const LEGACY_SESSION_RUN_ID_PREFIX = 'legacy-session:';

const AUTOMATION_HOST_REFUSAL_KEYS = new Map([
  ['HOST_NOT_SELECTED', 'scheduler.runs.automationHost.notSelected'],
  ['HOST_MISMATCH', 'scheduler.runs.automationHost.mismatch'],
  ['HOST_LEASE_DENIED', 'scheduler.runs.automationHost.leaseDenied'],
  ['HOST_UNAVAILABLE', 'scheduler.runs.automationHost.unavailable'],
  ['HOST_EXECUTION_TARGET_INVALID', 'scheduler.runs.automationHost.targetInvalid'],
  ['HOST_CONTEXT_CHANGED', 'scheduler.runs.automationHost.contextChanged'],
]);

// The Runner appends these reasons to the persisted refusal. Older or unknown
// reasons do not establish which setting blocked this run.
const PLUGIN_ENGINE_RECOVERY_KEYS = new Map([
  ['SSH automation targets must keep their current Harness.', 'scheduler.runs.boundPluginEngineSshRecovery'],
  ['This plugin engine location cannot be used for scheduled tasks.', 'scheduler.runs.boundPluginEngineSelectionLocationRecovery'],
  ['This plugin engine task location cannot be used for scheduled tasks.', 'scheduler.runs.boundPluginEngineTaskLocationRecovery'],
  ["An automation linked to a plugin engine task uses the task's own model; remove the model choice from the automation.", 'scheduler.runs.boundPluginEngineModelRecovery'],
]);

function StatusChip({ status }: { status: RunStatus }) {
  const { t } = useTranslation();
  const label = t(`scheduler.runs.status.${status}`);
  const filled = status === 'success' || status === 'running';
  return (
    <span
      className={cn(
        // 高度去掉固定值，由 py + 文字行高决定，避免 13px 字号被 18px 框压扁
        'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1',
        'text-12 font-medium leading-none whitespace-nowrap',
        filled
          ? 'bg-[var(--chat-input-chip-bg)] text-[var(--msg-assistant-text)]'
          : 'border border-[var(--cmd-palette-border)] bg-transparent text-[var(--cmd-palette-item-meta)]',
      )}
      aria-label={t('scheduler.runs.statusAria', { status: label })}
    >
      {status === 'running' && (
        <span
          className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--msg-assistant-text)]"
          aria-hidden
        />
      )}
      {label}
    </span>
  );
}

/** 单轮前置检查摘要与完整诊断。异常（失败/超时/中断）默认展开，通过与正常跳过默认折叠。 */
function PreRunHookResultDetails({ result }: { result: NonNullable<ScheduleRun['preRunHookResult']> }) {
  const { t } = useTranslation();
  const defaultOpen = result.status !== 'passed' && result.status !== 'skipped';
  const outputSections = [
    { key: 'stdout', value: result.stdout, truncated: result.stdoutTruncated },
    { key: 'stderr', value: result.stderr, truncated: result.stderrTruncated },
  ].filter((section) => section.value.trim());

  return (
    <details
      open={defaultOpen}
      className="group/precheck rounded-lg bg-[hsl(var(--content-area))] text-[var(--settings-section-desc)]"
    >
      <summary
        className={cn(
          'flex cursor-pointer list-none items-center justify-between gap-2 px-2 py-1.5',
          'text-11 [&::-webkit-details-marker]:hidden',
        )}
      >
        <span className="min-w-0 truncate">
          {t(`scheduler.runs.preRun.status.${result.status}`)} ·{' '}
          {t(`scheduler.runs.preRun.decision.${result.decision}`)} ·{' '}
          {t('scheduler.runs.preRun.duration', { ms: result.durationMs })}
        </span>
        <ChevronDown
          size={13}
          className="shrink-0 transition-transform group-open/precheck:rotate-180"
          aria-hidden
        />
      </summary>
      <div className="flex flex-col gap-2 border-t border-[var(--cmd-palette-border)] px-2 py-2 text-11">
        <div className="flex flex-wrap gap-x-3 gap-y-1">
          <span>{t('scheduler.runs.preRun.exitCode', { code: result.exitCode ?? '—' })}</span>
          {result.error && <span className="break-words">{result.error}</span>}
        </div>
        {outputSections.length === 0 ? (
          <span>{t('scheduler.runs.preRun.noOutput')}</span>
        ) : (
          outputSections.map((section) => (
            <section key={section.key} className="flex flex-col gap-1">
              <span className="font-medium">
                {t(`scheduler.runs.preRun.${section.key}`)}
                {section.truncated ? ` · ${t('scheduler.runs.preRun.truncated')}` : ''}
              </span>
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--cmd-palette-border)] p-2 font-mono text-11">
                {section.value}
              </pre>
            </section>
          ))
        )}
      </div>
    </details>
  );
}

interface Props {
  run: ScheduleRun;
  /** Optional schedule name for richer one-click AI resolution context. */
  scheduleName?: string;
  agentKind: ScheduleAgentKind;
  /** null/undefined = 本机；非空 = 远程被控设备 ID。 */
  deviceId?: string | null;
  deviceName?: string | null;
  deviceOnline?: boolean;
  /** 删除单条历史 run 的回调；省略则不渲染删除按钮（向后兼容）。 */
  onDelete?: (run: ScheduleRun) => void | Promise<void>;
  /**
   * 重启回调：仅对"无 sessionId 的 interrupted/aborted run"渲染 Restart 链接。
   * 实现侧应直接调 schedule.runNow（再 fire 一次，不恢复旧 run 的现场）。
   */
  onRestart?: (run: ScheduleRun) => void | Promise<void>;
  /** main 层解析的 session 生命周期；undefined 表示仍在查询。 */
  sessionReference?: SessionReference;
  /** 从健康迷你条点击定位时的短暂高亮。 */
  highlighted?: boolean;
}

export function RunHistoryCard({
  run,
  scheduleName,
  agentKind,
  deviceId = null,
  deviceName = null,
  deviceOnline = true,
  onDelete,
  onRestart,
  sessionReference,
  highlighted = false,
}: Props) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const errorDetail = run.errorMsg?.replace(/^scheduled task auto-resume failed: /, '');
  const errorCode = errorDetail ? parseAgentErrorCode(errorDetail)?.code : undefined;
  const boundPluginEngineRefusal = run.status === 'failed'
    ? /^Scheduled tasks is not available for tasks running on a plugin engine(?:\.|$)/.exec(errorDetail ?? '')
    : null;
  const pluginEngineRecoveryKey = boundPluginEngineRefusal && errorDetail
    ? PLUGIN_ENGINE_RECOVERY_KEYS.get(errorDetail.slice(boundPluginEngineRefusal[0].length).trim())
    : undefined;
  const missingPlugin = scheduleRunMissingPlugin(run);
  const prCheckDiagnosis = readPrCheckDiagnosis(run.preRunHookResult?.prCheckDiagnosis);
  const failureSnapshot = {
    runId: run.id,
    firedAt: run.firedAt,
    ...(typeof run.finishedAt === 'number' ? { finishedAt: run.finishedAt } : {}),
    scheduleId: run.scheduleId,
    failureKind: classifyScheduleFailure(run),
    ...(run.preRunHookResult?.decision === 'block' ? { preRunBlocked: true as const } : {}),
    ...(run.errorMsg ? { errorMsg: run.errorMsg } : {}),
    ...(missingPlugin ? { missingPlugin } : {}),
    ...(prCheckDiagnosis ? { prCheckDiagnosis } : {}),
  };
  const subscriptionMessage = run.status === 'failed'
    ? localizeScheduleSubscriptionError(failureSnapshot, t, locale)
    : null;
  const errorKey = boundPluginEngineRefusal
    ? pluginEngineRecoveryKey ?? 'scheduler.runs.boundPluginEngineRecovery'
    : run.status === 'failed' && isOneTimeModelRebuildFailure(run.errorMsg)
    ? 'chat.unreadFailedScheduleBanner.modelRebuildRetry'
    : isScheduleActionExpired(run.errorMsg)
    ? `chat.unreadFailedScheduleBanner.${run.failureRecovered ? 'actionRecovered' : 'actionExpired'}`
    : errorCode ? `chat.remoteError.${errorCode}`
    : run.status === 'failed' && isScheduleModelOverloaded(run.errorMsg)
    ? 'chat.unreadFailedScheduleBanner.modelOverloaded'
    : undefined;
  const classifiedMessageKey = run.status === 'failed' ? scheduleFailureMessageKey(failureSnapshot) : 'text';
  const resolvedClassifiedKey = classifiedMessageKey === 'precheck' && failureSnapshot.preRunBlocked === true
    ? 'preRunBlocked'
    : classifiedMessageKey;
  const errorMessage = boundPluginEngineRefusal
    ? (errorKey && i18n.exists(errorKey) ? t(errorKey) : t('chat.unreadFailedScheduleBanner.text'))
    : subscriptionMessage
    ?? (errorKey && i18n.exists(errorKey)
      ? t(errorKey)
      : resolvedClassifiedKey !== 'text'
        ? t(`chat.unreadFailedScheduleBanner.${resolvedClassifiedKey}`, scheduleFailureMessageParams(failureSnapshot, locale))
        : t('chat.unreadFailedScheduleBanner.text'));
  // The specific reasons come from the bound-task check. The run identifies
  // the task, and its reference can supply a title,
  // but its current device cannot establish where this historical run failed.
  const boundTask = pluginEngineRecoveryKey && run.sessionId
    ? (sessionReference?.sessionId === run.sessionId ? sessionReference.title?.trim() : undefined) || run.sessionId
    : undefined;
  const failureMessage = boundTask
    ? `${errorMessage} ${t('scheduler.presentation.destination.boundSession', { id: boundTask })}`
    : errorMessage;
  const navigate = useNavigate();
  const isLegacySessionRun = run.id.startsWith(LEGACY_SESSION_RUN_ID_PREFIX);
  const host = run.status === 'skipped' && run.preRunHookResult?.automationHost?.hostOnly
    ? run.preRunHookResult.automationHost : undefined;
  const hostReasonKey = host && AUTOMATION_HOST_REFUSAL_KEYS.get(host.reason);
  const skippedResultText = host ? [
    hostReasonKey ? t(hostReasonKey) : run.resultText,
    host.selectedDeviceName && t('scheduler.runs.automationHost.selectedDevice', { name: host.selectedDeviceName }),
    host.attemptedDeviceId && t('scheduler.runs.automationHost.attemptedDevice', { id: host.attemptedDeviceId }),
  ].filter(Boolean).join(' · ') : run.resultText;
  const showError =
    (run.status === 'failed' || run.status === 'aborted' || run.status === 'interrupted') &&
    !!run.errorMsg;

  const metaText =
    run.status === 'running'
      ? formatStartedAgo(run.firedAt, Date.now(), t)
      : t('scheduler.runs.took', { duration: formatDuration(run.firedAt, run.finishedAt) });
  const costText = (() => {
    if (run.status === 'running') return null;
    if (run.costAttribution === 'legacy') {
      return t('scheduler.runs.legacyCostUnavailable');
    }

    const costMoney = run.costMoney ?? legacyUsdMoney(run.costUsd ?? 0);
    // 前置检查跳过的空跑没有实际模型开销，隐藏 ¥0.00 减少噪音。
    if (
      run.status === 'skipped' &&
      costMoney.amount === 0 &&
      !(typeof run.totalTokens === 'number' && run.totalTokens > 0)
    ) {
      return null;
    }
    if (costMoney.amount > 0) {
      return t('scheduler.runs.runCost', { cost: formatTurnCostMoney(costMoney) });
    }
    if (typeof run.totalTokens === 'number' && run.totalTokens > 0) {
      return t('scheduler.runs.runTokens', {
        tokens: formatCompactTokens(run.totalTokens),
      });
    }
    if (run.costAttribution === 'zero') {
      return t('scheduler.runs.runCost', { cost: formatTurnCostMoney(costMoney) });
    }
    if (run.costAttribution) return t('scheduler.runs.costUnavailable');
    return null;
  })();

  // 终态且未读 → 在 agent 图标右上角点一个状态点(全端统一色表:失败结局红 / 成功绿)。
  // running 不算未读（结果还没出来，没什么"漏看"）。
  const isUnread = isUnreadScheduleRun(run);
  const unreadTone =
    run.status === 'failed' || run.status === 'aborted' || run.status === 'interrupted'
      ? 'error'
      : 'done';

  // 未读 run:点击卡片本体即标记已读。这是"无 sessionId 的失败 run"唯一的
  // 单条清红点通道 —— 那类 run(session 创建前就失败)没有 Open session 可点,
  // 此前红点只能靠 pause/delete 整个任务清掉。有 session 的卡片同样生效,
  // Open session 链接自带的 markRead 与此幂等(main 端重复标记是 no-op)。
  const canMarkRead = isUnread && !isLegacySessionRun;
  const handleCardClick = (e: React.MouseEvent<HTMLElement>) => {
    if (!canMarkRead) return;
    // 点击来自卡片内交互元素(Open session / Restart / 菜单按钮)时不处理 ——
    // Open session 自带 markRead(避免重复 IPC),打开菜单等动作不应隐式标已读。
    if ((e.target as HTMLElement).closest('button, a, [role="menu"], [role="menuitem"]')) {
      return;
    }
    // …AndSync:settle 后无条件触发 renderer 本地刷新,main no-op 不广播时红点也能自愈。
    void markScheduleRunReadAndSync(run.id, deviceId);
  };

  const referenceUnavailable =
    sessionReference?.state === 'deleted' || sessionReference?.state === 'missing';
  const handleOpenSession = async () => {
    if (!run.sessionId) return;
    if (deviceId) {
      if (!deviceOnline) {
        toast.info(t('scheduler.devicePicker.offlineActionHint'));
        return;
      }
      try {
        const remoteSession = await confirmSessionOrigin(run.sessionId, deviceId, () => true);
        if (!isLegacySessionRun) {
          void markScheduleRunReadAndSync(run.id, deviceId);
        }
        const route = await resolveSessionRoute(run.sessionId, remoteSession, { remote: true });
        navigate(route, { state: { from: 'automations' } });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(
          msg.includes('[NOT_FOUND]')
            ? t('scheduler.runs.sessionDeleted')
            : t('scheduler.runs.sessionUnavailable'),
        );
      }
      return;
    }
    try {
      // 展示状态与远程删除可能竞态；跳转前再查一次，避免进入已删除会话路由。
      const [reference] = await sessionService.resolveReferences([run.sessionId]);
      if (reference?.state !== 'available') {
        toast.error(t('scheduler.runs.sessionDeleted'));
        return;
      }
    } catch {
      toast.error(t('scheduler.runs.sessionUnavailable'));
      return;
    }
    // 先打 markRead 异步火(main 自己判断重复;no-op 不广播时由 …AndSync 的本地
    // 通道兜底刷新)→ navigate 切页
    if (!isLegacySessionRun) {
      void markScheduleRunReadAndSync(run.id);
    }
    // state.from 让目标页（TitleBar）判断要不要显示返回按钮；只在本次跳转生效，
    // 用户后续点别的 session 不会带上 state，按钮自然消失。
    navigate(`/cc-agent/${run.sessionId}`, { state: { from: 'automations' } });
  };

  // Restart 仅在没现场可恢复（sessionId 为空）且终态是 interrupted/aborted 时给：
  // - interrupted: app 重启时丢的 run，最常见
  // - aborted: 极少数在 session 创出来前就被取消的情况
  // 其他终态（success / failed-with-error）不给 Restart —— 前者没必要，后者
  // 通常是配置/代码问题，重跑会立刻再失败，让用户去 schedule header 的 Run now
  // 显式触发更安全。
  const canRestart =
    !!onRestart && !run.sessionId && (run.status === 'interrupted' || run.status === 'aborted');

  const handleResolveWithAi = () => {
    const reason = classifyScheduleFailureReason(failureSnapshot);
    openAutomationAiResolve({
      failures: [
        {
          ...(deviceId ? { deviceId, ...(deviceName ? { deviceName } : {}) } : {}),
          scheduleId: run.scheduleId,
          ...(scheduleName ? { scheduleName } : {}),
          runId: run.id,
          firedAt: run.firedAt,
          finishedAt: run.finishedAt,
          sessionId: run.sessionId,
          failureKind: failureSnapshot.failureKind,
          preRunBlocked: failureSnapshot.preRunBlocked,
          errorMsg: run.errorMsg,
          missingPlugin,
          prCheckDiagnosis,
          reasonCategory: reason.category,
          ...(reason.resetAtMs !== undefined ? { resetAtMs: reason.resetAtMs } : {}),
        },
      ],
      t,
      locale,
      navigate,
    });
  };

  const isCompactSkipped = run.status === 'skipped';

  return (
    <article
      data-run-id={run.id}
      onClick={handleCardClick}
      title={canMarkRead ? t('scheduler.runs.markReadTitle') : undefined}
      className={cn(
        'group flex flex-col rounded-xl border transition-colors',
        isCompactSkipped ? 'gap-1.5 px-3.5 py-2.5' : 'gap-2 px-4 py-3.5',
        highlighted
          ? 'border-[var(--msg-assistant-text)] bg-[var(--cmd-palette-bg)] ring-2 ring-[var(--focus-ring-soft)]'
          : 'border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)]',
        canMarkRead && 'cursor-pointer',
      )}
    >
      <header className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="relative inline-flex shrink-0 items-center justify-center">
            <AgentMark
              agentKind={agentKind}
              size={16}
              className={cn(
                // running 时呼吸闪烁 + 强调橙（与 SessionItem 同套 .session-status-breathing 动画）
                run.status === 'running'
                  ? 'text-[var(--status-bar-accent)] session-status-breathing'
                  : 'text-[var(--cmd-palette-item-meta)]',
              )}
            />
            {isUnread && (
              <AttentionDot size={6} tone={unreadTone} className="absolute -top-0.5 -right-0.5" />
            )}
          </span>
          <span className="truncate text-14 font-medium text-[var(--msg-assistant-text)]">
            {formatRunTimestamp(run.firedAt, Date.now(), t)}
            {run.triggerSource === 'pr-status' && <> · {t('scheduler.prTrigger.any')}</>}
            {run.triggerSource === 'pr-check' && <> · {t('scheduler.editor.trigger.timed')}</>}
          </span>
        </div>
        <StatusChip status={run.status} />
      </header>

      {/* Meta 行：左侧 took/started + Open session，右侧已确定状态的 run hover 出 ⋯ 菜单。
          running 不显示删除（fireOne 还要 updateRun，此时删行会出 NOT_FOUND）。 */}
      <div className="flex items-center justify-between gap-2 text-12 text-[var(--cmd-palette-item-meta)]">
        <div className="flex min-w-0 items-center gap-1.5">
          <span>{metaText}</span>
          {run.sessionId && referenceUnavailable ? (
            <>
              <span aria-hidden>·</span>
              <span>{t('scheduler.runs.sessionDeleted')}</span>
            </>
          ) : run.sessionId ? (
            <>
              <span aria-hidden>·</span>
              <button
                type="button"
                onClick={() => void handleOpenSession()}
                className={cn(
                  'inline-flex items-center gap-1 text-12',
                  'text-[var(--settings-section-desc)] hover:underline',
                  'transition-colors',
                )}
              >
                {t('scheduler.runs.openSession')}
                <ExternalLink size={12} strokeWidth={2.25} />
              </button>
            </>
          ) : canRestart ? (
            <>
              <span aria-hidden>·</span>
              <button
                type="button"
                onClick={() => void onRestart!(run)}
                className={cn(
                  'inline-flex items-center gap-1 text-12',
                  'text-[var(--settings-section-desc)] hover:underline',
                  'transition-colors',
                )}
              >
                {t('scheduler.runs.restart')}
                <RotateCw size={12} strokeWidth={2.25} />
              </button>
            </>
          ) : null}
        </div>
        {(costText || (onDelete && !isLegacySessionRun && run.status !== 'running')) && (
          <div className="flex shrink-0 items-center gap-1.5">
            {costText && (
              <span className="text-12 text-[var(--settings-section-desc)]">{costText}</span>
            )}
            {onDelete && !isLegacySessionRun && run.status !== 'running' && (
              // hover 才显示 ⋯ 按钮（对齐 SessionItem 模式），点击展开菜单 → Delete →
              // RunHistoryPane.handleDeleteRun 走 useConfirmDialog 二次确认。
              // data-[state=open] 让菜单展开期间按钮保持可见。
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label={t('scheduler.runs.moreAria')}
                    className={cn(
                      'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg',
                      'text-[var(--cmd-palette-item-meta)] transition-opacity',
                      'opacity-0 group-hover:opacity-100 data-[state=open]:opacity-100',
                      'hover:bg-[var(--chat-input-chip-bg)] hover:text-[var(--msg-assistant-text)]',
                      'focus:outline-none',
                    )}
                  >
                    <MoreHorizontal size={14} strokeWidth={2} />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  sideOffset={4}
                  className="min-w-[140px]"
                >
                  <DropdownMenuItem
                    onSelect={() => void onDelete(run)}
                    variant="danger"
                  >
                    <Trash2 size={13} strokeWidth={2} className="mr-2" />
                    {t('scheduler.runs.delete')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        )}
      </div>

      {showError && (run.status === 'failed' ? (
        <ErrorNotice
          message={failureMessage}
          details={run.errorMsg!}
          actions={(
            <Button
              size="sm"
              compact
              type="button"
              onClick={handleResolveWithAi}
            >
              <Sparkles size={12} aria-hidden />
              {t('ccAgent.sidebar.inbox.health.actions.resolveWithAi')}
            </Button>
          )}
          onDiagnose={() => {
            // 当前自动化可能已切换或重新绑定；只信任这次运行记录保存的任务归属。
            prefillErrorDiagnosisDraft(buildErrorDiagnosisPrompt(t,
              run.sessionId
                ? buildSessionDeepLink(run.sessionId, deviceId ? { deviceId } : undefined)
                : null, {
                message: errorMessage,
                details: scheduleFailureDetails({ ...run, runId: run.id }),
              }));
            navigate('/cc-agent/new');
          }}
        />
      ) : errorKey && i18n.exists(errorKey) ? (
        <ErrorNotice message={t(errorKey)} details={run.errorMsg!} />
      ) : (
        <p
          className={cn(
            'rounded-lg border px-2 py-1.5 font-mono text-11 break-words',
            'border-[var(--cmd-palette-border)] bg-[hsl(var(--content-area))] text-[var(--settings-section-desc)]',
          )}
        >
          {run.errorMsg}
        </p>
      ))}

      {/* skipped:展示前置检查摘要(exit code / 耗时 / stdout 首行),灰阶弱化 —— 让
          "为什么这轮没跑"在历史里可追溯,与调度器故障区分。 */}
      {run.preRunHookResult && !run.preRunHookResult.automationHost?.hostOnly && <PreRunHookResultDetails result={run.preRunHookResult} />}

      {run.status === 'skipped' && (run.preRunHookResult?.status !== 'skipped' || run.preRunHookResult.automationHost?.hostOnly) && skippedResultText && (
        <p
          className={cn(
            'rounded-lg px-2 py-1.5 font-mono text-11 break-words',
            'bg-[hsl(var(--content-area))] text-[var(--cmd-palette-item-meta)]',
          )}
        >
          {skippedResultText.startsWith('[QUEUE_WAIT_TIMEOUT] ') && (
            <span className="mb-1 block font-sans">
              {t('scheduler.runs.queueWaitTimeoutRecovery', { action: t('scheduler.button.runNow') })}
            </span>
          )}
          {skippedResultText}
        </p>
      )}
    </article>
  );
}
