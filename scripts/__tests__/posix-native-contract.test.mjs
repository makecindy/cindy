import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const read = file => readFileSync(resolve(root, file), 'utf8');

test('POSIX process group build and packaging contract', () => {
  const native = 'apps/desktop/native/posix-process-group';
  const build = read(`${native}/build.mjs`);
  const addon = read(`${native}/src/posix-process-group.c`);
  const forge = read('apps/desktop/forge.config.ts');
  const scripts = JSON.parse(read('apps/desktop/package.json')).scripts;
  for (const target of ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64']) assert.ok(build.includes(`'${target}'`));
  assert.match(build, /'dist', `\$\{platform\}-\$\{arch\}`, 'cindy-posix-process-group\.node'/);
  assert.match(build, /'cc'/);
  assert.match(build, /node_api\.h/);
  assert.doesNotMatch(build, /\bcargo\b/);
  assert.match(addon, /#include <node_api\.h>/);
  assert.match(addon, /setpgid\(0, 0\)/);
  assert.match(addon, /"createProcessGroup"/);
  assert.match(addon, /"joinProcessGroup"/);
  assert.match(addon, /"killOwnProcessGroup"/);
  assert.match(addon, /NAPI_MODULE_INIT\(\)/);
  assert.equal(existsSync(resolve(root, native, 'Cargo.toml')), false);
  assert.equal(existsSync(resolve(root, native, 'src', 'lib.rs')), false);
  assert.match(forge, /base\.push\('resources\/posix-process-group'\)/);
  assert.match(forge, /native\/posix-process-group\/build\.mjs/);
  assert.match(forge, /resources\/posix-process-group', `\$\{platform\}-\$\{arch\}`, 'cindy-posix-process-group\.node'/);
  assert.match(forge, /POSIX process group addon build failed/);
  for (const name of ['predev', 'predev:remote', 'predev:inspect']) assert.match(scripts[name], /build:posix-process-group/);
});

test('Desktop and Host stage only the POSIX launcher at the shared resource path', () => {
  const scripts = JSON.parse(read('apps/desktop/package.json')).scripts;
  for (const name of ['predev', 'predev:remote', 'predev:inspect']) assert.match(scripts[name], /build:posix-scope-launcher/);
  const forge = read('apps/desktop/forge.config.ts');
  assert.match(forge, /base\.push\('resources\/posix-scope-launcher'\)/);
  assert.match(forge, /resources\/posix-scope-launcher', `\$\{platform\}-\$\{arch\}`, 'cindy-posix-scope-launcher'/);
  const hostScripts = JSON.parse(read('apps/host/package.json')).scripts;
  assert.equal(hostScripts.prestart, 'node ../desktop/native/windows-process-job/build.mjs && node ../desktop/native/posix-scope-launcher/build.mjs');
  const host = read('apps/host/scripts/build.mjs');
  assert.match(host, /process\.platform === 'linux' \|\| process\.platform === 'darwin'[\s\S]*?native\/posix-scope-launcher\/build\.mjs/);
  assert.match(host, /'posix-scope-launcher', platformKey, 'cindy-posix-scope-launcher'/);
  assert.match(read('apps/host/src/runtime-layout.mjs'), /resource\('posix-scope-launcher', `\$\{process\.platform\}-\$\{process\.arch\}`, 'cindy-posix-scope-launcher'\)/);
});
