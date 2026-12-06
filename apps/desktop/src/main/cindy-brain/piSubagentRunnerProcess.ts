import { createRequire } from 'node:module';
import path from 'node:path';

import { exitWhenEventLoopIdle } from './utilityProcessIdleExit.js';

interface ParentPortLike {
  postMessage(message: unknown): void;
}

const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;
const runnerFile = process.argv[2];
const configFile = process.argv[3];

if (!parentPort) throw new Error('PI Subagent runner process is missing parentPort');
if (
  typeof runnerFile !== 'string'
  || !path.isAbsolute(runnerFile)
  || path.basename(runnerFile) !== 'runner.cjs'
  || typeof configFile !== 'string'
  || !path.isAbsolute(configFile)
  || path.basename(configFile) !== 'config.json'
  || path.dirname(runnerFile) !== path.dirname(configFile)
) {
  throw new Error('PI Subagent runner process arguments are invalid');
}

parentPort.postMessage({ type: 'ready' });
try {
  Object.defineProperty(process, 'parentPort', {
    configurable: true,
    value: undefined,
  });
} catch {
  // The host accepts only the fixed ready frame; leaving an inaccessible port is harmless.
}

process.argv = [process.argv[0], runnerFile, configFile];
// Not in the Host entry: a Node fork exits once its loop drains, a utilityProcess never does.
// The runner exits by itself after its terminal status; this also ends a runner.cjs written by
// an older Cindy (relaunched or resumed from its run directory) that relied on draining.
exitWhenEventLoopIdle();
createRequire(__filename)(runnerFile);
