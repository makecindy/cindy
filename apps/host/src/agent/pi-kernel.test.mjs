import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveRemoteText } from '@cindy/device-link';
import { createHostPiKernelManager, createHostPiKernelProvider } from './pi-kernel.js';

test('Host Pi kernel manager reports and installs an explicitly selected release', async () => {
  const calls = [];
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
    install: async request => { calls.push(request); return request.version; },
  };
  const calls = [];
  const provider = createHostPiKernelProvider({ manager, assertRead: () => {}, assertWrite: () => {} });
  const listed = await provider.list({ controllerDeviceId: 'desktop' }, { collectionId: 'pi-kernel', client: { protocolVersion: 1, primitives: [], locale: 'en' } });
  assert.equal(listed.items[0].ref.kind, 'pi-kernel');
  assert.deepEqual(listed.items[0].actions?.map(action => action.id), ['check', 'install']);
  assert.equal(resolveRemoteText(listed.items[0].display.title, 'en'), 'Pi version');
  assert.equal(resolveRemoteText(listed.items[0].display.status.label, 'en'), 'Available');
  assert.equal(resolveRemoteText(listed.items[0].actions[0].label, 'en'), 'Check for updates');
  assert.equal(resolveRemoteText(listed.items[0].actions[1].fields[0].label, 'en'), 'Source');
  await provider.invoke({ controllerDeviceId: 'desktop' }, { collectionId: 'pi-kernel', actionId: 'install', input: { source: 'official', version: '1.2.3' }, client: { protocolVersion: 1, primitives: [] } });
  assert.deepEqual(calls, [{ source: 'official', version: '1.2.3' }]);
});
