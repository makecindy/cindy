import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const hostDir = fileURLToPath(new URL('../../', import.meta.url));
const main = '../../desktop/src/main';

function load(t: TestContext, ...specifiers: string[]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-auxiliary-core-load-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
    ELECTRON_SKIP_BINARY_DOWNLOAD: '1' };
  delete env.XDT_OFFICIAL_SHARED_PROFILE;
  return spawnSync(process.execPath, [
    '--import', 'tsx', '--import', './src/loaders/register-raw.mjs',
    'scripts/check-e2e-imports.mjs', '--load', 'auxiliary-model-cores', ...specifiers,
  ], { cwd: hostDir, env, encoding: 'utf8', timeout: 120_000 });
}

test('the auxiliary-model settings and health cores load in plain Node without Electron', { timeout: 480_000 }, t => {
  const cores = load(t,
    `${main}/maker-ipc/auxiliaryModelSettingsCore.ts`,
    `${main}/utility-model/auxiliaryModelRouteHealthCore.ts`,
    `${main}/utility-model/auxiliaryModelHealthServiceCore.ts`);
  assert.equal(cores.status, 0, cores.stderr);

  for (const [shell, chain] of [
    ['maker-ipc/auxiliary-model-settings.ts', /ELECTRON_IMPORT: .*auxiliary-model-settings\.ts -> /],
    ['utility-model/auxiliaryModelHealthService.ts', /ELECTRON_IMPORT: .*auxiliaryModelHealthService\.ts -> /],
    ['utility-model/auxiliary-model-health.ts', /ELECTRON_IMPORT: .*auxiliary-model-settings-store\.ts -> /],
  ] as const) {
    const loaded = load(t, `${main}/${shell}`);
    assert.notEqual(loaded.status, 0, shell);
    assert.match(loaded.stderr, chain, shell);
  }
});
