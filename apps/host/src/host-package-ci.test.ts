import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { sqliteVecLipoArgs, unpackVerifiedHostPackages } from '../scripts/host-package-ci.ts';
import { tarExecutable } from '../../../scripts/shared/packaged-env.mts';

const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const target = `${process.platform}-${process.arch}`;
const commit = '0123456789abcdef'.repeat(2) + '01234567';
const name = (region: string) => `cindy-host-unversioned-${target}-${region}`;

async function fixture(t: TestContext, strayRegion = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'host archive fixture '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = path.join(root, 'input');
  const temporary = path.join(root, 'archive staging space');
  const build = path.join(root, 'build');
  await Promise.all([mkdir(output), mkdir(temporary), mkdir(build)]);
  const archives = [];
  for (const region of ['cn', 'global'] as const) {
    const dir = path.join(build, name(region));
    await mkdir(dir);
    const version = '1.2.3';
    const release = JSON.stringify({ region, version, platform: process.platform, arch: process.arch });
    const files: Record<string, string> = { 'release.json': digest(release) };
    if (process.platform === 'win32') {
      const addon = 'resources/windows-process-job/cindy-windows-process-job.node';
      const bytes = `synthetic addon for ${region}`;
      await mkdir(path.dirname(path.join(dir, addon)), { recursive: true });
      await writeFile(path.join(dir, addon), bytes);
      files[addon] = digest(bytes);
    }
    const inventory = JSON.stringify(files);
    await writeFile(path.join(dir, 'release.json'), release);
    await writeFile(path.join(dir, 'SHA256SUMS.json'), inventory);
    const file = `${name(region)}.tar.gz`;
    const archive = path.join(output, file);
    const members = [name(region)];
    if (region === 'global' && strayRegion) {
      await writeFile(path.join(build, name('cn'), 'release.json'), 'unaudited CN file from Global archive');
      members.push(name('cn'));
    }
    execFileSync(tarExecutable(), ['-czf', archive, ...members], { cwd: build });
    archives.push({ region, version, file, sha256: digest(await readFile(archive)), inventorySha256: digest(inventory) });
  }
  const sums = archives.map(archive => `${archive.sha256}  ${archive.file}\n`).join('');
  const sumFile = path.join(output, 'SHA256SUMS');
  await writeFile(path.join(output, 'host-package-index.json'), JSON.stringify({ commit, target, label: 'unversioned', archives }));
  await writeFile(sumFile, sums);
  const probes: string[] = [];
  const unpack = () => unpackVerifiedHostPackages(output, temporary, commit, (addon, dir) => {
    const region = path.basename(dir).split('-').at(-1)!;
    assert.equal(addon, path.join(dir, 'resources', 'windows-process-job', 'cindy-windows-process-job.node'));
    assert.equal(readFileSync(addon, 'utf8'), `synthetic addon for ${region}`);
    probes.push(region);
  });
  return { temporary, sumFile, sums, unpack, probes };
}

test('macOS sqlite-vec architecture verification passes the input file before the lipo action', () => {
  const file = '/host fixture/darwin-arm64/vec0.dylib';
  assert.deepEqual(sqliteVecLipoArgs(file), [file, '-verify_arch', 'arm64']);
});

test('the CI consumer returns separate archive roots for CN and Global', async t => {
  const { unpack, probes } = await fixture(t);
  const dirs = await unpack();
  assert.deepEqual(probes, process.platform === 'win32' ? ['cn', 'global'] : []);
  assert.notEqual(path.dirname(dirs.get('cn')!), path.dirname(dirs.get('global')!));
  for (const [region, dir] of dirs) {
    assert.deepEqual(await readdir(path.dirname(dir)), [name(region)]);
    assert.equal(JSON.parse(await readFile(path.join(dir, 'release.json'), 'utf8')).region, region);
  }
});

test('the CI consumer rejects a second region in a fully checksummed archive', async t => {
  const { unpack } = await fixture(t, true);
  await assert.rejects(unpack(), /Unexpected archive root for global/);
});

test('the CI consumer rejects a mutated compatibility checksum before extraction', async t => {
  const { unpack, sumFile, sums, temporary } = await fixture(t);
  await writeFile(sumFile, sums.replace(/^./, digit => digit === '0' ? '1' : '0'));
  await assert.rejects(unpack(), /SHA256SUMS does not match the archive index/);
  assert.deepEqual(await readdir(temporary), []);
});
