import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { appendFile, chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { serveRetainedMacUpdate, verifyRetainedCandidate } from '../packaged-attach/upgrade/candidate.ts';
import { VitePlugin } from '@electron-forge/plugin-vite';
import { serializeCiVitePackaging } from '../../apps/desktop/scripts/ci/forge-ci-vite.ts';
import {
  artifactRelDir, assertCiArtifactEnvironment, fillArtifactDir, packagedDesktopLayout, parsePackageArgs, resetArtifactDir,
} from '../../apps/desktop/scripts/ci/package-lib.mjs';
import {
  archiveDesktopPackage, DESKTOP_PACKAGE_INDEX, desktopPackageName, expectedPayloads, runWithPackageWatchdog, sha256, verifyDesktopPackage,
} from '../../apps/desktop/scripts/desktop-package-ci.mts';
import { tarExecutable } from '../shared/packaged-env.mts';

test('CI Vite packaging serializes the actual Forge prePackage groups and preserves other modes', async () => {
  const directory = await mkdtemp(path.join(await realpath(os.tmpdir()), 'desktop vite groups '));
  try {
    for (const enabled of [false, true]) {
      const plugin = new VitePlugin({ concurrent: !enabled, build: [], renderer: [] });
      plugin.setDirectories(directory);
      await mkdir(path.join(directory, '.vite'));
      const original = plugin.getHooks().prePackage;
      assert.ok(Array.isArray(original));
      const configured = serializeCiVitePackaging(plugin, enabled).getHooks().prePackage;
      assert.ok(Array.isArray(configured));
      assert.equal(Reflect.get(configured[0], '__hookName'), Reflect.get(original[0], '__hookName'));
      const taskWrapper = {
        newListr: (tasks: { title: string }[], options: { concurrent: boolean }) => ({ tasks, options }),
      };
      const result = await Reflect.apply(configured[0], taskWrapper, []);
      assert.equal(result.options.concurrent, !enabled);
      assert.deepEqual(result.tasks.map((task: { title: string }) => task.title), [
        'Building main and preload targets...', 'Building renderer targets...',
      ]);
      for (const task of result.tasks) {
        const nested = await task.task(null, taskWrapper);
        assert.equal(nested.options.concurrent, !enabled);
      }
      assert.equal(await readFile(path.join(directory, '.vite')).catch(error => error.code), 'ENOENT');
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('package watchdog resets on stdout and stderr activity and propagates failure', { skip: process.platform === 'win32' }, async () => {
  const diagnose = () => assert.fail('Active packaging must not run diagnostics');
  const run = (source: string) => runWithPackageWatchdog(process.execPath, ['-e', source], process.cwd(), process.env, 1000, diagnose);
  await run('let count = 0; const timer = setInterval(() => { (count % 2 ? process.stderr : process.stdout).write("progress\\n"); if (++count === 6) clearInterval(timer); }, 250)');
  await assert.rejects(run('process.exit(7)'), /failed: 7/);
});

test('package watchdog reports silence once and terminates the stalled process group', { skip: process.platform === 'win32' }, async () => {
  const sampled: number[] = [];
  await assert.rejects(runWithPackageWatchdog(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], process.cwd(), process.env, 500,
    pid => sampled.push(pid)), /stalled: no output/);
  assert.equal(sampled.length, 1);
});

const commit = 'a'.repeat(40);
const version = '1.2.3';
const signing: Record<string, object> = {
  darwin: { mode: 'adhoc' }, linux: { mode: 'none' }, win32: { installerSigned: false, internalExesSigned: false },
};
type Change = { info?: (info: any) => void; sourceCommit?: string; executableMode?: number | null };
type Fixture = { work: string; output: string; options: Parameters<typeof archiveDesktopPackage>[0] };

async function fixture(platform: string, change: Change = {}, archOverride?: string): Promise<Fixture> {
  const arch = archOverride ?? (platform === 'darwin' ? 'arm64' : 'x64');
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

const run = (cmd: string, args: string[], cwd: string) => assert.equal(spawnSync(cmd, args, { cwd }).status, 0, `${cmd} ${args.join(' ')}`);

async function rewriteIndex(f: Fixture, edit: (index: any) => unknown) {
  const file = path.join(f.output, DESKTOP_PACKAGE_INDEX);
  const index = JSON.parse(await readFile(file, 'utf8'));
  await edit(index);
  await writeFile(file, JSON.stringify(index));
  const listed = [[index.archive.sha256, index.archive.file], [index.buildInfo.sha256, index.buildInfo.file],
    ...index.payloads.map((p: any) => [p.sha256, p.name])];
  await writeFile(path.join(f.output, 'SHA256SUMS'), listed.map(([digest, name]) => `${digest}  ${name}\n`).join(''));
  return index;
}

async function withFixture(platform: string, change: Change, body: (f: Fixture) => Promise<void>, archOverride?: string) {
  const f = await fixture(platform, change, archOverride);
  try {
    await body(f);
  } finally {
    await rm(f.work, { recursive: true, force: true });
  }
}

test('each CI Desktop target archives its runnable layout with the same-build update payloads', async () => {
  for (const [platform, arch] of [['darwin', 'arm64'], ['linux', 'x64'], ['win32', 'x64'], ['win32', 'arm64']] as const) {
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
    }, arch);
  }
});

test('a retained upgrade candidate matches its pinned acquisition, index and runnable archive', async () => {
  await withFixture('darwin', {}, async f => {
    const index = await archiveDesktopPackage(f.options);
    const acquired = { repository: 'test/repo', workflow: 'desktop-package', runId: '2', artifactId: '8', channel: 'release' };
    const pin = { ...acquired, version, commit, target: index.target, region: index.region,
      archiveSha256: index.archive.sha256, indexSha256: await sha256(path.join(f.output, DESKTOP_PACKAGE_INDEX)) };
    const verify = (change: Partial<typeof pin>) => verifyRetainedCandidate(f.output, f.work, { ...pin, ...change }, acquired);
    assert.deepEqual((await verify({})).index.payloads, index.payloads);
    await assert.rejects(verify({ artifactId: '7' }), /artifact source/);
    await assert.rejects(verify({ indexSha256: '0'.repeat(64) }), /package index/);
    await assert.rejects(verify({ archiveSha256: '0'.repeat(64) }), /package archive/);
    const pinned = { ...pin, get indexSha256() {
      writeFileSync(path.join(f.output, DESKTOP_PACKAGE_INDEX), JSON.stringify({ ...index, version: '0.0.0' }));
      return pin.indexSha256;
    } };
    const delivery = await serveRetainedMacUpdate(f.output, f.work, pinned, acquired);
    try {
      const manifest = await (await fetch(delivery.baseUrl + '/manifest-darwin-arm64.json')).json();
      const { size, sha256 } = index.payloads.find(p => p.role === 'installer')!;
      assert.deepEqual(manifest.app.hotfix, { file: 'payload.zip', size, sha256 });
      assert.equal(await (await fetch(delivery.baseUrl + '/payload.zip')).text(), 'installer payload for darwin');
    } finally { await delivery.close(); }
  });
});

test('archiving refuses build-info or layouts that are not this unsigned CI build', async () => {
  const cases: [string, Change, RegExp][] = [
    ['linux', { info: info => { info.commitSha = 'b'.repeat(40); } }, /build-info commit/],
    ['linux', { info: info => { delete info.purpose; } }, /--ci-artifact build/],
    ['win32', { info: info => { info.files = info.files.filter((file: any) => file.role !== 'hotfix'); } }, /Payload count/],
    ['linux', { info: info => { info.files.push({ ...info.files[0] }); } }, /Payload count/],
    ['linux', { info: info => { info.files[0].name = 'cindy-1.2.3-x86_64.deb'; } }, /Payload installer/],
    ['win32', { executableMode: null, info: info => { info.files = info.files.map((file: any) => ({ ...file, role: 'installer' })); } },
      /Payload roles must be unique/],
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
    ['win32', {}, f => rewriteIndex(f, index => { index.payloads = index.payloads.map((p: any) => ({ ...p, role: 'hotfix' })); }),
      /Payload roles must be unique/],
    ['linux', {}, async f => {
      const index = await rewriteIndex(f, () => undefined);
      const extracted = path.join(f.work, 'extra root');
      await mkdir(extracted);
      run(tarExecutable(), ['-xzf', path.join(f.output, index.archive.file)], extracted);
      await writeFile(path.join(extracted, 'second-root.txt'), 'extra');
      run(tarExecutable(), ['-czf', path.join(f.output, index.archive.file), index.entry.root, 'second-root.txt'], extracted);
      await rewriteIndex(f, async next => { next.archive.sha256 = await sha256(path.join(f.output, next.archive.file)); });
    }, /Archive must contain only cindy-desktop-1\.2\.3-linux-x64-global\//],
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
    swap('--version', '00.0.0'), swap('--version', '01.2.3'), swap('--version', '1.02.3'),
    swap('--version', 'patch'), swap('--region', 'dev'), swap('--vendors', 'latest')]) {
    assert.throws(() => parsePackageArgs(argv, host), /--ci-artifact 需要/, argv.join(' '));
  }
  assert.equal(parsePackageArgs(swap('--version', '0.0.1'), host).versionSpec, '0.0.1');
  const winArmCi = ['--platform', 'win32', '--arch', 'arm64', '--region', 'global', '--version', '1.2.3', '--vendors', 'pinned', '--skip-smoke', '--no-sign', '--ci-artifact'];
  assert.deepEqual(parsePackageArgs(winArmCi, { platform: 'win32', arch: 'arm64' }).archs, ['arm64']);
  assert.equal(desktopPackageName({ version: '1.2.3', platform: 'win32', arch: 'arm64', region: 'global' }), 'cindy-desktop-1.2.3-win32-arm64-global');
  for (const zero of ['0.0.0', '00.0.0', '0.00.0']) {
    assert.throws(() => desktopPackageName({ version: zero, platform: 'linux', arch: 'x64', region: 'global' }), /explicit nonzero version/);
  }
});

test('CI packaging stages into its own directory and leaves release artifacts in place when it succeeds or fails', async () => {
  const release = await mkdtemp(path.join(await realpath(os.tmpdir()), 'desktop release '));
  try {
    const identity = { region: 'global', version, versionless: false, platformKey: 'linux-x64' };
    assert.equal(artifactRelDir(identity), 'artifacts/global/1.2.3/linux-x64');
    const formal = path.join(release, ...artifactRelDir(identity).split('/'), 'cindy-1.2.3-amd64.deb');
    await mkdir(path.dirname(formal), { recursive: true });
    await writeFile(formal, 'release payload');
    for (const fails of [false, true]) {
      const staging = resetArtifactDir(release, { ...identity, ciArtifact: true });
      assert.equal(staging, path.join(release, 'ci-artifacts', 'global', '1.2.3', 'linux-x64'));
      const finish = fillArtifactDir(staging, async () => {
        await writeFile(path.join(staging, 'cindy-1.2.3-amd64.deb'), 'functional payload');
        if (fails) throw new Error('forge failed');
        return 'finished';
      });
      if (fails) await assert.rejects(finish, /forge failed/);
      else assert.equal(await finish, 'finished');
      assert.equal(await readFile(formal, 'utf8'), 'release payload');
      assert.equal(await readFile(path.join(staging, 'cindy-1.2.3-amd64.deb'), 'utf8').catch(() => null), fails ? null : 'functional payload');
    }
  } finally {
    await rm(release, { recursive: true, force: true });
  }
});

test('CI packaging refuses to start outside Actions or with env files Vite would read', async () => {
  const desktop = await mkdtemp(path.join(await realpath(os.tmpdir()), 'desktop env '));
  try {
    await writeFile(path.join(desktop, '.env.example'), 'SENTINEL=template');
    assert.doesNotThrow(() => assertCiArtifactEnvironment({ GITHUB_ACTIONS: 'true' }, desktop));
    assert.throws(() => assertCiArtifactEnvironment({}, desktop), /只能在 GitHub Actions 中使用/);
    for (const name of ['.env', '.env.production.local']) {
      await writeFile(path.join(desktop, name), 'SENTINEL=1');
      assert.throws(() => assertCiArtifactEnvironment({ GITHUB_ACTIONS: 'true' }, desktop), new RegExp(`拒绝构建.*\\${name}`));
      await rm(path.join(desktop, name));
    }
  } finally {
    await rm(desktop, { recursive: true, force: true });
  }
});

test('packaged app names are any single safe path component', () => {
  assert.equal(packagedDesktopLayout('darwin', 'Cindy Preview').executable, 'Cindy Preview.app/Contents/MacOS/Cindy Preview');
  assert.equal(packagedDesktopLayout('win32', 'Cindy-Dev').executable, 'Cindy-Dev.exe');
  for (const name of ['', '.', '..', 'a/b', 'a\\b', 'a\u0007b']) {
    assert.throws(() => packagedDesktopLayout('linux', name), /非法 app 名/, JSON.stringify(name));
  }
});

test('packaged smoke resolves the same executable entry and fails before launching when it is missing', async () => {
  const empty = await mkdtemp(path.join(await realpath(os.tmpdir()), 'desktop smoke '));
  try {
    const smoke = fileURLToPath(new URL('../../apps/desktop/scripts/smoke-packaged.mjs', import.meta.url));
    for (const name of ['Cindy', 'Cindy Preview']) {
      const result = spawnSync(process.execPath, [smoke, '--platform=darwin', '--arch=arm64', `--out-dir=${empty}`, `--app-name=${name}`], { encoding: 'utf8' });
      assert.equal(result.status, 1);
      assert.ok(result.stderr.includes(`packaged Desktop executable not found: ${path.join(empty, `${name}.app`, 'Contents', 'MacOS', name)}`), result.stderr);
    }
  } finally {
    await rm(empty, { recursive: true, force: true });
  }
});

test('Windows tar resolution prefers System32 tar.exe and falls back when absent', () => {
  const seen: string[] = [];
  assert.equal(tarExecutable('win32', { SystemRoot: 'D:\\WINNT' }, file => { seen.push(file); return true; }), 'D:\\WINNT\\System32\\tar.exe');
  assert.equal(tarExecutable('win32', { SYSTEMROOT: 'E:\\Windows' }, file => { seen.push(file); return true; }), 'E:\\Windows\\System32\\tar.exe');
  assert.equal(tarExecutable('win32', { SystemRoot: '   ', SYSTEMROOT: 'D:\\WINNT' }, file => { seen.push(file); return file === 'D:\\WINNT\\System32\\tar.exe'; }), 'D:\\WINNT\\System32\\tar.exe');
  assert.equal(tarExecutable('win32', { SystemRoot: '   ', SYSTEMROOT: '\t', systemroot: '  F:\\Win  ' }, file => { seen.push(file); return file === 'F:\\Win\\System32\\tar.exe'; }), 'F:\\Win\\System32\\tar.exe');
  assert.equal(tarExecutable('win32', { systemroot: 'G:\\Win' }, file => { seen.push(file); return file === 'G:\\Win\\System32\\tar.exe'; }), 'G:\\Win\\System32\\tar.exe');
  assert.equal(tarExecutable('win32', {}, file => { seen.push(file); return true; }), 'C:\\Windows\\System32\\tar.exe');
  assert.equal(tarExecutable('win32', { SystemRoot: '  ' }, file => { seen.push(file); return true; }), 'C:\\Windows\\System32\\tar.exe');
  assert.equal(tarExecutable('win32', { SystemRoot: 'C:\\Windows' }, () => false), 'tar');
  assert.equal(tarExecutable('linux', { SystemRoot: 'C:\\Windows' }, () => true), 'tar');
  assert.equal(tarExecutable('darwin', { SystemRoot: 'C:\\Windows' }, () => true), 'tar');
  assert.deepEqual(seen, [
    'D:\\WINNT\\System32\\tar.exe',
    'E:\\Windows\\System32\\tar.exe',
    'D:\\WINNT\\System32\\tar.exe',
    'F:\\Win\\System32\\tar.exe',
    'G:\\Win\\System32\\tar.exe',
    'C:\\Windows\\System32\\tar.exe',
    'C:\\Windows\\System32\\tar.exe',
  ]);
});
