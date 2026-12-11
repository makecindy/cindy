#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as nodeModule from 'node:module';
import { fileURLToPath } from 'node:url';
import { useSynchronousHooks } from '../src/loaders/hook-mode.mjs';
import { registerCommonJsGuard, resolve, load } from './electron-import-guard.mjs';

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const hostDir = path.dirname(scriptsDir);

if (process.argv[2] === '--load') {
  if (useSynchronousHooks) nodeModule.registerHooks({ resolve, load });
  else nodeModule.register('./electron-import-guard.mjs', import.meta.url);
  registerCommonJsGuard();
  try {
    for (const specifier of process.argv.slice(4)) await import(specifier);
  } catch (error) {
    console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
    process.exit(1);
  }
  process.exit(0);
}

const { build } = await import('esbuild');

async function importsOf(file) {
  const found = [];
  await build({
    entryPoints: [file], bundle: true, write: false, platform: 'node', format: 'esm', logLevel: 'silent',
    plugins: [{
      name: 'collect-entry-imports',
      setup(b) {
        b.onResolve({ filter: /.*/ }, (args) => {
          if (args.kind === 'entry-point') return undefined;
          if (path.resolve(args.importer) === path.resolve(file) && (args.kind === 'import-statement' || args.kind === 'dynamic-import')) {
            found.push(args.path);
          }
          return { path: args.path, external: true };
        });
      },
    }],
  });
  return [...new Set(found)];
}

const scripts = fs.readdirSync(scriptsDir).filter((name) => name.endsWith('.e2e.mjs')).sort();
let failed = false;

for (const name of scripts) {
  const file = path.join(scriptsDir, name);
  const specifiers = await importsOf(file);
  if (specifiers.length === 0) {
    failed = true;
    console.error(`FAIL ${name}: no imports found; the import collection did not see this script`);
    continue;
  }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-e2e-imports-'));
  const started = Date.now();
  const env = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
    ELECTRON_SKIP_BINARY_DOWNLOAD: '1' };
  delete env.XDT_OFFICIAL_SHARED_PROFILE;
  const result = spawnSync(process.execPath, [
    '--import', 'tsx', '--import', './src/loaders/register-raw.mjs',
    fileURLToPath(import.meta.url), '--load', name, ...specifiers,
  ], { cwd: hostDir, env, encoding: 'utf8', timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
  fs.rmSync(home, { recursive: true, force: true });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  if (result.status === 0) {
    console.log(`PASS ${name}: ${specifiers.length} imports loaded (${seconds}s)`);
    continue;
  }
  failed = true;
  const output = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim();
  const reason = result.error ? result.error.message : `exit ${result.status ?? result.signal}`;
  console.error(`FAIL ${name}: ${reason} (${seconds}s)\n${output.split('\n').slice(0, 40).join('\n')}`);
}

process.exitCode = failed ? 1 : 0;
