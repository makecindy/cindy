import type {
  HeartbeatClientOptions,
  HeartbeatHandle,
  HeartbeatLogger,
} from './types.js';

export function createHeartbeatClient(opts: HeartbeatClientOptions): HeartbeatHandle {
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const log = opts.host.logger;
  const url = trimTrailingSlash(opts.endpoint) + '/heartbeat';

  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;

  const tick = async (): Promise<void> => {
    if (stopped) return;
    const uid = opts.host.getUid();
    if (!uid) {
      log?.debug?.('[heartbeat] skip tick: no uid');
      return;
    }
    const body: Record<string, string> = { uid };
    const platform = opts.host.getPlatform?.();
    if (platform) body.platform = platform;
    const version = opts.host.getVersion?.();
    if (version) body.version = version;

    try {
      opts.onTick?.({ uid, platform: platform ?? undefined, version: version ?? undefined });
    } catch (err) {
      log?.warn?.('[heartbeat] onTick failed', toErrorSummary(err));
    }

    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        log?.warn?.(`[heartbeat] non-2xx: ${res.status}`);
        return;
      }
      log?.debug?.('[heartbeat] ok');
    } catch (err) {
      log?.warn?.('[heartbeat] failed', toErrorSummary(err));
    }
  };

  void tick();
  timer = setInterval(() => {
    void tick();
  }, opts.intervalMs);

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
    get running() {
      return !stopped;
    },
  };
}

function trimTrailingSlash(s: string): string {
  return s.endsWith('/') ? s.slice(0, -1) : s;
}

function toErrorSummary(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  try {
    return String(err);
  } catch {
    return '<unprintable error>';
  }
}

export type { HeartbeatLogger };
