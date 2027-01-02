import { setTimeout as delay } from 'node:timers/promises';
import { scanOsProcesses, type OsProcessSnapshot } from '../../../desktop/src/main/process-monitor/agent-scan.js';
import { hasRegisteredAgentProcesses, resolveAgentProcessRegistration } from '../../../desktop/src/main/process-monitor/codex-process-registry.js';
import { hasRunningPiSubagentRunners, isRunningPiSubagentRunner } from './pi-subagent-runner.js';

const AGENT_GRACE_MS = 3_000;
const KILL_CONFIRM_MS = 2_000;
const RECHECK_MS = 40;

const defaults = {
  scan: scanOsProcesses as () => Promise<OsProcessSnapshot>,
  hasAgents: () => hasRegisteredAgentProcesses() || hasRunningPiSubagentRunners(),
  isAgent: (pid: number) => resolveAgentProcessRegistration(pid) !== null || isRunningPiSubagentRunner(pid),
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
    const started = performance.now();
    while (await refresh()) {
      const waited = performance.now() - started;
      if (waited > graceMs + KILL_CONFIRM_MS) throw new Error('Agent processes are still running');
      if (waited >= graceMs) for (const pid of owned.keys()) {
        try { kill(pid); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      }
      await delay(RECHECK_MS);
    }
  };
}
