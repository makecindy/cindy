import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const start = vi.hoisted(() => vi.fn());
const close = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../edge/daemonServer.js', () => ({
  RemoteDaemonServer: class {
    start = start;
    close = close;
    attachEdgeManager() {}
  },
}));
vi.mock('../edge/edgeManager.js', () => ({
  RemoteDaemonEdgeManager: class {
    async startFromEnvOrStore() {}
  },
}));
vi.mock('../platform/defaultAdapter.js', () => ({ createDefaultPlatformAdapter: vi.fn() }));
vi.mock('../service/windowsMediaRuntime.js', () => ({ prepareWindowsMediaRuntime: vi.fn(async () => undefined) }));
vi.mock('../service/windowsNodeRuntime.js', () => ({ syncWindowsDaemonSupervisor: vi.fn(async () => {}) }));

import { runCli } from '../cli.js';
import * as paths from '../paths.js';

let root: string;
let logFile: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-startup-'));
  logFile = path.join(root, 'logs', 'startup.log');
  const { platform } = process;
  const { buildRemoteDaemonPaths } = paths;
  vi.spyOn(paths, 'buildRemoteDaemonPaths').mockImplementation((dir) => buildRemoteDaemonPaths(dir, platform));
  start.mockResolvedValue({ instanceId: 'private-instance' });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  start.mockReset();
  await fs.rm(root, { recursive: true, force: true });
});

async function reachStarted(platform: string, managed = true) {
  vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }));
  const args = ['start', '--synthetic', '--root', root, '--version', '1.2.3'];
  if (managed) args.push('--managed');
  const stop = new Error('start notification reached');
  const write = vi.spyOn(process.stdout, 'write').mockImplementationOnce(() => { throw stop; });
  await expect(runCli(args)).rejects.toBe(stop);
  expect(write).toHaveBeenCalledWith('{"event":"started","endpoint":{"instanceId":"private-instance"}}\n');
}

it('records managed Windows readiness with only the allowed fields and rotates at 64 KiB', async () => {
  const previous = 'x'.repeat(64 * 1024);
  await fs.mkdir(path.dirname(logFile), { recursive: true });
  await fs.writeFile(logFile, previous);
  await reachStarted('win32');
  expect(await fs.readFile(logFile + '.1', 'utf8')).toBe(previous);
  expect(JSON.parse(await fs.readFile(logFile, 'utf8'))).toEqual({
    event: 'started', time: expect.any(String), version: '1.2.3', pid: process.pid,
  });
});

it('records a startup failure without copying the error message', async () => {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }));
  const failure = new Error('private startup error');
  start.mockRejectedValue(failure);
  await expect(runCli(['start', '--synthetic', '--managed', '--root', root])).rejects.toBe(failure);
  expect(JSON.parse(await fs.readFile(logFile, 'utf8'))).toEqual({
    event: 'startup_failed', time: expect.any(String), code: 'DAEMON_START_FAILED',
  });
});

it('reaches readiness when the logging directory is unusable', async () => {
  await fs.writeFile(path.dirname(logFile), 'blocked');
  await reachStarted('win32');
  expect(await fs.readFile(path.dirname(logFile), 'utf8')).toBe('blocked');
});

it.each([['darwin', true], ['linux', true], ['win32', false]] as const)(
  'preserves stdout without a startup log on %s with managed=%s',
  async (platform, managed) => {
    await reachStarted(platform, managed);
    await expect(fs.stat(logFile)).rejects.toMatchObject({ code: 'ENOENT' });
  },
);
