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
  const run = (specifiers: string[], preloads: string[] = []) => spawnSync(process.execPath, [
    '--import', 'tsx', '--import', './src/loaders/register-raw.mjs', ...preloads,
    'scripts/check-e2e-imports.mjs', '--load', 'learn-cores', ...specifiers,
  ], { cwd: hostDir, env, encoding: 'utf8', timeout: 45_000 });

  const load = (...specifiers: string[]) => run(specifiers);
  const cores = load(
    `${learn}/controllerCore.ts`, `${learn}/runStoreCore.ts`,
    `${learn}/stagingCore.ts`, `${learn}/stagingValidation.pure.ts`, `${learn}/operationsCore.ts`,
    '../src/agent/exclusive-turn-dispatch.ts',
  );
  assert.equal(cores.status, 0, cores.error?.message ?? cores.stderr);
  const shell = load(`${learn}/registerIpc.ts`);
  assert.equal(shell.status, 1, shell.error?.message ?? shell.stderr);
  assert.match(shell.stderr, /ELECTRON_IMPORT: .*registerIpc\.ts -> electron/);

  const fixture = path.join(home, 'fixture');
  const electronStub = path.join(fixture, 'node_modules', 'electron');
  fs.mkdirSync(electronStub, { recursive: true });
  fs.writeFileSync(path.join(electronStub, 'index.js'), 'module.exports = {};');
  fs.writeFileSync(path.join(fixture, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(fixture, 'core.ts'), 'import "./dependency.ts";');
  fs.writeFileSync(path.join(fixture, 'dependency.ts'),
    'import { createRequire } from "node:module"; createRequire(import.meta.url)("electron");');
  const commonJs = load(pathToFileURL(path.join(fixture, 'core.ts')).href);
  assert.equal(commonJs.status, 1, commonJs.error?.message ?? (commonJs.stderr || 'CommonJS Electron load was not refused'));
  assert.match(commonJs.stderr, /ELECTRON_IMPORT: .*dependency\.ts -> electron/);

  const desktop = path.join(fixture, 'apps', 'desktop');
  fs.mkdirSync(desktop, { recursive: true });
  const url = (name: string) => pathToFileURL(path.join(desktop, name)).href;
  fs.writeFileSync(path.join(desktop, 'observer.mjs'), `
    import { writeFileSync } from 'node:fs';
    export function load(url, context, next) {
      if (url === new URL('./sibling.ts', import.meta.url).href) writeFileSync(new URL('./loaded', import.meta.url), '');
      return next(url, context);
    }
  `);
  fs.writeFileSync(path.join(desktop, 'observe.mjs'), `
    import * as hooks from 'node:module';
    import { load } from './observer.mjs';
    if (hooks.registerHooks) hooks.registerHooks({ load });
    else hooks.register('./observer.mjs', import.meta.url);
  `);
  fs.writeFileSync(path.join(desktop, 'refused.ts'), 'import "electron"; import "./sibling.ts"; import "electron/main";');
  fs.writeFileSync(path.join(desktop, 'sibling.ts'), 'export const value = 1;');
  const preloads = ['--import', url('observe.mjs')];
  const marker = path.join(desktop, 'loaded');
  const allowed = run([url('sibling.ts')], preloads);
  assert.equal(allowed.status, 0, allowed.error?.message ?? allowed.stderr);
  fs.unlinkSync(marker);
  const refused = run([url('refused.ts')], preloads);
  assert.equal(refused.status, 1, refused.error?.message ?? refused.stderr);
  assert.match(refused.stderr, /^Error: ELECTRON_IMPORT: .*refused\.ts -> electron$/m);
  assert.equal(fs.existsSync(marker), false, 'the rejected graph still loaded its sibling');
});
