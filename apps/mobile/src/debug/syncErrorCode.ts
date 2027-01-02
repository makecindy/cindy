const syncErrors = {
  SYNC_INVOKE_TIMEOUT: ['INVOKE_TIMEOUT'],
  SYNC_PEER_RESET: ['PEER_RESET'],
  SYNC_LINK_NOT_OPEN: ['LINK_NOT_OPEN'],
  SYNC_NOT_CONNECTED: ['NOT_CONNECTED'],
  SYNC_BACKPRESSURE: ['BACKPRESSURE', 'AGENT_NET_SESSION_BACKLOG'],
  SYNC_DEVICE_OFFLINE: ['DEVICE_OFFLINE'],
  SYNC_ACCESS_REVOKED: ['ACCESS_REVOKED'],
  SYNC_REMOTE_DISABLED: ['REMOTE_DISABLED'],
  SYNC_AUTH_EXPIRED: ['TOKEN_EXPIRED', 'INVALID_TOKEN', 'AUTH_EXPIRED', 'UNAUTHORIZED', 'FORBIDDEN', 'HTTP_401', 'HTTP_403'],
  SYNC_ABORTED: ['AbortError', 'ABORT_ERR', 'ABORTED', 'CANCELLED', 'CANCELED', 'ERR_CANCELED', 'ERR_REQUEST_CANCELED', 'aborted', 'cancelled'],
  SYNC_UNRESPONSIVE: ['DEVICE_UNRESPONSIVE'],
  SYNC_CHANNEL_NOT_ALLOWED: ['CHANNEL_NOT_ALLOWED'],
  SYNC_ENCRYPTION_REQUIRED: [],
  SYNC_UNTRUSTED_TRANSPORT: [],
  SYNC_TRANSPORT_DISABLED: [],
  SYNC_PAYLOAD_TOO_LARGE: ['PAYLOAD_TOO_LARGE'],
  SYNC_RATE_LIMITED: ['RATE_LIMITED'],
  SYNC_VERSION_MISMATCH: ['VERSION_MISMATCH'],
  SYNC_NOT_FOUND: ['NOT_FOUND'],
  SYNC_PERMISSION_DENIED: ['PERMISSION_DENIED'],
  SYNC_PRECONDITION_FAILED: ['PRECONDITION_FAILED'],
  SYNC_INVALID_PARAMS: ['INVALID_PARAMS'],
  SYNC_INTERNAL: ['INTERNAL'],
  SYNC_BAD_REQUEST: ['BAD_REQUEST'],
  SYNC_PEER_APP_DISCONNECTED: ['CINDY_UPSTREAM_DISCONNECTED'],
  SYNC_PEER_APP_UPGRADING: ['CINDY_APP_UPGRADING', 'CINDY_DAEMON_UPGRADING'],
  SYNC_PEER_APP_SWITCHING: ['CINDY_UPSTREAM_SUPERSEDED', 'REMOTE_DAEMON_STOPPED', 'DAEMON_OWNER_UNAVAILABLE'],
  SYNC_PEER_APP_TIMEOUT: ['UPSTREAM_INVOKE_TIMEOUT'],
  SYNC_PEER_APP_DB_NOT_READY: ['DbClient not ready', '[IPC_ERROR] DbClient not ready'],
  SYNC_IPC_ERROR: ['IPC_ERROR'],
  SYNC_FAILED: [],
} as const;

export type SyncErrorCode = keyof typeof syncErrors;
const bySourceCode = new Map<string, SyncErrorCode>();
for (const code of Object.keys(syncErrors) as SyncErrorCode[]) {
  for (const source of syncErrors[code]) bySourceCode.set(source, code);
}

const transportRefusals: ReadonlyMap<unknown, SyncErrorCode> = new Map([
  ['Encrypted transport required', 'SYNC_ENCRYPTION_REQUIRED'],
  ['Untrusted transport mode', 'SYNC_UNTRUSTED_TRANSPORT'],
  ['Transport disabled by current host policy', 'SYNC_TRANSPORT_DISABLED'],
]);
const transportRefusalCodes = new Set(transportRefusals.values());

export function isTransportRefusalCode(code: SyncErrorCode): boolean {
  return transportRefusalCodes.has(code);
}

export function isSyncErrorCode(value: unknown): value is SyncErrorCode {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(syncErrors, value);
}

export function classifySyncErrorCode(error: unknown): SyncErrorCode {
  try {
    const record = error && typeof error === 'object' ? error as Record<string, unknown> : undefined;
    const structured = typeof record?.code === 'string' ? bySourceCode.get(record.code) : undefined;
    if (structured === 'SYNC_DEVICE_OFFLINE' || structured === 'SYNC_PEER_RESET' || structured === 'SYNC_LINK_NOT_OPEN') {
      const message = record?.message;
      if (typeof message === 'string') {
        const inner = /^Agent-Net session (?:lost: )?(UNAUTHORIZED|AGENT_NET_SESSION_BACKLOG)$/.exec(message.slice(0, 80));
        if (inner) return bySourceCode.get(inner[1]) ?? structured;
      }
    }
    if (structured === 'SYNC_CHANNEL_NOT_ALLOWED') {
      try {
        return transportRefusals.get(record?.message) ?? structured;
      } catch {
        return structured;
      }
    }
    if (structured && structured !== 'SYNC_IPC_ERROR') return structured;
    if (record?.status === 401 || record?.status === 403 || record?.statusCode === 401 || record?.statusCode === 403) return 'SYNC_AUTH_EXPIRED';
    if (record?.name === 'AbortError') return 'SYNC_ABORTED';
    const message = typeof error === 'string' ? error : record?.message;
    if (typeof message === 'string') {
      const text = message.slice(0, 80);
      const prefix = /^(?:\[IPC_ERROR\]\s*)?\[([A-Z_0-9]+)\]/.exec(text);
      return bySourceCode.get(text) ?? bySourceCode.get(prefix?.[1] ?? '') ?? structured ?? 'SYNC_FAILED';
    }
    return structured ?? 'SYNC_FAILED';
  } catch {
    return 'SYNC_FAILED';
  }
}
