import { createRemoteReadRecovery } from "@/device-link/remoteReadRecovery";
import { isAutoRecoveringRemoteError } from "@/device-link/remoteStatus";

export const PLUGIN_DETAIL_SETTLE_MS = 200;

export interface PluginDetailRead {
  readonly change: number;
}

export function createPluginDetailRefresh(deps: {
  ready(): boolean;
  read(read: PluginDetailRead): void;
}) {
  let target: string | undefined;
  let change = 0;
  let covered = 0;
  let paused = 0;
  let retryable = false;
  let reading: PluginDetailRead | undefined;
  let settle: ReturnType<typeof setTimeout> | undefined;
  const cancelSettle = () => { if (settle) clearTimeout(settle); settle = undefined; };
  const due = () => !reading && change > Math.max(covered, paused) && deps.ready();
  const wake = () => {
    if (settle || !due()) return;
    settle = setTimeout(() => {
      settle = undefined;
      if (!due()) return;
      reading = { change };
      deps.read(reading);
    }, PLUGIN_DETAIL_SETTLE_MS);
  };
  const createRecovery = () => createRemoteReadRecovery(() => {
    if (!retryable) return;
    paused = 0;
    wake();
  }, deps.ready);
  let recovery = createRecovery();
  const retarget = (next: string | undefined) => {
    if (next === target) return;
    target = next;
    change = covered = paused = 0;
    reading = undefined;
    cancelSettle();
    recovery.dispose();
    recovery = createRecovery();
  };
  const end = (read: PluginDetailRead) => {
    if (reading !== read) return false;
    reading = undefined;
    return true;
  };
  return {
    retarget,
    wake,
    changed() { change += 1; wake(); },
    begin(next: string): PluginDetailRead {
      retarget(next);
      cancelSettle();
      recovery.succeeded();
      return (reading = { change });
    },
    commit(read: PluginDetailRead): boolean {
      if (!end(read)) return false;
      covered = read.change;
      recovery.succeeded();
      wake();
      return true;
    },
    failed(read: PluginDetailRead, error?: unknown) {
      if (!end(read)) return;
      paused = read.change;
      retryable = isAutoRecoveringRemoteError(error);
      if (retryable) recovery.failed(error);
      wake();
    },
    discard(read: PluginDetailRead) { if (end(read)) wake(); },
    dispose() { retarget(undefined); },
  };
}
