import { attachmentTransferErrorI18nKey } from '@/device-link/attachmentTransferError';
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
import { appNotRunningI18nKey } from './appNotRunningCopy';
import { knownMobileDeviceName } from './deviceName';
import { isExpoAndroidDnsFailure } from '@/api/expoAndroidDnsFailure';
import { isBlockingConnectionIssue } from '@/components/connectionBannerVisibility';
import { isCodexModelAccessDeniedMessage } from '@cindy/maker-shared/model-access-error';
import { parseAgentErrorCode } from '@cindy/maker-shared/error-redaction';
import type { OutboxCreationFailureKind } from '@/session/durableOutbox';

export type { OutboxCreationFailureKind };

export {
  formatRemoteError,
  isPreconditionFailedRemoteError,
} from '@cindy/maker-shared/device-link-contract';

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

function isSelfHostedRelayRemoval(kind: DeviceLinkConnectionIssueKind): boolean {
  return (kind === 'auth-failed' || kind === 'device-removed') && getActiveSelfHostedRelay() !== null;
}

export function connectionIssueTitle(kind: DeviceLinkConnectionIssueKind): string {
  if (isSelfHostedRelayRemoval(kind)) return i18n.t('relay.issue.removedTitle');
  return i18n.t(CONNECTION_ISSUE_COPY_KEYS[kind].title);
}

export function connectionIssueHint(kind: DeviceLinkConnectionIssueKind): string {
  if (isSelfHostedRelayRemoval(kind)) return i18n.t('relay.issue.removedHint');
  return i18n.t(CONNECTION_ISSUE_COPY_KEYS[kind].hint);
}

export function connectionHealthCopy(input: {
  network: LocalNetworkStatus;
  status: DeviceLinkStatus;
  issue: DeviceLinkConnectionIssue | null;
  deviceDisconnected?: boolean;
  deviceSlow?: boolean;
  deviceUnresponsive?: boolean;
}): { title: string; hint: string } | null {
  if (input.network === 'unavailable') return null;
  if (input.status !== 'online') {
    if (isBlockingConnectionIssue(input.issue)) {
      return { title: connectionIssueTitle(input.issue!.kind), hint: connectionIssueHint(input.issue!.kind) };
    }
    return null;
  }
  if (input.deviceDisconnected) {
    return { title: i18n.t('deviceLink.cachedHistory.title'), hint: i18n.t('deviceLink.cachedHistory.hint') };
  }
  if (input.deviceSlow) return { title: i18n.t('deviceLink.slow.title'), hint: i18n.t('deviceLink.slow.hint') };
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

const CODEX_SHARED_AUTH_LINK_UNAVAILABLE = 'codex_shared_auth_link_unavailable';

export function parseAgentAuthError(error: string | null | undefined): { agent: string; reason: string } | null {
  if (!error) return null;
  const matched = AGENT_NOT_AUTHENTICATED_RE.exec(error.trim());
  if (!matched) return null;
  const agent = matched[1] === 'claude-code' ? 'Claude' : matched[1] === 'pi' ? 'Pi' : 'Codex';
  return { agent, reason: (matched[2] || 'unknown').trim() };
}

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
    [CODEX_SHARED_AUTH_LINK_UNAVAILABLE]: 'sharedLinkUnavailable',
  };
  return i18n.t(`deviceLink.agentAuth.${reasonKey[reason] ?? 'default'}`, {
    agent,
    reason,
  });
}

function localizedRuntimeErrorCopy(error: unknown): string | null {
  const formatted = typeof error === 'string' ? error : formatRemoteErrorShared(error);
  if (formatted.includes('[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED]')) return i18n.t('session.remoteError.REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED');
  if (formatted.includes('[REMOTE_AGENT_MEMBER_BUDGET_PAUSED]')) return i18n.t('session.remoteError.REMOTE_AGENT_MEMBER_BUDGET_PAUSED');
  const attachmentKey = attachmentTransferErrorI18nKey(formatted);
  if (attachmentKey) return i18n.t(attachmentKey);
  if (isCodexModelAccessDeniedMessage(formatted)) return i18n.t('session.tail.modelAccessDenied');
  const agentCode = parseAgentErrorCode(formatted)?.code;
  const appNotRunningKey = appNotRunningI18nKey(error);
  if (appNotRunningKey) return i18n.t(appNotRunningKey);
  if (agentCode && i18n.exists(`session.remoteError.${agentCode}`)) return i18n.t(`session.remoteError.${agentCode}`);
  if (formatted.includes('DEVICE_OFFLINE')) return i18n.t('session.menu.aiRenameOffline');
  if (formatted.includes('NOT_CONNECTED')) return i18n.t('session.screen.networkReconnecting');
  return null;
}

export function humanizeRemoteError(error: unknown, deviceName?: string): string {
  if (remoteInputRefusal(formatRemoteErrorShared(error)) === 'maintenanceRetry') return i18n.t('session.outbox.maintenanceRetry');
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

export function describeOutboxEnqueueRefusal(error: unknown): string | undefined {
  const reason = remoteInputRefusal(formatRemoteErrorShared(error));
  if (reason === 'other') return humanizeRemoteError(error);
  return reason ? i18n.t(`session.outbox.${reason}`) : undefined;
}

const RETRYABLE_UPLOAD_AND_LINK_CODES = new Set([
  'SESSION_REFERENCE_OFFLINE',
  'REQUEST_TIMEOUT',
  'AGENT_NET_REQUEST_TIMEOUT',
  'AGENT_NET_NETWORK_ERROR',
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
    || message.includes('REMOTE_OPTIMISTIC_SESSION_STATE_UNAVAILABLE')
    || message.includes('FILE_PEER_TIMEOUT')
    || message.includes('FILE_PEER_UNAVAILABLE')
    || message.includes('FILE_PEER_CLOSED')
    || message.includes('FILE_PEER_CHANGED')
    || isExpoAndroidDnsFailure(message)
    || isTransientRemoteError(error)
    || isDeviceUnresponsiveRemoteError(error);
}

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
  if (parseAgentErrorCode(formatted)?.code === 'MODEL_SELECTION_UNAVAILABLE') return 'model';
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

export function isSessionRunningRemoteError(error: unknown): boolean {
  return formatRemoteErrorShared(error).includes('SESSION_RUNNING');
}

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

export function describeNewSessionError(error: NewSessionError): string {
  const failure = typeof error === 'string' ? { creationError: error, recovered: false as const } : error;
  const { creationError: raw, deviceName, recovered } = failure;
  const appNotRunningKey = appNotRunningI18nKey(raw);
  const message = describeAgentAuthError(raw) ?? describeCreateEngineFailure(raw, deviceName)
    ?? (appNotRunningKey ? i18n.t(appNotRunningKey) : raw);
  return recovered === false ? message : i18n.t('session.screen.createFailedNotice', { message });
}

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
