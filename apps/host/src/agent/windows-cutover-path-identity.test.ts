import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  resolveVerifiedWindowsPhysicalPath,
  sameVerifiedWindowsPhysicalPath,
} from '../../../desktop/src/main/windowsPhysicalPathCore.js';
import { coldStartVerifier } from '../../../desktop/src/main/releaseHandoverCore.js';
import { cutoverScope, recordedCutoverScope } from '../../../desktop/src/main/host-cutover-launch.js';
import { prepareMigrationRuntimeManifest } from '../../../desktop/src/main/localDb/migrationRunner.js';
import {
  enterManagedDesktop,
  managedBinding,
  managedRoute,
  pendingManagedRetirement,
  requestManagedRetirement,
} from '../../../desktop/src/main/profileHandoverLauncher.js';
import { linuxCutoverPaths } from '../../../desktop/src/main/linuxCutoverBinding.js';
import { writeChecksums } from '../../scripts/host-package-release.js';
import { stageHostTreeObserver } from '../../scripts/host-package-tree-observer.js';
import { captureWindowsStartup, openWindowsCutover, verifyWindowsProfileName, type WindowsCutoverPorts } from './windows-production-cutover.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const slowFsLoader = path.join(repoRoot, 'apps/host/src/loaders/test-slow-fs.ts');
const physicalCorePath = path.join(repoRoot, 'apps/desktop/src/main/windowsPhysicalPathCore.ts');

function readSlowFsProof() {
  return Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as
    | { seed: number; min: number; max: number; first: number[] }
    | undefined;
}

test('G5 Windows physical path verification fixes simulated aliases while rejecting symlinks, junctions, reparse, hardlinks and TOCTOU swaps', async () => {
  const commit = 'b'.repeat(40);
  const target = { platform: 'win32', arch: 'x64', version: '2.0.0', region: 'global' };
  const releaseJson = Buffer.from(JSON.stringify({ ...target, commit, runId: '456', modules: '137' }));
  const nodeExe = Buffer.from('node-pe-fixture');
  const hostMjs = Buffer.from('export const ok = 1;');
  const sourceJson = Buffer.from(JSON.stringify({ sourceCommit: commit }));
  const desktopExe = Buffer.from('cindy-pe-fixture');
  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
  const sums = Buffer.from(JSON.stringify({
    'bin/node.exe': sha(nodeExe),
    'bin/host.mjs': sha(hostMjs),
    'release.json': sha(releaseJson),
  }));
  const pin = { sha256: sha(sums), commit, modules: '137' };

  const canonInstall = 'C:\\Program Files\\Cindy';
  const canonResources = canonInstall + '\\resources';
  const canonExe = canonInstall + '\\Cindy.exe';
  const canonHost = canonResources + '\\cindy-host';

  const entries = new Map<string, { kind: 'dir' | 'file' | 'symlink'; ino: bigint; dev: bigint; nlink: bigint; data?: Buffer; children?: string[]; reparse?: boolean }>([
    ['C:\\', { kind: 'dir', ino: 5n, dev: 99n, nlink: 1n }],
    ['C:\\Program Files', { kind: 'dir', ino: 10n, dev: 99n, nlink: 1n }],
    [canonInstall, { kind: 'dir', ino: 11n, dev: 99n, nlink: 1n }],
    [canonExe, { kind: 'file', ino: 12n, dev: 99n, nlink: 1n, data: desktopExe }],
    [canonResources, { kind: 'dir', ino: 13n, dev: 99n, nlink: 1n }],
    [canonResources + '\\cindy-source.json', { kind: 'file', ino: 14n, dev: 99n, nlink: 1n, data: sourceJson }],
    [canonHost, { kind: 'dir', ino: 15n, dev: 99n, nlink: 1n, children: ['SHA256SUMS.json', 'release.json', 'bin'] }],
    [canonHost + '\\SHA256SUMS.json', { kind: 'file', ino: 16n, dev: 99n, nlink: 1n, data: sums }],
    [canonHost + '\\release.json', { kind: 'file', ino: 17n, dev: 99n, nlink: 1n, data: releaseJson }],
    [canonHost + '\\bin', { kind: 'dir', ino: 18n, dev: 99n, nlink: 1n, children: ['node.exe', 'host.mjs'] }],
    [canonHost + '\\bin\\node.exe', { kind: 'file', ino: 19n, dev: 99n, nlink: 1n, data: nodeExe }],
    [canonHost + '\\bin\\host.mjs', { kind: 'file', ino: 20n, dev: 99n, nlink: 1n, data: hostMjs }],
    ['C:\\Program Files\\Cindy-Junc', { kind: 'symlink', ino: 999n, dev: 99n, nlink: 1n, reparse: true }],
  ]);

  const toCanon = (p: string) => {
    let s = p;
    if (/^[a-z]:\\/.test(s)) s = s[0]!.toUpperCase() + s.slice(1);
    if (/^C:\\Program Files\\Cindy-Junc(?=\\|$)/i.test(s)) {
      return canonInstall + s.slice('C:\\Program Files\\Cindy-Junc'.length);
    }
    return s
      .replace(/^C:\\PROGRA~1(?=\\|$)/i, 'C:\\Program Files')
      .replace(/^C:\\Program Files\\cindy(?=\\|$)/i, canonInstall)
      .replace(/\\cindy\.exe$/i, '\\Cindy.exe');
  };

  const makeStat = (e: { kind: 'dir' | 'file' | 'symlink'; ino: bigint; dev: bigint; nlink: bigint; data?: Buffer }) => ({
    isFile: () => e.kind === 'file',
    isDirectory: () => e.kind === 'dir',
    isSymbolicLink: () => e.kind === 'symlink',
    dev: e.dev,
    ino: e.ino,
    size: BigInt(e.data?.length ?? 0),
    mtimeNs: 1n,
    ctimeNs: 1n,
    birthtimeNs: 1n,
    mode: 0o100644n,
    nlink: e.nlink,
  });

  const io = {
    isReparsePoint: (p: string) => Boolean(entries.get(p)?.reparse),
    lstatSync: (p: string) => {
      const e = entries.get(p) ?? entries.get(toCanon(p));
      if (!e) throw Object.assign(new Error('ENOENT ' + p), { code: 'ENOENT' });
      return makeStat(e);
    },
    realpathSync: {
      native: (p: string) => {
        const c = toCanon(p);
        if (!entries.has(c)) throw Object.assign(new Error('ENOENT ' + p), { code: 'ENOENT' });
        return c;
      },
    },
    readFileSync: (p: string) => entries.get(toCanon(p))!.data!,
    createReadStream: (p: string) => Readable.from([entries.get(toCanon(p))!.data!]),
    promises: {
      readdir: async (p: string) => {
        const c = toCanon(p);
        return (entries.get(c)?.children ?? []).map(name => {
          const child = entries.get(c + '\\' + name)!;
          return { name, isDirectory: () => child.kind === 'dir', isSymbolicLink: () => child.kind === 'symlink' };
        });
      },
    },
  };

  for (const [resources, executable] of [
    ['c:\\Program Files\\Cindy\\resources', 'c:\\Program Files\\Cindy\\Cindy.exe'],
    ['C:\\PROGRA~1\\Cindy\\resources', 'C:\\PROGRA~1\\Cindy\\Cindy.exe'],
    ['C:\\PROGRA~1\\cindy\\resources', 'c:\\Program Files\\Cindy\\cindy.exe'],
  ]) {
    const check = await coldStartVerifier(io as unknown as typeof fs, pin, {
      ...target,
      resources,
      executable,
      packaged: true,
      custom: false,
      reset: false,
      api: false,
      unused: false,
    })!();
    check();
  }

  await assert.rejects(
    coldStartVerifier(io as unknown as typeof fs, pin, {
      ...target,
      resources: 'C:\\Program Files\\Cindy-Junc\\resources',
      executable: 'C:\\Program Files\\Cindy-Junc\\Cindy.exe',
      packaged: true,
      custom: false,
      reset: false,
      api: false,
      unused: false,
    })!(),
    /Invalid managed Host release/,
  );

  verifyWindowsProfileName('C:\\Users\\Alice\\AppData\\Roaming\\Cindy', 'C:\\Users\\Alice\\AppData\\Roaming\\Cindy');
  assert.throws(
    () => verifyWindowsProfileName('c:\\Users\\Alice\\AppData\\Roaming\\Cindy', 'C:\\Users\\Alice\\AppData\\Roaming\\Cindy'),
    { code: 'HANDOVER_UNVERIFIED' },
  );
  assert.throws(
    () => verifyWindowsProfileName('C:\\Users\\RUNNER~1\\AppData\\Roaming\\Cindy', 'C:\\Users\\runneradmin\\AppData\\Roaming\\Cindy'),
    { code: 'HANDOVER_UNVERIFIED' },
  );
});

test('G5 multi-process headless real path replacement, symlink, hardlink and managed launcher binding preservation', async (t: TestContext) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'g5-host-mp-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const install = path.join(root, 'install');
  const resources = path.join(install, process.platform === 'darwin' ? 'Resources' : 'resources');
  const desktopExe = path.join(
    path.dirname(resources),
    process.platform === 'darwin' ? 'MacOS/Cindy' : process.platform === 'win32' ? 'Cindy.exe' : 'Cindy',
  );
  const hostRoot = path.join(resources, 'cindy-host');
  const nodeRel = path.join('bin', process.platform === 'win32' ? 'node.exe' : 'node');
  const nodeBin = path.join(hostRoot, nodeRel);
  const hostEntry = path.join(hostRoot, 'bin', 'host.mjs');
  const appData = path.join(root, 'appData');
  const commit = 'c'.repeat(40);
  const region = 'global' as const;
  const target = { platform: process.platform, arch: process.arch, version: '1.2.3', region };

  fs.mkdirSync(path.dirname(desktopExe), { recursive: true });
  fs.mkdirSync(path.dirname(nodeBin), { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  fs.writeFileSync(desktopExe, 'desktop-fixture-bin', { mode: 0o755 });
  fs.writeFileSync(nodeBin, 'node-fixture-bin', { mode: 0o755 });
  fs.writeFileSync(hostEntry, 'export const fixture = true;\n');
  fs.writeFileSync(path.join(resources, 'cindy-source.json'), JSON.stringify({ sourceCommit: commit }));
  await stageHostTreeObserver({
    destination: path.join(hostRoot, 'resources', 'native', 'cindy-tree-observer'),
    platform: process.platform,
    arch: process.arch,
  });
  fs.writeFileSync(
    path.join(hostRoot, 'release.json'),
    JSON.stringify({ ...target, commit, runId: '777', modules: process.versions.modules }),
  );
  await writeChecksums(hostRoot, process.platform === 'darwin');
  const sumsSha = createHash('sha256').update(fs.readFileSync(path.join(hostRoot, 'SHA256SUMS.json'))).digest('hex');
  const pin = { sha256: sumsSha, commit, modules: process.versions.modules };

  const paths = linuxCutoverPaths(appData, region);
  fs.mkdirSync(paths.source, { recursive: true });
  const input = { ...target, source: paths.source, appData };

  const verify = coldStartVerifier(fs, pin, {
    ...target,
    resources,
    executable: desktopExe,
    packaged: true,
    custom: false,
    reset: false,
    api: false,
    unused: false,
  })!;
  const beforeExec = process.execPath;
  try {
    process.execPath = desktopExe;
    assert.equal(await enterManagedDesktop(input, resources, verify, undefined, undefined,
      { read: () => Buffer.alloc(16, 1), readOrCreate: async () => Buffer.alloc(16, 1) }), 'retire');
  } finally {
    process.execPath = beforeExec;
  }

  const owner = { dataOwnerId: 'owner-g5', generation: 1 };
  assert.equal(requestManagedRetirement(owner), true);
  const start = pendingManagedRetirement(paths.source, owner);
  assert.ok(start);

  const symlinkResources = path.join(root, 'resources-link');
  fs.symlinkSync(resources, symlinkResources, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(
    coldStartVerifier(fs, pin, {
      ...target,
      resources: symlinkResources,
      executable: desktopExe,
      packaged: true,
      custom: false,
      reset: false,
      api: false,
      unused: false,
    })!(),
    /Invalid managed Host release/,
  );

  const hardlinkExe = path.join(path.dirname(desktopExe), 'Cindy-hardlink');
  fs.linkSync(desktopExe, hardlinkExe);
  await assert.rejects(verify(), /Invalid managed Host release/);
  fs.unlinkSync(hardlinkExe);
  (await verify())();

  const movedResources = path.join(root, 'resources-swapped');
  fs.renameSync(resources, movedResources);
  fs.mkdirSync(resources, { recursive: true });
  await assert.rejects(start(), /Invalid managed Host release/);
  fs.rmSync(resources, { recursive: true, force: true });
  fs.renameSync(movedResources, resources);

  const profileDir = path.join(root, 'win-profile');
  fs.mkdirSync(profileDir);
  const receiptFile = path.join(profileDir, 'handover-reboot.sqlite');
  const accountDb = path.join(profileDir, 'cindy-g5.db');
  const drizzleDir = path.join(root, 'drizzle');
  fs.mkdirSync(drizzleDir);
  fs.writeFileSync(path.join(drizzleDir, '0000_init.sql'), 'SELECT 1');
  const business = new DatabaseSync(accountDb);
  business.exec("CREATE TABLE migration_meta(key,value); INSERT INTO migration_meta VALUES('schema_version','0')");
  business.close();
  prepareMigrationRuntimeManifest(accountDb, drizzleDir, 0);
  const boot = 'win32:' + randomUUID();
  const machine = '2'.repeat(64);
  const receiptDb = new DatabaseSync(receiptFile);
  const receiptStat = fs.lstatSync(receiptFile, { bigint: true });
  receiptDb.exec('CREATE TABLE transport_close(id TEXT PRIMARY KEY, boot TEXT, scope TEXT, identity TEXT, owner TEXT, generation INTEGER)');
  receiptDb.prepare('INSERT INTO transport_close VALUES (?,?,?,?,?,?)').run(
    randomBytes(24).toString('hex'),
    boot,
    recordedCutoverScope(profileDir),
    [receiptStat.ino, receiptStat.birthtimeNs].join('/'),
    'owner-g5',
    1,
  );
  receiptDb.close();

  const ports: WindowsCutoverPorts = {
    async boot() { return { boot, machine }; },
    async acquire(p) {
      assert.equal(p, profileDir);
      const ac = new AbortController();
      return { singletonPid: 88, signal: ac.signal, assertCurrent() {}, async release() { ac.abort(); } };
    },
    async inspect(p) {
      assert.equal(p, profileDir);
      return { bootType: 0, started: Date.now() - 60000, singleton: '100', writers: [] };
    },
  };
  const snap = await captureWindowsStartup(profileDir, ports);
  assert.equal(snap.profile, profileDir);
  assert.equal(snap.scope, cutoverScope(profileDir));

  const symlinkProfile = path.join(root, 'win-profile-link');
  fs.symlinkSync(profileDir, symlinkProfile, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(captureWindowsStartup(symlinkProfile, ports), { code: 'HANDOVER_UNVERIFIED' });
  await assert.rejects(
    openWindowsCutover(symlinkProfile, snap, () => ({ signal: new AbortController().signal, assertCurrent() {}, settleLock() {}, close() {} })),
    { code: 'HANDOVER_UNVERIFIED' },
  );

  const childArgs = ['--import', 'tsx'];
  if (process.env.CINDY_TEST_SLOW_FS === '1') childArgs.push('--import', pathToFileURL(slowFsLoader).href);
  childArgs.push(
    '--input-type=module',
    '-e',
    `
      import fs from 'node:fs';
      import path from 'node:path';
      import { resolveVerifiedWindowsPhysicalPath, sameVerifiedWindowsPhysicalPath } from ${JSON.stringify(pathToFileURL(physicalCorePath).href)};
      const [dir, linkDir, exe, extra] = process.argv.slice(1);
      const d = resolveVerifiedWindowsPhysicalPath(fs, dir, { kind: 'directory', platform: process.platform });
      const e = sameVerifiedWindowsPhysicalPath(fs, exe, exe, { kind: 'file', platform: process.platform });
      if (d.canonical !== dir || e.canonical !== exe) process.exit(11);
      let linkRejected = false;
      try { resolveVerifiedWindowsPhysicalPath(fs, linkDir, { kind: 'directory', platform: process.platform }); } catch { linkRejected = true; }
      if (!linkRejected) process.exit(12);
      await fs.promises.writeFile(path.join(dir, 'probe.txt'), 'ok');
      const raw = await fs.promises.readFile(path.join(dir, 'probe.txt'), 'utf8');
      if (raw !== 'ok') process.exit(13);
      await fs.promises.unlink(path.join(dir, 'probe.txt'));
      const proof = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs'));
      console.log(JSON.stringify({ ok: true, extra, slowFs: proof ?? null }));
    `,
    profileDir,
    symlinkProfile,
    desktopExe,
    'child-probe',
  );
  const child = spawnSync(process.execPath, childArgs, {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env },
  });
  assert.equal(child.status, 0, child.stderr);
  const parsed = JSON.parse(child.stdout.trim()) as {
    ok: boolean;
    slowFs: { seed: number; first: number[] } | null;
  };
  assert.equal(parsed.ok, true);

  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const parentProof = readSlowFsProof();
    assert.ok(parentProof);
    assert.equal(parentProof.seed, Number(process.env.CINDY_TEST_SLOW_FS_SEED));
    const parentPositive = parentProof.first.filter(ms => ms > 0);
    assert.ok(parentPositive.length > 0);
    assert.ok(parsed.slowFs);
    assert.equal(parsed.slowFs.seed, Number(process.env.CINDY_TEST_SLOW_FS_SEED));
    const childPositive = parsed.slowFs.first.filter(ms => ms > 0);
    assert.ok(childPositive.length > 0);
    t.diagnostic(
      `slow-fs seed=${parentProof.seed} parent-positive=${parentPositive.length} parent-max-ms=${Math.max(...parentPositive)} child-positive=${childPositive.length} child-max-ms=${Math.max(...childPositive)}`,
    );
  }

  assert.equal(await managedRoute(input), 'retire');
  if (process.platform !== 'linux') {
    const receiptPath = path.join(paths.source, 'handover-reboot.sqlite');
    const db = new DatabaseSync(receiptPath);
    if (process.platform !== 'win32') fs.chmodSync(receiptPath, 0o600);
    const st = fs.lstatSync(receiptPath, { bigint: true });
    db.exec('CREATE TABLE transport_close(id TEXT PRIMARY KEY, boot TEXT, scope TEXT, identity TEXT, owner TEXT, generation INTEGER)');
    db.prepare('INSERT INTO transport_close VALUES (?,?,?,?,?,?)').run(
      randomBytes(24).toString('hex'),
      (process.platform === 'win32' ? 'win32:' : 'darwin:') + randomUUID(),
      recordedCutoverScope(paths.source),
      [st.ino, st.birthtimeNs].join('/'),
      'owner-g5',
      1,
    );
    db.close();
    const binding = managedBinding(input);
    assert.match(binding, /^[0-9a-f]{64}$/);
  }
});
