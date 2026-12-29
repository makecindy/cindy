/**
 * 前置检查的 Node.js 依赖回归：开启跟随时用调度进程自己的环境预检 node，
 * 运行时把 cmd.exe 的本地化乱码归一化成可读的缺依赖提示，并让既有的
 * command-not-found 降频生效（不再每 5 分钟重复失败）。
 *
 * @vitest-environment node
 */

import { EventEmitter } from 'node:events';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

const spawnCalls = vi.hoisted(() => ({ commands: [] as string[] }));
const spawnOverride = vi.hoisted(() => ({
  fn: null as null | ((...args: Parameters<typeof import('node:child_process').spawn>) => ReturnType<typeof import('node:child_process').spawn>),
}));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: ((...args: Parameters<typeof actual.spawn>) => {
      spawnCalls.commands.push(String(args[0]));
      if (spawnOverride.fn) return spawnOverride.fn(...args);
      return actual.spawn(...args);
    }) as typeof actual.spawn,
  };
});

import {
  assertPreRunHookNodeAvailable,
  executePreRunHook,
  formatPreRunHookFailure,
  hookCommandNeedsNode,
  HOOK_NODE_MISSING_MESSAGE,
  stabilizeScheduleHookCommand,
  type PreRunHookStdinPayload,
} from '../pre-run-hook';
import { createScheduleOperations } from '../../maker-ipc/scheduleOperationsCore';
import { MAKER_INVOKE } from '../../maker-ipc/channels';
import {
  classifyPersistentPrecheckHookFailure,
  computePersistentPrecheckBackoffMs,
} from '@cindy/maker-scheduler';

const payload: PreRunHookStdinPayload = {
  event: 'schedule-pre-run',
  scheduleId: 's1',
  scheduleName: 'PR follow-up',
  runId: 'r1',
  firedAt: 1_700_000_000_000,
};

const PR_GATE_COMMAND = 'node "/skills/pr-follow/scripts/pr-node.cjs" pr-heartbeat-gate.mjs https://github.com/octo-org/octo-repo/pull/42';
const WINDOWS_PR_GATE_COMMAND = 'node "C:\\skills\\pr-follow\\scripts\\pr-node.cjs" pr-heartbeat-gate.mjs https://github.com/octo-org/octo-repo/pull/42';
const CMD_MISSING_NODE_GBK = Buffer.from(
  '276e6f64652720b2bbcac7c4dab2bfbbf2cde2b2bfc3fcc1eea3acd2b2b2bbcac7bfc9d4cbd0d0b5c4b3ccd0f2bbf2c5fab4a6c0edcec4bcfea1a3',
  'hex',
);

function fakeChild(options: { stdout?: string; stderr?: Buffer; code: number }) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    pid: 4242,
  });
  queueMicrotask(() => {
    if (options.stdout) child.stdout.emit('data', Buffer.from(options.stdout));
    if (options.stderr) child.stderr.emit('data', options.stderr);
    child.emit('close', options.code);
  });
  return child as unknown as ReturnType<typeof import('node:child_process').spawn>;
}

function stubNodeProbe(version: string | undefined) {
  spawnOverride.fn = (command: string) => {
    if (command === 'node --version') {
      return fakeChild({ stdout: version ? `${version}\n` : undefined, code: version ? 0 : 127 });
    }
    return fakeChild({ stderr: CMD_MISSING_NODE_GBK, code: 1 });
  };
}

describe('pre-run hook node dependency', () => {
  it('detects that a node-based check needs node on windows too', () => {
    expect(hookCommandNeedsNode(PR_GATE_COMMAND)).toBe(true);
    expect(hookCommandNeedsNode(WINDOWS_PR_GATE_COMMAND)).toBe(true);
    expect(hookCommandNeedsNode('node.exe "C:\\skills\\check.cjs"')).toBe(true);
    expect(hookCommandNeedsNode('bash "check.sh"')).toBe(false);
    expect(hookCommandNeedsNode('xdt-node "check.cjs"')).toBe(false);
    expect(hookCommandNeedsNode('cindy-node-script "check.cjs"')).toBe(false);
  });

  it('accepts a node check when the scheduler environment resolves node', async () => {
    await expect(assertPreRunHookNodeAvailable(PR_GATE_COMMAND, {
      PATH: path.dirname(process.execPath),
      HOME: process.env.HOME,
    })).resolves.toBeUndefined();
  });

  it('never probes for a check that does not run node', async () => {
    spawnCalls.commands.length = 0;
    await expect(assertPreRunHookNodeAvailable('bash "check.sh"')).resolves.toBeUndefined();
    expect(spawnCalls.commands).toEqual([]);
  });

  it('rejects enabling a node check when the scheduler environment has no node', async () => {
    stubNodeProbe(undefined);
    try {
      await expect(assertPreRunHookNodeAvailable(PR_GATE_COMMAND)).rejects.toMatchObject({
        code: 'HOOK_NODE_REQUIRED',
        message: expect.stringContaining('Node.js 18 or newer'),
      });
      await expect(assertPreRunHookNodeAvailable(PR_GATE_COMMAND)).rejects.toMatchObject({
        message: expect.stringContaining('PATH'),
      });
      await expect(assertPreRunHookNodeAvailable(PR_GATE_COMMAND)).rejects.toMatchObject({
        message: expect.stringContaining('restart Cindy'),
      });
    } finally {
      spawnOverride.fn = null;
    }
  });

  it('rejects a node check that resolves a node older than the supported minimum', async () => {
    stubNodeProbe('v16.20.2');
    try {
      await expect(assertPreRunHookNodeAvailable(PR_GATE_COMMAND)).rejects.toMatchObject({
        code: 'HOOK_NODE_REQUIRED',
        message: expect.stringContaining('too old'),
      });
    } finally {
      spawnOverride.fn = null;
    }
  });

  it('reports a readable dependency error instead of the localized shell text', async () => {
    stubNodeProbe(undefined);
    try {
      const result = await executePreRunHook({ command: PR_GATE_COMMAND, stdinPayload: payload });
      expect(result.status).toBe('failed');
      expect(result.decision).toBe('block');
      expect(result.exitCode).toBe(127);
      expect(result.stderr).toBe(HOOK_NODE_MISSING_MESSAGE);
      expect(result.stderr).not.toContain('\uFFFD');
      expect(formatPreRunHookFailure(result)).toBe(
        `pre-run hook failed with exit code 127: ${HOOK_NODE_MISSING_MESSAGE}`,
      );
    } finally {
      spawnOverride.fn = null;
    }
  });

  it('keeps the original failure text when node is available', async () => {
    stubNodeProbe('v22.15.0');
    try {
      const result = await executePreRunHook({ command: PR_GATE_COMMAND, stdinPayload: payload });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("'node'");
      expect(formatPreRunHookFailure(result)).not.toContain('Node.js 18 or newer');
    } finally {
      spawnOverride.fn = null;
    }
  });

  it('backs off the repeated failures instead of retrying every round', async () => {
    stubNodeProbe(undefined);
    try {
      const result = await executePreRunHook({ command: PR_GATE_COMMAND, stdinPayload: payload });
      expect(classifyPersistentPrecheckHookFailure(result)).toBe('command-not-found');
      expect(computePersistentPrecheckBackoffMs(3)).toBe(15 * 60_000);
      expect(computePersistentPrecheckBackoffMs(4)).toBe(30 * 60_000);
    } finally {
      spawnOverride.fn = null;
    }
  });

  it('never creates the schedule when the preflight finds no node', async () => {
    stubNodeProbe(undefined);
    const create = vi.fn(async () => ({ id: 's1' }));
    const operations = createScheduleOperations({
      withScheduler: async <T>(fn: (services: never) => Promise<T>) =>
        fn({ scheduler: { create } } as never),
      isRemoteInvoke: () => false,
      broadcast: vi.fn(),
      warn: vi.fn(),
      hookPathDeps: {
        resolveSessionWorkDir: async () => undefined,
        stabilizeCommand: (input: { command: string; workingDir?: string }) =>
          stabilizeScheduleHookCommand(input),
      },
    });
    try {
      await expect(operations[MAKER_INVOKE.SCHEDULE_CREATE]({
        preRunHook: { command: PR_GATE_COMMAND },
      })).rejects.toThrow(/Node\.js 18 or newer/);
      expect(create).not.toHaveBeenCalled();
    } finally {
      spawnOverride.fn = null;
    }
  });
});
