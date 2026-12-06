import { remoteInputRefusal } from '@cindy/device-link';
import {
  formatRemoteError as formatRemoteErrorShared,
  isDeviceUnresponsiveRemoteError,
  isTransientRemoteError,
  remoteCreateEngineFailureReason,
  TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE,
} from '@cindy/maker-shared/device-link-contract';
import type { DeviceLinkConnectionIssue, DeviceLinkConnectionIssueKind, DeviceLinkStatus } from '@cindy/device-link';
import type { LocalNetworkStatus } from '@/device-link/localNetworkStatus';
import { getActiveSelfHostedRelay } from '@/device-link/selfHostedRelayRouting';
import { i18n } from '@/i18n';
import { knownMobileDeviceName } from './deviceName';
import { isExpoAndroidDnsFailure } from '@/api/expoAndroidDnsFailure';
import { parseAgentErrorCode } from '@cindy/maker-shared/error-redaction';
import type { OutboxCreationFailureKind } from '@/session/durableOutbox';

export type { OutboxCreationFailureKind };

export {
  formatRemoteError,
  isPreconditionFailedRemoteError,
} from '@cindy/maker-shared/device-link-contract';

/**
 * `<agent> not authenticated: <reason>`。
 *
 * 宿主 send failure 会在前面加一层自己的错误码(`LAZY_CREATE_FAILED: `),reason 本体不变
 * —— 不放过这层前缀,已知原因就会被漏成未分类摘要(#10301 的 Windows 共享凭证连不上正是
 * 走这条路到手机端的)。前缀只认「大写错误码 + 冒号 + 空格」这一种形态,不会吞掉正文。
 */
const AGENT_NOT_AUTHENTICATED_RE = /^(?:\[[A-Z_]+\] )?(?:[A-Z][A-Z0-9_]*: )?(claude-code|codex|pi) not authenticated: ?(.*)$/;

const CONNECTION_ISSUE_COPY_KEYS: Record<
  DeviceLinkConnectionIssueKind,
  { title: string; hint: string }
> = {
  'auth-failed': { title: 'deviceLink.authFailedTitle', hint: 'deviceLink.authFailedHint' },
  'device-removed': { title: 'deviceLink.deviceRemovedTitle', hint: 'deviceLink.deviceRemovedHint' },
  replaced: { title: 'deviceLink.replacedTitle', hint: 'deviceLink.replacedHint' },
  'too-many-connections': {
    title: 'deviceLink.tooManyConnectionsTitle',
    hint: 'deviceLink.tooManyConnectionsHint',
  },
  'version-mismatch': {
    title: 'deviceLink.versionMismatchTitle',
    hint: 'deviceLink.versionMismatchHint',
  },
  unstable: { title: 'deviceLink.unstableTitle', hint: 'deviceLink.unstableHint' },
};

/**
 * 自建中转下,鉴权失败与 4410 只说明中转凭证失效(被用户移出或中转已停用),与 Cindy 登录无关:
 * 不能沿用「请重新登录」,改为指向设置里的「切回官方中转」。
 */
function isSelfHostedRelayRemoval(kind: DeviceLinkConnectionIssueKind): boolean {
  return (kind === 'auth-failed' || kind === 'device-removed') && getActiveSelfHostedRelay() !== null;
}

/** Mobile 连接问题标题/提示统一走 i18n,避免同一 banner 混用本地化与中文硬编码。 */
export function connectionIssueTitle(kind: DeviceLinkConnectionIssueKind): string {
  if (isSelfHostedRelayRemoval(kind)) return i18n.t('relay.issue.removedTitle');
  return i18n.t(CONNECTION_ISSUE_COPY_KEYS[kind].title);
}

export function connectionIssueHint(kind: DeviceLinkConnectionIssueKind): string {
  if (isSelfHostedRelayRemoval(kind)) return i18n.t('relay.issue.removedHint');
  return i18n.t(CONNECTION_ISSUE_COPY_KEYS[kind].hint);
}

/** Shared by Home and detail banners. Only native evidence blames the phone;
 * only an online service's device verdict blames the computer. */
export function connectionHealthCopy(input: {
  network: LocalNetworkStatus;
  status: DeviceLinkStatus;
  issue: DeviceLinkConnectionIssue | null;
  deviceDisconnected?: boolean;
  deviceUnresponsive?: boolean;
}): { title: string; hint: string } | null {
  if (input.network === 'unavailable') {
    return { title: i18n.t('deviceLink.localNetwork.title'), hint: i18n.t('deviceLink.localNetwork.hint') };
  }
  if (input.issue && (input.status !== 'online' || input.issue.kind === 'unstable')) {
    return { title: connectionIssueTitle(input.issue.kind), hint: connectionIssueHint(input.issue.kind) };
  }
  if (input.status !== 'online') {
    return { title: i18n.t('deviceLink.serviceConnection.title'), hint: i18n.t('deviceLink.serviceConnection.hint') };
  }
  if (input.deviceDisconnected) {
    return { title: i18n.t('deviceLink.cachedHistory.title'), hint: i18n.t('deviceLink.cachedHistory.hint') };
  }
  if (input.deviceUnresponsive) {
    return { title: i18n.t('deviceLink.deviceUnresponsiveTitle'), hint: i18n.t('deviceLink.deviceUnresponsiveHint') };
  }
  return null;
}

export function relayStatusLabel(status: DeviceLinkStatus): string {
  return i18n.t(`deviceLink.relay.label.${status}`);
}

export function relayStatusHint(status: DeviceLinkStatus, lastSyncedAt: number | null): string {
  if (status === 'online') {
    if (!lastSyncedAt) return i18n.t('deviceLink.relay.hint.online');
    const time = new Intl.DateTimeFormat(i18n.resolvedLanguage || i18n.language, {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(new Date(lastSyncedAt));
    return i18n.t('deviceLink.relay.hint.lastSynced', { time });
  }
  return i18n.t(`deviceLink.relay.hint.${status}`);
}

/**
 * 「共享凭证连不上」的 reason 字面量。
 *
 * 与 apps/desktop/src/shared/codexAuthReason.ts 是同一份约定:desktop 那份在 desktop
 * app 里,手机端引不到,只能各写一份并互相标注。改动时两边一起改。
 */
const CODEX_SHARED_AUTH_LINK_UNAVAILABLE = 'codex_shared_auth_link_unavailable';

/** 解析 `<agent> not authenticated: <reason>`;识别不出来返回 null。 */
export function parseAgentAuthError(error: string | null | undefined): { agent: string; reason: string } | null {
  if (!error) return null;
  const matched = AGENT_NOT_AUTHENTICATED_RE.exec(error.trim());
  if (!matched) return null;
  const agent = matched[1] === 'claude-code' ? 'Claude' : matched[1] === 'pi' ? 'Pi' : 'Codex';
  return { agent, reason: (matched[2] || 'unknown').trim() };
}

/**
 * 这条错误是不是「共享凭证连不上」。
 *
 * 与桌面端 `isCodexSharedAuthLinkUnavailableError` 同一个判定口径:reason 产生后要穿过
 * `AgentNotAuthenticatedError` 与宿主 send failure 两层包装才到手机端,只能按模板识别。
 */
export function isCodexSharedAuthLinkUnavailableError(error: string | null | undefined): boolean {
  return parseAgentAuthError(error)?.reason === CODEX_SHARED_AUTH_LINK_UNAVAILABLE;
}

export function describeAgentAuthError(error: string | null | undefined): string | null {
  const parsed = parseAgentAuthError(error);
  if (!parsed) return null;
  const { agent, reason } = parsed;
  const reasonKey: Record<string, string> = {
    no_key: 'noKey',
    no_oauth: 'noOauth',
    no_credentials: 'noCredentials',
    no_encryption: 'noEncryption',
    proxy_not_ready: 'proxyNotReady',
    // 与 apps/desktop/src/shared/codexAuthReason.ts 同一个字面量:电脑端 Codex 已登录,
    // 但这台电脑上建不出指向那份凭证的链接,于是内部 codex-home 连不上它。
    [CODEX_SHARED_AUTH_LINK_UNAVAILABLE]: 'sharedLinkUnavailable',
  };
  return i18n.t(`deviceLink.agentAuth.${reasonKey[reason] ?? 'default'}`, {
    agent,
    reason,
  });
}

/** 结构化运行错误保留 marker 做状态分类，展示文案复用 Mobile i18n。 */
function localizedRuntimeErrorCopy(error: unknown): string | null {
  const formatted = typeof error === 'string' ? error : formatRemoteErrorShared(error);
  if (formatted.includes('[REMOTE_AGENT_MEMBER_BUDGET_PAUSED]')) return i18n.t('session.remoteError.REMOTE_AGENT_MEMBER_BUDGET_PAUSED');
  const agentCode = parseAgentErrorCode(formatted)?.code;
  if (agentCode && i18n.exists(`session.remoteError.${agentCode}`)) return i18n.t(`session.remoteError.${agentCode}`);
  if (formatted.includes('DEVICE_OFFLINE')) return i18n.t('session.menu.aiRenameOffline');
  if (formatted.includes('NOT_CONNECTED')) return i18n.t('session.screen.networkReconnecting');
  return null;
}

/**
 * Mobile display copy stays in the interface language. Known markers use
 * deviceLink.remoteError; anything else uses the localized unclassified
 * summary. Do not fall through to maker-shared Chinese strings.
 */
export function humanizeRemoteError(error: unknown, deviceName?: string): string {
  if (isDeviceUnresponsiveRemoteError(error)) {
    return i18n.t('deviceLink.deviceUnresponsiveHint');
  }
  const recoveryCopy = localizedRuntimeErrorCopy(error);
  if (recoveryCopy) return recoveryCopy;
  const formatted = typeof error === 'string' ? error : formatRemoteErrorShared(error);
  const localized = localizedStableRemoteError(formatted, deviceName);
  if (localized) return localized;
  return i18n.t('deviceLink.remoteError.unclassified');
}

/**
 * Refusals emitted before input acceptance. Keep transport failures and
 * post-handler authorization failures in receipt reconciliation.
 */
export function describeOutboxEnqueueRefusal(error: unknown): string | undefined {
  const reason = remoteInputRefusal(formatRemoteErrorShared(error));
  if (reason === 'other') return humanizeRemoteError(error);
  return reason ? i18n.t(`session.outbox.${reason}`) : undefined;
}

const RETRYABLE_UPLOAD_AND_LINK_CODES = new Set([
  'SESSION_REFERENCE_OFFLINE',
  'REQUEST_TIMEOUT',
  'NETWORK_UNAVAILABLE',
  'UPLOAD_RETRYABLE_HTTP',
  'PEER_RESET',
  'FILE_PEER_TIMEOUT',
  'FILE_PEER_UNAVAILABLE',
  'FILE_PEER_CLOSED',
  'FILE_PEER_CHANGED',
]);

function isAutoRecoveringSingleError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === 'object') {
    const obj = error as { code?: unknown; retryable?: unknown };
    if (obj.retryable === true) return true;
    if (typeof obj.code === 'string' && RETRYABLE_UPLOAD_AND_LINK_CODES.has(obj.code)) return true;
  }
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return message.includes('SESSION_REFERENCE_OFFLINE')
    // 桌面端 fail-closed：持久消息 / input coordinator 暂时无法完成 clientId
    // 去重核验。原消息必须留在 outbox 等状态恢复，不能让用户换 id 重发。
    || message.includes('REMOTE_OPTIMISTIC_SESSION_STATE_UNAVAILABLE')
    || message.includes('FILE_PEER_TIMEOUT')
    || message.includes('FILE_PEER_UNAVAILABLE')
    || message.includes('FILE_PEER_CLOSED')
    || message.includes('FILE_PEER_CHANGED')
    || isExpoAndroidDnsFailure(message)
    || isTransientRemoteError(error)
    || isDeviceUnresponsiveRemoteError(error);
}

/**
 * 连接恢复中的错误不会转成用户手动处理的失败态。
 *
 * DEVICE_UNRESPONSIVE 在通用 retry helper 里故意归为 permanent（避免熔断 open
 * 时原地重试风暴），但对消息 outbox 来说仍是自动探测可恢复状态，必须留在本地
 * 等熔断关闭，而不是让用户重发。
 */
export function isAutoRecoveringRemoteError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current; depth += 1) {
    if (isAutoRecoveringSingleError(current)) return true;
    if (typeof current !== 'object' || !('cause' in current)) break;
    const next = (current as { cause?: unknown }).cause;
    if (!next || next === current) break;
    current = next;
  }
  return false;
}

/** Structured terminal creation error so [sessionId].tsx can offer in-place recovery actions. */
export class OutboxCreationError extends Error {
  readonly failureKind: OutboxCreationFailureKind;
  readonly cause?: unknown;

  constructor(kind: OutboxCreationFailureKind, message: string, cause?: unknown) {
    super(message);
    this.name = 'OutboxCreationError';
    this.failureKind = kind;
    if (cause !== undefined) this.cause = cause;
  }
}

export function classifyOutboxCreationFailure(error: unknown): OutboxCreationFailureKind {
  if (error instanceof OutboxCreationError) return error.failureKind;
  const formatted = typeof error === 'string' ? error : formatRemoteErrorShared(error);
  if (parseAgentAuthError(formatted)) return 'auth';
  const engineReason = remoteCreateEngineFailureReason(formatted);
  if (engineReason === 'binary_not_ready' || engineReason === 'pi_selection_invalid') return 'model';
  if (/MODEL_HIDDEN|MODEL_NOT_FOUND|MODEL_UNAVAILABLE|INVALID_MODEL|PROVIDER_NOT_FOUND|UNKNOWN_MODEL/i.test(formatted)) {
    return 'model';
  }
  if (/worktree/i.test(formatted)) return 'worktree';
  if (/workingDir|WORKING_DIR|ENOENT|ENOTDIR|not a directory/i.test(formatted)) return 'workspace';
  return 'other';
}

const RAW_WIRE_ERROR_PREFIX_RE = /^\[[A-Z0-9_]+\]\s/;

/** Format an outbox failure string for UI display without leaking raw wire error prefixes. */
export function humanizeOutboxFailureError(error: string | null | undefined, deviceName?: string): string | null {
  if (!error) return null;
  if (isExpoAndroidDnsFailure(error)) return i18n.t('apiErrors.networkUnavailable', { webHint: '' });
  if (isAutoRecoveringRemoteError(error)) return humanizeRemoteError(error, deviceName);
  const refusal = describeOutboxEnqueueRefusal(error);
  if (refusal) return refusal;
  const auth = describeAgentAuthError(error);
  if (auth) return auth;
  const engine = describeCreateEngineFailure(error, deviceName);
  if (engine) return engine;
  const runtime = localizedRuntimeErrorCopy(error);
  if (runtime) return runtime;
  const stable = localizedStableRemoteError(error, deviceName);
  if (stable) return stable;
  if (RAW_WIRE_ERROR_PREFIX_RE.test(error.trim())) {
    return humanizeRemoteError(error, deviceName);
  }
  return error;
}

/**
 * 被控端因任务仍在运行而拒绝操作（如删除消息）。handler 的 `[SESSION_RUNNING]`
 * 前缀随隧道放在 message 里（外层 code 为 IPC_ERROR），code 与 message 两种形态都认。
 */
export function isSessionRunningRemoteError(error: unknown): boolean {
  return formatRemoteErrorShared(error).includes('SESSION_RUNNING');
}

/**
 * 权威同步的一轮内置瞬态重试耗尽后，页面继续自动恢复所用的外层退避。
 * 900ms 尽快吃掉短抖动，随后指数放缓并封顶 30s，避免电脑长期离线时形成请求风暴。
 */
export function connectionRecoverySyncRetryDelayMs(attempt: number): number {
  return Math.min(900 * 2 ** Math.max(0, Math.floor(attempt)), 30_000);
}

export function describeRemoteError(error: string | null): string | null {
  if (!error) return null;
  if (error.includes('DEVICE_UNRESPONSIVE')) {
    return i18n.t('deviceLink.deviceUnresponsiveHint');
  }
  const recoveryCopy = localizedRuntimeErrorCopy(error);
  if (recoveryCopy) return recoveryCopy;
  const agentAuth = describeAgentAuthError(error);
  if (agentAuth) return agentAuth;
  const localized = localizedStableRemoteError(error);
  if (localized) return localized;
  return i18n.t('deviceLink.remoteError.unclassified');
}

function localizedStableRemoteError(error: string, deviceName?: string): string | null {
  const engineFailure = describeCreateEngineFailure(error, deviceName);
  if (engineFailure) return engineFailure;
  const simpleMarkers: Array<[string, string]> = [
    ['MODEL_VISIBILITY_NOT_READY', 'transient'],
    ['REMOTE_DISABLED', 'remoteDisabled'],
    ['CHANNEL_NOT_ALLOWED', 'channelNotAllowed'],
    ['ACCESS_REVOKED', 'accessRevoked'],
    ['DEVICE_UNRESPONSIVE', 'deviceUnresponsive'],
    ['VERSION_MISMATCH', 'versionMismatch'],
    ['PAYLOAD_TOO_LARGE', 'payloadTooLarge'],
    ['MEDIA_FETCH_FAILED', 'mediaFetchFailed'],
    ['VOICE_TRANSCRIBE_FAILED', 'voiceTranscribeFailed'],
    ['LINK_NOT_OPEN', 'linkNotOpen'],
  ];
  for (const [marker, key] of simpleMarkers) {
    if (error.includes(marker)) return i18n.t(`deviceLink.remoteError.${key}`);
  }
  if (error.includes('PRECONDITION_FAILED')) {
    if (error.includes('ACCOUNT_CHANGED')) return i18n.t('deviceLink.remoteError.accountChanged');
    if (error.includes('OFFER_EXPIRED')) return i18n.t('deviceLink.remoteError.offerExpired');
    if (error.includes(TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE)) return i18n.t('deviceLink.remoteError.taskBusyArchiveBlocked');
    return i18n.t('deviceLink.remoteError.preconditionFailed');
  }
  if (isExpoAndroidDnsFailure(error) || isTransientRemoteError(error)) {
    return i18n.t('deviceLink.remoteError.transient');
  }
  if (/(^|\[|\s)NOT_FOUND(\]|\s|:|$)/.test(error)) return i18n.t('deviceLink.remoteError.notFound');
  if (error.includes('BAD_REQUEST') || error.includes('INTERNAL')) {
    return i18n.t('deviceLink.remoteError.callFailed', { error });
  }
  return null;
}

function describeCreateEngineFailure(error: string, deviceName?: string): string | null {
  switch (remoteCreateEngineFailureReason(error)) {
    case 'binary_not_ready':
      return deviceName ? i18n.t('deviceLink.agentAuth.engineMissingOnDevice', { deviceName })
        : i18n.t('deviceLink.agentAuth.engineMissing');
    case 'pi_selection_invalid':
      return deviceName ? i18n.t('deviceLink.agentAuth.piSelectionInvalidOnDevice', { deviceName })
        : i18n.t('deviceLink.agentAuth.piSelectionInvalid');
    default:
      return null;
  }
}

type NewSessionCreationError = { creationError: string; deviceName?: string; recovered?: false };
export type NewSessionError = string | NewSessionCreationError;

export function newSessionErrorFromRoute(params: {
  creationError?: string | string[];
  deviceId?: string;
  deviceName?: string;
}): NewSessionCreationError | null {
  const creationError = Array.isArray(params.creationError) ? params.creationError[0] : params.creationError;
  return creationError ? {
    creationError,
    deviceName: knownMobileDeviceName(
      String(params.deviceId ?? ''),
      typeof params.deviceName === 'string' ? params.deviceName : undefined,
    ),
  } : null;
}

export function newSessionErrorFromOutbox(record: {
  error?: string;
  deviceId: string;
  creation: { deviceName: string };
}): NewSessionCreationError | null {
  return record.error ? {
    creationError: record.error,
    deviceName: knownMobileDeviceName(record.deviceId, record.creation.deviceName),
  } : null;
}

export function newSessionErrorFromSubmit(error: unknown, deviceId: string, deviceName: string): NewSessionCreationError {
  return {
    creationError: formatRemoteErrorShared(error),
    deviceName: knownMobileDeviceName(deviceId, deviceName),
    recovered: false,
  };
}

/** Render both immediate and recovered task creation failures in the current language. */
export function describeNewSessionError(error: NewSessionError): string {
  const failure = typeof error === 'string' ? { creationError: error, recovered: false as const } : error;
  const { creationError: raw, deviceName, recovered } = failure;
  const message = describeAgentAuthError(raw) ?? describeCreateEngineFailure(raw, deviceName) ?? raw;
  return recovered === false ? message : i18n.t('session.screen.createFailedNotice', { message });
}

/**
 * 只有确定性远端错误才锁 composer；断线、弱网、超时与熔断由本地 outbox 接住，
 * 恢复后自动派发。返回 null 表示 composer 可以继续收消息。
 */
const COMPOSER_BLOCKING_MARKERS = [
  'ACCESS_REVOKED',
  'REMOTE_DISABLED',
  'CHANNEL_NOT_ALLOWED',
  'VERSION_MISMATCH',
] as const;

export function describeRemoteComposerBlockingError(error: string | null): string | null {
  if (!error || isAutoRecoveringRemoteError(error)) return null;
  const agentAuth = describeAgentAuthError(error);
  if (agentAuth) return agentAuth;
  if (!COMPOSER_BLOCKING_MARKERS.some((marker) => error.includes(marker))) return null;
  return localizedStableRemoteError(error);
}
