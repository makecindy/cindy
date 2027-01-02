import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import fs, { type BigIntStats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { recordedCutoverScope } from '../../../desktop/src/main/host-cutover-launch.js';
import { checksumPin, coldStartVerifier, verifyHostRelease } from '../../../desktop/src/main/releaseHandoverCore.js';
import type { WindowsPhysicalPathIo } from '../../../desktop/src/main/windowsPhysicalPathCore.js';
import { writeChecksums } from '../../scripts/host-package-release.js';
import { captureCutoverStartup } from './production-cutover.js';
import {
  verifyWindowsProfileName,
  verifyWindowsProfilePath,
  type WindowsCutoverPorts,
} from './windows-production-cutover.js';

const denied = { code: 'HANDOVER_UNVERIFIED' };
const commit = 'a'.repeat(40);

function recordSlowFsProbe(root: string, context: TestContext) {
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  if (!trace) return;
  trace.first.splice(0);
  const probe = path.join(root, '.slow-fs-probe-' + process.pid + '-' + randomUUID());
  fs.mkdirSync(probe);
  fs.rmdirSync(probe);
  assert.ok(trace.first.length > 0 && trace.first.some(ms => ms > 0));
  context.diagnostic('positive fs delay ms=' + trace.first.find(ms => ms > 0));
}

function makeFakeStat(opts: {
  dev: bigint;
  ino: bigint;
  directory?: boolean;
  symlink?: boolean;
  nlink?: bigint;
  birthtimeNs?: bigint;
}): BigIntStats {
  const isDir = opts.directory === true;
  const isSym = opts.symlink === true;
  const birth = opts.birthtimeNs ?? 1000n;
  return {
    dev: opts.dev,
    ino: opts.ino,
    mode: isDir ? 0o40700n : 0o100600n,
    nlink: opts.nlink ?? 1n,
    uid: 0n,
    gid: 0n,
    rdev: 0n,
    size: isDir ? 0n : 128n,
    blksize: 4096n,
    blocks: 1n,
    atimeMs: 1n,
    mtimeMs: 1n,
    ctimeMs: 1n,
    birthtimeMs: 1n,
    atimeNs: 1000n,
    mtimeNs: 1000n,
    ctimeNs: 1000n,
    birthtimeNs: birth,
    atime: new Date(1),
    mtime: new Date(1),
    ctime: new Date(1),
    birthtime: new Date(1),
    isFile: () => !isDir && !isSym,
    isDirectory: () => isDir && !isSym,
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isSymbolicLink: () => isSym,
    isFIFO: () => false,
    isSocket: () => false,
  };
}

function createSyntheticWindowsProfileIo(opts?: {
  reparsePaths?: ReadonlySet<string>;
  symlinkPaths?: ReadonlySet<string>;
  overrideDev?: ReadonlyMap<string, bigint>;
  overrideIno?: ReadonlyMap<string, bigint>;
  swapAfterCalls?: { target: string; after: number; newIno: bigint };
}): WindowsPhysicalPathIo {
  const canonicalNodes = new Map<string, bigint>([
    ['C:\\', 1n],
    ['C:\\Users', 2n],
    ['C:\\Users\\AliceLongName', 3n],
    ['C:\\Users\\AliceLongName\\AppData', 4n],
    ['C:\\Users\\AliceLongName\\AppData\\Roaming', 5n],
    ['C:\\Users\\AliceLongName\\AppData\\Roaming\\Cindy', 6n],
    ['C:\\Users\\dev~1', 103n],
    ['C:\\Users\\dev~1\\AppData', 104n],
    ['C:\\Users\\dev~1\\AppData\\Roaming', 105n],
    ['C:\\Users\\dev~1\\AppData\\Roaming\\Cindy', 106n],
    ['D:\\', 201n],
  ]);

  const toCanonical = (raw: string): string => {
    let normalized = raw;
    if (/^d:\\/i.test(normalized)) {
      normalized = 'C:\\' + normalized.slice(3);
    } else if (/^c:\\/i.test(normalized)) {
      normalized = 'C:\\' + normalized.slice(3);
    }
    normalized = normalized
      .replace(/^C:\\FakeLink(?=\\|$)/i, 'C:\\Users\\AliceLongName\\AppData\\Roaming')
      .replace(/^C:\\Users\\ALICEL~1(?=\\|$)/i, 'C:\\Users\\AliceLongName');
    for (const known of canonicalNodes.keys()) {
      if (known.toLowerCase() === normalized.toLowerCase()) return known;
    }
    throw Object.assign(new Error('ENOENT: ' + raw), { code: 'ENOENT' });
  };

  let callCount = 0;

  return {
    isReparsePoint(targetPath: string) {
      return opts?.reparsePaths?.has(targetPath) === true;
    },
    realpathSync: {
      native(targetPath: string) {
        return toCanonical(targetPath);
      },
    },
    lstatSync(targetPath: string) {
      if (opts?.symlinkPaths?.has(targetPath)) {
        return makeFakeStat({ dev: 77n, ino: 9999n, directory: false, symlink: true });
      }
      const canonical = toCanonical(targetPath);
      const baseIno = canonicalNodes.get(canonical);
      if (baseIno === undefined) {
        throw Object.assign(new Error('ENOENT: ' + targetPath), { code: 'ENOENT' });
      }
      let ino = opts?.overrideIno?.get(targetPath) ?? baseIno;
      if (opts?.swapAfterCalls && targetPath === opts.swapAfterCalls.target) {
        callCount += 1;
        if (callCount > opts.swapAfterCalls.after) {
          ino = opts.swapAfterCalls.newIno;
        }
      }
      const dev = opts?.overrideDev?.get(targetPath) ?? 77n;
      return makeFakeStat({ dev, ino, directory: true });
    },
  };
}

async function createSignedWindowsReleaseFixture(t: TestContext, installFolderName = 'InstallDir') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cutover-g5-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  recordSlowFsProbe(root, t);
  const installDir = path.join(root, installFolderName);
  const resources = path.join(installDir, 'resources');
  const hostRoot = path.join(resources, 'cindy-host');
  const executable = path.join(installDir, 'Cindy.exe');
  fs.mkdirSync(path.join(hostRoot, 'bin'), { recursive: true });
  fs.writeFileSync(executable, 'desktop-exe-fixture');
  fs.writeFileSync(path.join(resources, 'cindy-source.json'), JSON.stringify({ sourceCommit: commit }));
  fs.writeFileSync(path.join(hostRoot, 'bin', 'node.exe'), 'node-exe-fixture');
  fs.writeFileSync(path.join(hostRoot, 'bin', 'host.mjs'), 'export {};');
  const target = { platform: 'win32', arch: 'x64', version: '1.2.3', region: 'global' } as const;
  fs.writeFileSync(
    path.join(hostRoot, 'release.json'),
    JSON.stringify({ ...target, commit, runId: '456', modules: process.versions.modules }),
  );
  await writeChecksums(hostRoot, false);
  const pin = { sha256: checksumPin(fs, hostRoot), commit, modules: process.versions.modules };
  const pair = generateKeyPairSync('ed25519');
  sign(null, Buffer.from('cindy-managed-host-v1\n' + pin.sha256 + '\n'), pair.privateKey);
  return { root, installDir, resources, hostRoot, executable, target, pin };
}

function createAliasFsShim(canonicalRoot: string, aliasRoot: string): typeof fs {
  const rewrite = (input: fs.PathLike): fs.PathLike => {
    const raw = String(input);
    if (raw === aliasRoot) return canonicalRoot;
    if (raw.startsWith(aliasRoot + path.sep)) return canonicalRoot + raw.slice(aliasRoot.length);
    return input;
  };
  const realpathFn = Object.assign(
    ((p: fs.PathLike, options?: Parameters<typeof fs.realpathSync>[1]) =>
      fs.realpathSync(rewrite(p), options)) as typeof fs.realpathSync,
    {
      native: ((p: fs.PathLike, options?: Parameters<typeof fs.realpathSync.native>[1]) =>
        fs.realpathSync.native(rewrite(p), options)) as typeof fs.realpathSync.native,
    },
  );
  const promises = new Proxy(fs.promises, {
    get(target, prop, receiver) {
      if (prop === 'readdir') {
        return (p: fs.PathLike, options?: unknown) =>
          (target.readdir as (dir: fs.PathLike, opts?: unknown) => Promise<unknown>)(rewrite(p), options);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return new Proxy(fs, {
    get(target, prop, receiver) {
      if (prop === 'realpathSync') return realpathFn;
      if (prop === 'promises') return promises;
      if (prop === 'lstatSync') {
        return (p: fs.PathLike, options?: Parameters<typeof fs.lstatSync>[1]) =>
          target.lstatSync(rewrite(p), options as never);
      }
      if (prop === 'readFileSync') {
        return (p: fs.PathLike, options?: Parameters<typeof fs.readFileSync>[1]) =>
          target.readFileSync(rewrite(p), options as never);
      }
      if (prop === 'createReadStream') {
        return (p: fs.PathLike, options?: Parameters<typeof fs.createReadStream>[1]) =>
          target.createReadStream(rewrite(p), options);
      }
      if (prop === 'readlinkSync') {
        return (p: fs.PathLike, options?: Parameters<typeof fs.readlinkSync>[1]) =>
          target.readlinkSync(rewrite(p), options as never);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

test('G5 Windows profile physical verification accepts dev~1, real 8.3 aliases, drive/case equivalence and preserves security rejections', () => {
  const io = createSyntheticWindowsProfileIo();
  const canonical = 'C:\\Users\\AliceLongName\\AppData\\Roaming\\Cindy';

  assert.equal(verifyWindowsProfilePath(canonical, io, 'win32'), canonical);
  const legitimateAliases = [
    'c:\\Users\\AliceLongName\\AppData\\Roaming\\Cindy',
    'C:\\users\\alicelongname\\AppData\\Roaming\\Cindy',
    'C:\\Users\\ALICEL~1\\AppData\\Roaming\\Cindy',
  ];
  for (const alias of legitimateAliases) {
    const resolved = verifyWindowsProfilePath(alias, io, 'win32');
    assert.equal(resolved, canonical);
    assert.throws(() => verifyWindowsProfileName(alias, canonical), denied);
  }

  const literalTildeName = 'C:\\Users\\dev~1\\AppData\\Roaming\\Cindy';
  assert.equal(verifyWindowsProfilePath(literalTildeName, io, 'win32'), literalTildeName);

  const mustAlwaysReject: string[] = [
    '\\\\server\\share\\Cindy',
    '\\\\?\\C:\\Users\\AliceLongName\\AppData\\Roaming\\Cindy',
    'C:\\Users\\AliceLongName\\AppData\\Roaming\\Cindy:ads',
    'C:\\Users\\AliceLongName\\AppData\\Roaming\\Cindy.',
    'C:\\Users\\AliceLongName\\AppData\\Roaming\\Cindy ',
    'C:\\Users\\AliceLongName\\..\\AliceLongName\\AppData\\Roaming\\Cindy',
    'C:\\FakeLink\\Cindy',
    'D:\\Users\\AliceLongName\\AppData\\Roaming\\Cindy',
  ];
  for (const rejectedPath of mustAlwaysReject) {
    assert.throws(() => verifyWindowsProfilePath(rejectedPath, io, 'win32'), denied);
  }

  const reparseIo = createSyntheticWindowsProfileIo({
    reparsePaths: new Set(['C:\\Users\\ALICEL~1']),
  });
  assert.throws(
    () => verifyWindowsProfilePath('C:\\Users\\ALICEL~1\\AppData\\Roaming\\Cindy', reparseIo, 'win32'),
    denied,
  );

  const symlinkIo = createSyntheticWindowsProfileIo({
    symlinkPaths: new Set(['C:\\Users\\AliceLongName\\AppData\\Roaming\\Cindy']),
  });
  assert.throws(() => verifyWindowsProfilePath(canonical, symlinkIo, 'win32'), denied);

  const crossVolumeIo = createSyntheticWindowsProfileIo({
    overrideDev: new Map([['C:\\Users\\AliceLongName\\AppData\\Roaming\\Cindy', 88n]]),
  });
  assert.throws(() => verifyWindowsProfilePath(canonical, crossVolumeIo, 'win32'), denied);

  const zeroInoIo = createSyntheticWindowsProfileIo({
    overrideIno: new Map([['C:\\Users\\AliceLongName\\AppData\\Roaming\\Cindy', 0n]]),
  });
  assert.throws(() => verifyWindowsProfilePath(canonical, zeroInoIo, 'win32'), denied);

  const toctouIo = createSyntheticWindowsProfileIo({
    swapAfterCalls: { target: canonical, after: 2, newIno: 7777n },
  });
  assert.throws(() => verifyWindowsProfilePath(canonical, toctouIo, 'win32'), denied);

  verifyWindowsProfileName(canonical, canonical);
});

test('G5 coldStartVerifier accepts verified same-physical spelling aliases and literal dev~1 directory', async t => {
  const f = await createSignedWindowsReleaseFixture(t);
  const canonicalLaunch = {
    ...f.target,
    resources: f.resources,
    executable: f.executable,
    packaged: true,
    custom: false,
    reset: false,
    api: false,
    unused: false,
  };
  const okCheck = await coldStartVerifier(fs, f.pin, canonicalLaunch)!();
  okCheck();

  for (const aliasName of ['installdir', 'INSTAL~1']) {
    const aliasInstallDir = path.join(f.root, aliasName);
    const aliasResources = path.join(aliasInstallDir, 'resources');
    const aliasExecutable = path.join(aliasInstallDir, 'Cindy.exe');
    const shimFs = createAliasFsShim(f.installDir, aliasInstallDir);
    assert.equal(shimFs.realpathSync.native(aliasExecutable), f.executable);
    assert.equal(shimFs.lstatSync(aliasExecutable, { bigint: true }).ino, fs.lstatSync(f.executable, { bigint: true }).ino);

    const aliasVerifier = coldStartVerifier(shimFs, f.pin, {
      ...canonicalLaunch,
      resources: aliasResources,
      executable: aliasExecutable,
    })!;
    const aliasCheck = await aliasVerifier();
    aliasCheck();
  }

  const tildeFixture = await createSignedWindowsReleaseFixture(t, 'dev~1');
  const tildeCheck = await coldStartVerifier(fs, tildeFixture.pin, {
    ...tildeFixture.target,
    resources: tildeFixture.resources,
    executable: tildeFixture.executable,
    packaged: true,
    custom: false,
    reset: false,
    api: false,
    unused: false,
  })!();
  tildeCheck();
});

test('G5 security control: symlink/junction redirect, hardlink aliasing and mid-check object swap are rejected even with matching names', async t => {
  const f = await createSignedWindowsReleaseFixture(t);

  const linkedResources = path.join(f.root, 'LinkedInstall', 'resources');
  fs.mkdirSync(path.dirname(linkedResources), { recursive: true });
  fs.symlinkSync(f.resources, linkedResources, process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(path.join(path.dirname(linkedResources), 'Cindy.exe'), 'desktop-exe-fixture');
  await assert.rejects(
    coldStartVerifier(fs, f.pin, {
      ...f.target,
      resources: linkedResources,
      executable: path.join(path.dirname(linkedResources), 'Cindy.exe'),
      packaged: true,
      custom: false,
      reset: false,
      api: false,
      unused: false,
    })!(),
    /Invalid managed Host release/,
  );

  const hardlinkCopy = path.join(f.root, 'node-hardlink.exe');
  fs.linkSync(path.join(f.hostRoot, 'bin', 'node.exe'), hardlinkCopy);
  await assert.rejects(verifyHostRelease(fs, f.hostRoot, f.target, f.pin), /Invalid managed Host release/);
  fs.unlinkSync(hardlinkCopy);

  const check = await coldStartVerifier(fs, f.pin, {
    ...f.target,
    resources: f.resources,
    executable: f.executable,
    packaged: true,
    custom: false,
    reset: false,
    api: false,
    unused: false,
  })!();
  check();
  const staged = path.join(f.installDir, 'Cindy.exe.new');
  fs.writeFileSync(staged, 'desktop-exe-fixture');
  fs.renameSync(staged, f.executable);
  assert.throws(() => check(), /Invalid managed Host release/);
});

test('G5 captureCutoverStartup accepts literal dev~1 directory, enforces case-exact DB names and rejects hardlinked or symlinked receipts', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cutover-g5-cap-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  recordSlowFsProbe(root, t);

  for (const folder of ['Profile', 'dev~1']) {
    const profile = path.join(root, folder);
    fs.mkdirSync(profile, { mode: 0o700 });
    const receipt = path.join(profile, 'handover-reboot.sqlite');
    const boot = 'win32:v2:' + randomUUID();
    const rdb = new DatabaseSync(receipt);
    const stat = fs.lstatSync(receipt, { bigint: true });
    rdb.exec('CREATE TABLE transport_close(id TEXT PRIMARY KEY, boot TEXT, scope TEXT, identity TEXT, owner TEXT, generation INTEGER)');
    rdb.prepare('INSERT INTO transport_close VALUES (?,?,?,?,?,?)')
      .run(randomBytes(24).toString('hex'), boot, recordedCutoverScope(profile), [stat.ino, stat.birthtimeNs].join('/'), 'alice', 1);
    rdb.close();
    const ports: WindowsCutoverPorts = {
      async boot() { return { boot, machine: '3'.repeat(64) }; },
      async acquire() { throw new AdmissionError('HANDOVER_UNVERIFIED'); },
      async inspect() { throw new AdmissionError('HANDOVER_UNVERIFIED'); },
    };

    const ok = await captureCutoverStartup(profile, true, { enabled: true, ports });
    assert.ok(ok && 'windows' in ok);

    if (folder === 'Profile') {
      const spoofedDb = path.join(profile, 'CINDY-spoof.db');
      fs.writeFileSync(spoofedDb, 'not-lowercase');
      await assert.rejects(captureCutoverStartup(profile, true, { enabled: true, ports }), denied);
      fs.unlinkSync(spoofedDb);

      const aliasDir = path.join(root, 'ProfileLink');
      fs.symlinkSync(profile, aliasDir, process.platform === 'win32' ? 'junction' : 'dir');
      await assert.rejects(captureCutoverStartup(aliasDir, true, { enabled: true, ports }), denied);

      const extraLink = path.join(root, 'receipt-hardlink.sqlite');
      fs.linkSync(receipt, extraLink);
      await assert.rejects(captureCutoverStartup(profile, true, { enabled: true, ports }), denied);
      fs.unlinkSync(extraLink);
    }
  }
});
