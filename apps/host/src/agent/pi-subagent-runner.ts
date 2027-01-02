import { fork } from 'node:child_process';
import { EventEmitter } from 'node:events';

import type {
  PiSubagentRunnerLaunchRequest,
  PiSubagentRunnerProcess,
} from '@cindy/maker-core';

import {
  killPiSubagentRunnerPid,
  resolvePiSubagentRunnerLaunchPaths,
} from '../../../desktop/src/main/cindy-brain/piSubagentRunnerLaunchCore.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';

const runningRunners = new Set<number>();

export function isRunningPiSubagentRunner(pid: number): boolean {
  return runningRunners.has(pid);
}

export function hasRunningPiSubagentRunners(): boolean {
  return runningRunners.size > 0;
}

export function spawnHostPiSubagentRunner(
  request: PiSubagentRunnerLaunchRequest,
  forkImpl: typeof fork = fork,
): PiSubagentRunnerProcess {
  const { requestedRunnerFile, requestedConfigFile } = resolvePiSubagentRunnerLaunchPaths(request);

  const layout = hostRuntimeLayout();
  const child = forkImpl(layout.piSubagentRunner, [requestedRunnerFile, requestedConfigFile], {
    cwd: request.cwd,
    env: request.env,
    execArgv: layout.packaged ? [] : ['--import', import.meta.resolve('tsx')],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const { pid: runnerPid } = child;
  if (runnerPid) runningRunners.add(runnerPid);
  const events = new EventEmitter();
  let ready = false;
  let killed = false;

  child.on('message', (message) => {
    if (
      !ready
      && message
      && typeof message === 'object'
      && !Array.isArray(message)
      && (message as Record<string, unknown>).type === 'ready'
    ) {
      ready = true;
      events.emit('spawn');
    }
  });
  child.on('exit', (code, signal) => {
    killed = true;
    if (runnerPid) runningRunners.delete(runnerPid);
    events.emit('exit', code, signal);
    events.emit('close', code, signal);
  });
  child.on('error', (error) => {
    events.emit('error', new Error(`PI Subagent runner process failed: ${error.message}`));
  });

  const adapter: PiSubagentRunnerProcess = {
    get pid() {
      return child.pid;
    },
    get killed() {
      return killed;
    },
    once(event, listener) {
      events.once(event, listener);
      return adapter;
    },
    kill(signal): boolean {
      killed = true;
      const pid = child.pid;
      if (killPiSubagentRunnerPid(pid, signal)) return true;
      return child.kill();
    },
  };
  return adapter;
}
