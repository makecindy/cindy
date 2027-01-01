import { setTimeout as delay } from 'node:timers/promises';
import { scanOsProcesses, type OsProcessSnapshot } from '../../../desktop/src/main/process-monitor/agent-scan.js';
import { listProcesses } from './process-listing.js';
import { hasRegisteredAgentProcesses, resolveAgentProcessRegistration } from '../../../desktop/src/main/process-monitor/codex-process-registry.js';

const AGENT_GRACE_MS = 3_000;
const KILL_CONFIRM_MS = 2_000;
const RECHECK_MS = 40;
const STEPS_AFTER_MS = 13_000;

const defaults = {
  scan: (): Promise<OsProcessSnapshot> => listProcesses(scanOsProcesses, 5_000, STEPS_AFTER_MS),
  hasAgents: hasRegisteredAgentProcesses,
  isAgent: (pid: number) => resolveAgentProcessRegistration(pid) !== null,
  kill: (pid: number) => { process.kill(pid, 'SIGKILL'); },
};

export async function trackAgentProcesses({ scan, hasAgents, isAgent, kill } = defaults) {
  const owned = new Map<number, string>();
  const refresh = async () => {
    if (!owned.size && !hasAgents()) return 0;
    const running = new Map((await scan()).rows.flatMap(row =>
      row.startIdentity && !row.state?.startsWith('Z') ? [[row.pid, { parent: row.ppid, start: row.startIdentity }] as const] : []));
    for (const [pid, start] of owned) if (running.get(pid)?.start !== start) owned.delete(pid);
    for (let known = -1; known !== owned.size;) {
      known = owned.size;
      for (const [pid, { parent, start }] of running)
        if (!owned.has(pid) && (owned.has(parent) || (parent === process.pid && isAgent(pid)))) owned.set(pid, start);
    }
    return owned.size;
  };
  await refresh();
  return async function end(graceMs = AGENT_GRACE_MS): Promise<void> {
    const killFrom = performance.now() + graceMs;
    const killed = new Set<number>();
    let giveUpAt = Infinity;
    while (await refresh()) {
      const now = performance.now();
      if (now > giveUpAt) throw new Error('Agent processes are still running');
      if (now >= killFrom) for (const pid of owned.keys()) {
        if (killed.has(pid)) continue;
        try { kill(pid); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
        killed.add(pid);
        giveUpAt = Math.min(giveUpAt, now + KILL_CONFIRM_MS);
      }
      await delay(RECHECK_MS);
    }
  };
}
