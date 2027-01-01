import type { FSWatcher } from 'node:fs';

export interface WatchRecovery {
  checkMs: number;
  reopenMs: number;
  giveUpMs: number;
}

const RECOVERY: WatchRecovery = { checkMs: 250, reopenMs: 1_000, giveUpMs: 20_000 };

interface LastingWatchPorts {
  open(track: (watcher: FSWatcher) => void): void;
  intact(): boolean;
  giveUp(error: unknown): void;
}

export function keepWatching(ports: LastingWatchPorts, { checkMs, reopenMs, giveUpMs }: WatchRecovery = RECOVERY) {
  let watchers: FSWatcher[] = [];
  let outage: { since: number; attemptedAt: number; error: unknown; timer: NodeJS.Timeout } | undefined;
  let closed = false;

  const shut = () => {
    const open = watchers;
    watchers = [];
    for (const watcher of open) watcher.close();
  };
  const settle = () => {
    clearInterval(outage?.timer);
    outage = undefined;
  };
  const close = () => {
    closed = true;
    settle();
    shut();
  };
  const track = (watcher: FSWatcher) => {
    watchers.push(watcher);
    watcher.on('error', error => {
      if (closed || !watchers.includes(watcher)) return;
      shut();
      if (outage) { outage.error = error; return; }
      const now = performance.now();
      outage = { since: now, attemptedAt: now, error, timer: setInterval(recover, checkMs).unref() };
      if (!ports.intact()) settle();
    });
  };
  const recover = () => {
    if (!outage) return;
    if (!ports.intact()) return settle();
    const now = performance.now();
    if (now - outage.attemptedAt < reopenMs) return;
    if (watchers.length) return settle();
    if (now - outage.since >= giveUpMs) {
      const { error } = outage;
      settle();
      return ports.giveUp(error);
    }
    outage.attemptedAt = now;
    try { ports.open(track); }
    catch (error) { shut(); outage.error = error; }
    if (!ports.intact()) settle();
  };

  try { ports.open(track); } catch (error) { close(); throw error; }
  return { close, recovering: () => outage !== undefined };
}
