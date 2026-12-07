import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fsSync, { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import timers from 'node:timers/promises';
import { resolveRemoteText } from '@cindy/device-link';
import { hostOutbound } from '../outbound.mjs';
import { createHostPiKernelManager, createHostPiKernelProvider } from './pi-kernel.js';

const require = createRequire(new URL('../../../desktop/package.json', import.meta.url));
const JSZip = require('jszip');

test('Host Pi kernel manager reports and installs an explicitly selected release', async () => {
  const calls: unknown[][] = [];
  const manager = createHostPiKernelManager('/profile', {
    current: () => undefined,
    lookup: async source => ({ version: '1.2.3', source, sha256: 'a'.repeat(64), url: 'https://example.test/pi.tgz', format: 'tar.gz', executable: 'pi' }),
    install: async () => ({ binaryPath: '/profile/pi/1.2.3-00000000-0000-0000-0000-000000000000/pi', version: '1.2.3' }),
    probe: async () => '1.2.3',
    writeSelection: (file, data) => calls.push(['selection', file, data]),
    beforePublish: () => calls.push(['beforePublish']),
    lock: async operation => operation(),
  });
  assert.equal((await manager.install({ source: 'official', version: '1.2.3' })), '1.2.3');
  assert.deepEqual(calls.map(([kind]) => kind), ['beforePublish', 'selection']);
});

// Unit regression for #14270: Desktop already covered #5204, but the Host
// manager's real installer failed before writing its selection on the first EPERM.
// Substitute only the fetch, version probe, Windows rename errors and retry clock.
test('Host Pi install publishes and selects a version after transient Windows rename failures', async t => {
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'host-pi-publish-'));
  t.after(() => fs.rm(userDataDir, { recursive: true, force: true }));
  const root = path.join(userDataDir, 'pi');
  const version = '1.2.3';
  const executable = 'pi.exe';
  const zip = new JSZip();
  zip.file(`pi/${executable}`, version);
  const archive = await zip.generateAsync({ type: 'nodebuffer' });
  const sha256 = createHash('sha256').update(archive).digest('hex');
  t.mock.method(hostOutbound, 'outboundFetch', async () => new Response(archive));

  // The publish rename is synchronous so it shares one step with the final admission.
  const rename = fsSync.renameSync.bind(fsSync);
  const transientCodes = ['EPERM', 'EBUSY', 'EACCES'];
  t.mock.method(fsSync, 'renameSync', (from: string, to: string) => {
    if (path.dirname(to) === root && path.basename(from) === 'pi') {
      const code = transientCodes.shift();
      if (code) throw Object.assign(new Error(code), { code });
    }
    rename(from, to);
  });
  const delays: number[] = [];
  t.mock.method(timers, 'setTimeout', async (ms: number) => { delays.push(ms); });
  const manager = createHostPiKernelManager(userDataDir, {
    platform: 'win32',
    officialBaseUrl: 'https://example.test',
    lookup: async () => ({
      version, sha256, url: 'https://example.test/pi.zip', format: 'zip', executable,
    }),
    probe: binary => fs.readFile(binary, 'utf8'),
  });

  assert.equal(await manager.install({ source: 'upstream', version }), version);
  assert.deepEqual(delays, [250, 500, 1000]);
  const selection = JSON.parse(await fs.readFile(path.join(root, 'selected.json'), 'utf8'));
  assert.equal(selection.version, version);
  assert.equal(await fs.readFile(path.join(root, selection.directory, '.verified'), 'utf8'), sha256);
  assert.deepEqual(await fs.readdir(userDataDir), ['pi']);
});

test('Host Pi kernel status reports the harness-resolved binary without a saved selection', async () => {
  const manager = createHostPiKernelManager('/profile', {
    current: () => '/profile/bundled/pi',
    probe: async binary => binary.endsWith('/pi') ? '2.4.6' : null,
  });
  assert.equal((await manager.state()).currentVersion, '2.4.6');
});

test('Host Pi kernel exposes a recoverable state when its saved selection is invalid', async () => {
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'host-pi-invalid-'));
  try {
    await fs.mkdir(path.join(userDataDir, 'pi'), { recursive: true });
    await fs.writeFile(path.join(userDataDir, 'pi', 'selected.json'), '{broken');
    const manager = createHostPiKernelManager(userDataDir, { current: () => undefined });
    assert.equal((await manager.state()).error, 'selection-invalid');
  } finally {
    await fs.rm(userDataDir, { recursive: true, force: true });
  }
});

test('Host Pi kernel status reads the explicit selection when no runtime is active', async () => {
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'host-pi-status-'));
  const root = path.join(userDataDir, 'pi');
  const directory = '1.2.3-00000000-0000-0000-0000-000000000000';
  await fs.mkdir(path.join(root, directory), { recursive: true });
  await fs.writeFile(path.join(root, directory, process.platform === 'win32' ? 'pi.exe' : 'pi'), 'fixture');
  await fs.writeFile(path.join(root, directory, '.verified'), 'fixture');
  await fs.writeFile(path.join(root, 'selected.json'), JSON.stringify({ schema: 1, source: 'official', version: '1.2.3', directory }));
  try {
    const manager = createHostPiKernelManager(userDataDir, { current: () => undefined, probe: async () => '1.2.3' });
    assert.equal((await manager.state()).currentVersion, '1.2.3');
  } finally {
    await fs.rm(userDataDir, { recursive: true, force: true });
  }
});

test('Host Pi kernel remote provider exposes status, check and install actions', async () => {
  const manager = {
    state: async () => ({ currentVersion: '1.2.3', restartRequired: false, official: { release: null, checkedAt: null, error: false }, upstream: { release: null, checkedAt: null, error: false }, operation: null }),
    check: async () => ({ currentVersion: '1.2.3', restartRequired: false, official: { release: null, checkedAt: 1, error: false }, upstream: { release: null, checkedAt: null, error: false }, operation: null }),
    install: async (request: { source: string; version: string }) => { calls.push(request); return request.version; },
  };
  const calls: unknown[] = [];
  const provider = createHostPiKernelProvider({ manager: manager as never, assertRead: () => {}, assertWrite: () => {} });
  const listed = await provider.list({ controllerDeviceId: 'desktop' }, { collectionId: 'pi-kernel', client: { protocolVersion: 1, primitives: [], locale: 'en' } });
  assert.equal(listed.items[0].ref.kind, 'pi-kernel');
  assert.deepEqual(listed.items[0].actions?.map(action => action.id), ['check', 'install']);
  assert.equal(resolveRemoteText(listed.items[0].display.title, 'en'), 'Pi version');
  assert.equal(resolveRemoteText(listed.items[0].display.status!.label, 'en'), 'Available');
  assert.equal(resolveRemoteText(listed.items[0].actions[0].label, 'en'), 'Check for updates');
  assert.equal(resolveRemoteText(listed.items[0].actions[1].fields![0].label, 'en'), 'Source');
  await provider.invoke!({ controllerDeviceId: 'desktop' }, { collectionId: 'pi-kernel', actionId: 'install', input: { source: 'official', version: '1.2.3' }, client: { protocolVersion: 1, primitives: [] } });
  assert.deepEqual(calls, [{ source: 'official', version: '1.2.3' }]);
});
