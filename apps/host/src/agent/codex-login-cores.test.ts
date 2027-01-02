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
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-codex-login-core-load-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
    ELECTRON_SKIP_BINARY_DOWNLOAD: '1' };
  delete env.XDT_OFFICIAL_SHARED_PROFILE;
  return spawnSync(process.execPath, [
    '--import', 'tsx', '--import', './src/loaders/register-raw.mjs',
    'scripts/check-e2e-imports.mjs', '--load', 'codex-login-cores', ...specifiers,
  ], { cwd: hostDir, env, encoding: 'utf8', timeout: 120_000 });
}

test('the Codex login cores load in plain Node without Electron', { timeout: 240_000 }, t => {
  const cores = load(t, `${main}/subscription-accounts/codexProfileLogin.ts`, `${main}/maker-host/codex-account-auth.ts`);
  assert.equal(cores.status, 0, cores.stderr);

  const shell = load(t, `${main}/maker-host/codex-cli-proxy-env.ts`);
  assert.notEqual(shell.status, 0);
  assert.match(shell.stderr, /ELECTRON_IMPORT: .*codex-cli-proxy-env\.ts -> /);
});
