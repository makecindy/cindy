import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { access, chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { createPackage } from '@electron/asar';
import { FuseV1Options } from '@electron/fuses';
import ts from 'typescript';
import { packagedDesktopLayout } from '../../apps/desktop/scripts/ci/package-lib.mjs';
import {
  assembleNativeAbiReport, bundleHostProbe, checkNativeAbiReport, checkProbeReport, checkWrongAbi, packageProbe, packageRelative, readPackagedFile, runHostProbe, scanHelpers, shouldWriteLifecycleReceipt, writeLifecycleReceipt,
  type HelperScan, type NativeAbiFacts, type NativeAbiReport, type PackagedBinary, type WrongAbiResult,
} from '../../apps/desktop/scripts/package-native-abi.mts';
import { describeBinary, type NativeAbiProbeReport } from '../../apps/desktop/src/main/localDb/nativeAbiProbe.ts';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const target = `${process.platform}-${process.arch}`;
const vecName = process.platform === 'win32' ? 'vec0.dll' : process.platform === 'darwin' ? 'vec0.dylib' : 'vec0.so';
const vecSource = path.join(repo, 'apps/desktop/native/sqlite-vec', target, vecName);
const vecIsLfsPointer = existsSync(vecSource) && readFileSync(vecSource).subarray(0, 24).toString('latin1') === 'version https://git-lfs.';
const sqliteAddon = createRequire(path.join(repo, 'package.json')).resolve('better-sqlite3/build/Release/better_sqlite3.node');
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const nodeMessage = (compiled: string, required: string) => `The module '/x/better_sqlite3.node'\nwas compiled against a different Node.js version using\nNODE_MODULE_VERSION ${compiled}. This version of Node.js requires\nNODE_MODULE_VERSION ${required}. Please try re-compiling or re-installing\nthe module.`;

async function withTemp(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'native abi '));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

async function hostFixture(dir: string) {
  const root = path.join(dir, 'host');
  await mkdir(path.join(root, 'bin'), { recursive: true });
  await mkdir(path.join(root, 'resources', 'native'), { recursive: true });
  await symlink(path.join(repo, 'node_modules'), path.join(root, 'node_modules'), 'junction');
  await copyFile(vecSource, path.join(root, 'resources', 'native', vecName));
  return root;
}

const elf = (machine: number, marker = '') => {
  const bytes = Buffer.concat([Buffer.alloc(64), Buffer.from(marker, 'latin1')]);
  bytes.writeUInt32BE(0x7f454c46, 0);
  bytes.writeUInt16LE(machine, 0x12);
  return bytes;
};
const thinMacho = (cpu: number) => {
  const bytes = Buffer.alloc(32);
  bytes.writeUInt32LE(0xfeedfacf, 0);
  bytes.writeInt32LE(cpu, 4);
  return bytes;
};
const thinMacho32 = (cpu: number) => {
  const bytes = Buffer.alloc(28);
  bytes.writeUInt32LE(0xfeedface, 0);
  bytes.writeInt32LE(cpu, 4);
  return bytes;
};
const fatMacho = (cpus: number[], length = 8 + cpus.length * 20, magic = 0xcafebabe) => {
  const stride = magic === 0xcafebabf ? 32 : 20;
  const bytes = Buffer.alloc(length);
  bytes.writeUInt32BE(magic, 0);
  bytes.writeUInt32BE(cpus.length, 4);
  cpus.forEach((cpu, index) => { if (8 + index * stride + 4 <= length) bytes.writeInt32BE(cpu, 8 + index * stride); });
  return bytes;
};
const fatMacho64 = (cpus: number[], length = 8 + cpus.length * 32) => fatMacho(cpus, length, 0xcafebabf);
const pe = (machine: number, signature = 0x4550) => {
  const bytes = Buffer.alloc(0x90);
  bytes.write('MZ', 0, 'latin1');
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.writeUInt32LE(signature, 0x80);
  bytes.writeUInt16LE(machine, 0x84);
  return bytes;
};

test('binary headers report format, every architecture and the addon ABI marker', () => {
  assert.deepEqual(describeBinary(elf(0x3e, 'node_register_module_v133')), { format: 'elf', arches: ['x64'], abi: { kind: 'node', modules: '133' } });
  assert.deepEqual(describeBinary(elf(0xb7, 'napi_register_module_v1')), { format: 'elf', arches: ['arm64'], abi: { kind: 'napi' } });
  assert.deepEqual(describeBinary(thinMacho(0x0100000c)), { format: 'macho', arches: ['arm64'], abi: { kind: 'none' } });
  assert.deepEqual(describeBinary(fatMacho([0x01000007, 0x0100000c]))?.arches, ['x64', 'arm64']);
  assert.deepEqual(describeBinary(fatMacho64([0x0100000c, 0x01000007]))?.arches, ['arm64', 'x64']);
  assert.deepEqual(describeBinary(thinMacho32(7)), { format: 'macho', arches: ['ia32'], abi: { kind: 'none' } });
  assert.deepEqual(describeBinary(pe(0x8664))?.arches, ['x64']);
  assert.deepEqual(describeBinary(pe(0xaa64))?.arches, ['arm64']);
  assert.deepEqual(describeBinary(pe(0x14c))?.arches, ['ia32']);
  assert.deepEqual(describeBinary(elf(0x28))?.arches, ['unknown-28']);
  for (const bytes of [pe(0x8664, 0), fatMacho([0x01000007, 0x0100000c], 20), fatMacho([]), fatMacho64([0x0100000c, 0x01000007], 40), Buffer.from('#!/bin/sh\n'), Buffer.alloc(0)]) {
    assert.equal(describeBinary(bytes), null);
  }
});

function probe(kind: 'node' | 'electron', execPath: string, modules: string): NativeAbiProbeReport {
  const binary = (file: string, abi: NativeAbiProbeReport['betterSqlite3']['binary']['abi']) =>
    ({ file, sha256: 'b'.repeat(64), format: 'elf' as const, arches: ['x64'], abi });
  return {
    schemaVersion: 1,
    runtime: { kind, version: '22.13.0', modules, napi: '10', platform: 'linux', arch: 'x64', execPath },
    betterSqlite3: { version: '12.4.1', binary: binary('a/better_sqlite3.node', { kind: 'node', modules }), userVersion: 3, matched: 2, integrity: 'ok' },
    sqliteVec: { binary: binary('resources/native/vec0.so', { kind: 'none' }), version: 'v0.1.6', nearest: [2, 1] },
    nodePty: { version: '1.1.0', binary: binary('a/node-pty/build/Release/pty.node', { kind: 'napi' }), echoed: true, exitCode: 0 },
    sharp: { version: '0.35.3', binary: binary('a/sharp-linux-x64.node', { kind: 'napi' }), libvips: '8.17.2', width: 4, height: 2, first: [0, 0, 255], last: [255, 0, 0] },
  };
}

function report(): NativeAbiReport {
  const desktop = probe('electron', 'cindy', '136');
  desktop.betterSqlite3.binary.file = 'resources/app.asar/node_modules/better-sqlite3/build/Release/better_sqlite3.node';
  desktop.nodePty.binary.file = 'resources/app.asar/node_modules/node-pty/build/Release/pty.node';
  const helper = (file: string) => ({ file, format: 'elf', arches: ['x64'] });
  return {
    schemaVersion: 1, commit: 'c'.repeat(40), target: 'linux-x64', region: 'global',
    host: { version: '0.0.0', probe: probe('node', 'bin/node', '127'), helpers: [helper('bin/node'), helper('a/node-pty/build/Release/pty.node')] },
    desktop: {
      version: '1.2.3', executable: 'cindy', runAsNode: 'disabled', launch: 'verified', probe: desktop,
      helpers: [helper('cindy'), helper('resources/app.asar/node_modules/node-pty/build/Release/pty.node')],
    },
    wrongAbi: { file: desktop.betterSqlite3.binary.file, loaded: false, code: 'ERR_DLOPEN_FAILED', message: nodeMessage('136', '127') },
  };
}

test('the native ABI report rejects every probe, helper, fuse and negative-control regression', () => {
  const expected = { commit: 'c'.repeat(40), target: 'linux-x64' };
  checkNativeAbiReport(report(), expected);
  const unverifiedMac = (value: NativeAbiReport) => {
    Object.assign(value, { target: 'darwin-x64', wrongAbi: null });
    value.desktop.launch = 'unverified';
    for (const side of [value.host.probe, value.desktop.probe!]) {
      Object.assign(side.runtime, { platform: 'darwin', arch: 'x64' });
      for (const binary of [side.betterSqlite3.binary, side.sqliteVec.binary, side.nodePty.binary, side.sharp.binary]) binary.format = 'macho';
    }
    for (const helper of [...value.host.helpers, ...value.desktop.helpers]) helper.format = 'macho';
    return value;
  };
  const mac = unverifiedMac(report());
  mac.desktop.probe = null;
  checkNativeAbiReport(mac, { ...expected, target: 'darwin-x64' });
  const cases: [string, (value: NativeAbiReport) => void, RegExp][] = [
    ['report schema', value => { Object.assign(value, { schemaVersion: 2 }); }, /Report schema/],
    ['probe schema', value => { Object.assign(value.desktop.probe!, { schemaVersion: 2 }); }, /Probe schema/],
    ['runtime modules', value => { value.host.probe.runtime.modules = ''; }, /Runtime NODE_MODULE_VERSION/],
    ['runtime napi', value => { value.desktop.probe!.runtime.napi = ''; }, /Runtime N-API version/],
    ['launch state', value => { Object.assign(value.desktop, { launch: 'skipped' }); }, /Desktop launch state/],
    ['commit', value => { value.commit = 'd'.repeat(40); }, /Report commit and target/],
    ['region', value => { value.region = 'dev'; }, /Report region/],
    ['host runtime', value => { value.host.probe.runtime.kind = 'electron'; }, /Probe runtime/],
    ['host executable', value => { value.host.probe.runtime.execPath = '/usr/bin/node'; }, /packaged Node/],
    ['runtime target', value => { value.host.probe.runtime.arch = 'arm64'; }, /Probe runtime target/],
    ['binary format', value => { value.host.probe.sharp.binary.format = 'pe'; }, /sharp binary format/],
    ['binary arch', value => { value.host.probe.nodePty.binary.arches = ['arm64']; }, /node-pty lacks x64/],
    ['addon kind', value => { value.desktop.probe!.nodePty.binary.abi = { kind: 'node', modules: '136' }; }, /node-pty ABI kind/],
    ['addon modules', value => { value.desktop.probe!.betterSqlite3.binary.abi = { kind: 'node', modules: '127' }; }, /better-sqlite3 NODE_MODULE_VERSION/],
    ['digest', value => { value.host.probe.sqliteVec.binary.sha256 = 'x'; }, /sqlite-vec digest/],
    ['migration', value => { value.host.probe.betterSqlite3.userVersion = 2; }, /migration and query/],
    ['integrity', value => { value.desktop.probe!.betterSqlite3.integrity = 'corrupt'; }, /migration and query/],
    ['vec version', value => { value.host.probe.sqliteVec.version = 'missing'; }, /sqlite-vec version/],
    ['vec query', value => { value.host.probe.sqliteVec.nearest = [1, 2]; }, /nearest neighbours/],
    ['pty echo', value => { value.desktop.probe!.nodePty.echoed = false; }, /echo and exit/],
    ['pty exit', value => { value.host.probe.nodePty.exitCode = 1; }, /echo and exit/],
    ['sharp', value => { value.desktop.probe!.sharp.last = [0, 0, 255]; }, /sharp transform/],
    ['module version', value => { value.host.probe.sharp.libvips = ''; }, /Module version/],
    ['helper arch', value => { value.desktop.helpers[1].arches = ['arm64']; }, /Desktop resources\/app\.asar\/node_modules\/node-pty\/build\/Release\/pty\.node lacks x64/],
    ['helper missing', value => { value.host.helpers = []; }, /Host helper check misses bin\/node/],
    ['host pty helper', value => { value.host.helpers.pop(); }, /Host helper check misses a\/node-pty\/build\/Release\/pty\.node/],
    ['desktop pty helper', value => { value.desktop.helpers.pop(); }, /Desktop helper check misses resources\/app\.asar\/node_modules\/node-pty\/build\/Release\/pty\.node/],
    ['run as node', value => { value.desktop.runAsNode = 'enabled'; }, /RunAsNode/],
    ['desktop executable', value => { value.desktop.probe!.runtime.execPath = 'other'; }, /run the packaged app/],
    ['desktop probe', value => { value.desktop.probe = null; }, /Desktop probe is missing/],
    ['skip on linux', value => { Object.assign(value.desktop, { launch: 'unverified', probe: null }); value.wrongAbi = null; }, /Only x64 Mac/],
    ['unverified probe', value => { unverifiedMac(value); }, /carries no probe/],
    ['control file', value => { value.wrongAbi!.file = 'resources/other.node'; }, /uses the Desktop better-sqlite3/],
    ['control missing', value => { value.wrongAbi = null; }, /uses the Desktop better-sqlite3/],
    ['control loaded', value => { Object.assign(value.wrongAbi!, { loaded: true }); }, /must not load/],
    ['control code', value => { value.wrongAbi!.code = 'MODULE_NOT_FOUND'; }, /error code/],
    ['control message', value => { value.wrongAbi!.message = 'Module did not self-register'; }, /must fail on NODE_MODULE_VERSION/],
    ['control versions', value => { value.wrongAbi!.message = nodeMessage('127', '136'); }, /Wrong-ABI control versions/],
  ];
  for (const [label, change, error] of cases) {
    const value = report();
    change(value);
    assert.throws(() => checkNativeAbiReport(value, { ...expected, target: value.target }), error, label);
  }
  assert.throws(() => checkWrongAbi({ loaded: false, code: 'ERR_DLOPEN_FAILED', message: nodeMessage('127', '127') }, '127', '127'), /needs two runtimes/);
  assert.throws(() => checkWrongAbi(null, '136', '127'), /Wrong-ABI control is missing/);
});

const ATOMIC = 'resources/tools/windows-atomic-rename/cindy-windows-atomic-rename.exe';

function facts(platform: 'linux' | 'win32' = 'linux', arch: 'x64' | 'arm64' = 'x64'): NativeAbiFacts {
  const base = report();
  const format = platform === 'win32' ? 'pe' : 'elf';
  for (const side of [base.host.probe, base.desktop.probe!]) {
    side.runtime.platform = platform;
    side.runtime.arch = arch;
    for (const binary of [side.betterSqlite3.binary, side.sqliteVec.binary, side.nodePty.binary, side.sharp.binary]) {
      binary.format = format;
      binary.arches = [arch];
    }
  }
  const executable = platform === 'win32' ? 'Cindy.exe' : 'cindy';
  if (platform === 'win32') base.host.probe.runtime.execPath = 'bin/node.exe';
  base.desktop.probe!.runtime.execPath = executable;
  const hostProbe = base.host.probe;
  const inventory = Object.fromEntries([hostProbe.betterSqlite3, hostProbe.sqliteVec, hostProbe.nodePty, hostProbe.sharp]
    .map(({ binary }) => [binary.file, binary.sha256]));
  return {
    commit: base.commit, target: `${platform}-${arch}`, region: base.region,
    host: { root: 'host-root', version: base.host.version, probe: hostProbe, inventory },
    desktop: { root: 'desktop-root', version: base.desktop.version, executable, fuses: { [FuseV1Options.RunAsNode]: '0'.charCodeAt(0) }, probe: base.desktop.probe },
    wrongAbi: base.wrongAbi,
  };
}

function packagedFiles(value: NativeAbiFacts, change: (files: Record<string, Record<string, PackagedBinary>>) => void = () => {}) {
  const format = value.target.startsWith('win32') ? 'pe' : 'elf';
  const targetArch = value.target.split('-')[1];
  const wrongArch = targetArch === 'arm64' ? 'x64' : 'arm64';
  const entry = (file: string, arches = [targetArch]) => [file, { file, format, arches }] as const;
  const desktopPty = 'resources/app.asar/node_modules/node-pty/build/Release';
  const files: Record<string, Record<string, PackagedBinary>> = {
    [value.host.root]: Object.fromEntries([entry(value.host.probe.runtime.execPath), entry('a/node-pty/build/Release/pty.node'),
      entry('a/node-pty/build/Release/spawn-helper'), entry(ATOMIC), entry('a/other.node', [wrongArch])]),
    [value.desktop.root]: Object.fromEntries([entry(value.desktop.executable), entry(`${desktopPty}/pty.node`),
      entry(`${desktopPty}/spawn-helper`), entry(ATOMIC), entry('resources/app.asar/node_modules/other.node', [wrongArch])]),
  };
  change(files);
  const calls: [string, string[]][] = [];
  const scan: HelperScan = async (root, requested) => {
    calls.push([root, requested]);
    return Object.values(files[root]).filter(({ file }) => requested.some(prefix => file === prefix || file.startsWith(`${prefix}/`)));
  };
  return { scan, calls };
}

test('report assembly checks the Host inventory, reads the RunAsNode fuse and scans every shipped helper', async () => {
  const expected = (value: NativeAbiFacts) => ({ commit: value.commit, target: value.target });
  const linux = facts();
  const { scan, calls } = packagedFiles(linux);
  const assembled = await assembleNativeAbiReport(linux, scan);
  checkNativeAbiReport(assembled, expected(linux));
  assert.equal(assembled.desktop.runAsNode, 'disabled');
  assert.deepEqual(calls, [
    ['host-root', ['bin/node', 'a/node-pty/build/Release']],
    ['desktop-root', ['cindy', 'resources/app.asar/node_modules/node-pty/build/Release']],
  ]);
  assert.deepEqual(assembled.desktop.helpers.map(({ file }) => file), ['cindy', 'resources/app.asar/node_modules/node-pty/build/Release/pty.node',
    'resources/app.asar/node_modules/node-pty/build/Release/spawn-helper']);

  const windows = facts('win32');
  const scanned = packagedFiles(windows);
  checkNativeAbiReport(await assembleNativeAbiReport(windows, scanned.scan), expected(windows));
  assert.deepEqual(scanned.calls.map(([, requested]) => requested.at(-1)), [ATOMIC, ATOMIC]);
  const withoutAtomic = await assembleNativeAbiReport(windows, packagedFiles(windows, files => { delete files['desktop-root'][ATOMIC]; }).scan);
  assert.throws(() => checkNativeAbiReport(withoutAtomic, expected(windows)), /Desktop helper check misses resources\/tools\/windows-atomic-rename/);
  const armAtomic = await assembleNativeAbiReport(windows, packagedFiles(windows, files => { files['desktop-root'][ATOMIC].arches = ['arm64']; }).scan);
  assert.throws(() => checkNativeAbiReport(armAtomic, expected(windows)), /Desktop resources\/tools\/windows-atomic-rename\/cindy-windows-atomic-rename\.exe lacks x64/);

  const windowsArm64 = facts('win32', 'arm64');
  const scannedArm64 = packagedFiles(windowsArm64);
  checkNativeAbiReport(await assembleNativeAbiReport(windowsArm64, scannedArm64.scan), expected(windowsArm64));
  assert.deepEqual(scannedArm64.calls.map(([, requested]) => requested.at(-1)), [ATOMIC, ATOMIC]);
  const x64Atomic = await assembleNativeAbiReport(windowsArm64, packagedFiles(windowsArm64, files => { files['desktop-root'][ATOMIC].arches = ['x64']; }).scan);
  assert.throws(() => checkNativeAbiReport(x64Atomic, expected(windowsArm64)), /Desktop resources\/tools\/windows-atomic-rename\/cindy-windows-atomic-rename\.exe lacks arm64/);

  const armHelper = await assembleNativeAbiReport(linux, packagedFiles(linux, files => {
    files['desktop-root']['resources/app.asar/node_modules/node-pty/build/Release/spawn-helper'].arches = ['arm64'];
  }).scan);
  assert.throws(() => checkNativeAbiReport(armHelper, expected(linux)), /Desktop resources\/app\.asar\/node_modules\/node-pty\/build\/Release\/spawn-helper lacks x64/);
  const armHostHelper = await assembleNativeAbiReport(linux, packagedFiles(linux, files => {
    files['host-root']['a/node-pty/build/Release/spawn-helper'].arches = ['arm64'];
  }).scan);
  assert.throws(() => checkNativeAbiReport(armHostHelper, expected(linux)), /Host a\/node-pty\/build\/Release\/spawn-helper lacks x64/);

  for (const fuses of [{ [FuseV1Options.RunAsNode]: '1'.charCodeAt(0) }, {}]) {
    const value = facts();
    value.desktop.fuses = fuses;
    const enabled = await assembleNativeAbiReport(value, packagedFiles(value).scan);
    assert.equal(enabled.desktop.runAsNode, 'enabled');
    assert.throws(() => checkNativeAbiReport(enabled, expected(value)), /RunAsNode/);
  }

  const missing = facts();
  delete missing.host.inventory[missing.host.probe.sharp.binary.file];
  await assert.rejects(assembleNativeAbiReport(missing, packagedFiles(missing).scan), /Host inventory sharp/);
  const changed = facts();
  changed.host.inventory[changed.host.probe.nodePty.binary.file] = 'e'.repeat(64);
  await assert.rejects(assembleNativeAbiReport(changed, packagedFiles(changed).scan), /Host inventory node-pty/);

  const unverified = facts();
  unverified.desktop.probe = null;
  const skipped = await assembleNativeAbiReport(unverified, packagedFiles(unverified).scan);
  assert.equal(skipped.desktop.launch, 'unverified');
  assert.deepEqual(skipped.desktop.helpers.map(({ file }) => file), ['cindy']);
});

test('helper scan fails on binaries it cannot parse instead of skipping them', async () => {
  await withTemp(async dir => {
    const tools = path.join(dir, 'tools');
    await mkdir(tools);
    await writeFile(path.join(tools, 'universal'), fatMacho64([0x0100000c, 0x01000007]));
    await writeFile(path.join(tools, 'legacy'), thinMacho32(7));
    await writeFile(path.join(tools, 'README.md'), 'not a binary');
    assert.deepEqual(await scanHelpers(dir, ['tools']), [
      { file: 'tools/legacy', format: 'macho', arches: ['ia32'] },
      { file: 'tools/universal', format: 'macho', arches: ['arm64', 'x64'] },
    ]);
    const bigEndian = Buffer.alloc(32);
    bigEndian.writeUInt32BE(0xfeedfacf, 0);
    for (const [name, bytes] of [['fat64', fatMacho64([0x0100000c], 20)], ['fat', fatMacho([0x0100000c], 12)], ['pe', pe(0x8664, 0)],
      ['elf', elf(0x3e).subarray(0, 8)], ['swapped', bigEndian]] as const) {
      const file = path.join(tools, name);
      await writeFile(file, bytes);
      await assert.rejects(scanHelpers(dir, ['tools']), new RegExp(`Unparsed native binary tools/${name}$`), name);
      await rm(file);
    }
  });
});

test('Host probe entry runs migrations, vec KNN, PTY echo and a sharp transform on this Node', { skip: vecIsLfsPointer && 'sqlite-vec binary is a Git LFS pointer in this checkout' }, async () => {
  await withTemp(async dir => {
    const root = await hostFixture(dir);
    const entry = await bundleHostProbe(dir);
    const report = await runHostProbe<NativeAbiProbeReport>(process.execPath, entry, 'probe', root, process.env);
    checkProbeReport(report, 'node', target);
    assert.equal(report.runtime.execPath, process.execPath);
    assert.equal(report.runtime.modules, process.versions.modules);
    assert.equal(report.sqliteVec.binary.file, path.join(root, 'resources', 'native', vecName));
    assert.equal(report.betterSqlite3.binary.file, await realpath(sqliteAddon));
    assert.deepEqual(report.betterSqlite3.binary.abi, { kind: 'node', modules: process.versions.modules });
    await assert.rejects(packageProbe(root, report), /Loaded outside the package/);
  });
});

test('the Host probe CLI exits after cleanup even when PTY exit leaves a live handle', { skip: vecIsLfsPointer && 'sqlite-vec binary is a Git LFS pointer in this checkout' }, async () => {
  await withTemp(async dir => {
    const root = await hostFixture(dir);
    const entry = await bundleHostProbe(dir);
    const shim = path.join(root, 'bin', 'node_modules', 'node-pty');
    const exitMarker = path.join(dir, 'pty-exited.json');
    const nodePty = createRequire(path.join(repo, 'package.json')).resolve('node-pty');
    await mkdir(shim, { recursive: true });
    await writeFile(path.join(shim, 'index.js'), `
      const { writeFileSync } = require('node:fs');
      const pty = require(${JSON.stringify(nodePty)});
      exports.spawn = (file, args, options) => {
        const terminal = pty.spawn(file, args, options);
        terminal.onExit(({ exitCode }) => {
          setInterval(() => {}, 1000);
          writeFileSync(${JSON.stringify(exitMarker)}, JSON.stringify({ exitCode, temporary: options.cwd }));
        });
        return terminal;
      };
    `);
    const report = path.join(dir, 'report.json');
    const missing = path.join(dir, 'missing', 'report.json');
    for (const [output, status] of [[report, 0], [missing, 1]] as const) {
      const result = spawnSync(process.execPath, [entry, 'probe', root, output], { encoding: 'utf8', timeout: 15_000 });
      const probeExit = JSON.parse(await readFile(exitMarker, 'utf8'));
      await rm(exitMarker);
      assert.equal(probeExit.exitCode, 0);
      await assert.rejects(access(probeExit.temporary), { code: 'ENOENT' });
      assert.ifError(result.error);
      assert.equal(result.status, status, result.stderr);
      if (status === 1) assert.match(result.stderr, /ENOENT/);
    }
    checkProbeReport(JSON.parse(await readFile(report, 'utf8')), 'node', target);
  });
});

test('the wrong-ABI control loads through the packaged-Node entry and only accepts a NODE_MODULE_VERSION failure', async () => {
  await withTemp(async dir => {
    const entry = await bundleHostProbe(dir);
    const same = path.join(dir, 'same', 'better_sqlite3.node');
    await mkdir(path.dirname(same));
    await copyFile(sqliteAddon, same);
    const loaded = await runHostProbe<WrongAbiResult>(process.execPath, entry, 'wrong-abi', same, process.env);
    assert.deepEqual(loaded, { loaded: true });
    assert.throws(() => checkWrongAbi(loaded, '136', process.versions.modules), /must not load/);
    const bogus = path.join(dir, 'bogus.node');
    await writeFile(bogus, 'not an addon');
    const failed = await runHostProbe<WrongAbiResult>(process.execPath, entry, 'wrong-abi', bogus, process.env);
    assert.equal(failed.loaded, false);
    assert.equal(failed.code, 'ERR_DLOPEN_FAILED');
    assert.throws(() => checkWrongAbi(failed, '136', process.versions.modules), /must fail on NODE_MODULE_VERSION/);
    checkWrongAbi({ loaded: false, code: 'ERR_DLOPEN_FAILED', message: nodeMessage('136', process.versions.modules) }, '136', process.versions.modules);
  });
});

test('packaged probe paths are package-relative, read through app.asar and re-verified against the bytes', async () => {
  await withTemp(async dir => {
    const root = path.join(dir, 'Cindy');
    const source = path.join(dir, 'app');
    const addon = await readFile(sqliteAddon);
    const inAsar = 'node_modules/better-sqlite3/build/Release/better_sqlite3.node';
    await mkdir(path.dirname(path.join(source, inAsar)), { recursive: true });
    await writeFile(path.join(source, inAsar), addon);
    await mkdir(path.join(root, 'resources'), { recursive: true });
    await createPackage(source, path.join(root, 'resources', 'app.asar'));
    const unpacked = path.join(root, 'resources', 'app.asar.unpacked', 'node_modules', 'node-pty', 'build', 'Release');
    await mkdir(unpacked, { recursive: true });
    await writeFile(path.join(unpacked, 'pty.node'), elf(0x3e, 'napi_register_module_v1'));
    await writeFile(path.join(unpacked, 'notes.txt'), 'not a binary');
    await mkdir(path.join(root, 'resources', 'native'));
    await writeFile(path.join(root, 'resources', 'native', 'vec0.so'), elf(0x3e));
    await writeFile(path.join(root, 'cindy'), pe(0x8664));
    const raw = probe('electron', path.join(root, 'cindy'), process.versions.modules);
    const at = (file: string, bytes: Buffer) => ({ file, sha256: digest(bytes), ...describeBinary(bytes)! });
    raw.betterSqlite3.binary = at(path.join(root, 'resources', 'app.asar', ...inAsar.split('/')), addon);
    raw.sqliteVec.binary = at(path.join(root, 'resources', 'native', 'vec0.so'), elf(0x3e));
    raw.nodePty.binary = at(path.join(unpacked, 'pty.node'), elf(0x3e, 'napi_register_module_v1'));
    raw.sharp.binary = at(path.join(root, 'resources', 'native', 'vec0.so'), elf(0x3e));
    const packaged = await packageProbe(root, raw);
    assert.equal(packaged.runtime.execPath, 'cindy');
    assert.equal(packaged.betterSqlite3.binary.file, `resources/app.asar/${inAsar}`);
    assert.equal(packaged.nodePty.binary.file, 'resources/app.asar.unpacked/node_modules/node-pty/build/Release/pty.node');
    assert.deepEqual(await readPackagedFile(root, packaged.betterSqlite3.binary.file), addon);
    assert.equal(packageRelative(root, path.join(root, 'resources', 'native', 'vec0.so')), 'resources/native/vec0.so');
    assert.throws(() => packageRelative(root, sqliteAddon), /Loaded outside the package/);
    assert.throws(() => packageRelative(root, root), /Loaded outside the package/);
    await assert.rejects(packageProbe(root, { ...raw, betterSqlite3: { ...raw.betterSqlite3, binary: { ...raw.betterSqlite3.binary, sha256: 'f'.repeat(64) } } }), /Packaged better-sqlite3 digest/);
    await assert.rejects(packageProbe(root, { ...raw, nodePty: { ...raw.nodePty, binary: { ...raw.nodePty.binary, arches: ['arm64'] } } }), /Packaged node-pty header/);
    assert.deepEqual(await scanHelpers(root, ['cindy', 'resources/app.asar/node_modules/node-pty']), [
      { file: 'cindy', format: 'pe', arches: ['x64'] },
      { file: 'resources/app.asar/node_modules/node-pty/build/Release/pty.node', format: 'elf', arches: ['x64'] },
    ]);
  });
});

test('packaged smoke forwards the native ABI request and fails when the app omits the result', { skip: process.platform === 'win32' && 'POSIX shell stands in for the packaged app' }, async () => {
  await withTemp(async dir => {
    const layout = packagedDesktopLayout(process.platform, 'Cindy Preview');
    const executable = path.join(dir, ...layout.executable.split('/'));
    await mkdir(path.dirname(executable), { recursive: true });
    await writeFile(executable, [
      '#!/bin/sh',
      'case " $* " in *" --smoke-test "*" --smoke-native-abi "*) ;; *) exit 1;; esac',
      'printf \'{"ok":true,"native_abi":{"schemaVersion":99}}\\n\'',
      '[ "$FAKE_NATIVE_ABI" = 0 ] && exit 0',
      'printf \'{"ok":true,"native_abi":{"schemaVersion":1}}\\n\' > "$CINDY_NATIVE_ABI_SMOKE_DIR/desktop-native-abi-result.json"',
      '[ "$FAKE_NATIVE_ABI" = 2 ] && exit 1',
      'exit 0',
    ].join('\n'));
    await chmod(executable, 0o755);
    const smoke = fileURLToPath(new URL('../../apps/desktop/scripts/smoke-packaged.mjs', import.meta.url));
    const output = path.join(dir, 'native-abi.json');
    const run = (flag: string) => spawnSync(process.execPath, [smoke, `--platform=${process.platform}`, `--arch=${process.arch}`,
      `--out-dir=${dir}`, '--app-name=Cindy Preview', `--native-abi-out=${output}`], { encoding: 'utf8', env: { ...process.env, FAKE_NATIVE_ABI: flag } });
    const passed = run('1');
    assert.equal(passed.status, 0, passed.stderr);
    assert.match(passed.stdout, /native_abi=recorded/);
    assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), { schemaVersion: 1 });
    await rm(output);
    const missing = run('0');
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /native_abi result missing/);
    await assert.rejects(readFile(output), { code: 'ENOENT' });
    const failed = run('2');
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /child failed/);
    await assert.rejects(readFile(output), { code: 'ENOENT' });
  });
});

test('only macOS native ABI smoke passes the mock keychain switch', { skip: process.platform === 'win32' && 'POSIX shell stands in for the packaged app' }, async () => {
  await withTemp(async dir => {
    const smoke = fileURLToPath(new URL('../../apps/desktop/scripts/smoke-packaged.mjs', import.meta.url));
    for (const platform of ['darwin', 'linux', 'win32']) {
      const executable = path.join(dir, ...packagedDesktopLayout(platform, 'Cindy').executable.split('/'));
      await mkdir(path.dirname(executable), { recursive: true });
      await writeFile(executable, [
        '#!/bin/sh',
        'printf \'%s\\n\' "$@"',
        'if [ -n "$CINDY_NATIVE_ABI_SMOKE_DIR" ]; then',
        '  printf \'{"ok":true,"native_abi":{"schemaVersion":1}}\\n\' > "$CINDY_NATIVE_ABI_SMOKE_DIR/desktop-native-abi-result.json"',
        'else',
        '  printf \'{"ok":true,"schema_version":1,"tables":{"sessions":0,"messages":0,"migration_meta":0}}\\n\'',
        'fi',
      ].join('\n'), { mode: 0o755 });
      for (const nativeAbi of [true, false]) {
        const args = [smoke, `--platform=${platform}`, '--arch=arm64', `--out-dir=${dir}`];
        if (nativeAbi) args.push(`--native-abi-out=${path.join(dir, 'native-abi.json')}`);
        const result = spawnSync(process.execPath, args, { encoding: 'utf8' });
        const label = `${platform} nativeAbi=${nativeAbi}`;
        assert.equal(result.status, 0, `${label}: ${result.stderr}`);
        assert.equal(result.stdout.split('\n').includes('--use-mock-keychain'), platform === 'darwin' && nativeAbi, label);
      }
    }
  });
});

test('ordinary Desktop startup stays on its original path without both packaged smoke switches', () => {
  const mainFile = (name: string) => {
    const file = path.join(repo, 'apps/desktop/src/main', name);
    return ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ESNext, true);
  };
  const entry = mainFile('index.ts');
  const [branch, ...otherStartup] = entry.statements.filter(statement => !ts.isImportDeclaration(statement));
  assert.deepEqual(otherStartup.filter(statement => !ts.isFunctionDeclaration(statement)), [], 'Startup must be contained in the selected branch');
  assert.ok(branch && ts.isIfStatement(branch) && branch.elseStatement && ts.isBlock(branch.elseStatement));
  const startDesktop = otherStartup.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === 'startDesktop');
  assert.ok(startDesktop && ts.isFunctionDeclaration(startDesktop) && startDesktop.body);
  assert.match(branch.elseStatement.getText(entry), /launchDesktop\(protocol, startDesktop\)/);
  const smoke = mainFile('packagedNativeAbiSmoke.ts');
  const selector = smoke.statements.find(statement => ts.isFunctionDeclaration(statement) && statement.name?.text === 'isPackagedNativeAbiSmoke');
  assert.ok(selector && ts.isFunctionDeclaration(selector) && selector.body);
  const startup = ts.transpileModule([
    'function isPackagedNativeAbiSmoke() ' + selector.body.getText(smoke),
    'if (' + branch.expression.getText(entry) + ') ' + branch.thenStatement.getText(entry) + ' else startOrdinaryDesktop();',
  ].join('\n'), { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  for (const isPackaged of [false, true]) {
    for (const argv of [[], ['--smoke-test'], ['--smoke-native-abi'], ['--smoke-test', '--smoke-native-abi']]) {
      const selected: string[] = [];
      runInNewContext(startup, {
        app: { isPackaged },
        process: { argv, env: { CINDY_NATIVE_ABI_SMOKE_DIR: '/isolated-smoke' } },
        runPackagedNativeAbiSmoke: () => selected.push('ABI'),
        startOrdinaryDesktop: () => selected.push('ordinary'),
      });
      assert.deepEqual(selected, [isPackaged && argv.length === 2 ? 'ABI' : 'ordinary'], JSON.stringify({ isPackaged, argv }));
    }
  }
  const ordinaryStages = [
    'initializeInstanceConfig', 'configureGpu', 'prepareCindyVersionStartup', 'configureUserDataDir',
    'configureGpu', 'dispatchCindyVersionStartup', 'beginDesktopDevInstance',
    'bootstrap-electron', 'bootstrapElectron', 'dispatch',
  ];
  const calls: string[] = [];
  const gpuExpressions: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isIfStatement(node) && node.expression.getText(entry) ===
      'attachedClientData && readPersistedGpuRenderingPolicy(attachedClientData.root, false)') {
      assert.ok(ts.isBlock(node.thenStatement) && !node.elseStatement);
      assert.deepEqual(node.thenStatement.statements.map(statement => statement.getText(entry)), [
        'earlyGpuPolicy = configureGpu(false, attachedClientData.root);',
      ]);
      calls.push('attachedGpu');
      return;
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee)) calls.push(callee.text);
      if (ts.isPropertyAccessExpression(callee)) calls.push(callee.name.text);
      if (callee.kind === ts.SyntaxKind.ImportKeyword && ts.isStringLiteral(node.arguments[0])
        && node.arguments[0].text === './bootstrap-electron.js') calls.push('bootstrap-electron');
      if (ts.isIdentifier(callee) && callee.text === 'configureGpu') gpuExpressions.push(node.parent.getText(entry));
    }
    ts.forEachChild(node, visit);
  }
  visit(startDesktop.body);
  assert.deepEqual(calls.filter(call => ordinaryStages.includes(call)), ordinaryStages);
  assert.deepEqual(gpuExpressions, [
    'earlyGpuPolicy = configureGpu(false, businessProfile)',
    'earlyGpuPolicy ?? configureGpu(true)',
  ]);
  const attachedStages = [
    'initializeInstanceConfig', 'configureGpu', 'attachAdoptedDesktop', 'prepareAttachedClientDataDir',
    'attachedGpu', 'prepareCindyVersionStartup', 'configureUserDataDir', 'configureGpu',
  ];
  assert.deepEqual(calls.filter(call => attachedStages.includes(call)), attachedStages);
});

test('packaged Windows taskbar relay exits before initializing ordinary Desktop startup', () => {
  const file = path.join(repo, 'apps/desktop/src/main/index.ts');
  const entry = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ESNext, true);
  const branch = entry.statements.find(ts.isIfStatement);
  assert.ok(branch?.elseStatement && ts.isBlock(branch.elseStatement));
  const forward = entry.statements.find(
    statement => ts.isFunctionDeclaration(statement) && statement.name?.text === 'forwardTaskbarActivation',
  );
  assert.ok(forward);
  const startup = ts.transpileModule([
    forward.getText(entry),
    branch.elseStatement.getText(entry),
  ].join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ESNext },
  }).outputText;
  const flag = '--cindy-version-taskbar-activation';
  const executable = 'C:/profile/cindy-versions/versions/id/Cindy.exe';
  for (const [profile, ack, expected] of [['C:/profile', true, 42], ['C:/profile', false, 1], [null, false, 1]] as const) {
    const finished = new Error('relay exited');
    const sent: string[] = [];
    assert.throws(() => runInNewContext(startup, {
      app: { isPackaged: true },
      process: { platform: 'win32', argv: [executable, flag], execPath: executable },
      WINDOWS_PERSONAL_ACTIVATION_FLAG: flag,
      WINDOWS_PERSONAL_ACTIVATION_ACK: 42,
      DEEP_LINK_URL_PREFIX: 'cindy://',
      loadPackagedWindowsShellNative: () => null,
      resolveWindowsPersonalActivationProfile: () => profile,
      forwardWindowsLaunchActivation: ({ lockScopeDir, argv }: { lockScopeDir: string; argv: string[] }) => {
        assert.deepEqual([...argv], [executable]);
        sent.push(lockScopeDir);
        return ack;
      },
      exit: (code: number) => {
        assert.equal(code, expected);
        throw finished;
      },
    }), error => error === finished);
    assert.deepEqual(sent, profile ? [profile] : []);
  }
});

test('Desktop ABI runner prints the trace even if the smoke child is killed without output', { skip: process.platform === 'win32' && 'POSIX shell stands in for the packaged app' }, async () => {
  await withTemp(async dir => {
    const layout = packagedDesktopLayout(process.platform, 'Cindy Preview');
    const executable = path.join(dir, ...layout.executable.split('/'));
    await mkdir(path.dirname(executable), { recursive: true });
    await writeFile(executable, [
      '#!/bin/sh',
      'printf "2026-01-01T00:00:00.000Z app:ready\n" >> "$CINDY_NATIVE_ABI_SMOKE_TRACE"',
      'kill -KILL "$$"',
    ].join('\n'));
    await chmod(executable, 0o755);
    const runner = fileURLToPath(new URL('../../apps/desktop/scripts/package-native-abi.mts', import.meta.url));
    const run = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e',
      'const [dir, runner] = process.argv.slice(1); await (await import(runner)).runDesktopProbe(dir, "Cindy Preview", dir, process.env);',
      dir, runner], { encoding: 'utf8' });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /Desktop smoke trace:[\s\S]*runner:launch:start[\s\S]*smoke:child-spawned/);
    assert.match(run.stderr, /2026-01-01T00:00:00\.000Z app:ready/);
    assert.match(run.stderr, /smoke:child-exited[\s\S]*runner:launch:done status=1[\s\S]*Desktop smoke failed/);
  });
});

test('Windows lifecycle receipt covers both win32-x64 and win32-arm64 targets', async () => {
  assert.equal(shouldWriteLifecycleReceipt('win32-x64', 'receipt.json'), true);
  assert.equal(shouldWriteLifecycleReceipt('win32-arm64', 'receipt.json'), true);
  assert.equal(shouldWriteLifecycleReceipt('win32-arm64', undefined), false);
  assert.equal(shouldWriteLifecycleReceipt('win32-arm64', ''), false);
  assert.equal(shouldWriteLifecycleReceipt('linux-x64', 'receipt.json'), false);
  assert.equal(shouldWriteLifecycleReceipt('darwin-arm64', 'receipt.json'), false);

  await withTemp(async dir => {
    for (const winTarget of ['win32-x64', 'win32-arm64'] as const) {
      const hostOut = path.join(dir, `host-out-${winTarget}`);
      const hostRoot = path.join(dir, `host-root-${winTarget}`);
      const receipt = path.join(dir, `receipt-${winTarget}.json`);
      const tempBaseDir = path.join(dir, `staged-${winTarget}`);
      await mkdir(hostOut, { recursive: true });
      await mkdir(hostRoot, { recursive: true });
      await mkdir(tempBaseDir, { recursive: true });
      await writeFile(path.join(hostRoot, 'release.json'), JSON.stringify({ version: '1.2.3' }));
      await writeFile(
        path.join(hostOut, 'host-package-index.json'),
        JSON.stringify({ archives: [{ region: 'global', sha256: 'a'.repeat(64) }] }),
      );
      const stagedRoot = await writeLifecycleReceipt({
        receipt,
        hostOut,
        hostRoot,
        target: winTarget,
        commit: 'b'.repeat(40),
        region: 'global',
        runId: '42',
        tempBaseDir,
      });
      const written = JSON.parse(await readFile(receipt, 'utf8'));
      assert.deepEqual(written, {
        root: stagedRoot,
        target: winTarget,
        commit: 'b'.repeat(40),
        region: 'global',
        sha256: 'a'.repeat(64),
        runId: '42',
      });
      assert.equal(await readFile(path.join(stagedRoot, 'release.json'), 'utf8'), JSON.stringify({ version: '1.2.3' }));
    }
    await assert.rejects(
      writeLifecycleReceipt({
        receipt: path.join(dir, 'linux.json'),
        hostOut: dir,
        hostRoot: dir,
        target: 'linux-x64',
        commit: 'b'.repeat(40),
        region: 'global',
      }),
      /only applies to win32/,
    );
  });
});
