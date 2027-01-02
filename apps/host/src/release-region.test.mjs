import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';

import { assertWebRegion, readWebRegions, validateDevelopmentEndpoints } from './release-region.mjs';
import { hostRuntimeLayout, hostSavedTeamsToolsEnabled, stageHostBuiltinGhostSeeds } from './runtime-layout.mjs';

const exec = promisify(execFile);
const hostDir = fileURLToPath(new URL('..', import.meta.url));

function childEnv(home, region) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, ELECTRON_SKIP_BINARY_DOWNLOAD: '1' };
  delete env.CINDY_HOST_REGION;
  delete env.NODE_OPTIONS;
  if (region !== undefined) env.CINDY_HOST_REGION = region;
  env.VITE_CINDY_AUTH_REGION = region === 'cn' ? 'global' : 'cn';
  return env;
}

test('release layout reads built-in plugin seeds staged by the packager', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-release-seeds-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const desktop = path.join(root, 'desktop');
  const releaseResources = path.join(root, 'relocated', 'resources');
  fs.mkdirSync(releaseResources, { recursive: true });
  await stageHostBuiltinGhostSeeds(desktop, releaseResources);
  assert.deepEqual(fs.readdirSync(releaseResources), []);

  const source = path.join(desktop, 'resources', 'builtin-ghosts', 'official', 'demo');
  const manifest = '{"id":"demo","version":"1.0.0"}\n';
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, 'ghost.json'), manifest);
  await stageHostBuiltinGhostSeeds(desktop, releaseResources);

  const entry = path.join(root, 'relocated', 'bin', 'runtime-layout.mjs');
  await build({
    entryPoints: [fileURLToPath(new URL('./runtime-layout.mjs', import.meta.url))],
    outfile: entry, platform: 'node', format: 'esm', bundle: true,
    define: { __CINDY_HOST_RELEASE__: JSON.stringify({
      platform: process.platform, arch: process.arch, modules: process.versions.modules, version: '1.0.0',
    }) },
  });
  const bundled = await import(pathToFileURL(entry).href);
  const layout = bundled.hostRuntimeLayout();
  const { builtinGhostsDir } = layout;
  assert.equal(layout.packaged, true);
  assert.equal(bundled.hostSavedTeamsToolsEnabled(layout, '1'), false);
  assert.equal(layout.macosDiskSpaceBinary, path.join(releaseResources, 'tools', 'macos-disk-space', 'cindy-macos-disk-space.node'));
  assert.equal(builtinGhostsDir, path.join(releaseResources, 'builtin-ghosts'));
  assert.equal(fs.readFileSync(path.join(builtinGhostsDir, 'official', 'demo', 'ghost.json'), 'utf8'), manifest);
});

test('Host ESM bundles can load the shared disk-capacity reader without __filename', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-esm-disk-space-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const addon = path.join(root, 'disk-space-fixture.cjs');
  fs.writeFileSync(addon, 'module.exports = { volumeAvailableCapacityForImportantUsage: () => 123 };\n');
  const entry = path.join(root, 'idle-worktree-cleanup.mjs');
  await build({
    entryPoints: [fileURLToPath(new URL('../../desktop/src/main/worktree/idleWorktreeCleanup.ts', import.meta.url))],
    outfile: entry,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    bundle: true,
    define: { 'process.platform': JSON.stringify('darwin') },
  });
  const bundled = await import(pathToFileURL(entry).href);
  bundled.configureMacImportantCapacityNativePath(addon);
  const snapshot = await bundled.readVolumeDiskSpace(root);
  assert.ok(snapshot);
  assert.equal(snapshot.freeBytes, 123);
  assert.ok(snapshot.totalBytes > 123);
});

test('source Host exposes saved-team tools only with team mode enabled', () => {
  const layout = hostRuntimeLayout();
  assert.equal(layout.packaged, false);
  assert.equal(hostSavedTeamsToolsEnabled(layout, '1'), true);
  assert.equal(hostSavedTeamsToolsEnabled(layout, undefined), false);
});

async function sourceModeReadings(region) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-region-'));
  try {
    const probe = [
      "const { getActiveCatalog } = await import('../desktop/src/main/maker-host/active-catalog.ts');",
      "const { zeroUsageMoney } = await import('../desktop/src/shared/regionalMoney.ts');",
      "const { readProfileSettings } = await import('./src/profile-settings.mjs');",
      "const xd = getActiveCatalog().providers.find(provider => provider.id === 'xd');",
      'console.log(JSON.stringify({ embeddingModels: (xd?.embeddingModels ?? []).length, zeroCurrency: zeroUsageMoney().currency,',
      '  voiceLanguage: readProfileSettings({ dataDir: process.argv[1], ownerId: null }).voiceInput.settings.language }));',
    ].join('\n');
    const { stdout } = await exec(process.execPath, ['--import', 'tsx', '--import', './src/loaders/register-raw.mjs',
      '--input-type=module', '-e', probe, home], { cwd: hostDir, env: childEnv(home, region) });
    return JSON.parse(stdout.trim().split('\n').at(-1));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('from source the desktop modules follow CINDY_HOST_REGION, global when unset', async () => {
  const [cn, unset] = await Promise.all([sourceModeReadings('cn'), sourceModeReadings(undefined)]);
  assert.deepEqual(cn, { embeddingModels: 0, zeroCurrency: 'CNY', voiceLanguage: 'zh-CN' });
  assert.equal(unset.zeroCurrency, 'USD');
  assert.equal(unset.voiceLanguage, 'auto');
  assert.ok(unset.embeddingModels > 0, 'global keeps the unverified XD embedding models');
});

test('a release build needs --region cn or global, checked before any output is written', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-region-build-'));
  try {
    for (const args of [[], ['--region', 'dev']]) {
      const output = path.join(root, 'release');
      await assert.rejects(
        exec(process.execPath, ['scripts/build.mjs', '--output', output, ...args], { cwd: hostDir, env: childEnv(root, undefined) }),
        error => /A Host release needs --region cn or --region global/.test(error.stderr),
      );
      assert.deepEqual(fs.readdirSync(root), [], `nothing written for ${JSON.stringify(args)}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a release only takes the renderer build of its own region', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-region-web-'));
  const web = (name, ...scripts) => {
    const dir = path.join(root, name, 'assets');
    fs.mkdirSync(dir, { recursive: true });
    scripts.forEach((text, index) => fs.writeFileSync(path.join(dir, `chunk-${index}.js`), text));
    return path.dirname(dir);
  };
  try {
    const cn = web('cn', 'const e={MODE:"production",VITE_CINDY_AUTH_REGION:"cn"};', 'export const x=1;');
    assert.deepEqual(readWebRegions(cn), ['cn']);
    assert.doesNotThrow(() => assertWebRegion(cn, 'cn'));
    assert.throws(() => assertWebRegion(cn, 'global'), /is for cn, not global/);
    assert.throws(() => assertWebRegion(web('none', 'export const x=1;'), 'cn'), /Cannot read the region/);
    assert.throws(() => assertWebRegion(web('mixed', 'a={VITE_CINDY_AUTH_REGION:"cn"}', 'b={VITE_CINDY_AUTH_REGION:"global"}'), 'cn'),
      /is for cn, global, not cn/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a development Host keeps guest registration and the device directory on its own services', () => {
  const manifest = name => ({
    authApiBaseUrl: `https://auth.${name}.example.test`,
    deviceLinkApiBaseUrl: `https://device-link.${name}.example.test`,
    modelAccessApiBaseUrl: `https://model-access.${name}.example.test`,
    cdnBaseUrl: `https://cdn.${name}.example.test/cindy`,
  });
  const dev = manifest('dev');
  const production = [manifest('cn'), manifest('global')];
  validateDevelopmentEndpoints(dev, production);
  for (const other of production) {
    assert.throws(() => validateDevelopmentEndpoints({ ...dev, authApiBaseUrl: other.authApiBaseUrl + '/guest' }, production),
      /separate HTTPS development endpoint for authApiBaseUrl/);
  }
  assert.throws(() => validateDevelopmentEndpoints({ ...dev, deviceLinkApiBaseUrl: 'http://link.example.test' }, production),
    /separate HTTPS development endpoint for deviceLinkApiBaseUrl/);
});
