import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const hostDir = fileURLToPath(new URL('../../', import.meta.url));
const group = '../../desktop/src/main/provider-group';

function load(t: TestContext, ...specifiers: string[]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-provider-group-core-load-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
    ELECTRON_SKIP_BINARY_DOWNLOAD: '1' };
  delete env.XDT_OFFICIAL_SHARED_PROFILE;
  return spawnSync(process.execPath, [
    '--import', 'tsx', '--import', './src/loaders/register-raw.mjs',
    'scripts/check-e2e-imports.mjs', '--load', 'provider-group-cores', ...specifiers,
  ], { cwd: hostDir, env, encoding: 'utf8', timeout: 120_000 });
}

test('the provider group command, runtime, store-view and session-group cores load in plain Node without Electron', { timeout: 480_000 }, t => {
  const cores = load(t, `${group}/ipcCore.ts`, `${group}/runtimeCore.ts`, `${group}/storeViewCore.ts`, `${group}/sessionGroupCore.ts`);
  assert.equal(cores.status, 0, cores.stderr);

  for (const [shell, chain] of [
    ['ipc.ts', /ELECTRON_IMPORT: .*provider-group\/ipc\.ts -> /],
    ['runtime.ts', /ELECTRON_IMPORT: .*provider-group\/runtime\.ts -> /],
    ['store.ts', /ELECTRON_IMPORT: .*main\/clientEndpointsService\.ts -> electron/],
  ] as const) {
    const loaded = load(t, `${group}/${shell}`);
    assert.notEqual(loaded.status, 0, shell);
    assert.match(loaded.stderr, chain, shell);
  }
});

test('the received-share poller core, its list authority and the Host share list load in plain Node without Electron', { timeout: 480_000 }, t => {
  const link = '../../desktop/src/main/device-link';
  const cores = load(t, `${link}/providerShareGuestCore.ts`, `${link}/providerShareListAuthority.ts`, `${link}/directoryThrottle.ts`,
    '../src/agent/provider-share-received.ts');
  assert.equal(cores.status, 0, cores.stderr);
  const shell = load(t, `${link}/providerShareGuest.ts`);
  assert.notEqual(shell.status, 0);
  assert.match(shell.stderr, /ELECTRON_IMPORT: .*main\/authManager\.ts -> electron/);
});
