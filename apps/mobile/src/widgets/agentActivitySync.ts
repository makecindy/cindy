import { mobileDebugLog } from "@/debug/mobileDebugLog";
import type { RemoteSession } from "@/session/types";

export interface AgentActivitySink {
  setState(json: string | null): void;
  markStale(): void;
}

export type AgentActivityRetention = {
  scopeKey: string;
  row: Pick<RemoteSession, "id" | "deviceLinkDeviceId">;
  workerQuestion: boolean;
};
type AgentActivityWrite = { json: string; identity: AgentActivityRetention };

function sameSelection(a: AgentActivityRetention, b: AgentActivityRetention): boolean {
  return a.scopeKey === b.scopeKey &&
    a.row.id === b.row.id && a.row.deviceLinkDeviceId === b.row.deviceLinkDeviceId;
}

/** Coalesce store bursts without postponing the latest state indefinitely. Undefined
 * means the connection cannot attest to the snapshot; null means no tasks remain.
 * The next read sees the last sent selection with its latest matching evidence.
 * `isExpired` reports whether the activity on screen is past its stale date. */
export function createAgentActivitySync(
  read: (lastSent: AgentActivityRetention | undefined) => AgentActivityWrite | null | undefined,
  sink: AgentActivitySink,
  canSync: () => boolean = () => true,
  isExpired?: () => Promise<boolean>,
) {
  let last: AgentActivityWrite | null | undefined;
  let lastWrite = -Infinity;
  let stale = false;
  let disposed = false;
  let checking = false;
  let checkPending = false;
  let staleEpisode = 0;
  let lastCheck = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const write = (next: AgentActivityWrite | null) => {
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
    const samePresentation = !!next && !!last && next.json === last.json && sameSelection(next.identity, last.identity);
    // Same selection and display, but its offline evidence can get more precise.
    // Do not renew the native deadline or adopt an unsent replacement.
    if (samePresentation) last = next;
    if (!force && !stale && (next === null ? last === null : samePresentation && elapsed < 60_000)) return;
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
