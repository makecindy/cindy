import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  assertPinnedRuntimeAsset,
  assetDigestMatchesUpstream,
  ensurePiThemeAssets,
  extractArchive,
  flattenExtractedDir,
  hasPiThemeAssets,
  prepareExtractedPiDist,
  requiredDirDistFiles,
  readCachedAssetDigest,
  resolveTarExecutable,
} from '../../tools/pi/update.mjs';
import { isValidDirDist } from '../ensure-agent-binaries.mjs';
import { verifyDirDistManifest, writeDirDistManifest } from '../../tools/shared/dir-dist-manifest.mjs';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-pi-layout-'));
}

test('Pi updater accepts the flat Windows release layout', (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const exe = path.join(dir, 'pi.exe');
  fs.writeFileSync(exe, Buffer.alloc(4096));
  fs.mkdirSync(path.join(dir, 'theme'));
  assert.equal(flattenExtractedDir(dir, 'pi.exe'), exe);
  assert.ok(fs.existsSync(path.join(dir, 'theme')));
});

test('Pi updater still flattens the nested Unix release layout', (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nested = path.join(dir, 'pi');
  fs.mkdirSync(nested);
  fs.writeFileSync(path.join(nested, 'pi'), Buffer.alloc(4096));
  fs.mkdirSync(path.join(nested, 'theme'));
  assert.equal(flattenExtractedDir(dir, 'pi'), path.join(dir, 'pi'));
  assert.ok(fs.statSync(path.join(dir, 'pi')).isFile());
  assert.ok(fs.statSync(path.join(dir, 'theme')).isDirectory());
});

test('Pi requires Photon beside the executable even when the directory matches its manifest', (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const exe = path.join(dir, 'pi.exe');
  fs.writeFileSync(exe, Buffer.alloc(4096));
  ensurePiThemeAssets(dir);
  writeDirDistManifest(dir);
  assert.equal(verifyDirDistManifest(dir), true);
  assert.equal(isValidDirDist(dir, exe, requiredDirDistFiles), false);
  assert.throws(() => prepareExtractedPiDist(dir, 'pi.exe'), /missing required file: .*photon_rs_bg\.wasm/);

  fs.writeFileSync(path.join(dir, 'photon_rs_bg.wasm'), Buffer.from('0061736d01000000', 'hex'));
  prepareExtractedPiDist(dir, 'pi.exe');
  writeDirDistManifest(dir);
  assert.equal(isValidDirDist(dir, exe, requiredDirDistFiles), true);
});

test('Pi updater supplies fallback themes when an archive omits them', (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(hasPiThemeAssets(dir), false);
  ensurePiThemeAssets(dir);
  assert.equal(hasPiThemeAssets(dir), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'theme', 'dark.json'), 'utf8')).name, 'dark');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'theme', 'light.json'), 'utf8')).name, 'light');

  fs.writeFileSync(path.join(dir, 'theme', 'dark.json'), '{"name":"custom"}');
  ensurePiThemeAssets(dir);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'theme', 'dark.json'), 'utf8')).name, 'custom');
});

test('Pi updater extracts tar.gz archives streamed to the system tar', async (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const inputDir = path.join(root, 'input');
  const outputDir = path.join(root, 'output');
  fs.mkdirSync(path.join(inputDir, 'pi'), { recursive: true });
  fs.mkdirSync(outputDir);
  fs.writeFileSync(path.join(inputDir, 'pi', 'pi'), 'pi-fixture');

  const created = spawnSync('tar', ['-czf', 'fixture.tar.gz', '-C', 'input', 'pi'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(created.status, 0, created.stderr || created.error?.message);

  await extractArchive(path.join(root, 'fixture.tar.gz'), outputDir);

  assert.equal(fs.readFileSync(path.join(outputDir, 'pi', 'pi'), 'utf8'), 'pi-fixture');
});

test('resolveTarExecutable prefers System32 tar.exe on win32 and falls back cleanly', () => {
  assert.equal(
    resolveTarExecutable('win32', {}, (candidate) => candidate === 'C:\\Windows\\System32\\tar.exe'),
    'C:\\Windows\\System32\\tar.exe',
  );
  assert.equal(
    resolveTarExecutable(
      'win32',
      { SystemRoot: 'D:\\WINNT' },
      (candidate) => candidate === 'D:\\WINNT\\System32\\tar.exe',
    ),
    'D:\\WINNT\\System32\\tar.exe',
  );
  assert.equal(
    resolveTarExecutable(
      'win32',
      { SYSTEMROOT: 'E:\\Windows' },
      (candidate) => candidate === 'E:\\Windows\\System32\\tar.exe',
    ),
    'E:\\Windows\\System32\\tar.exe',
  );
  assert.equal(
    resolveTarExecutable('win32', { SystemRoot: 'C:\\Windows' }, () => false),
    'tar',
  );
  assert.equal(resolveTarExecutable('darwin', { SystemRoot: 'C:\\Windows' }, () => true), 'tar');
  assert.equal(resolveTarExecutable('linux', { SystemRoot: 'C:\\Windows' }, () => true), 'tar');
});

test('Pi updater extracts Windows ZIP archives without dropping the first entry', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows tar ZIP behavior');
  const root = tempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const inputDir = path.join(root, 'input');
  const outputDir = path.join(root, 'output');
  fs.mkdirSync(path.join(inputDir, 'theme'), { recursive: true });
  fs.mkdirSync(outputDir);
  fs.writeFileSync(path.join(inputDir, 'pi.exe'), 'pi-fixture');
  fs.writeFileSync(path.join(inputDir, 'theme', 'dark.json'), '{"name":"dark"}');

  const created = spawnSync(
    resolveTarExecutable(),
    ['-a', '-cf', 'fixture.zip', '-C', 'input', 'pi.exe', 'theme'],
    {
      cwd: root,
      encoding: 'utf8',
    },
  );
  assert.equal(created.status, 0, created.stderr || created.error?.message);
  const zipPath = path.join(root, 'fixture.zip');
  assert.deepEqual(fs.readFileSync(zipPath).subarray(0, 4), Buffer.from([0x50, 0x4b, 0x03, 0x04]));

  await extractArchive(zipPath, outputDir);

  assert.equal(fs.readFileSync(path.join(outputDir, 'pi.exe'), 'utf8'), 'pi-fixture');
  assert.equal(
    fs.readFileSync(path.join(outputDir, 'theme', 'dark.json'), 'utf8'),
    '{"name":"dark"}',
  );
});

test('Pi updater rejects unreadable archives through the returned promise', async (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const outputDir = path.join(root, 'output');
  fs.mkdirSync(outputDir);

  await assert.rejects(
    extractArchive(path.join(root, 'missing.tar.gz'), outputDir),
    { code: 'ENOENT' },
  );
});

test('Pi updater rejects corrupt streamed archives', async (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const archive = path.join(root, 'corrupt.tar.gz');
  const outputDir = path.join(root, 'output');
  fs.writeFileSync(archive, Buffer.alloc(4 * 1024 * 1024, 0x61));
  fs.mkdirSync(outputDir);

  await assert.rejects(extractArchive(archive, outputDir));
});

test('Pi release pin covers every supported desktop architecture', () => {
  const pin = JSON.parse(fs.readFileSync(new URL('../../tools/pi/latest.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(pin.runtimeAssets).sort(), [
    'darwin-arm64',
    'darwin-x64',
    'linux-arm64',
    'linux-x64',
    'win32-arm64',
    'win32-x64',
  ]);
});

test('Pi updater re-verifies same-tag asset digest so a swapped upstream asset is not promoted from stale cache', (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const digest = 'c'.repeat(64);
  fs.writeFileSync(path.join(dir, '.asset-digest.bin'), `sha256:${digest}\n`);

  assert.equal(readCachedAssetDigest(dir), digest);
  assert.equal(readCachedAssetDigest(tempDir()), null);

  const asset = { digest: `sha256:${digest}` };
  assert.equal(assetDigestMatchesUpstream(readCachedAssetDigest(dir), asset), true);
  assert.equal(assetDigestMatchesUpstream(readCachedAssetDigest(dir), { digest: `sha256:${'d'.repeat(64)}` }), false);
  assert.equal(assetDigestMatchesUpstream(null, asset), false);
  assert.equal(assetDigestMatchesUpstream(digest, { digest: undefined }), false);
});

test('Pi updater rejects mutable release metadata that differs from the reviewed pin', () => {
  const cache = {
    version: '1.2.3',
    runtimeAssets: {
      'darwin-arm64': { url: 'https://example.test/pi.tgz', sha256: 'a'.repeat(64) },
    },
  };
  const matching = {
    assets: [{
      name: 'pi-darwin-arm64.tar.gz',
      browser_download_url: 'https://example.test/pi.tgz',
      digest: `sha256:${'a'.repeat(64)}`,
    }],
  };
  assert.doesNotThrow(() => assertPinnedRuntimeAsset(
    cache, matching, '1.2.3', 'darwin-arm64', 'pi-darwin-arm64.tar.gz',
  ));
  const changed = structuredClone(matching);
  changed.assets[0].digest = `sha256:${'b'.repeat(64)}`;
  assert.throws(
    () => assertPinnedRuntimeAsset(cache, changed, '1.2.3', 'darwin-arm64', 'pi-darwin-arm64.tar.gz'),
    /does not match pin/,
  );
});
