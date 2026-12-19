import { afterEach, describe, expect, it, vi } from 'vitest';
import { GHOST_NODE_CHILD_MODE_FLAG } from '../../../shared/ghost.js';

const runNodeRuntimeWorker = vi.hoisted(() => vi.fn());
vi.mock('../nodeRuntimeWorkerProcess.js', () => ({ runNodeRuntimeWorker }));

const originalArgv = process.argv;
const originalParentPort = Object.getOwnPropertyDescriptor(process, 'parentPort');

afterEach(() => {
  process.argv = originalArgv;
  if (originalParentPort) Object.defineProperty(process, 'parentPort', originalParentPort);
  else Reflect.deleteProperty(process, 'parentPort');
  runNodeRuntimeWorker.mockReset();
});

describe('plugin child arguments', () => {
  it.each(['--cindy-pre-run-job', '--cindy-pre-run-group'])('preserves %s as a plugin argument', async argument => {
    const parentPort = { on: vi.fn(), removeListener: vi.fn() };
    Object.defineProperty(process, 'parentPort', { configurable: true, value: parentPort });
    process.argv = ['electron', 'worker', 'plugin.js', GHOST_NODE_CHILD_MODE_FLAG, argument];

    // reset-modules: re-execute the worker entry with each plugin argument
    vi.resetModules();
    await import('../nodeRuntimeWorkerProcess.desktop.js');

    expect(runNodeRuntimeWorker).toHaveBeenCalledWith(parentPort, 'plugin.js', [GHOST_NODE_CHILD_MODE_FLAG, argument]);
  });
});
