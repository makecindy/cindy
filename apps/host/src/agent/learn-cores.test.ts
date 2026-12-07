/*
 * Production load path: Host's tsx and raw loader plus check-e2e-imports' Electron guard.
 * The shared Learn code must be loadable in Node before Host can assemble it. A single
 * transitive Electron import is enough to fail. Small ESM and CommonJS fixtures are
 * the negative controls. Tier: isolated load-only child processes.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const hostDir = fileURLToPath(new URL('../../', import.meta.url));
const learn = '../../desktop/src/main/learn-host';

test('the shared Learn cores load and the guard refuses ESM and CommonJS Electron loads', { timeout: 150_000 }, t => {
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
  const fixture = path.join(home, 'fixture');
  const electronStub = path.join(fixture, 'node_modules', 'electron');
  fs.mkdirSync(electronStub, { recursive: true });
  fs.writeFileSync(path.join(electronStub, 'index.js'), 'module.exports = {};');
  fs.writeFileSync(path.join(fixture, 'package.json'), '{"type":"module"}');
  // Exercise the same Electron edge as the Desktop shell without also resolving
  // the shell's other imports, which can starve this negative control on Windows.
  fs.writeFileSync(path.join(fixture, 'electron-esm.ts'), 'import "electron";');
  const esm = load(pathToFileURL(path.join(fixture, 'electron-esm.ts')).href);
  assert.equal(esm.status, 1, esm.error?.message ?? esm.stderr);
  assert.match(esm.stderr, /ELECTRON_IMPORT: .*electron-esm\.ts -> electron/);

  fs.writeFileSync(path.join(fixture, 'core.ts'), 'import "./dependency.ts";');
  fs.writeFileSync(path.join(fixture, 'dependency.ts'),
    'import { createRequire } from "node:module"; createRequire(import.meta.url)("electron");');
  const commonJs = load(pathToFileURL(path.join(fixture, 'core.ts')).href);
  assert.equal(commonJs.status, 1, commonJs.error?.message ?? (commonJs.stderr || 'CommonJS Electron load was not refused'));
  assert.match(commonJs.stderr, /ELECTRON_IMPORT: .*dependency\.ts -> electron/);
});
