import { mobileDebugLog } from "@/debug/mobileDebugLog";

export interface AgentActivitySink {
  setState(json: string | null): void;
  markStale(): void;
}

type AgentActivityWrite<Identity> = { json: string; identity: Identity };

/** Coalesce store bursts without postponing the latest state indefinitely. Undefined
 * means the connection cannot attest to the snapshot; null means no tasks remain.
 * The next read sees only the identity of the last state sent to native.
 * `isExpired` reports whether the activity on screen is past its stale date. */
export function createAgentActivitySync<Identity>(
  read: (lastSent: Identity | undefined) => AgentActivityWrite<Identity> | null | undefined,
  sink: AgentActivitySink,
  canSync: () => boolean = () => true,
  isExpired?: () => Promise<boolean>,
) {
  let last: AgentActivityWrite<Identity> | null | undefined;
  let lastWrite = -Infinity;
  let stale = false;
  let disposed = false;
  let checking = false;
  let checkPending = false;
  let staleEpisode = 0;
  let lastCheck = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const write = (next: AgentActivityWrite<Identity> | null) => {
    sink.setState(next?.json ?? null);
    last = next;
    lastWrite = Date.now();
    stale = false;
  };

  // Content nobody can confirm stays until its own stale date, then goes: an
  // absent activity is better than outdated information left on the Lock Screen.
  const endIfExpired = async () => {
    if (!isExpired || last === null) return;
    if (checking) {
      checkPending = true;
      return;
    }
    const remaining = 1_000 - (Date.now() - lastCheck);
    if (remaining > 0) {
      timer ??= setTimeout(() => { timer = undefined; sync(); }, remaining);
      return;
    }
    const episode = staleEpisode;
    lastCheck = Date.now();
    checking = true;
    try {
      if (!(await isExpired()) || disposed || episode !== staleEpisode || !stale || !canSync()) return;
      write(null);
      mobileDebugLog("info", "lifecycle", "activity-local-sync", { outcome: "expired", recovered: false });
    } catch {
      /* native module unavailable: the system still marks the activity stale */
    } finally {
      checking = false;
      if (checkPending) {
        checkPending = false;
        if (stale) sync();
      }
    }
  };

  const sync = (force = false) => {
    if (disposed) return;
    // Background JS/store state cannot attest to host freshness. Retain the last
    // native deadline instead of ending, renewing or expiring it on suspension.
    // Check here as well as at the event source so queued writes obey this gate.
    if (!canSync()) {
      clearTimeout(timer);
      timer = undefined;
      return;
    }
    const next = read(last?.identity);
    if (next === undefined) {
      if (!stale) {
        clearTimeout(timer);
        timer = undefined;
        // Older native builds cannot report expiry; they keep the early grey-out.
        if (!isExpired) sink.markStale();
        mobileDebugLog("info", "lifecycle", "activity-unverified");
      }
      stale = true;
      void endIfExpired();
      return;
    }
    if (stale) staleEpisode++;
    const elapsed = Date.now() - lastWrite;
    // Refresh the native stale deadline while a healthy foreground connection
    // still confirms the same task. No network request is involved.
    const unchanged = next === null ? last === null : next.json === last?.json;
    if (!force && !stale && unchanged && (next === null || elapsed < 60_000)) return;
    if (!force && (next !== null || last === null) && elapsed < 1_000) {
      timer ??= setTimeout(() => { timer = undefined; sync(); }, 1_000 - elapsed);
      return;
    }
    clearTimeout(timer);
    timer = undefined;
    const recovered = stale;
    write(next);
    mobileDebugLog("debug", "lifecycle", "activity-local-sync", {
      outcome: next === null ? "ended" : "confirmed", recovered,
    });
  };
  return {
    sync,
    dispose() { disposed = true; clearTimeout(timer); },
  };
}
