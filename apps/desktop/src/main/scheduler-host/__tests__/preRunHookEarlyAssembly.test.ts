import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { configurePreRunWindowsJobAddon, executePreRunHook } from '../pre-run-hook';
import { installHookScript } from '../hook-script-generator';
import { createSchedulePreRunCommands } from '../../maker-ipc/schedulePreRunCommandsCore';

vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => process.cwd() } }));

it('configures hook testing and generated-script self-testing before the scheduler starts', async () => {
  configurePreRunWindowsJobAddon(undefined);
  await import('../pre-run-hook-windows.desktop');
  const root = mkdtempSync(join(tmpdir(), 'hook-early-'));
  try {
    const commands = createSchedulePreRunCommands({
      getMaker: () => null, resolveSessionWorkDir: async () => undefined,
      getSessionProvider: () => undefined, listProviders: async () => [], fallbackDir: () => root,
      logger: undefined, pluginSkillProjection: () => undefined, executePreRunHook,
    });
    const tested = await commands.test({ command: `"${process.execPath}" -e "process.exit(0)"`, workingDir: root });
    expect(tested.status).toBe('passed');
    const installed = await installHookScript({ maker: null, fallbackDir: root, hasSystemNode: async () => true },
      { script: 'process.exit(0)', workingDir: root });
    expect(installed.test.status).toBe('passed');
  } finally {
    rmSync(root, { recursive: true, force: true });
    configurePreRunWindowsJobAddon(resolve('native/windows-process-job/dist', process.arch, 'cindy-windows-process-job.node'));
  }
}, 20000);
