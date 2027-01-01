import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const reopenedWith = vi.hoisted(() => ({ states: [] as Array<Record<string, boolean>>, check: { profile: '', pid: 0 } }));
vi.mock('electron', () => ({
  app: {
    relaunch: vi.fn(() => {
      const { profile, pid } = reopenedWith.check;
      let alive = true;
      try { process.kill(pid, 0); } catch { alive = false; }
      let lockFree = false;
      const lockFile = path.join(profile, 'cindy-host-service.lock.db');
      const probe = new DatabaseSync(lockFile, { timeout: 0 });
      try {
        probe.exec('BEGIN EXCLUSIVE');
        probe.exec('ROLLBACK');
        lockFree = true;
      } catch {
        lockFree = false;
      } finally {
        probe.close();
      }
      reopenedWith.states.push({ endpointGone: !fs.existsSync(path.join(profile, 'host-endpoint.json')), hostGone: !alive, lockFree });
    }),
    quit: vi.fn(),
  },
}));
vi.mock('../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

import { readEndpointFileSafe } from '../hostAttachConsistencyCore.js';
import { createDesktopHostServiceRestart } from '../hostServiceRestartIpc.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../../../..');
const slowFs = process.env.CINDY_TEST_SLOW_FS === '1';
let profile = '';
let host: ChildProcess | null = null;

async function startHost(state: 'idle' | 'busy') {
  const loaders = slowFs
    ? ['--import', pathToFileURL(createRequire(path.join(repoRoot, 'package.json')).resolve('tsx/esm')).href,
      '--import', pathToFileURL(path.join(repoRoot, 'apps/host/src/loaders/test-slow-fs.ts')).href]
    : [];
  const child = spawn(process.execPath, [...loaders, path.join(here, 'fixtures/stoppingHost.mjs'), profile, state], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  host = child;
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`stand-in background service exited early: ${code}`)));
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => { if (chunk.includes('ready')) resolve(); });
  });
  const endpoint = readEndpointFileSafe(profile);
  if (endpoint.state !== 'present') throw new Error(`endpoint ${endpoint.state}`);
  reopenedWith.check = { profile, pid: endpoint.endpoint.pid };
  return createDesktopHostServiceRestart({
    profile, endpoint: endpoint.endpoint, holdConnectionNotice: () => () => {}, mayReopen: () => true, settled: () => {},
  });
}

function stopRequests() {
  return fs.readFileSync(path.join(profile, 'stop-requests.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
}

beforeEach(() => {
  profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-service-restart-')));
  reopenedWith.states = [];
});
afterEach(() => {
  if (host && host.exitCode === null && host.signalCode === null) host.kill('SIGKILL');
  host = null;
  fs.rmSync(profile, { recursive: true, force: true });
});

it('reopens Cindy only after the old background service has exited, removed its endpoint and released its lock', async () => {
  const restart = await startHost('idle');
  await expect(restart.run('if-idle')).resolves.toEqual({ status: 'reopening' });
  expect(reopenedWith.states).toEqual([{ endpointGone: true, hostGone: true, lockFree: true }]);
  expect(stopRequests()).toEqual([{ instanceId: expect.any(String), upgrade: false, reason: 'user', whenIdle: true, unlessBusy: true }]);
  if (slowFs) expect(JSON.parse(fs.readFileSync(path.join(profile, 'slow-fs.json'), 'utf8')).first.length).toBeGreaterThan(0);
}, 30_000);

it('leaves a busy background service running until the user agrees, then interrupts it and reopens Cindy', async () => {
  const restart = await startHost('busy');
  await expect(restart.run('if-idle')).resolves.toEqual({ status: 'busy' });
  expect(reopenedWith.states).toEqual([]);
  expect(readEndpointFileSafe(profile).state).toBe('present');
  expect(host!.exitCode).toBeNull();

  await expect(restart.run('drain')).resolves.toEqual({ status: 'reopening' });
  expect(reopenedWith.states).toEqual([{ endpointGone: true, hostGone: true, lockFree: true }]);
  expect(stopRequests().map(request => [request.whenIdle ?? false, request.unlessBusy ?? false])).toEqual([[true, true], [false, false]]);
}, 30_000);
