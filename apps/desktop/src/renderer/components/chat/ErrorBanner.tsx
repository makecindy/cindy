import type { ReconnectHandoff } from '../../../shared/agentInputQueue';
import { localizeOutputLimit } from './outputLimitI18n';
import { type OutputLimitDetails } from '@cindy/maker-shared';
import { isMemberBudgetPaused } from '../../../shared/providerShareBudget';
import { isSourceRouteProviderId } from '../../../shared/modelGroups';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare';
import { remoteAgentLimitErrorKey } from '../../../shared/remoteAgentLimits';
import { sharedTaskRecoveryFor } from '../../../shared/sharedTaskRecovery';
import { pluginEngineKeyFromProviderId, pluginEngineSettingsPath } from '../../../shared/pluginEngines';
import { useCodexRateLimits } from '@/hooks/useCodexRateLimits';
import { useCodexRateLimitReset } from '@/hooks/useCodexRateLimitReset';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import type { NoticeExplainContent } from '@/components/ui/notice-explain-popover';
import { buildChatErrorExplain, resolveExternalErrorProviderName } from '@/lib/chatErrorExplain';
import { renderProviderErrorExplanation } from './ProviderErrorExplanation';
import { AutoReviewRecoveryActions } from './AutoReviewRecoveryActions';
import { isSharedTaskPeer } from '@cindy/device-link';
import { isCodexGatewayWireModel, isOpenAiSubscriptionProvider } from '@cindy/model-providers';
import { useProviders } from '@/hooks/useProviders';
/**
 * ErrorBanner — 错误横幅 + Retry / Cancel
 * ---------------------------------------------------------------------------
 * 显示当前 session 的错误信息。
 * - Retry：只使用上层传入的 retryText。这里不能从 messages[] 里猜最后一条
 *          user，因为排队发送时 messages[] 里的 user 已经发给 agent 了；
 *          猜错会把已发送内容再次塞回队列。
 *          没有 retryText 时可由上层提供隐藏续跑入口，不猜测或重发旧消息。
 * - Cancel：调用 onCancel()，让上层把 error 状态清掉（仅关掉横幅，不撤回任何东西）。
 * - 远端 codex 401 / Missing bearer:识别为 auth.json 缺失,换上"同步登录态"按钮 +
 *   友好文案。点击同步成功后 Retry 按钮重新出现,用户自行点击重发。
 *   (auth 缺失场景 Retry 立刻重发等于撞同一个 401,所以同步前先把 Retry 隐藏。)
 */

import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { providerDisplayNameById } from '@/lib/providerDisplayName';
import { isCodexResumeNotReadyProjectionError } from '@cindy/maker-shared/agent-input-projection';
import {
  canOfferCodexHistoryRecovery,
  isAcpAccountVerificationRequiredError,
  isAcpSignInRequiredStartupError,
  isAccountUsageLimitReachedText,
  isCindyGatewayProxyTokenInvalidError,
  isProviderSafetyRefusalError,
  isTlsCertificateError,
  isResponsesLiteParallelToolCallsError,
  isRemoteCompactEncryptedContentError,
  parseAgentErrorCode,
  parseGeminiInputRateLimit,
  PROVIDER_SAFETY_REFUSAL_REASON,
  localizeSubscriptionAccountError,
  localizeUnavailableModelGroup,
  requiresAgentErrorConfigurationChange,
  isRemoteAgentResumeRejectedError,
} from '@cindy/maker-shared/error-redaction';
import { chatRemoteErrorGuidanceKey } from '@/lib/autoReviewUnavailableGuidance';
import { AlertCircle, ArrowRightLeft, Check, Split, Play, RotateCcw, RefreshCw, Timer, Wallet } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { Spinner } from '@/components/ui/spinner';
import { extractIpcError } from '@/utils/ipcError';
import { buildCodexSyncWarning } from '@/utils/codexAuthSync';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { useCodexRuntimeRoute } from '@/hooks/useCodexRuntimeRoute';
import { isChatGptConnectionConnected, useCodexAuth } from '@/hooks/useCodexAuth';
import {
  isCodexSessionExpiredError,
  useCodexSessionExpiredPrompt,
} from '@/hooks/useCodexSessionExpiredPrompt';
import { codexRecoveryActionKey, codexRecoveryDescriptionKey } from '@/hooks/codexAuthRecovery';
import { cn } from '@/lib/utils';
import { isAppInteractionLocked } from '@/lib/appInteractionLock';
import { isInvalidEncryptedContentError } from '@/utils/encryptedContentError';
import { isNetworkishErrorMessage, parseReconnectAttemptMessage } from '@/utils/networkError';
import { isOverloadErrorMessage, parseOverloadRetryProgress } from '@/utils/overloadError';
import {
  isStreamInterruptedErrorMessage,
} from '@/utils/streamInterruptError';
import { isQuotaExhaustedErrorMessage } from '@/utils/quotaError';
import { parseUpstreamStatusError } from '@/utils/upstreamStatusError';
import { parseTerminalRateLimitRetryProgress } from '@/utils/rateLimitRetry';
import type { UsageLimitRecoveryHint } from '@/lib/usageLimitRecovery';
import { errorReasonI18nKey as resolveErrorReasonI18nKey, localizeReconnectStall } from './errorReasonI18n';
import { isCodexSharedAuthLinkUnavailableError } from '../../../shared/codexAuthReason';
import { getToolLoopI18nKey } from './toolLoopI18n';
import {
  CLAUDE_GATEWAY_OPUS_PLAN_MISMATCH_REASON,
  CLAUDE_SUBSCRIPTION_OPUS_PLAN_MISMATCH_REASON,
} from '../../../shared/claudeGatewayError';
import { isPiImageInputUnsupportedError } from '../../../shared/inputError';
import type { ToolLoopErrorDetails } from '@cindy/maker-core';
import type { ErrorDiagnosisSource } from '@/lib/errorDiagnosisPrompt';

interface ErrorBannerProps {
  onReselectFailedModel?: () => void;
  onChooseComputer?: () => void;
  error: string;
  /** terminal error 的稳定 reason key。'silent-stop-exhausted'(silent-stop 自动
   *  续跑额度耗尽)时隐藏 Retry、改显「继续」按钮(onSilentStopContinue)。 */
  errorReason?: string | null;
  reconnectHandoff?: ReconnectHandoff;
  /** Structured details for a tool-loop terminal error (optional for legacy rows). */
  toolLoop?: ToolLoopErrorDetails | null;
  outputLimit?: OutputLimitDetails | null;
  retryText?: string | null;
  onRetry: (text: string, confirmedRecoveryClientId?: string | null) => void;
  /** Captures the live recovery item clientId synchronously at click time, before any switch await. */
  getRecoveryClientId?: () => string | null;
  queuedSendRecovery?: boolean;
  /** 已停止且有任务上下文，但无原始恢复记录：发送现有隐藏续跑指令。 */
  onContinueAfterError?: () => Promise<void>;
  onCancel?: () => void;
  /** 仅当前可见且拥有键盘操作权的任务启用。 */
  dismissOnEscape?: boolean;
  /** silent-stop 耗尽横幅「继续」:清横幅 + 发隐藏续跑指令(见 makerChatStore)。 */
  onSilentStopContinue?: () => void;
  /** 账号限额等待中：额度重置后到这个时刻(unix ms)若无人处理，被控端自动继续任务。 */
  usageLimitWait?: { resumeAt: number } | null;
  /** 断网/远端设备不可达持久化等待：连通恢复后若无人处理，自动继续任务。 */
  networkRecoveryWait?: { expiresAt: number; reason?: 'network' | 'remote-device' } | null;
  /** 取消自动继续(错误与重试保留)。 */
  onCancelUsageLimitWait?: () => void;
  /**
   * 撞配额时模型组提议换到同一条路线里的下一个来源(model-groups.md §6.1)。onSwitch 走选择器同一条换模型
   * 路径，返回是否真的换成了；换成了再走本横幅原有的重试 / 继续。没有重试入口时不显示。
   */
  modelGroupSwitch?: { label: string; onSwitch: () => Promise<boolean> } | null;
  /** 已识别的账号用量限制及恢复时间；用于替换上游 429 JSON 为可读提示。 */
  usageLimitRecovery?: UsageLimitRecoveryHint | null;
  /** 当前 session 的 agent kind。codex 的 401 / Missing bearer 必须 hide Retry,
   *  否则 retry 撞同一个 in-memory auth retry-loop 产生重复失败 turn。 */
  agentKind?: 'cc' | 'codex' | 'pi' | 'acp';
  agentDeviceId?: string | null;
  /** 当前 session 的远端 host id;非空 + agentKind='codex' 时显「同步登录态」按钮。
   *  本机认证失败通过对应连接的设置恢复，不提供远端同步入口。 */
  remoteHostId?: string;
  /** device-link 被控端设备 id。非空表示 turn 不在本机执行，本机认证恢复入口必须禁用。 */
  deviceLinkDeviceId?: string | null;
  /** 当前 session 的 model id。用于判断 OpenAI/ChatGPT 连接来源及桥接模型。 */
  modelId?: string;
  /** 当前会话显式选择的模型来源。OpenAI 重连只能处理 openai / 无显式来源的历史会话；
   * 其它 provider 的 OAuth 错误必须留给对应来源处理。 */
  providerId?: string | null;
  /** XD Gateway 返回了误导性的 Claude Pro/Opus 套餐错误时，切到已连接的
   * Claude.ai 订阅来源并重试本轮。未连接 Anthropic 时不提供此操作。 */
  onSwitchToClaudeSubscription?: () => Promise<void>;
  /**
   * 打开「用量和计费」查看余额并充值。**只有在计费面对当前账号可见时**（cloud +
   * personal，判据 `canAccessBillingSettings`）父组件才传它 —— 判定留在有 Auth
   * 上下文的父组件里，横幅只负责「有出口就给出口」。为空即视为没有可跳的地方：
   * 此时余额不足的错误保持原样文案、不加按钮（加一个点不出结果的按钮比不加更糟）。
   */
  onViewBalance?: () => void;
  /**
   * **产生这条错误的** provider(错误发生时刻的快照)。余额分类只认它,不认上面的
   * `providerId` —— providerId 是会话当前值,任务中途可切换并持久化:历史错误恢复
   * 或报错后切换 provider 时,用当前值会把别家的 insufficient_quota 误判成 Cindy AI
   * 余额不足(或反向丢失充值入口)。null/undefined = 来源不明,不启用余额分类。
   * live 路径由父组件在错误出现时刻快照;持久化路径读 error 行自带的 errorProviderId。
   */
  errorSourceProviderId?: string | null;
  silentEncryptedRetryEnabled?: boolean;
  onForkStripEncrypted?: () => void | Promise<void>;
  forkStripEncryptedRunning?: boolean;
  /** 展开详情后的「诊断」：上层带着错误与出错任务去新任务里排查。 */
  onDiagnose?: (error: ErrorDiagnosisSource) => void;
  /** 当前 error 是非终止的 recoverableError(turn 还在跑,agent/daemon 在自动
   *  重试,如 codex 网络 retry-loop 透出)。网络类分支据此区分文案:「正在自动
   *  重试…」vs「服务暂时不可达,可点击重试」。历史尾部行恒为 false。 */
  isRecoverable?: boolean;
  /** 当前任务来源。个人微信不能建议切到完全访问。 */
  sessionSource?: string | null;
  style?: React.CSSProperties;
  className?: string;
}

function OpenAiConnectionSettingsAction({ providerId }: { providerId: string }) {
  const navigate = useNavigate();
  const { t } = useTranslation();
  return (
    <Button size="sm" compact type="button" data-split-pane-route-action=""
      onClick={() => navigate(`/settings?tab=providers&connect=${encodeURIComponent(providerId)}`)}>
      {t('logic.confirm.goToSettings')}
    </Button>
  );
}

/**
 * 插件引擎的账号需要登录时，带用户去这个引擎在「模型供应商」里的账号区（插件声明了登录方式时在那里登录；
 * 账号区有账号要登录时会自动展开）。只跳转，不在这里发起登录。
 */
function PluginEngineSignInAction({ engineKey }: { engineKey: string }) {
  const navigate = useNavigate();
  const { t } = useTranslation();
  return (
    <Button size="sm" compact type="button" data-split-pane-route-action="" data-testid="plugin-engine-sign-in-action"
      onClick={() => navigate(pluginEngineSettingsPath(engineKey))}>
      {t('chat.errorBanner.pluginEngineSignIn')}
    </Button>
  );
}

export function ErrorBanner({
  onReselectFailedModel,
  onChooseComputer,
  error,
  errorReason,
  reconnectHandoff,
  toolLoop,
  outputLimit,
  retryText,
  onRetry,
  getRecoveryClientId,
  queuedSendRecovery,
  onContinueAfterError,
  onCancel,
  dismissOnEscape = false,
  onSilentStopContinue,
  usageLimitWait,
  networkRecoveryWait,
  onCancelUsageLimitWait,
  usageLimitRecovery,
  modelGroupSwitch,
  agentKind,
  remoteHostId,
  agentDeviceId,
  deviceLinkDeviceId,
  modelId,
  providerId,
  onSwitchToClaudeSubscription,
  onViewBalance,
  errorSourceProviderId,
  silentEncryptedRetryEnabled = false,
  onForkStripEncrypted,
  forkStripEncryptedRunning = false,
  onDiagnose,
  isRecoverable = false,
  sessionSource,
  style,
  className,
}: ErrorBannerProps) {
  const { t, i18n } = useTranslation();
  const bannerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!dismissOnEscape || !onCancel) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        isAppInteractionLocked() ||
        document.body.dataset.appShortcutRecording === '1'
      ) {
        return;
      }
      // 右栏最大化等布局会用 CSS 隐藏仍挂载的聊天区；隐藏的报错不认领 Esc。
      if (!bannerRef.current?.checkVisibility({ checkVisibilityCSS: true })) return;
      // 弹层优先；MorphPopover 关闭时不 preventDefault，但会保留到收合动画结束。
      if (
        document.querySelector(
          '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], ' +
            '[data-radix-popper-content-wrapper], [data-morph-side]',
        )
      ) {
        return;
      }
      event.preventDefault();
      onCancel();
    };
    // 冒泡阶段让输入框的候选列表、语音取消等先消费按键。
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [dismissOnEscape, onCancel]);
  const { confirm } = useConfirmDialog();
  const promptCodexSessionExpired = useCodexSessionExpiredPrompt({
    // 非共享凭证沿用原有确认/登录流程；共享凭证由横幅内联动作直接唤起 App。
    confirmBeforeLogin: false,
  });
  // SSH 与 device-link 是两种互斥的远端来源，但都不能读取或修复控制端本机认证。
  // 保留具体 id 而不是只传 boolean，SSH Codex 仍可使用既有的定向凭证同步入口。
  const isAnyRemoteSession = Boolean(remoteHostId) || Boolean(deviceLinkDeviceId);
  const isLocalAuthSession = !isAnyRemoteSession && !agentDeviceId;
  // 本会话 codex app-server 的 spawn 鉴权注入(oauth-bearer = 走订阅 / env-key = 走网关 / provider-oauth = proxy 注入供应商 OAuth)。
  // 默认 'env-key'(保守):真值未回来前不会误命中 OAuth 引导分支而短暂 hide Retry。
  const { authInjection: codexAuthInjection } = useCodexRuntimeRoute({
    enabled: agentKind === 'codex' && isLocalAuthSession,
  });
  const [syncing, setSyncing] = useState(false);
  // 已同步标志:点击同步成功后置 true, 让 displayError 切换成"已同步,请重试"提示,
  // 同时把 Retry 按钮显出来。
  const [syncedSinceError, setSyncedSinceError] = useState(false);
  // 防御性 reset: 当前流程下 Retry 会清 error → ErrorBanner unmount → 自然丢 state。
  // 但若未来父组件改造保留 mount 仅切 error / 切远端来源, 这条 useEffect
  // 让 syncedSinceError 跟当前错误关联, 避免 stale 标志让新错误显示成"已同步"。
  useEffect(() => {
    setSyncedSinceError(false);
  }, [error, isAnyRemoteSession, remoteHostId]);

  const isProviderSafetyRefusal =
    errorReason === PROVIDER_SAFETY_REFUSAL_REASON ||
    isProviderSafetyRefusalError(error, errorReason);
  // 凭证切换忙:本会话要求的模型来源与共享 codex 进程当前钥匙形态不同,重启进程前
  // 必须等其它本地 Codex 任务全部结束。main 侧用 CREDENTIAL_SWITCH_BUSY: 前缀编码
  // (makerSendTransaction),这里换成可操作文案;Retry 保留 —— 其它任务结束后重试即成功。
  const isCredentialSwitchBusy = error.startsWith('CREDENTIAL_SWITCH_BUSY:');
  // Main 侧账号边界未稳定(换号中 / 状态待修复 / 边界锁被占)时的内部错误,原文对用户
  // 无意义。锁被占与换号会在边界提交后自愈;状态待修复要等下一次账号提交(重启时冷启动
  // 必然提交),所以文案同时给出「稍后重试」与「一直出现就重启」。原始错误仍可展开查看。
  const isAccountBoundaryPending =
    /Ghost skill projection (?:is not stable|is quarantined)|projection boundary lock is busy/.test(
      error,
    );
  // Codex 单例 app-server 切换鉴权模式(或服务重启)后,旧会话的 thread 随旧进程销毁,
  // 续聊会撞 codex 'thread not found'。把这个看不懂的协议错换成可操作的友好提示:
  // 新建会话即可在新模式下生效(重开本会话走 thread/resume 也可)。'thread not found'
  // 是 codex 专属措辞,不会误伤 Claude 的错误。
  const isCodexThreadStale = /thread not found/i.test(error);
  // 鉴权状态、配置变化或 host 无响应都可能主动退役旧的 Codex app-server。正在执行的
  // 请求会收到同一个终态错误；reason 本身不携带足够的原因信息，因此展示中性提示。
  const isCodexAppServerForceRetired =
    errorReason === 'app-server-force-retired' ||
    (agentKind === 'codex' && /app-server force-retired:/i.test(error));
  // #10301: 系统里的 Codex 已经登录,Cindy 自己的 codex-home 却建不出指向那份凭证的链接
  // (Windows 普通权限下没有 SeCreateSymbolicLink) —— 凭证是「连不上」而不是「没登录」。
  // 主侧把这个结论留成稳定 reason(auth-adapters / host runtime),这里负责把它翻成用户
  // 能执行的动作;落到兜底文案时用户只看到「回复未完成」,而重登解决不了链接权限。
  const isCodexSharedAuthLinkUnavailable =
    !isProviderSafetyRefusal &&
    agentKind === 'codex' &&
    isCodexSharedAuthLinkUnavailableError(error);
  // 仅本地 Codex 会话:远端会话 rollout 在远端机器, 本地 fork 剥离做不到, 不给入口。
  const showInvalidEncryptedContentRecovery =
    agentKind === 'codex' &&
    !isRemoteCompactEncryptedContentError(error, errorReason) &&
    !isAnyRemoteSession &&
    !silentEncryptedRetryEnabled &&
    isInvalidEncryptedContentError(error);
  const showHistoryRecovery = Boolean(onForkStripEncrypted) && !isSharedTaskPeer(deviceLinkDeviceId) && canOfferCodexHistoryRecovery({
    message: error, agentKind, remoteHostId, agentDeviceId, running: isRecoverable,
  });
  const isOversizedHistoryError =
    agentKind === 'codex' && errorReason === 'codex_history_oversized';
  // SSH 不能自动剥图。本机 / device-link 由 main 侧协调器就地恢复，横幅不给按钮。
  const isSshRemoteSession = Boolean(remoteHostId);
  // Codex 401 auth-missing detection 分三层:
  //  - isCodexAuthMissing: codex session + 401/Missing bearer pattern。
  //  - isCodexRemoteAuthMissing: 远端 codex + 上面命中 → 显「同步登录态」按钮。
  //  - isCodexLocalOAuthAuthMissing: 本机 OpenAI 来源的 401，或发送前已被鉴权门禁退回的
  //    登录原因（codex not authenticated: …）→ 隐藏 Retry，打开该连接设置。
  //    显式来源优先于 runtime fallback；没有来源记录时只对 oauth-bearer 引导登录，
  //    避免把 env-key 网关错误误判为订阅问题。
  // 父组件 (CCAgentSessionView) 必须只对 codex session 传 agentKind='codex' +
  // remoteHostId; Claude session 的 401 走默认 retry 流程不应被吞。
  // xAI / 自定义来源的真实凭证由 provider-oauth proxy 注入；显式 providerId 是权威来源，
  // 不能因为错误文案碰巧含 token_revoked 就引导用户去修 ChatGPT 登录态。历史无来源
  // 会话仍允许从非 provider-oauth runtime + 非 XD/xAI 前缀推断 OpenAI，守住旧数据兼容。
  const normalizedProviderId = providerId?.trim() || null;
  // Recovery belongs to the source that failed, even after the user switches models.
  const authProviderId = errorSourceProviderId?.trim() || normalizedProviderId;
  // Cindy AI 网关的余额耗尽:钱花完那一刻是用户最需要计费页的时刻,给一条能就地
  // 跳过去的出口。判定绑定**错误来源** provider(errorSourceProviderId,错误发生
  // 时刻的快照),不用会话当前的 providerId —— 报错后切换 provider / 恢复历史错误
  // 时两者会分叉,用当前值会误判来源。来源不明确(null)或非 xd 时不提供 Cindy
  // 充值入口；余额摘要仍可使用供应商通用提示。
  const geminiLimit = isProviderSafetyRefusal ? null : parseGeminiInputRateLimit(error);
  const isQuotaExhausted =
    !isProviderSafetyRefusal && geminiLimit === null && isQuotaExhaustedErrorMessage(error);
  const isGatewayQuotaExhausted =
    (errorSourceProviderId?.trim() || null) === 'xd' &&
    Boolean(onViewBalance) &&
    isQuotaExhausted;
  const { providers: errorProviders, refetch: refreshErrorProviders } = useProviders();
  const selectedOpenAiAccount = errorProviders.find((provider) => provider.id === authProviderId);
  const independentOpenAiAccount = selectedOpenAiAccount?.auth.native === 'codex';
  const [accountReconnecting, setAccountReconnecting] = useState(false);
  const hasExplicitOpenAiProvider = authProviderId === 'openai' || isOpenAiSubscriptionProvider(selectedOpenAiAccount);
  const hasImplicitOpenAiProvider =
    authProviderId === null &&
    codexAuthInjection !== 'provider-oauth' &&
    !isCodexGatewayWireModel(modelId) &&
    !modelId?.startsWith('xai/');
  const isCodexOpenAiSource =
    agentKind === 'codex' && (hasExplicitOpenAiProvider || hasImplicitOpenAiProvider);
  // Pattern: 跟 translator.ts:180 一致, 收紧到 \b401\b | Missing bearer 避开
  // "Unauthorized file system access" 等非 HTTP-auth 误伤。
  const isCodexAuthMissing =
    !isProviderSafetyRefusal &&
    agentKind === 'codex' &&
    isCodexOpenAiSource &&
    /\b401\b|Missing bearer/i.test(error);
  // 发送前的鉴权门禁会把来源自己的登录状态原样带回（LAZY_CREATE_FAILED:
  // codex not authenticated: oauth_not_bound）。它和 401 一样只能去设置里重连:
  // 当普通失败只剩一句英文 reason，用户无法自查。
  const isCodexAuthRejected =
    !isProviderSafetyRefusal &&
    agentKind === 'codex' &&
    isCodexOpenAiSource &&
    /codex not authenticated: (?:oauth_not_bound|no_oauth|no_credentials)\b/.test(error);
  const isCodexRemoteAuthMissing = isCodexAuthMissing && !!remoteHostId;
  const isCodexLocalOAuthAuthMissing =
    (isCodexAuthMissing || isCodexAuthRejected) && isLocalAuthSession &&
    (hasExplicitOpenAiProvider || codexAuthInjection === 'oauth-bearer');
  // 明确的 OpenAI token/session invalidation 不可直接 Retry。Codex 路径不再要求当前
  // runtime route 仍是 oauth-bearer：invalidate 会先收割旧 host 并把 route 广播成
  // env-key，再把错误渲染到会话；继续依赖 route 会把真实失效原因漏成原始英文报错。
  // Claude 的 chatgpt/* 模型复用同一份连接，bridge 鉴权不可用时也走同一恢复入口。
  const isClaudeChatgptBridgeModel =
    (agentKind === 'cc' || agentKind === 'pi') &&
    (hasExplicitOpenAiProvider || authProviderId === null) &&
    !!modelId &&
    modelId.startsWith('chatgpt/');
  const isOpenAiConnectionExpired =
    !isProviderSafetyRefusal &&
    isLocalAuthSession &&
    ((isCodexOpenAiSource && isCodexSessionExpiredError(error)) ||
      (isClaudeChatgptBridgeModel && isCodexSessionExpiredError(error)));
  const isDefaultCodexDisconnected =
    isLocalAuthSession && isCodexOpenAiSource && !isProviderSafetyRefusal &&
    (authProviderId === null || authProviderId === 'openai') &&
    /\bcodex not authenticated: user_disconnected\b/.test(error);
  const canReloginLocalCodex =
    isLocalAuthSession && (isCodexSharedAuthLinkUnavailable || isDefaultCodexDisconnected);
  const isOpenAiAuthFailure = isOpenAiConnectionExpired || isCodexLocalOAuthAuthMissing;
  // 以共享的 Codex OAuth 状态机为唯一真相源：设置页、横幅或其它入口完成重连时，
  // AUTH_STATE_CHANGED 都会让现存横幅同步恢复 Retry；后续失效 / 登出广播也会撤销恢复态。
  // 非连接错误期间暂停订阅时 hook 会同时清掉旧快照；下次失效先保持“需重连”，直到
  // 新 getState() 或广播确认已恢复，避免跨 error 复用过期的 authenticated 状态。
  const {
    state: openAiAuthState,
    reconnectCredentialScope,
    recoveryCheck: openAiRecoveryCheck,
    refresh: refreshOpenAiAuth,
    triggerLogin: triggerCodexLogin,
  } = useCodexAuth({
    // #10301:共享凭证连不上时也要开着这个 observer —— 下面的「重新登录」入口要经它发起
    // 独立登录,observer 关着时 triggerLogin 会直接返回 cancelled。原有的
    // isOpenAiAuthFailure 路径一个都没多开,只是把这个 reason 也纳进来。
    enabled: (isOpenAiAuthFailure || canReloginLocalCodex) && !independentOpenAiAccount,
    recoveryHint: isOpenAiAuthFailure ? { reason: error } : undefined,
  });
  const openAiConnectionRecoveredSinceError =
    isOpenAiAuthFailure && (independentOpenAiAccount
      // A generic 401 need not invalidate the account's local connected snapshot.
      // Only the existing explicit-invalidation flow can use that marker clearing.
      ? isOpenAiConnectionExpired && selectedOpenAiAccount?.connected === true
      : isChatGptConnectionConnected(openAiAuthState, false));
  const openAiReconnectRequired = isOpenAiConnectionExpired && !openAiConnectionRecoveredSinceError;
  // #10301:横幅里的独立登录进行中。与 openAiRecoveryBusy 分开记:那条路上还有
  // 账号池重连与「检测中」的状态机,混在一起会让这个按钮在别人的忙闲上被禁用。
  const [sharedLinkLoginBusy, setSharedLinkLoginBusy] = useState(false);
  const openAiAuthLoading = openAiAuthState.kind === 'loading';
  const openAiLoginPending = openAiAuthState.kind === 'login-pending';
  const openAiRecoveryBusy =
    independentOpenAiAccount ? accountReconnecting : openAiAuthLoading || openAiRecoveryCheck === 'checking' || openAiLoginPending;
  const openAiCredentialScope = independentOpenAiAccount ? 'instance-isolated' :
    openAiAuthState.kind === 'reconnect-required'
      ? (openAiAuthState.credentialScope ?? 'unknown')
      : (reconnectCredentialScope ?? 'unknown');
  // 网络类错误(502/连接失败/fetch failed 等):友好文案 + 原始错误折叠可查。
  // Codex `Reconnecting... N/M` 额外解析次数，让 recoverable 状态持续更新而非裸英文。
  const reconnectAttempt = isProviderSafetyRefusal ? null : parseReconnectAttemptMessage(error);
  const certificateFailure = isTlsCertificateError(error, errorReason);
  const isNetworkishError =
    !isProviderSafetyRefusal && (reconnectAttempt !== null || isNetworkishErrorMessage(error));
  // 服务过载(模型容量不足 / 上游 529):与网络类分开判定——把容量问题说成"网络
  // 异常"会让用户白折腾自己的网络。带 `(auto-retry N/M)` 后缀 = 仍在自动重试。
  //
  // 判定优先吃 errorReason 的稳定 key(maker-core 的 UPSTREAM_OVERLOAD_REASON):
  // Codex 的容量文案是它二进制里硬编码的提示语, 改一次措辞就会让这里退回英文原文,
  // 而这条判定驱动的正是本地化文案、重试进度与 hideRetry。文案匹配保留作兜底
  // (老 daemon / Anthropic 侧 / 历史持久化错误行 —— 后者只有文案可用)。
  const isOverloadError =
    !isProviderSafetyRefusal && isOverloadErrorMessage(error, undefined, errorReason);
  const isStreamInterrupted =
    !isProviderSafetyRefusal && isStreamInterruptedErrorMessage(error, errorReason);
  // 上游 5xx 但没带错误正文:兜底文案只会说「回复未完成」,看不出是上游拒了。
  const upstreamStatusError = !isProviderSafetyRefusal ? parseUpstreamStatusError(error) : null;
  const overloadRetryProgress = parseOverloadRetryProgress(error);
  const errorReasonI18nKey = resolveErrorReasonI18nKey(errorReason, error);
  // #12970 review: a history read the provider refused means the message was
  // never accepted. That fact outranks every status word in the message —
  // `(status 502)` and friends would otherwise land in the network/overload
  // branches and tell the user the service was unreachable, hiding that nothing
  // was ever sent. Both bounded diagnostics share the same priority.
  const piRetryHistoryKey =
    errorReasonI18nKey === 'chat.errorBanner.piRetryHistoryUnavailable'
    || errorReasonI18nKey === 'chat.errorBanner.piRetryHistoryTooLarge'
    || errorReasonI18nKey === 'chat.errorBanner.acpImagePromptTooLarge'
      ? errorReasonI18nKey
      : undefined;
  const toolLoopI18nKey =
    errorReason === 'tool_use_loop_detected' ? getToolLoopI18nKey(toolLoop) : undefined;
  const localizedReasonError =
    errorReason === 'output-limit'
      ? localizeOutputLimit(t, outputLimit)
      : toolLoopI18nKey && toolLoop
        ? t(toolLoopI18nKey, { count: toolLoop.count })
        : errorReasonI18nKey
          ? t(errorReasonI18nKey)
          : undefined;
  const ipcRefusal = extractIpcError(new Error(error));
  const windowRefused = ipcRefusal?.code === 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN';
  const companionModelRequired = ipcRefusal?.code === 'PRECONDITION_FAILED'
    && ipcRefusal.message.replace(/^\[PRECONDITION_FAILED\]\s*/, '').trim() === '请先选择已开启的伙伴模型';
  const reselectModel = windowRefused || companionModelRequired ? onReselectFailedModel : undefined;
  const preconditionMessage = ipcRefusal?.code === 'PRECONDITION_FAILED' ? ipcRefusal.message : undefined;
  const remoteErrorCode = parseAgentErrorCode(error)?.code;
  const isRemoteResumeRejected = isRemoteAgentResumeRejectedError(error);
  const isAttachmentAccessDenied = remoteErrorCode === 'DEVICE_LINK_MEDIA_ACCESS_DENIED';
  const remoteErrorKey = (isRemoteResumeRejected ? 'chat.remoteError.REMOTE_AGENT_RESUME_UNAVAILABLE' : null)
    ?? (isMemberBudgetPaused(error) ? 'providerShare.memberBudget.paused' : null) ?? remoteAgentLimitErrorKey(error) ?? chatRemoteErrorGuidanceKey(remoteErrorCode, sessionSource);
  const remoteGuidance = localizeUnavailableModelGroup(error, t)
    ?? (remoteErrorKey && i18n.exists(remoteErrorKey) ? t(remoteErrorKey) : undefined);
  const terminalRateLimitRetryProgress = parseTerminalRateLimitRetryProgress(error, errorReason);
  const isCodexUsageLimitError =
    agentKind === 'codex' && usageLimitRecovery?.isAccountUsageLimit === true
    // Group selection may fail before the new route is saved. A reset card for the
    // previous local account cannot restore the account chosen by that group.
    && remoteErrorCode !== 'REMOTE_AGENT_GROUP_USAGE_LIMIT';
  // Reset credits belong to the failing source (`authProviderId`) and only exist on built-in
  // or legacy native Codex accounts — never on created subscription pool providers or `sroute:*`.
  const codexResetProviderId = authProviderId ?? 'openai';
  const canReadCodexResetCredits =
    !isSourceRouteProviderId(authProviderId) &&
    (authProviderId === null ||
      authProviderId === 'openai' ||
      (selectedOpenAiAccount?.auth?.native === 'codex' && !selectedOpenAiAccount.subscriptionPool));
  const { snapshot: resetSnapshot, refresh: refreshResets } = useCodexRateLimits(
    isCodexUsageLimitError && isCodexOpenAiSource && canReadCodexResetCredits && !isAnyRemoteSession && !agentDeviceId,
    codexResetProviderId,
  );
  const manualReset = useCodexRateLimitReset(resetSnapshot, refreshResets, codexResetProviderId);
  const usageLimitResetDate =
    usageLimitRecovery?.resetAtMs && Number.isFinite(usageLimitRecovery.resetAtMs)
      ? new Date(usageLimitRecovery.resetAtMs)
      : null;
  const usageLimitResetAt =
    usageLimitResetDate && Number.isFinite(usageLimitResetDate.getTime())
      ? new Intl.DateTimeFormat(i18n?.resolvedLanguage ?? i18n?.language, {
          dateStyle: 'medium',
          timeStyle: 'short',
        }).format(usageLimitResetDate)
      : null;
  const isOrganizationCodexPlan = ['business', 'enterprise', 'team'].includes(
    usageLimitRecovery?.planType?.toLowerCase() ?? '',
  );
  const usageLimitResumeAt = (() => {
    if (!usageLimitWait || !Number.isFinite(usageLimitWait.resumeAt)) return null;
    const resumeDate = new Date(usageLimitWait.resumeAt);
    const sameDay = resumeDate.toDateString() === new Date().toDateString();
    return new Intl.DateTimeFormat(
      i18n?.resolvedLanguage ?? i18n?.language,
      sameDay ? { timeStyle: 'short' } : { dateStyle: 'medium', timeStyle: 'short' },
    ).format(resumeDate);
  })();
  const isAccountUsageLimit =
    !isProviderSafetyRefusal &&
    (errorReason === 'acp-usage-limit' || isAccountUsageLimitReachedText(error));
  // 原始恢复记录优先；自动任务收口后可手动续跑。按钮与指引共用同一判定。
  const isReconnectStalled = errorReason === 'codex_reconnect_stalled';
  const isSilentStopExhausted = errorReason === 'silent-stop-exhausted';
  const isClaudeGatewayOpusPlanMismatch = errorReason === CLAUDE_GATEWAY_OPUS_PLAN_MISMATCH_REASON;
  const isClaudeSubscriptionOpusPlanMismatch =
    errorReason === CLAUDE_SUBSCRIPTION_OPUS_PLAN_MISMATCH_REASON;
  const isGatewayProxyTokenInvalid = isCindyGatewayProxyTokenInvalidError({
    reason: errorReason,
    message: error,
    providerId: errorSourceProviderId?.trim() || providerId?.trim() || null,
  });
  // 订阅套餐错误保留 Retry：用户重新连接 Anthropic 后可从当前错误卡片重试；
  // Gateway 错误则隐藏 Retry，改走切换到 Claude.ai 的明确恢复动作。
  const hideRetry = !!reselectModel || remoteErrorCode === 'REMOTE_AGENT_RESUME_UNAVAILABLE' || isMemberBudgetPaused(error) ||
    isProviderSafetyRefusal ||
    isRemoteResumeRejected ||
    isSilentStopExhausted ||
    isClaudeGatewayOpusPlanMismatch ||
    isGatewayProxyTokenInvalid ||
    isCodexThreadStale ||
    showInvalidEncryptedContentRecovery ||
    isOversizedHistoryError ||
    (isCodexRemoteAuthMissing && !syncedSinceError) ||
    openAiReconnectRequired ||
    // Independent generic failures have no verified recovery signal. Keep a manual
    // retry alongside settings, without claiming that cached credentials recovered.
    (isCodexLocalOAuthAuthMissing && !independentOpenAiAccount && !openAiConnectionRecoveredSinceError);
  const safeRetryText = !hideRetry && retryText ? retryText : null;
  const canRetryQueueHead = queuedSendRecovery && Boolean(safeRetryText) && !isRecoverable;
  let showQueuedSendRecovery = canRetryQueueHead && remoteErrorCode === 'REMOTE_AGENT_UNAVAILABLE'
    && Boolean(agentDeviceId && !isProviderShareAgentDeviceId(agentDeviceId));
  const retryAction = safeRetryText
    ? () => onRetry(safeRetryText)
    : !hideRetry && !isRecoverable && errorReasonI18nKey !== 'chat.errorBanner.contextOverflow' && !requiresAgentErrorConfigurationChange(error)
      ? onContinueAfterError : undefined;
  const retryInFlight = useRef(false);
  const [retrying, setRetrying] = useState(false);
  const handleRetry = async (capturedRecoveryClientId?: string | null) => {
    if (!retryAction || retryInFlight.current) return;
    if (safeRetryText) {
      if (capturedRecoveryClientId !== undefined) {
        onRetry(safeRetryText, capturedRecoveryClientId);
      } else if (getRecoveryClientId) {
        onRetry(safeRetryText, getRecoveryClientId());
      } else {
        onRetry(safeRetryText);
      }
      return;
    }
    retryInFlight.current = true;
    setRetrying(true);
    try {
      await retryAction();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      retryInFlight.current = false;
      setRetrying(false);
    }
  };
  const [switchingModelGroupSource, setSwitchingModelGroupSource] = useState(false);
  const handleModelGroupSwitch = async () => {
    if (!modelGroupSwitch || switchingModelGroupSource || retryInFlight.current) return;
    const capturedRecoveryClientId = getRecoveryClientId ? getRecoveryClientId() : undefined;
    setSwitchingModelGroupSource(true);
    let switched = false;
    try {
      switched = await modelGroupSwitch.onSwitch();
    } catch {
      // 换模型的路径自己会提示失败原因。
    } finally {
      setSwitchingModelGroupSource(false);
    }
    // 取消了确认或没换成：什么都不动，错误、等待与重试照旧。
    if (switched) await handleRetry(capturedRecoveryClientId);
  };
  const [switchingClaudeSubscription, setSwitchingClaudeSubscription] = useState(false);
  useEffect(() => {
    setSwitchingClaudeSubscription(false);
  }, [error]);

  // hasSpecialGuidance: 是否命中下面任一「有专属可操作指引」的特殊分支。用一个在
  // else 兜底里翻转的标志, 而不是另写一遍条件取反，保证原始错误只在通用回退时展开。
  const sharedRecoveryReason =
    isCodexUsageLimitError || isProviderSafetyRefusal
      ? undefined
      : sharedTaskRecoveryFor(error, agentDeviceId);
  const subscriptionGuidance = localizeSubscriptionAccountError(error, t, i18n.resolvedLanguage ?? i18n.language);
  // 插件引擎（如 Antigravity）的账号需要登录：给一个去账号区登录的入口。只给本机任务——账号登在执行任务的
  // 那台电脑上，远程或分享任务在这里打开的是控制端自己的设置，修不了出错的那个账号。需要「验证」的 Google 账号
  // 是另一回事（文案已说明在浏览器里验证），不在这里冒充登录。
  const pluginEngineSignInKey =
    isLocalAuthSession && !sharedRecoveryReason
    && ((errorReason === 'acp-auth-required' && !isAcpAccountVerificationRequiredError(error, errorReason))
      || parseAgentErrorCode(error)?.code === 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED'
      || isAcpSignInRequiredStartupError(error))
      ? pluginEngineKeyFromProviderId(authProviderId)
      : null;
  const externalProviderName = resolveExternalErrorProviderName({
    providerId: authProviderId,
    providers: errorProviders,
  });
  const quotaSourceProviderId = errorSourceProviderId?.trim() || null;
  const quotaProviderName = resolveExternalErrorProviderName({
    providerId: quotaSourceProviderId,
    providers: errorProviders,
  });
  let displayError: string;
  let explain: NoticeExplainContent | undefined;
  let hasSpecialGuidance = true;
  // #9855: an unknown legacy error code intentionally survives the generic
  // decoder. Surface the host's localized metadata-based recovery hint while
  // keeping the original RPC timeout in expandable details. Never infer this
  // cause from an ordinary timeout or a filename mentioned in arbitrary prose.
  const piCloudContextRecovery = agentKind === 'pi'
    ? /(?:^|: Error: )(?:\[IPC_ERROR\]\s*)?(?:LAZY_CREATE_FAILED:\s*)?\[PI_STARTUP_CLOUD_CONTEXT_FILE\] ([^\r\n]+)\npi rpc timeout after \d+ms: [^\r\n]+$/.exec(error)?.[1]
    : undefined;
  if (companionModelRequired) {
    displayError = t('chat.errorBanner.companionModelRequired');
  } else if (windowRefused) {
    displayError = t('ipcError.MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN');
    hasSpecialGuidance = false;
  } else if (piCloudContextRecovery) {
    displayError = piCloudContextRecovery;
  } else if (isProviderSafetyRefusal) {
    displayError = externalProviderName
      ? t('chat.errorBanner.providerSafetyRefusalWithProvider', { provider: externalProviderName })
      : t('chat.errorBanner.providerSafetyRefusal');
    explain = buildChatErrorExplain('providerSafetyRefusal', t, { providerName: externalProviderName });
    hasSpecialGuidance = false;
  } else if (piRetryHistoryKey) {
    // 「本次消息未发送」优先于网络/过载/上游状态等宽泛分支:历史读取被拒时上游
    // 返回什么状态都与「这条消息根本没发出去」无关,用户先要知道的是这件事。
    displayError = t(piRetryHistoryKey);
    hasSpecialGuidance = false;
  } else if (geminiLimit !== null) {
    displayError = t(errorReason === 'gemini-input-retry-exhausted' ? 'chat.geminiRateLimit.exhausted' : 'chat.geminiRateLimit.title');
  } else if (subscriptionGuidance) {
    displayError = subscriptionGuidance;
    hasSpecialGuidance = false;
  } else if (isResponsesLiteParallelToolCallsError(error)) {
    displayError = t('chat.errorBanner.requestFormatError');
  } else if (remoteGuidance && !localizedReasonError) {
    // The bracketed code is more specific than status words in its upstream
    // fallback (for example, a transfer error can mention HTTP 502).
    displayError = remoteGuidance;
    hasSpecialGuidance = false;
  } else if (isCodexResumeNotReadyProjectionError(error)) {
    displayError = t('chat.errorBanner.codexResumeNotReady');
  } else if (isPiImageInputUnsupportedError(error)) {
    displayError = t('ipcError.PI_IMAGE_INPUT_UNSUPPORTED');
  } else if (isCredentialSwitchBusy) {
    displayError = t('chat.errorBanner.credentialSwitchBusy');
  } else if (isAccountBoundaryPending) {
    displayError = t('chat.errorBanner.accountBoundaryPending');
  } else if (isCodexAppServerForceRetired) {
    displayError = t('chat.errorBanner.codexAppServerRetired');
  } else if (isCodexThreadStale) {
    displayError = t('chat.errorBanner.codexThreadStale');
  } else if (isDefaultCodexDisconnected) {
    displayError = t('chat.errorBanner.codexTaskLoginDisconnected');
  } else if (isCodexSharedAuthLinkUnavailable) {
    // 保留 Retry:权限补齐(管理员一次 / 开发者模式)后,下一次 reconcile 就能建出链接,
    // 重试是这条文案承诺的动作里唯一能立刻生效的那个。
    // 同时给「重新登录」这个入口(#10301 行动项 2):主侧的独立登录流程早就走得通
    // —— 断的只是入口,失败表面上没有任何东西把用户带到那里,用户只能自己在设置里翻。
    displayError = t('chat.errorBanner.codexSharedAuthLinkUnavailable');
  } else if (showInvalidEncryptedContentRecovery) {
    displayError = externalProviderName
      ? t('chat.errorBanner.invalidEncryptedContentWithProvider', { provider: externalProviderName })
      : t('chat.errorBanner.invalidEncryptedContent');
    explain = buildChatErrorExplain('encryptedContent', t, { providerName: externalProviderName });
  } else if (isOversizedHistoryError) {
    displayError = t(
      isSshRemoteSession
        ? 'logic.errors.codexHistoryOversizedRemote'
        : 'logic.errors.codexHistoryOversized',
    );
  } else if (isCodexRemoteAuthMissing) {
    displayError = syncedSinceError
      ? t('chat.errorBanner.codexAuthSynced')
      : t('chat.errorBanner.codexAuthMissing');
  } else if (isOpenAiConnectionExpired) {
    displayError = openAiConnectionRecoveredSinceError
      ? t('chatgptAuthRecovery.recovered')
      : t(codexRecoveryDescriptionKey(openAiCredentialScope));
  } else if (isCodexLocalOAuthAuthMissing) {
    displayError = openAiConnectionRecoveredSinceError
      ? t('chatgptAuthRecovery.recovered')
      : t('chat.errorBanner.codexAuthMissingLocal', {
          provider: providerDisplayNameById(authProviderId ?? 'openai', errorProviders, t),
        });
  } else if (isClaudeGatewayOpusPlanMismatch) {
    displayError = t('chat.errorBanner.claudeGatewayOpusPlanMismatch');
  } else if (isClaudeSubscriptionOpusPlanMismatch) {
    displayError = t('chat.errorBanner.claudeSubscriptionOpusPlanMismatch');
  } else if (isGatewayProxyTokenInvalid) {
    displayError = t('chat.errorBanner.gatewayProxyTokenInvalidNoRetry');
  } else if (isGatewayQuotaExhausted) {
    // 「配额或余额不足，请检查供应商账户」对网关用户是半句话:账户就在 Cindy 里,
    // 该说的是「去充值」而不是「去检查」。右端的内联出口负责「去哪充」。
    displayError = t('chat.errorBanner.gatewayQuotaExhausted');
  } else if (isCodexUsageLimitError) {
    // Codex 会把整段 429 JSON 放进 message。用户需要的是「哪个账号受限」和
    // 「什么时候恢复」；原始响应仍保留在下方的可展开区域供排障。
    if (usageLimitResetAt) {
      displayError = t(
        isOrganizationCodexPlan
          ? 'chat.errorBanner.codexOrganizationUsageLimitWithReset'
          : 'chat.errorBanner.codexUsageLimitWithReset',
        { resetAt: usageLimitResetAt },
      );
    } else {
      displayError = t(
        isOrganizationCodexPlan
          ? 'chat.errorBanner.codexOrganizationUsageLimit'
          : 'chat.errorBanner.codexUsageLimit',
      );
    }
    explain = buildChatErrorExplain('usageLimit', t, {
      providerName: externalProviderName ?? 'OpenAI',
    });
  } else if (usageLimitResumeAt) {
    // 被控端已确认是账号用量上限并排好了自动继续：直接说发生了什么，
    // 「将于 X 自动继续」在操作区，原始报错留在可展开的详情里。
    displayError = externalProviderName
      ? t('chat.errorBanner.usageLimitReachedWithProvider', { provider: externalProviderName })
      : t('chat.errorBanner.usageLimitReached');
    explain = buildChatErrorExplain('usageLimit', t, { providerName: externalProviderName });
  } else if (isAccountUsageLimit) {
    // 没有排自动继续（已取消、共享中、拿不到可靠时刻等）但插件或原文明说到了周期用量上限。
    // 放在通用余额不足（isQuotaExhausted）之前，避免把带“usage limit / quota reached”的
    // 周期限额错归成需要充值的通用配额不足（网关余额耗尽已在更前面的 isGatewayQuotaExhausted 处理）。
    displayError = usageLimitResetAt
      ? externalProviderName
        ? t('chat.errorBanner.usageLimitReachedWithResetWithProvider', {
            provider: externalProviderName,
            resetAt: usageLimitResetAt,
          })
        : t('chat.errorBanner.usageLimitReachedWithReset', { resetAt: usageLimitResetAt })
      : externalProviderName
        ? t('chat.errorBanner.usageLimitReachedNoResetWithProvider', {
            provider: externalProviderName,
          })
        : t('chat.errorBanner.usageLimitReachedNoReset');
    explain = buildChatErrorExplain('usageLimit', t, { providerName: externalProviderName });
  } else if (isQuotaExhausted) {
    displayError = quotaProviderName
      ? t('chat.errorBanner.providerQuotaExhaustedWithProvider', { provider: quotaProviderName })
      : t('providerError.QUOTA_EXCEEDED');
    if (quotaSourceProviderId !== 'xd') {
      explain = buildChatErrorExplain('providerQuotaExceeded', t, {
        providerName: quotaProviderName,
      });
    }
  } else if (terminalRateLimitRetryProgress) {
    // daemon 已耗尽内部 retry budget 的终态 429，由 maker-core 做受限外层重投。
    // 它不是模型容量过载，也不是用户网络异常；独立文案避免误导用户切模型或查网络。
    displayError = t('chat.errorBanner.rateLimitRetrying', {
      attempt: terminalRateLimitRetryProgress.attempt,
      maxAttempts: terminalRateLimitRetryProgress.maxAttempts,
    });
  } else if (agentKind === 'pi' && /pi ssh transport closed|ssh channel closed/.test(error)) {
    // 轮 34 HIGH-2:Pi 远端 transport 关闭(SSH 断链/daemon 挂)—— 提示可恢复。
    // daemon 持久模式下远端 pi 进程继续跑, 重连后重新 bridge 即可 attach。
    displayError = t('chat.errorBanner.piTransportClosed');
  } else if (agentKind === 'pi' && /pi-manager daemon is not available/.test(error)) {
    displayError = t('chat.errorBanner.piManagerUnavailable');
  } else if (agentKind === 'pi' && /bundled node not installed/.test(error)) {
    // 引导:需先装 claude-code 或 codex 连带 node。
    displayError = t('chat.errorBanner.piBundledNodeMissing');
  } else if (isReconnectStalled) {
    displayError = localizeReconnectStall(t, reconnectHandoff);
  } else if (isOverloadError) {
    // 服务过载:上游模型没有可用容量。原始英文("Selected model is at capacity")
    // 对用户没有行动价值,换成友好文案 + 明确的下一步;原始错误折叠可查。
    // 放在网络类之前:两者都可能重试自愈,但只有这里该建议"换模型"。
    // 终态文案刻意**不**声称"多次重试仍未成功": 走到终态的原因不止"预算耗尽",
    // 还包括"本 turn 已有产出所以不重投"以及接管条件不满足(如 daemon 自己已经
    // retry 很久后升级成终态)。那些情况下一次自动重试都没发生过, 说"重试多次"
    // 是假信息(review #844 codex P1)。真的重试过时用户也已经在退避窗口里逐帧看过
    // 「正在自动重试（N/M）」, 信息不丢。两个分支只按"有没有重试按钮"给不同下一步。
    displayError = overloadRetryProgress
      ? externalProviderName
        ? t('chat.errorBanner.overloadRetryingWithProvider', {
            provider: externalProviderName,
            attempt: overloadRetryProgress.attempt,
            maxAttempts: overloadRetryProgress.maxAttempts,
          })
        : t('chat.errorBanner.overloadRetrying', {
            attempt: overloadRetryProgress.attempt,
            maxAttempts: overloadRetryProgress.maxAttempts,
          })
      : externalProviderName
        ? t(
            retryAction
              ? 'chat.errorBanner.overloadBusyWithProvider'
              : 'chat.errorBanner.overloadBusyNoRetryWithProvider',
            { provider: externalProviderName },
          )
        : t(retryAction ? 'chat.errorBanner.overloadBusy' : 'chat.errorBanner.overloadBusyNoRetry');
    explain = buildChatErrorExplain('overload', t, { providerName: externalProviderName });
  } else if (isStreamInterrupted) {
    // LiteLLM / Responses 流中途空壳 500。协议客户端会写成 OpenAI API error,
    // 对非 OpenAI 模型是误导。只改展示,不自动续跑。
    displayError = externalProviderName
      ? t(
          retryAction
            ? 'chat.errorBanner.streamInterruptedWithProvider'
            : 'chat.errorBanner.streamInterruptedNoRetryWithProvider',
          { provider: externalProviderName },
        )
      : t(
          retryAction
            ? 'chat.errorBanner.streamInterrupted'
            : 'chat.errorBanner.streamInterruptedNoRetry',
        );
    explain = buildChatErrorExplain('streamInterrupted', t, { providerName: externalProviderName });
  } else if (certificateFailure) {
    displayError = t('providerError.CERT_ERROR');
  } else if (isNetworkishError) {
    // 网络类错误:原始英文报错(502/ECONNREFUSED/fetch failed 等)对用户没有
    // 行动价值,换成友好文案;原始错误折叠可查(下方「查看原始错误」)。
    // 非终止(isRecoverable,daemon 自动重试中)与终止(可点重试)文案区分。
    // 放在所有专属指引分支之后:401 等更具体的分支优先。
    displayError = isRecoverable
      ? reconnectAttempt
        ? t('chat.errorBanner.networkReconnecting', {
            attempt: reconnectAttempt.attempt,
            maxAttempts: reconnectAttempt.maxAttempts,
          })
        : t('chat.errorBanner.networkAutoRetrying')
      : t(
          retryAction
            ? 'chat.errorBanner.networkUnreachable'
            : 'chat.errorBanner.networkUnreachableNoRetry',
        );
  } else if (upstreamStatusError) {
    // 上游 5xx(无正文):标题直接点名状态,原始报错折叠可查。
    // 放在网络分支之后 —— 502/503/504 仍走「服务暂时不可达」那套更贴近恢复动作的文案。
    displayError = externalProviderName
      ? t('chat.errorBanner.upstreamStatusErrorWithProvider', {
          provider: externalProviderName,
          status: upstreamStatusError.status,
        })
      : t('chat.errorBanner.upstreamStatusError', { status: upstreamStatusError.status });
    explain = buildChatErrorExplain('upstreamStatus', t, {
      providerName: externalProviderName,
      status: upstreamStatusError.status,
    });
    hasSpecialGuidance = false;
  } else {
    // Keep the raw message available to every specialized gate above. Only
    // the final fallback uses the stable reason map, so auth/network/overload
    // recovery behavior keeps its existing priority while generic maker-core
    // English fallbacks are localized in both the live and tail banner.
    if (errorReasonI18nKey === 'chat.errorBanner.modelAccessDenied') {
      displayError = externalProviderName
        ? t('chat.errorBanner.modelAccessDeniedWithProvider', { provider: externalProviderName })
        : t('chat.errorBanner.modelAccessDenied');
      explain = buildChatErrorExplain('modelAccessDenied', t, {
        providerName: externalProviderName,
      });
    } else if (errorReasonI18nKey === 'chat.errorBanner.remoteCompactEncryptedContent') {
      displayError = t('chat.errorBanner.remoteCompactEncryptedContent');
      explain = buildChatErrorExplain('encryptedContent', t, {
        providerName: externalProviderName,
      });
    } else {
      if (canRetryQueueHead && agentKind === 'codex' && isLocalAuthSession
        && !localizedReasonError && preconditionMessage === undefined) {
        displayError = t('newChat.pendingQueue.queued');
        showQueuedSendRecovery = true;
      } else {
        displayError = localizedReasonError ?? t(preconditionMessage === undefined
          ? 'chat.errorBanner.replyFailed' : 'ipcError.PRECONDITION_FAILED');
      }
    }
    hasSpecialGuidance = false;
  }
  const showUnwrappedRaw = !hasSpecialGuidance || isResponsesLiteParallelToolCallsError(error);
  // Keep the share's route-choice action without replacing the more specific
  // communication guidance (especially the timeout's unknown-result warning).
  const keepRemoteGuidance = !!remoteGuidance && [
    'REMOTE_AGENT_RESUME_UNAVAILABLE', 'REMOTE_AGENT_TIMEOUT', 'REMOTE_AGENT_LINK_BUSY',
    'REMOTE_AGENT_UNRESPONSIVE', 'REMOTE_AGENT_OFFLINE', 'REMOTE_AGENT_ACCESS_DENIED',
  ].includes(remoteErrorCode ?? '');
  if (sharedRecoveryReason && !keepRemoteGuidance) {
    displayError = t(`sharedTaskRecovery.reason.${sharedRecoveryReason}`);
    explain = undefined;
  }
  const canShowErrorDetails =
    isReconnectStalled ||
    piCloudContextRecovery ||
    certificateFailure ||
    isNetworkishError ||
    isOverloadError ||
    isStreamInterrupted ||
    showUnwrappedRaw ||
    isCodexUsageLimitError ||
    Boolean(usageLimitResumeAt) ||
    isAccountUsageLimit ||
    terminalRateLimitRetryProgress ||
    isClaudeGatewayOpusPlanMismatch ||
    isClaudeSubscriptionOpusPlanMismatch ||
    isGatewayProxyTokenInvalid ||
    isPiImageInputUnsupportedError(error) ||
    isCodexAppServerForceRetired ||
    isCodexThreadStale ||
    isDefaultCodexDisconnected ||
    isCodexSharedAuthLinkUnavailable ||
    showInvalidEncryptedContentRecovery ||
    isOversizedHistoryError ||
    isCodexRemoteAuthMissing ||
    isOpenAiConnectionExpired ||
    isCodexLocalOAuthAuthMissing ||
    isQuotaExhausted;

  const handleSwitchToClaudeSubscription = async (): Promise<void> => {
    if (!onSwitchToClaudeSubscription || switchingClaudeSubscription) return;
    setSwitchingClaudeSubscription(true);
    try {
      await onSwitchToClaudeSubscription();
    } catch (e) {
      const ipcErr = extractIpcError(e);
      const msg = ipcErr?.message ?? (e instanceof Error ? e.message : String(e));
      toast.error(t('chat.errorBanner.claudeSubscriptionSwitchFailed', { msg }));
    } finally {
      setSwitchingClaudeSubscription(false);
    }
  };

  // #10301 行动项 2:共享凭证连不上时的第二条恢复路线。这里直接发起**独立登录**
  // (mode:'local')—— 与设置页「连接」同一个进程级单例 adapter、同一份本地登录逻辑,
  // 凭证由 Codex 写进 Cindy 自己的 codex-home,正是这个任务读的目录。
  // 之所以不改成跳转到供应商卡片(code review P1):配了 OpenAI 账号池时,那张卡是
  // NativeSubscriptionHeader,它的登录走 mode:'browser' 写 ~/.codex,池里已有账号时甚至
  // 只显示「断开」—— 用户照做了,旧任务读的目录里依然什么都没有。深链保留给没有本 reason 的
  // 通用场景(见 isCodexLocalOAuthAuthMissing 分支)。
  const handleCodexSharedAuthLinkLogin = async (): Promise<void> => {
    if (sharedLinkLoginBusy) return;
    setSharedLinkLoginBusy(true);
    try {
      const mode = isDefaultCodexDisconnected && !openAiAuthState.oauthWritesBlocked ? 'browser' : 'local';
      const outcome = await triggerCodexLogin(mode);
      if (outcome === 'authenticated') await refreshOpenAiAuth();
      else if (outcome !== 'cancelled') toast.error(t('chatgptAuthRecovery.verificationFailed'));
    } catch {
      toast.error(t('chatgptAuthRecovery.verificationFailed'));
    } finally {
      setSharedLinkLoginBusy(false);
    }
  };

  const handleOpenAiRecovery = async (): Promise<void> => {
    if (openAiRecoveryBusy) return;
    if (independentOpenAiAccount && authProviderId) {
      setAccountReconnecting(true);
      try {
        const result = await window.electronAPI.maker.providerOAuthLogin(authProviderId);
        if (result.ok) refreshErrorProviders();
        else if (result.reason !== 'login_cancelled') {
          toast.error(t('settings.providers.wizard.authorizeFailed', { name: 'OpenAI' }));
        }
      } catch {
        toast.error(t('settings.providers.wizard.authorizeFailed', { name: 'OpenAI' }));
      } finally {
        setAccountReconnecting(false);
      }
      return;
    }
    if (openAiRecoveryCheck === 'failed') {
      await refreshOpenAiAuth();
      return;
    }
    if (openAiCredentialScope === 'system-shared') {
      try {
        const opened = await window.electronAPI.openChatGPTApp();
        if (!opened.success) toast.error(t('chatgptAuthRecovery.openAppFailed'));
      } catch {
        toast.error(t('chatgptAuthRecovery.openAppFailed'));
      }
      return;
    }
    promptCodexSessionExpired(error);
  };

  // 走跟 Settings/RemoteHostDetail 同款的 check → confirm → sync 三步:
  // 1. checkCodexAuth: 探远端是否已有 auth.json (有则要 confirm 覆盖)
  // 2. 弹 confirm dialog: 显安全警告 + "共享 SSH 账号 = 凭证可能被偷"
  // 3. 用户确认 → 调 syncCodexAuth
  // 4. 看 daemonRestart.ok: false 时显软提示 (auth 推送了但 daemon 没重启,
  //    需要 reconnect 才能用新 auth) 而不是误导的 "已同步, 请重试"。
  const handleSyncAuth = async (): Promise<void> => {
    if (!remoteHostId) return;
    setSyncing(true);
    try {
      const status = await window.electronAPI.remoteSsh.checkCodexAuth(remoteHostId);
      if (!status.localExists) {
        toast.error(t('settings.remote.toast.codexSyncNoLocal'));
        return;
      }
      const description = buildCodexSyncWarning(
        remoteHostId,
        status.remoteExists,
        status.remoteMtime,
        t,
      );
      const ok = await confirm({
        title: t('settings.remote.codexSync.confirmTitle'),
        description,
        confirmText: status.remoteExists
          ? t('settings.remote.codexSync.confirmOverwrite')
          : t('settings.remote.codexSync.confirmPush'),
        cancelText: t('settings.remote.add.cancel'),
        autoFocusConfirm: false,
      });
      if (!ok) return;

      const syncResult = await window.electronAPI.remoteSsh.syncCodexAuth(remoteHostId);
      if (!syncResult.daemonRestart.ok) {
        // pkill 失败 (eg. 远端没装 pkill / 权限不足) → daemon 还在跑旧 auth, 不能
        // 让 banner 切成 "已同步, Retry" 否则 Retry 还会撞 401。提示用户去
        // reconnect (拉新 daemon)。
        toast.error(t('chat.errorBanner.syncAuthDaemonRestartFailed'));
        return;
      }
      setSyncedSinceError(true);
      toast.success(t('chat.errorBanner.syncAuthSuccess'));
    } catch (e) {
      const ipcErr = extractIpcError(e);
      const msg = ipcErr?.message ?? (e instanceof Error ? e.message : String(e));
      toast.error(t('chat.errorBanner.syncAuthFailed', { msg }));
    } finally {
      setSyncing(false);
    }
  };

  // Retry hide 条件: stale thread / 远端 auth 缺失未同步 / 本地 OAuth auth 缺失
  // (本地没 sync 入口, 用户去 codex login 再来; retry 立刻撞同样 401 没意义)。
  // **API mode 不在 hide 列表里** — gateway key 自动 refresh, retry 大概率成功。
  return (
    <ErrorNotice
      ref={bannerRef}
      className={cn('mx-auto', className)}
      style={style}
      message={isAttachmentAccessDenied ? t('chat.errorBanner.attachmentAccessDeniedTitle') : displayError}
      description={
        isAttachmentAccessDenied
          ? t('chat.errorBanner.attachmentAccessDeniedRecovery')
          : showQueuedSendRecovery
            ? t('chat.errorBanner.queuedSendRecovery')
            : (showHistoryRecovery || showInvalidEncryptedContentRecovery) && onForkStripEncrypted
              ? t('chat.errorBanner.readableHistoryRecoveryDescription')
              : renderProviderErrorExplanation(error, displayError, t)
      }
      explain={!isAttachmentAccessDenied ? explain : undefined}
      details={canShowErrorDetails && preconditionMessage !== displayError ? preconditionMessage ?? error : undefined}
      onDiagnose={
        onDiagnose
          ? () => onDiagnose({ message: displayError, details: error, reason: errorReason })
          : undefined
      }
      onDismiss={onCancel}
      icon={
        openAiConnectionRecoveredSinceError ? (
          <Check size={16} className="text-[var(--text-secondary)]" />
        ) : (
          <AlertCircle
            size={16}
            className={cn(
              isOpenAiConnectionExpired
                ? 'text-[var(--settings-integration-warning)]'
                : 'text-[var(--error-fg)]',
            )}
          />
        )
      }
      actions={
        <>
          {isLocalAuthSession && remoteErrorCode === 'AUTO_REVIEW_NO_AVAILABLE_MODEL' && <AutoReviewRecoveryActions />}
          {pluginEngineSignInKey && <PluginEngineSignInAction engineKey={pluginEngineSignInKey} />}
          {reselectModel && (
            <Button size="sm" compact type="button" onClick={reselectModel}>
              {t('chat.forkRecovery.selectModel')}
            </Button>
          )}
          {sharedRecoveryReason && onChooseComputer && !isRecoverable && (
            <Button size="sm" compact type="button" onClick={onChooseComputer}>
              {t('sharedTaskRecovery.choose')}
            </Button>
          )}
          {openAiReconnectRequired && (
            // 共享凭证直接唤起 ChatGPT App；返回 Cindy 后由 useCodexAuth 自动复检。
            <Button
              size="sm"
              compact
              type="button"
              onClick={() => void handleOpenAiRecovery()}
              disabled={openAiRecoveryBusy}
              title={t(
                codexRecoveryActionKey(
                  openAiCredentialScope,
                  openAiRecoveryBusy ? 'checking' : openAiRecoveryCheck,
                ),
              )}
            >
              <Spinner icon={RefreshCw} size={12} spinning={openAiRecoveryBusy} />
              {t(
                codexRecoveryActionKey(
                  openAiCredentialScope,
                  openAiRecoveryBusy ? 'checking' : openAiRecoveryCheck,
                ),
              )}
            </Button>
          )}
          {isCodexLocalOAuthAuthMissing && !isOpenAiConnectionExpired && !openAiConnectionRecoveredSinceError && (
            <OpenAiConnectionSettingsAction providerId={authProviderId ?? 'openai'} />
          )}
          {/* #10301 行动项 2:共享凭证连不上时,第二条恢复路线是让 Cindy 自己登一次。
              只给本机任务(isLocalAuthSession):远端会话的凭证在另一台电脑上,控制端的
              「重新登录」写的是控制端自己的 codex-home,修不了被控电脑上那个失败的任务
              (code review P1)—— 那条路上用户该去做的是在出错的那台电脑上重试或重连。 */}
          {canReloginLocalCodex && (
            <Button
              size="sm"
              compact
              type="button"
              onClick={() => void handleCodexSharedAuthLinkLogin()}
              disabled={sharedLinkLoginBusy}
            >
              <Spinner icon={RefreshCw} size={12} spinning={sharedLinkLoginBusy} />
              {t('chatgptAuthRecovery.relogin')}
            </Button>
          )}
          {isClaudeGatewayOpusPlanMismatch && onSwitchToClaudeSubscription && (
            <Button
              size="sm"
              compact
              type="button"
              onClick={() => void handleSwitchToClaudeSubscription()}
              disabled={switchingClaudeSubscription}
              title={t('chat.errorBanner.switchClaudeSubscriptionTitle')}
            >
              <Spinner icon={RefreshCw} size={12} spinning={switchingClaudeSubscription} />
              {switchingClaudeSubscription
                ? t('chat.errorBanner.switchingClaudeSubscription')
                : t('chat.errorBanner.switchClaudeSubscription')}
            </Button>
          )}
          {isGatewayQuotaExhausted && onViewBalance && (
            // 与「切换到 Claude.ai 并重试」同一档低打扰内联恢复动作:不弹窗、不抢焦点。
            <Button
              size="sm"
              compact
              type="button"
              data-split-pane-route-action=""
              onClick={onViewBalance}
              title={t('chat.errorBanner.viewBalanceTitle')}
            >
              <Wallet size={12} />
              {t('chat.errorBanner.viewBalance')}
            </Button>
          )}
          {isCodexRemoteAuthMissing && !syncedSinceError && (
            <Button
              size="sm"
              compact
              type="button"
              onClick={handleSyncAuth}
              disabled={syncing}
              title={t('chat.errorBanner.syncAuthTitle')}
            >
              <Spinner icon={RefreshCw} size={12} spinning={syncing} />
              {syncing ? t('chat.errorBanner.syncAuthSyncing') : t('chat.errorBanner.syncAuth')}
            </Button>
          )}
          {isSilentStopExhausted && onSilentStopContinue && (
            <Button
              size="sm"
              compact
              type="button"
              onClick={onSilentStopContinue}
              title={t('chat.errorBanner.silentStopContinueTitle')}
            >
              <Play size={12} />
              {t('chat.errorBanner.silentStopContinue')}
            </Button>
          )}
          {usageLimitResumeAt && (
            // 额度重置后自动继续:只是告知,不是按钮;用户仍可重试、换模型或发新消息接手。
            <span
              className="shrink-0 flex select-none items-center gap-1 text-xs text-[var(--text-secondary)]"
              title={geminiLimit === null ? t('chat.errorBanner.usageLimitAutoContinueTitle') : undefined}
            >
              <Timer size={12} />
              {geminiLimit !== null && usageLimitWait
                ? <GeminiRetryCountdown resumeAt={usageLimitWait.resumeAt} />
                : t('chat.errorBanner.usageLimitAutoContinueAt', { time: usageLimitResumeAt })}
            </span>
          )}
          {!usageLimitResumeAt && networkRecoveryWait && (
            <span
              className="shrink-0 flex select-none items-center gap-1 text-xs text-[var(--text-secondary)]"
              title={t('chat.errorBanner.networkRecoveryAutoContinueTitle')}
            >
              <Timer size={12} />
              {networkRecoveryWait.reason === 'remote-device'
                ? t('chat.errorBanner.networkRecoveryRemoteDeviceAutoContinue')
                : t('chat.errorBanner.networkRecoveryAutoContinue')}
            </span>
          )}
          {(manualReset.canReset || manualReset.canRetry) && (
            <Button
              size="sm"
              compact
              loading={manualReset.busy}
              onClick={() => void manualReset.reset()}
            >
              {manualReset.canRetry
                ? t('codexResets.retryReset')
                : t('codexResets.limitAction', {
                    count: resetSnapshot?.rateLimitResetCredits?.availableCount ?? 0,
                  })}
            </Button>
          )}
          {(usageLimitResumeAt || networkRecoveryWait) && onCancelUsageLimitWait && (
            <Button
              size="sm"
              compact
              type="button"
              onClick={onCancelUsageLimitWait}
              title={t('chat.errorBanner.usageLimitAutoContinueCancelTitle')}
            >
              {t('chat.errorBanner.usageLimitAutoContinueCancel')}
            </Button>
          )}
          {modelGroupSwitch && retryAction && (
            <Button
              size="sm"
              compact
              type="button"
              className="min-w-0 max-w-full shrink"
              disabled={forkStripEncryptedRunning || retrying}
              loading={switchingModelGroupSource}
              onClick={() => void handleModelGroupSwitch()}
              title={modelGroupSwitch.label}
            >
              <ArrowRightLeft size={12} className="shrink-0" />
              <span className="min-w-0 truncate">{modelGroupSwitch.label}</span>
            </Button>
          )}
          {retryAction && (
            <Button
              size="sm"
              compact
              disabled={forkStripEncryptedRunning}
              loading={retrying}
              onClick={() => void handleRetry()}
              title={t(isReconnectStalled ? 'chat.errorBanner.silentStopContinueTitle' : 'chat.errorBanner.retryTitle')}
            >
              {isReconnectStalled ? <Play size={12} /> : <RotateCcw size={12} />}
              {t(isReconnectStalled ? 'chat.errorBanner.silentStopContinueTitle' : 'chat.errorBanner.retry')}
            </Button>
          )}
          {(showHistoryRecovery || showInvalidEncryptedContentRecovery) && onForkStripEncrypted && (
            <Button
              size="sm"
              compact
              variant="secondary"
              data-split-pane-route-action=""
              onClick={() => void onForkStripEncrypted()}
              loading={forkStripEncryptedRunning}
              title={t('chat.errorBanner.forkStripEncryptedTitle')}
            >
              <Split size={14} strokeWidth={2} />
              {t(
                showHistoryRecovery
                  ? 'chat.errorBanner.readableHistoryRecovery'
                  : 'chat.errorBanner.forkStripEncrypted',
              )}
            </Button>
          )}
        </>
      }
    />
  );
}

function GeminiRetryCountdown({ resumeAt }: { resumeAt: number }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [resumeAt]);
  return <>{t('chat.geminiRateLimit.retryIn', { seconds: Math.max(0, Math.ceil((resumeAt - now) / 1000)) })}</>;
}
