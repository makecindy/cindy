import { isIpcError, isIpcErrorCode, type IpcError, type IpcErrorCode } from './ipc-errors';
import { remoteAppNotRunningI18nKey } from './remoteAppNotRunning';
import { hostRemoteTargetI18nKey, parseRemoteTargetUnavailable } from './hostRemoteTargets';

const IPC_ERROR_MESSAGE_RE = /(?:^|: Error: )\[([A-Z0-9_]+)\]\s*([\s\S]*)$/;

const HOST_FAILURE_CODES: Readonly<Record<string, { code: IpcErrorCode; message: string }>> = {
  owner_scope_changed: { code: 'OWNER_CHANGED', message: 'The active account changed; try again' },
  host_instance_changed: { code: 'PRECONDITION_FAILED', message: 'The Host instance changed; try again' },
  host_instance_required: { code: 'PRECONDITION_FAILED', message: 'The Host instance is required' },
  host_stopping: { code: 'PRECONDITION_FAILED', message: 'The Host is stopping; try again' },
  owner_runtime_unavailable: { code: 'PRECONDITION_FAILED', message: 'The Host account is not ready' },
  audience_denied: { code: 'PERMISSION_DENIED', message: 'The Host refused this window' },
  unauthorized: { code: 'PERMISSION_DENIED', message: 'The Host refused this window' },
  channel_unknown: { code: 'UNSUPPORTED_CAPABILITY', message: 'Capability is not supported by this Host' },
  channel_unsupported: { code: 'UNSUPPORTED_CAPABILITY', message: 'Capability is not supported by this Host' },
  contract_mismatch: { code: 'UNSUPPORTED_CAPABILITY', message: 'Capability is not supported by this Host' },
  not_found: { code: 'UNSUPPORTED_CAPABILITY', message: 'Capability is not supported by this Host' },
};

export function hostFailureIpcError(body: unknown): IpcError | null {
  if (!body || typeof body !== 'object') return null;
  const raw = (body as { error?: unknown }).error;
  const code = typeof raw === 'string' ? raw : (raw && typeof raw === 'object'
    ? (raw as { code?: unknown }).code : undefined);
  if (typeof code !== 'string') return null;
  const mapped = HOST_FAILURE_CODES[code];
  if (mapped) return { code: mapped.code, message: mapped.message };
  if (!isIpcErrorCode(code)) return null;
  const message = raw && typeof raw === 'object' && typeof (raw as { message?: unknown }).message === 'string'
    ? (raw as { message: string }).message
    : (typeof (body as { message?: unknown }).message === 'string'
      ? (body as { message: string }).message
      : "The Host request failed");
  return { code, message };
}

export function extractIpcError(err: unknown): IpcError | null {
  if (isIpcError(err)) {
    return { code: err.code, message: err.message };
  }
  if (!(err instanceof Error)) return null;
  const match = IPC_ERROR_MESSAGE_RE.exec(err.message);
  if (!match) return null;
  const code = match[1];
  if (!isIpcErrorCode(code)) return null;
  return { code, message: match[2] };
}

export function extractRemoteOptionalReadMiss(
  err: unknown,
  channel: string,
  options?: { allowMissingHandler?: boolean },
): string | null {
  const ipc = extractIpcError(err);
  let code: string | undefined = ipc?.code;
  let rawMessage: string | undefined = ipc?.message;
  if (!code && err instanceof Error) {
    const match = IPC_ERROR_MESSAGE_RE.exec(err.message);
    if (match) {
      code = match[1];
      rawMessage = match[2];
    }
  }
  if (!code || rawMessage === undefined) return null;
  const stripped = IPC_ERROR_MESSAGE_RE.exec(rawMessage);
  const message = (stripped && stripped[1] === code ? stripped[2] : rawMessage).trim();
  if (
    options?.allowMissingHandler !== false &&
    code === 'NOT_FOUND' &&
    message === `no local IPC handler for channel '${channel}'`
  ) {
    return `[NOT_FOUND] ${message}`;
  }
  if (
    (code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' || code === 'CHANNEL_NOT_ALLOWED') &&
    message === `channel '${channel}' not allowed remotely`
  ) {
    return `[${code}] ${message}`;
  }
  return null;
}

export function extractRemoteResourceCollectionMiss(
  err: unknown,
  channel: string,
  collectionId: string,
): string | null {
  const channelMiss = extractRemoteOptionalReadMiss(err, channel, { allowMissingHandler: true });
  if (channelMiss) return channelMiss;
  if (!collectionId) return null;
  const ipc = extractIpcError(err);
  let code: string | undefined = ipc?.code;
  let rawMessage: string | undefined = ipc?.message;
  if (!code && err instanceof Error) {
    const match = IPC_ERROR_MESSAGE_RE.exec(err.message);
    if (match) {
      code = match[1];
      rawMessage = match[2];
    }
  } else if (
    !code &&
    err &&
    typeof err === 'object' &&
    'message' in err &&
    typeof (err as { message?: unknown }).message === 'string'
  ) {
    const rawCode = 'code' in err ? (err as { code?: unknown }).code : undefined;
    if (rawCode === 'NOT_FOUND' || rawCode === 'IPC_ERROR') {
      code = rawCode;
      rawMessage = (err as { message: string }).message;
    }
  }
  if (!code || rawMessage === undefined) return null;
  if (code === 'IPC_ERROR') {
    const inner = IPC_ERROR_MESSAGE_RE.exec(rawMessage.trim());
    if (!inner) return null;
    code = inner[1];
    rawMessage = inner[2];
  }
  if (code !== 'NOT_FOUND') return null;
  const stripped = IPC_ERROR_MESSAGE_RE.exec(rawMessage);
  const message = (stripped && stripped[1] === 'NOT_FOUND' ? stripped[2] : rawMessage).trim();
  if (message === `remote resource collection '${collectionId}' does not exist`) {
    return `[NOT_FOUND] ${message}`;
  }
  return null;
}

const HOST_PROFILE_IN_USE_RE = /^(?:\[PRECONDITION_FAILED\]\s*)?HOST_PROFILE_IN_USE_BY_DESKTOP(_AT_START)?(?::|$)/;

export function hostProfileHoldI18nKey(err: unknown, use: 'send' | 'other' = 'other'): string | null {
  const ipcError = extractIpcError(typeof err === 'string' ? new Error(err) : err);
  if (ipcError?.code !== 'PRECONDITION_FAILED') return null;
  const match = HOST_PROFILE_IN_USE_RE.exec(ipcError.message);
  if (!match) return null;
  if (match[1]) return 'logic.errors.hostProfileInUseByDesktopAtStart';
  return use === 'send' ? 'logic.errors.hostProfileInUseByDesktop' : 'logic.errors.hostProfileInUseByDesktopRetry';
}

export const hostProfileInUseI18nKey = hostProfileHoldI18nKey;

export function mapIpcErrorToI18nKey(
  err: unknown,
  options?: { namespace?: string; fallback?: string },
): string {
  const held = hostProfileHoldI18nKey(err);
  if (held) return held;
  const appNotRunning = remoteAppNotRunningI18nKey(err);
  if (appNotRunning) return appNotRunning;
  const ipcError = extractIpcError(err);
  if (!ipcError) return options?.fallback ?? 'ipcError.unknown';
  const remoteTarget = ipcError.code === 'UNSUPPORTED_CAPABILITY' ? parseRemoteTargetUnavailable(ipcError.message) : null;
  if (remoteTarget) return hostRemoteTargetI18nKey(remoteTarget);
  return `${options?.namespace ?? 'ipcError'}.${ipcError.code}`;
}
