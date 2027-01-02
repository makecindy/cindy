import type { IPty } from 'node-pty';

export type ImmediateStopOutcome = 'exited' | 'cancelled' | 'running' | 'connecting' | 'failed' | 'unknown';

export interface ImmediateStopTracker {
  outcome(): ImmediateStopOutcome;
  exitCount(): number;
}

export function trackImmediateStop(pty: IPty): ImmediateStopTracker {
  let completedKills = 0;
  let exits = 0;
  const kill = pty.kill.bind(pty);
  pty.kill = (signal) => {
    kill(signal);
    completedKills += 1;
  };
  pty.onExit(() => { exits += 1; });

  return {
    exitCount: () => exits,
    outcome: () => {
      const agent = (pty as { _agent?: object })._agent;
      if (!agent || !('_innerPid' in agent) || !('_pendingPtyInfo' in agent) || !('exitCode' in agent)) return 'unknown';
      if (typeof agent._innerPid === 'number' && agent._innerPid > 0) {
        return agent.exitCode === undefined ? 'running' : 'exited';
      }
      if (agent._innerPid !== 0) return 'unknown';
      if (agent._pendingPtyInfo !== undefined) return 'connecting';
      return agent.exitCode === undefined && completedKills === 1 ? 'cancelled' : 'failed';
    },
  };
}
