import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFile, chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { packagedDesktopLayout, parsePackageArgs } from '../../apps/desktop/scripts/ci/package-lib.mjs';
import {
  archiveDesktopPackage, expectedPayloads, sha256, verifyDesktopPackage,
} from '../../apps/desktop/scripts/desktop-package-ci.mts';

const commit = 'a'.repeat(40);
const version = '1.2.3';
const signing: Record<string, object> = {
  darwin: { mode: 'adhoc' }, linux: { mode: 'none' }, win32: { installerSigned: false, internalExesSigned: false },
};
type Change = { info?: (info: any) => void; sourceCommit?: string; executableMode?: number | null };
type Fixture = { work: string; output: string; options: Parameters<typeof archiveDesktopPackage>[0] };

async function fixture(platform: string, change: Change = {}): Promise<Fixture> {
  const arch = platform === 'darwin' ? 'arm64' : 'x64';
  const work = await mkdtemp(path.join(await realpath(os.tmpdir()), 'desktop package ci '));
  const packagedDir = path.join(work, 'out', `Cindy-${platform}-${arch}`);
  const layout = packagedDesktopLayout(platform, 'Cindy');
  const at = (relative: string) => path.join(packagedDir, ...relative.split('/'));
  await mkdir(at(layout.resources), { recursive: true });
  await writeFile(at(`${layout.resources}/cindy-source.json`), JSON.stringify({ sourceCommit: change.sourceCommit ?? commit }));
  if (change.executableMode !== null) {
    await mkdir(path.dirname(at(layout.executable)), { recursive: true });
    await writeFile(at(layout.executable), '#!/bin/sh\n');
    await chmod(at(layout.executable), change.executableMode ?? 0o755);
  }
  const release = path.join(work, 'release');
  await mkdir(release);
  const files = [];
  for (const [role, name] of Object.entries(expectedPayloads({ platform, arch, version }))) {
    await writeFile(path.join(release, name), `${role} payload for ${platform}`);
    files.push({ role, name, sha256: await sha256(path.join(release, name)), size: `${role} payload for ${platform}`.length });
  }
  const info = {
    schemaVersion: 2, product: 'cindy-desktop', purpose: 'ci-functional', version, versionless: false, region: 'global',
    platform, arch, platformKey: `${platform}-${arch}`, commitSha: commit, signing: signing[platform], files,
  };
  change.info?.(info);
  await writeFile(path.join(release, 'build-info.json'), JSON.stringify(info));
  const output = path.join(work, 'artifact');
  return {
    work, output,
    options: { commit, platform, arch, region: 'global', version, appName: 'Cindy', packagedDir, output, buildInfoPath: path.join(release, 'build-info.json') },
  };
}

async function withFixture(platform: string, change: Change, body: (f: Fixture) => Promise<void>) {
  const f = await fixture(platform, change);
  try {
    await body(f);
  } finally {
    await rm(f.work, { recursive: true, force: true });
  }
}

test('each CI Desktop target archives its runnable layout with the same-build update payloads', async () => {
  for (const platform of ['darwin', 'linux', 'win32']) {
    await withFixture(platform, {}, async f => {
      const index = await archiveDesktopPackage(f.options);
      const target = `${platform}-${f.options.arch}`;
      const verified = await verifyDesktopPackage(f.output, f.work, { commit, target });
      const layout = packagedDesktopLayout(platform, 'Cindy');
      assert.equal(verified.executable, path.join(verified.root, ...layout.executable.split('/')));
      assert.equal(path.basename(verified.root), `cindy-desktop-1.2.3-${target}-global`);
      assert.deepEqual(Object.fromEntries(index.payloads.map(p => [p.role, p.name])), expectedPayloads({ platform, arch: f.options.arch, version }));
      const sums = (await readFile(path.join(f.output, 'SHA256SUMS'), 'utf8')).trim().split('\n');
      assert.deepEqual(sums.map(line => line.slice(66)), [index.archive.file, index.buildInfo.file, ...index.payloads.map(p => p.name)]);
    });
  }
});

test('archiving refuses build-info or layouts that are not this unsigned CI build', async () => {
  const cases: [string, Change, RegExp][] = [
    ['linux', { info: info => { info.commitSha = 'b'.repeat(40); } }, /build-info commit/],
    ['linux', { info: info => { delete info.purpose; } }, /--ci-artifact build/],
    ['win32', { info: info => { info.files = info.files.filter((file: any) => file.role !== 'hotfix'); } }, /build-info payloads/],
    ['darwin', { info: info => { info.signing = { mode: 'developer-id+notarized' }; } }, /unsigned functional mode/],
    ['linux', { info: info => { info.files[0].sha256 = '0'.repeat(64); } }, /Payload digest: cindy-1\.2\.3-amd64\.deb/],
    ['darwin', { executableMode: null }, /ENOENT.*Cindy\.app[\\/]Contents[\\/]MacOS[\\/]Cindy/],
  ];
  for (const [platform, change, expected] of cases) {
    await withFixture(platform, change, f => assert.rejects(archiveDesktopPackage(f.options), expected));
  }
});

test('verification rejects tampered, mislabelled or non-runnable Desktop packages', async () => {
  const tamper: [string, Change, (f: Fixture) => Promise<unknown>, RegExp][] = [
    ['linux', {}, f => appendFile(path.join(f.output, 'cindy-1.2.3-amd64.deb'), 'x'), /Digest: cindy-1\.2\.3-amd64\.deb/],
    ['win32', {}, f => appendFile(path.join(f.output, 'SHA256SUMS'), 'extra\n'), /SHA256SUMS does not match/],
    ['darwin', { sourceCommit: 'c'.repeat(40) }, async () => undefined, /cindy-source\.json commit/],
  ];
  if (process.platform !== 'win32') tamper.push(['linux', { executableMode: 0o644 }, async () => undefined, /lost its execute bit/]);
  for (const [platform, change, mutate, expected] of tamper) {
    await withFixture(platform, change, async f => {
      await archiveDesktopPackage(f.options);
      await mutate(f);
      await assert.rejects(verifyDesktopPackage(f.output, f.work, { commit, target: `${platform}-${f.options.arch}` }), expected);
    });
  }
  await withFixture('linux', {}, async f => {
    await archiveDesktopPackage(f.options);
    await assert.rejects(verifyDesktopPackage(f.output, f.work, { commit: 'd'.repeat(40), target: 'linux-x64' }), /Desktop package commit/);
  });
});

test('CI artifact packaging requires an explicit release identity and the unsigned pinned build', () => {
  const ci = ['--platform', 'linux', '--arch', 'x64', '--region', 'global', '--version', '1.2.3', '--vendors', 'pinned', '--skip-smoke', '--no-sign', '--ci-artifact'];
  const host = { platform: 'linux', arch: 'x64' };
  assert.equal(parsePackageArgs(ci, host).ciArtifact, true);
  const without = (flag: string, values = 0) => ci.filter((_, i) => i < ci.indexOf(flag) || i > ci.indexOf(flag) + values);
  const swap = (flag: string, value: string) => ci.map((arg, i) => (ci[i - 1] === flag ? value : arg));
  for (const argv of [without('--no-sign'), without('--skip-smoke'), without('--arch', 1), swap('--version', '0.0.0'),
    swap('--version', 'patch'), swap('--region', 'dev'), swap('--vendors', 'latest')]) {
    assert.throws(() => parsePackageArgs(argv, host), /--ci-artifact 需要/, argv.join(' '));
  }
});

test('packaged smoke resolves the same executable entry and fails before launching when it is missing', async () => {
  const empty = await mkdtemp(path.join(await realpath(os.tmpdir()), 'desktop smoke '));
  try {
    const smoke = fileURLToPath(new URL('../../apps/desktop/scripts/smoke-packaged.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [smoke, '--platform=darwin', '--arch=arm64', `--out-dir=${empty}`, '--app-name=Cindy'], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(`packaged Desktop executable not found: ${path.join(empty, 'Cindy.app', 'Contents', 'MacOS', 'Cindy')}`), result.stderr);
  } finally {
    await rm(empty, { recursive: true, force: true });
  }
});
