import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import fs from 'node:fs/promises';
import { renameSync, mkdirSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { withDeviceOperation } from '../../../desktop/src/main/commands/remoteTaskCommandsCore.js';
import { captureExecutionPath } from '../../../desktop/src/main/commands/shellCommandExecutor.js';
import { createDeviceCommandExecutor } from './device-command-executor.js';

test('paired command requires its original directory, device and lease at spawn', async () => {
  const root = realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), 'command-executor-')));
  const spawns = channel('child_process');
  let count = 0;
  const countSpawn = () => { count++; };
  spawns.subscribe(countSpawn);
  try {
    for (const change of ['none', 'directory', 'directory-at-spawn', 'controller', 'lease', 'no-peer', 'other-channel', 'no-connection', 'reconnected'] as const) {
      count = 0;
      const cwd = path.join(root, change);
      await fs.mkdir(cwd);
      let checks = 0;
      let admitted = true;
      const originalLink = {};
      let activeLink = originalLink;
      const execute = createDeviceCommandExecutor({
        profileDir: root, admission: () => ({ profile: root, assertCurrent() {
          if (!admitted) throw new Error('lease retired');
        } }),
        captureController: peer => peer === 'paired' ? () => {
          checks++;
          if (checks === 2 && change === 'directory') {
            renameSync(cwd, cwd + '-old');
            mkdirSync(cwd);
          }
          if (checks === 2 && change === 'reconnected') activeLink = {};
          if (checks === 3 && change === 'directory-at-spawn') {
            renameSync(cwd, cwd + '-old');
            mkdirSync(cwd);
          }
          if (checks === 3 && change === 'controller') throw new Error('controller retired');
          if (checks === 3 && change === 'lease') admitted = false;
        } : null,
      });
      const command = () => execute({ cwd, cmdLine: 'echo command-ok' }, new AbortController().signal);
      const run = () => runDeviceLinkInvokeContext({
        controllerDeviceId: change === 'no-peer' ? '' : 'paired',
        channel: change === 'other-channel' ? 'other' : 'desktop-cmd:run',
      }, () => change === 'no-connection' ? command() : withDeviceOperation(() => assert.equal(activeLink, originalLink), command));
      if (change === 'none') {
        const result = await run();
        assert.equal(result.exitCode, 0);
        assert.equal(result.stdout.trim(), 'command-ok');
        assert.equal(result.cwd, cwd);
        assert.equal(count, 1);
      } else {
        const error = await run().then(() => null, error => error);
        assert.equal(count, 0, change + ' must prevent spawn');
        assert.ok(error instanceof Error, change);
      }
    }
  } finally {
    spawns.unsubscribe(countSpawn);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('execution path capture stays bounded on stalled probes and honors cancellation', async () => {
  const root = realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), 'command-path-bounded-')));
  try {
    let releaseStalled: (() => void) | undefined;
    const controller = new AbortController();
    let eventLoopTurnRan = false;
    const stalledInspect = () => new Promise<{ physical: string; identity: string }>((resolve) => {
      releaseStalled = () => resolve({ physical: root, identity: '1:1:1' });
      setImmediate(() => {
        eventLoopTurnRan = true;
        controller.abort(new Error('cancelled-by-caller'));
      });
    });
    await assert.rejects(
      () => captureExecutionPath(root, 'directory', {
        timeoutMs: 500,
        signal: controller.signal,
        inspect: stalledInspect,
      }),
      /cancelled-by-caller/,
    );
    assert.equal(eventLoopTurnRan, true);
    releaseStalled?.();

    let releaseTimeout: (() => void) | undefined;
    const keepAlive = setInterval(() => {}, 20);
    try {
      await assert.rejects(
        () => captureExecutionPath(root, 'directory', {
          timeoutMs: 40,
          inspect: () => new Promise<{ physical: string; identity: string }>((resolve) => {
            releaseTimeout = () => resolve({ physical: root, identity: '1:1:1' });
          }),
        }),
        /timed out/i,
      );
    } finally {
      clearInterval(keepAlive);
      releaseTimeout?.();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
