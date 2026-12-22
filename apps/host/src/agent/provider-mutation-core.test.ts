import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const hostDir = fileURLToPath(new URL('../../', import.meta.url));

function load(t: TestContext, specifier: string) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-provider-core-load-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
    ELECTRON_SKIP_BINARY_DOWNLOAD: '1' };
  delete env.XDT_OFFICIAL_SHARED_PROFILE;
  return spawnSync(process.execPath, [
    '--import', 'tsx', '--import', './src/loaders/register-raw.mjs',
    'scripts/check-e2e-imports.mjs', '--load', 'provider-mutation-core', specifier,
  ], { cwd: hostDir, env, encoding: 'utf8', timeout: 120_000 });
}

test('the provider mutation core loads in plain Node without Electron or the build-time endpoint manifest', { timeout: 240_000 }, t => {
  const core = load(t, '../../desktop/src/main/maker-ipc/providerMutationCore.ts');
  assert.equal(core.status, 0, core.stderr);

  const handlers = load(t, '../../desktop/src/main/maker-ipc/providerHandlers.ts');
  assert.equal(handlers.status, 1, handlers.stderr);
  assert.match(handlers.stderr, /^Error: ELECTRON_IMPORT: .*apps\/desktop\/src\/main\/.+ -> electron$/m);

  const endpoints = load(t, '../../desktop/src/shared/endpoints.ts');
  assert.notEqual(endpoints.status, 0);
  assert.match(endpoints.stderr, /VITE_ENDPOINT_MANIFEST_BASE_URL/);
});
