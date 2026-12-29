import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { rememberWindowsStandby, windowsStandbyRemoved } from '../service/windowsStandby.js';

let root: string;
const grant = { id: 'current', serviceName: 'cindycn', scope: 'owner', installDir: 'app' };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-standby-'));
  fs.mkdirSync(path.join(root, 'state'));
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

it('distinguishes a deleted task from a failed first install and a previous grant', async () => {
  const query = vi.fn(async () => 'missing');
  expect(await windowsStandbyRemoved(root, grant, 'win32', query)).toBe(false);
  rememberWindowsStandby(root, grant, 'win32');
  expect(await windowsStandbyRemoved(root, grant, 'win32', query)).toBe(true);
  expect(query).toHaveBeenCalledWith('cindycn');
  expect(await windowsStandbyRemoved(root, { ...grant, id: 'next' }, 'win32', query)).toBe(false);
});

it('recognizes existing recovery data from a previous version without reading its contents', async () => {
  fs.writeFileSync(path.join(root, 'state', 'recovery-' + grant.id), '');
  expect(await windowsStandbyRemoved(root, grant, 'win32', async () => 'missing')).toBe(true);
});

it('allows crash recovery but honors a disabled task and defers on scheduler errors', async () => {
  rememberWindowsStandby(root, grant, 'win32');
  expect(await windowsStandbyRemoved(root, grant, 'win32', async () => 'enabled')).toBe(false);
  expect(await windowsStandbyRemoved(root, grant, 'win32', async () => 'disabled')).toBe(true);
  await expect(windowsStandbyRemoved(root, grant, 'win32', async () => '')).rejects.toThrow('UNKNOWN_STANDBY_TASK_STATE');
  await expect(windowsStandbyRemoved(root, grant, 'win32', async () => { throw new Error('offline'); })).rejects.toThrow('offline');
});

it('does not touch task state on other platforms', async () => {
  const query = vi.fn();
  rememberWindowsStandby(root, grant, 'darwin');
  expect(await windowsStandbyRemoved(root, grant, 'linux', query)).toBe(false);
  expect(query).not.toHaveBeenCalled();
  expect(fs.readdirSync(path.join(root, 'state'))).toEqual([]);
});
