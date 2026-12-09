export interface HeartbeatHost {
  getUid: () => string | null;

  getPlatform?: () => string | null;

  getVersion?: () => string | null;

  logger?: HeartbeatLogger;
}

export interface HeartbeatLogger {
  debug?: (...args: unknown[]) => void;
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
}

export interface HeartbeatTickPayload {
  uid: string;
  platform?: string;
  version?: string;
}

export interface HeartbeatClientOptions {
  endpoint: string;
  intervalMs: number;
  timeoutMs?: number;
  host: HeartbeatHost;
  onTick?: (payload: HeartbeatTickPayload) => void;
  fetchImpl?: typeof fetch;
}

export interface HeartbeatHandle {
  stop: () => void;
  readonly running: boolean;
}
