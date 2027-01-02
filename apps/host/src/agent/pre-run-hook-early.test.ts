import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { configurePreRunPosixLauncher, configurePreRunWindowsJobAddon, executePreRunHook } from '../../../desktop/src/main/scheduler-host/pre-run-hook.js';
import { installHookScript } from '../../../desktop/src/main/scheduler-host/hook-script-generator.js';
import { createSchedulePreRunCommands } from '../../../desktop/src/main/maker-ipc/schedulePreRunCommandsCore.js';

test('initializes hook testing and installation before creating a Host scheduler', async () => {
  configurePreRunWindowsJobAddon(undefined);
  configurePreRunPosixLauncher(undefined);
  await import('./scheduler.js');
  const root = await mkdtemp(path.join(os.tmpdir(), 'host-hook-early-'));
  const keepAlive = setInterval(() => {}, 1000);
  try {
    const commands = createSchedulePreRunCommands({
      getMaker: () => null, resolveSessionWorkDir: async () => undefined, getSessionProvider: () => undefined,
      listProviders: async () => [], fallbackDir: () => root, logger: undefined,
      pluginSkillProjection: () => undefined, executePreRunHook,
    });
    const tested = await commands.test({ command: `"${process.execPath}" -e "process.exit(0)"`, workingDir: root });
    assert.equal(tested.status, 'passed');
    const installed = await installHookScript({ maker: null, fallbackDir: root, hasSystemNode: async () => true },
      { script: 'process.exit(0)', workingDir: root });
    assert.equal(installed.test.status, 'passed');
  } finally {
    clearInterval(keepAlive);
    await rm(root, { recursive: true, force: true });
  }
});
