import { mobileDebugLog } from "@/debug/mobileDebugLog";
import type { RemoteSession } from "@/session/types";
import type { AgentActivityState } from "./agentActivity";

export interface AgentActivitySink {
  setState(json: string | null): void;
  markStale(): void;
}

export type AgentActivityRetention = {
  scopeKey: string;
  row: Pick<RemoteSession, "id" | "deviceLinkDeviceId">;
  workerQuestion: boolean;
};
type AgentActivityWrite = { json: string; status: AgentActivityState["status"]; identity: AgentActivityRetention };

function sameSelection(a: AgentActivityRetention, b: AgentActivityRetention): boolean {
  return a.scopeKey === b.scopeKey &&
    a.row.id === b.row.id && a.row.deviceLinkDeviceId === b.row.deviceLinkDeviceId;
}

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
    if (!canSync()) {
      clearTimeout(timer);
      timer = undefined;
      return;
    }
    const elapsedBeforeRead = Date.now() - lastWrite;
    if (!force && !stale && last === null && elapsedBeforeRead < 1_000) {
      timer ??= setTimeout(() => { timer = undefined; sync(); }, 1_000 - elapsedBeforeRead);
      return;
    }
    const next = read(last?.identity);
    if (next === undefined) {
      if (!stale) {
        clearTimeout(timer);
        timer = undefined;
        if (!isExpired) sink.markStale();
        mobileDebugLog("info", "lifecycle", "activity-unverified");
      }
      stale = true;
      void endIfExpired();
      return;
    }
    if (stale) staleEpisode++;
    const elapsed = Date.now() - lastWrite;
    const samePresentation = !!next && !!last && next.json === last.json && sameSelection(next.identity, last.identity);
    if (samePresentation) last = next;
    if (!force && !stale && (next === null ? last === null : samePresentation && elapsed < 60_000)) return;
    const finished = last?.status === "running" && (next?.status === "completed" || next?.status === "error") &&
      sameSelection(last.identity, next.identity);
    if (!force && !finished && (next !== null || last === null) && elapsed < 1_000) {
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
