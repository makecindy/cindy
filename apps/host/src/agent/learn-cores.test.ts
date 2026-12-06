/*
 * Production load path: Host's tsx and raw loader plus check-e2e-imports' Electron guard.
 * The shared Learn code must be loadable in Node before Host can assemble it. A single
 * transitive Electron import is enough to fail. Loading the Desktop IPC shell with the
 * same guard is the negative control. Tier: isolated load-only child processes.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const hostDir = fileURLToPath(new URL('../../', import.meta.url));
const learn = '../../desktop/src/main/learn-host';

test('the shared Learn cores load without Electron and the Desktop IPC shell is refused', { timeout: 120_000 }, t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-learn-core-load-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, ELECTRON_SKIP_BINARY_DOWNLOAD: '1' };
  delete env.XDT_OFFICIAL_SHARED_PROFILE;
  delete env.SSH_AUTH_SOCK;
  const load = (...specifiers: string[]) => spawnSync(process.execPath, [
    '--import', 'tsx', '--import', './src/loaders/register-raw.mjs',
    'scripts/check-e2e-imports.mjs', '--load', 'learn-cores', ...specifiers,
  ], { cwd: hostDir, env, encoding: 'utf8', timeout: 45_000 });

  const cores = load(
    `${learn}/controllerCore.ts`, `${learn}/runStoreCore.ts`,
    `${learn}/stagingCore.ts`, `${learn}/stagingValidation.pure.ts`, `${learn}/operationsCore.ts`,
    '../src/agent/exclusive-turn-dispatch.ts',
  );
  assert.equal(cores.status, 0, cores.error?.message ?? cores.stderr);
  const shell = load(`${learn}/registerIpc.ts`);
  assert.equal(shell.status, 1, shell.error?.message ?? shell.stderr);
  assert.match(shell.stderr, /ELECTRON_IMPORT: .*registerIpc\.ts -> electron/);
});
