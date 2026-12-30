import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';
import {
  assertWindowsPeBinary,
  isSupportedHostPackageTarget,
  resolvePnpmInvocation,
  sqliteVecLipoArgs,
  stageWindowsAtomicRenameHelper,
  stageWindowsNativeHelper,
  unpackVerifiedHostPackages,
  writeHostPackageCiOutputs,
} from '../scripts/host-package-ci.ts';
import { tarExecutable } from '../../../scripts/shared/packaged-env.mts';
import { stageHostTreeObserver } from '../scripts/host-package-tree-observer.ts';
import { treeObserverTargetSupported } from './agent/wave4/maintenanceTreeObserverExecutableCore.ts';

const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const target = `${process.platform}-${process.arch}`;
const commit = '0123456789abcdef'.repeat(2) + '01234567';
const name = (region: string) => `cindy-host-unversioned-${target}-${region}`;

const observerTarget = treeObserverTargetSupported({ platform: process.platform, arch: process.arch });
const observerRel = 'resources/native/cindy-tree-observer';
const observerBuilds = new Map<string, Promise<{ file: string; sha256: string }>>();
let observerBuildRoot: Promise<string> | undefined;
after(async () => {
  if (observerBuildRoot) await rm(await observerBuildRoot, { recursive: true, force: true });
});

function builtObserver(arch: string) {
  let build = observerBuilds.get(arch);
  if (!build) {
    build = (async () => {
      observerBuildRoot ??= mkdtemp(path.join(os.tmpdir(), 'host observer build '));
      const file = path.join(await observerBuildRoot, arch, 'cindy-tree-observer');
      const staged = await stageHostTreeObserver({ destination: file, platform: process.platform, arch });
      assert.ok(staged.staged);
      return { file, sha256: staged.sha256 };
    })();
    observerBuilds.set(arch, build);
  }
  return build;
}

async function fixture(t: TestContext, strayRegion = false, observerArch: string | null = process.arch) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'host archive fixture '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = path.join(root, 'input');
  const temporary = path.join(root, 'archive staging space');
  const build = path.join(root, 'build');
  await Promise.all([mkdir(output), mkdir(temporary), mkdir(build)]);
  const observer = observerArch && observerTarget ? await builtObserver(observerArch) : null;
  const archives = [];
  for (const region of ['cn', 'global'] as const) {
    const dir = path.join(build, name(region));
    await mkdir(dir);
    const version = '1.2.3';
    const release = JSON.stringify({ region, version, platform: process.platform, arch: process.arch });
    const sums: Record<string, string> = { 'release.json': digest(release) };
    if (observer) {
      await mkdir(path.join(dir, 'resources', 'native'), { recursive: true });
      await copyFile(observer.file, path.join(dir, ...observerRel.split('/')));
      sums[observerRel] = observer.sha256;
    }
    const inventory = JSON.stringify(sums);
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
  return { temporary, sumFile, sums, unpack: () => unpackVerifiedHostPackages(output, temporary, commit) };
}

test('macOS sqlite-vec architecture verification passes the input file before the lipo action', () => {
  const file = '/host fixture/darwin-arm64/vec0.dylib';
  assert.deepEqual(sqliteVecLipoArgs(file), [file, '-verify_arch', 'arm64']);
});

test('the CI consumer returns separate archive roots for CN and Global', async t => {
  const { unpack } = await fixture(t);
  const dirs = await unpack();
  assert.notEqual(path.dirname(dirs.get('cn')!), path.dirname(dirs.get('global')!));
  for (const [region, dir] of dirs) {
    assert.deepEqual(await readdir(path.dirname(dir)), [name(region)]);
    assert.equal(JSON.parse(await readFile(path.join(dir, 'release.json'), 'utf8')).region, region);
  }
});

test('the CI consumer accepts the natively built tree observer and rejects a missing or wrong-arch one', {
  skip: !observerTarget && 'no packaged tree observer target on this platform',
}, async t => {
  const dirs = await (await fixture(t)).unpack();
  for (const dir of dirs.values()) {
    const mode = (await lstat(path.join(dir, ...observerRel.split('/')))).mode;
    assert.equal(mode & 0o777, 0o755);
  }
  await assert.rejects((await fixture(t, false, null)).unpack(), { code: 'ENOENT' });
  if (process.platform === 'darwin') {
    const other = process.arch === 'arm64' ? 'x64' : 'arm64';
    await assert.rejects((await fixture(t, false, other)).unpack(), /Packaged tree observer rejected: .*expected/);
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

function syntheticPe(machine: number, payload = 'pe') {
  const buffer = Buffer.alloc(128);
  buffer.write('MZ', 0);
  buffer.writeUInt32LE(64, 0x3c);
  buffer.writeUInt32LE(0x4550, 64);
  buffer.writeUInt16LE(machine, 68);
  buffer.write(payload, 80);
  return buffer;
}

test('Host package target list includes win32-arm64 and validates Windows PE machine per arch', () => {
  assert.equal(isSupportedHostPackageTarget('win32-arm64'), true);
  assert.equal(isSupportedHostPackageTarget('win32-x64'), true);
  assert.equal(isSupportedHostPackageTarget('linux-x64'), true);
  assert.equal(isSupportedHostPackageTarget('darwin-arm64'), true);
  assert.equal(isSupportedHostPackageTarget('win32-ia32'), false);

  const arm64Pe = syntheticPe(0xaa64);
  const x64Pe = syntheticPe(0x8664);
  assertWindowsPeBinary(arm64Pe, 'arm64', 'sqlite-vec');
  assertWindowsPeBinary(x64Pe, 'x64', 'sqlite-vec');
  assert.throws(() => assertWindowsPeBinary(x64Pe, 'arm64', 'sqlite-vec'), /must target arm64/);
  assert.throws(() => assertWindowsPeBinary(arm64Pe, 'x64', 'sqlite-vec'), /must target x64/);
  assert.throws(() => assertWindowsPeBinary(Buffer.from('not-a-pe'), 'arm64', 'sqlite-vec'), /must be a PE binary/);
});

test('Windows atomic rename helper compiles once and reuses cached binary across cn and global builds', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'host-atomic-rename-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'main.rs');
  const cacheDir = path.join(root, 'cache');
  await writeFile(source, 'fn main() {}\n');

  let compileCalls = 0;
  let version = 'rustc 1.86.0';
  const compiledTargets: string[] = [];
  const runStage = (region: string, arch: 'arm64' | 'x64' = 'arm64') => stageWindowsAtomicRenameHelper({
    source,
    destination: path.join(root, region, 'cindy-windows-atomic-rename.exe'),
    cacheDir,
    arch,
    resolveRustc: () => 'fake-rustc',
    rustcVersion: () => version,
    compile: (_rustc, args) => {
      compileCalls++;
      const targetIndex = args.indexOf('--target');
      const outputIndex = args.indexOf('-o');
      compiledTargets.push(args[targetIndex + 1]);
      writeFileSync(args[outputIndex + 1], syntheticPe(arch === 'arm64' ? 0xaa64 : 0x8664, `build-${compileCalls}`));
    },
  });

  const cn = await runStage('cn', 'arm64');
  const global = await runStage('global', 'arm64');
  assert.equal(cn.cached, false);
  assert.equal(global.cached, true);
  assert.equal(compileCalls, 1);
  assert.deepEqual(compiledTargets, ['aarch64-pc-windows-msvc']);
  assert.deepEqual(await readFile(cn.binaryPath), await readFile(global.binaryPath));

  await writeFile(path.join(cacheDir, cn.cacheKey, 'cindy-windows-atomic-rename.exe'), syntheticPe(0x8664, 'wrong-arch'));
  const recovered = await runStage('recovered', 'arm64');
  assert.equal(recovered.cached, false);
  assert.equal(compileCalls, 2);

  await writeFile(source, 'fn main() { let _ = 1; }\n');
  const afterSourceChange = await runStage('after-source', 'arm64');
  assert.equal(afterSourceChange.cached, false);
  assert.equal(compileCalls, 3);

  version = 'rustc 1.87.0';
  const afterToolchainChange = await runStage('after-rustc', 'arm64');
  assert.equal(afterToolchainChange.cached, false);
  assert.equal(compileCalls, 4);
});

test('resolvePnpmInvocation wraps JS pnpm entrypoints with node and runs native binaries directly', () => {
  const args = ['--filter', 'desktop', 'exec', 'vite', 'build'];
  const node = 'C:\\Program Files\\nodejs\\node.exe';

  for (const scriptPath of [
    '/opt/pnpm/pnpm.cjs',
    '/opt/pnpm/pnpm.mjs',
    '/opt/pnpm/pnpm.js',
    'C:\\Users\\runner\\pnpm\\PNPM.CJS',
  ]) {
    assert.deepEqual(
      resolvePnpmInvocation(scriptPath, args, node),
      [node, [scriptPath, ...args]],
      scriptPath,
    );
  }

  for (const nativePath of [
    'C:\\Users\\dev\\AppData\\Local\\pnpm\\@pnpm\\exe\\pnpm.exe',
    'C:\\Users\\dev\\AppData\\Roaming\\npm\\pnpm.cmd',
    '/usr/local/bin/pnpm',
  ]) {
    const [cmd, cmdArgs] = resolvePnpmInvocation(nativePath, args, node);
    assert.equal(cmd, nativePath, nativePath);
    assert.deepEqual(cmdArgs, args, nativePath);
    assert.notEqual(cmdArgs, args);
  }
});

test('writeHostPackageCiOutputs skips missing CI env vars and appends when configured', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'host-package-ci-outputs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archives = [
    {
      region: 'cn' as const,
      version: '1.2.3',
      file: 'cindy-host-unversioned-win32-arm64-cn.tar.gz',
      sha256: 'a'.repeat(64),
      inventorySha256: 'b'.repeat(64),
    },
    {
      region: 'global' as const,
      version: '1.2.3',
      file: 'cindy-host-unversioned-win32-arm64-global.tar.gz',
      sha256: 'c'.repeat(64),
      inventorySha256: 'd'.repeat(64),
    },
  ];

  await writeHostPackageCiOutputs({
    label: 'unversioned',
    target: 'win32-arm64',
    commit,
    archives,
    env: {},
  });
  await writeHostPackageCiOutputs({
    label: 'unversioned',
    target: 'win32-arm64',
    commit,
    archives,
    env: { GITHUB_OUTPUT: '', GITHUB_STEP_SUMMARY: '' },
  });

  const outputFile = path.join(root, 'github-output.txt');
  const summaryFile = path.join(root, 'github-summary.md');
  await writeFile(outputFile, 'existing=1\n');
  await writeFile(summaryFile, 'prev\n');

  await writeHostPackageCiOutputs({
    label: '1.2.3',
    target: 'win32-arm64',
    commit,
    archives,
    env: { GITHUB_OUTPUT: outputFile, GITHUB_STEP_SUMMARY: summaryFile },
  });

  assert.equal(
    await readFile(outputFile, 'utf8'),
    'existing=1\nartifact=cindy-host-1.2.3-win32-arm64\n',
  );
  const summary = await readFile(summaryFile, 'utf8');
  assert.ok(summary.startsWith('prev\n### Cindy Host 1.2.3 for win32-arm64\n'));
  assert.match(summary, new RegExp(`Commit \`${commit}\``));
  assert.match(summary, /cindy-host-unversioned-win32-arm64-cn\.tar\.gz/);
  assert.match(summary, /cindy-host-unversioned-win32-arm64-global\.tar\.gz/);
});

test('Windows machine ID and atomic rename helpers keep separate binaries even with identical cache inputs', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'host-native-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'main.rs');
  await writeFile(source, 'fn main() {}\n');
  const stage = (name: 'windows-atomic-rename' | 'windows-machine-id') => stageWindowsNativeHelper(name, {
    source,
    destination: path.join(root, `cindy-${name}.exe`),
    cacheDir: path.join(root, 'cache'),
    arch: 'x64',
    resolveRustc: () => 'fake-rustc',
    rustcVersion: () => 'rustc test',
    compile: (_, args) => writeFileSync(args[args.indexOf('-o') + 1], syntheticPe(0x8664, name)),
  });
  for (const name of ['windows-atomic-rename', 'windows-machine-id'] as const) {
    assert.equal((await stage(name)).cached, false);
    const hit = await stage(name);
    assert.equal(hit.cached, true);
    assert.deepEqual(await readFile(hit.binaryPath), syntheticPe(0x8664, name));
  }
});
