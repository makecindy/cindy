import os from 'node:os';
import path from 'node:path';
import { utilityProcess } from 'electron';
import {
  buildSanitizedH2WorkerEnv,
  type H2KeepaliveWorkerProcess,
} from '@cindy/anthropic-compat-proxy';

export function forkCopilotH2KeepaliveProcess(): H2KeepaliveWorkerProcess {
  const child = utilityProcess.fork(path.join(__dirname, 'copilotH2KeepaliveProcess.js'), [], {
    serviceName: 'cindy-copilot-h2-keepalive',
    env: buildSanitizedH2WorkerEnv(),
    cwd: os.tmpdir(),
    execArgv: ['--max-old-space-size=128'],
    stdio: 'ignore',
  });
  return {
    get pid() {
      return child.pid;
    },
    postMessage(message: unknown) {
      child.postMessage(message);
    },
    kill() {
      return child.kill();
    },
    on(event: 'message' | 'exit' | 'error', listener: (...args: never[]) => void) {
      if (event === 'message') {
        child.on('message', listener as (message: unknown) => void);
      } else if (event === 'exit') {
        child.on('exit', listener as (code: number) => void);
      } else {
        child.on('error', () => (listener as (err: Error) => void)(new Error('utility_process_error')));
      }
      return child;
    },
  };
}
