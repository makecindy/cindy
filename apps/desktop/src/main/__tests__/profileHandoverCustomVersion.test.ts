import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import {
  acquireHostAdmission,
  AdmissionError,
  WRITER_ADMISSION_LEDGER_FILE,
  WRITER_ADMISSION_MARKER_FILE,
} from '@cindy/maker-core/handover-gate';
import {
  CLIENT_REGISTRY_DIRECTORY,
  cutoverScope,
  publishWindowsTransportClose,
  retirementFileIdentity,
} from '../host-cutover-launch';
import {
  linuxCutoverPaths,
  linuxDesktopTarget,
  publishLinuxRecord,
  publishLinuxRetirement,
  readLinuxCutover,
} from '../linuxCutoverBinding';
import { readSchemaMigrationBootIdentity } from '../localDb/schemaMigrationBootIdentity';
import { hasCustomVersionHandoverBlocker } from '../profileHandoverCustomVersion';
import {
  acquireManagedLock,
  enterManagedDesktop,
  hasManagedRetirement,
  managedRoute,
  pendingManagedRetirement,
  requestManagedRetirement,
} from '../profileHandoverLauncher';
import { recoveryStage } from '../profileHandoverRecovery';

const fsHooks = vi.hoisted(() => ({
  readdirSync: null as null | ((path: unknown) => string[] | undefined),
  unlinkSync: null as null | ((path: unknown) => void),
}));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readdirSync: ((...args: Parameters<typeof actual.readdirSync>) =>
      fsHooks.readdirSync?.(args[0]) ?? actual.readdirSync(...args)) as typeof actual.readdirSync,
    unlinkSync: ((path: Parameters<typeof actual.unlinkSync>[0]) => {
      fsHooks.unlinkSync?.(path);
      return actual.unlinkSync(path);
    }) as typeof actual.unlinkSync,
  };
});

const dispose: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  fsHooks.readdirSync = null;
  fsHooks.unlinkSync = null;
  for (const close of dispose.splice(0).reverse()) await close();
});

async function makeProfile(platform: 'darwin' | 'win32' | 'linux') {
  const appData = realpathSync.native(mkdtempSync(join(tmpdir(), 'handover-custom-ver-')));
  const region = platform === 'linux' ? 'cn' : 'global';
  const paths = linuxCutoverPaths(appData, region);
  const { source } = paths;
  const target = platform === 'linux' ? paths.target : source;
  const registry = join(source, '.dev-instances');
  mkdirSync(registry, { recursive: true, mode: 0o700 });
  dispose.push(async () => {
    if (platform === 'linux') {
      try { chmodSync(registry, 0o700); } catch {}
    }
    await rm(appData, { recursive: true, force: true });
  });
  const boot = process.platform === 'darwin' && platform === 'darwin'
    ? (await readSchemaMigrationBootIdentity())!
    : `${platform}:${randomUUID()}`;
  const input = {
    platform: platform as NodeJS.Platform,
    version: '1.2.3',
    region,
    appData,
    source,
  } as const;
  return { appData, paths, source, target, boot, input, receiptFile: join(source, 'handover-reboot.sqlite') };
}

function writeDarwinReceipt(source: string, boot: string, options?: { withEmptyCleanExit?: boolean; withCleanExitRow?: boolean }) {
  const file = join(source, 'handover-reboot.sqlite');
  const id = randomBytes(24).toString('hex');
  writeFileSync(file, '', { mode: 0o600 });
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE transport_close(id TEXT PRIMARY KEY, boot TEXT, scope TEXT, identity TEXT, owner TEXT, generation INTEGER)');
    db.prepare('INSERT INTO transport_close VALUES(?,?,?,?,?,?)').run(
      id,
      boot,
      cutoverScope(source),
      retirementFileIdentity(file, 1n, false),
      'test-owner',
      1,
    );
    if (options?.withEmptyCleanExit || options?.withCleanExitRow) {
      db.exec('PRAGMA journal_mode=PERSIST; CREATE TABLE IF NOT EXISTS clean_exit(id INTEGER PRIMARY KEY CHECK(id=1), boot TEXT, receipt TEXT, ledger TEXT, fingerprint TEXT, cohort TEXT, close_id TEXT, revision TEXT)');
      if (options.withCleanExitRow) {
        db.prepare('INSERT INTO clean_exit VALUES(1,?,?,?,?,?,?,?)').run(
          boot, id, 'ledger-id', 'f'.repeat(64), '[]', 'close-1', 'rev-1',
        );
      }
    }
  } finally {
    db.close();
  }
  return { file, id };
}

function writeCheckpointOutsideProfile(
  appData: string,
  region: 'global' | 'cn',
  id: string,
  record: Record<string, unknown>,
) {
  const digest = createHash('sha256').update(JSON.stringify([id])).digest('hex');
  const file = join(appData, `.cindy-handover-${region}-${digest}.json`);
  writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
  return file;
}

function writeServiceLock(dir: string, options?: { extraTable?: boolean }) {
  const lockPath = join(dir, 'cindy-host-service.lock.db');
  const db = new DatabaseSync(lockPath);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS ownership_lock(id INTEGER PRIMARY KEY CHECK(id=1))');
    if (options?.extraTable) db.exec('CREATE TABLE unexpected_data(id INTEGER PRIMARY KEY)');
  } finally {
    db.close();
  }
  return lockPath;
}

it('repro & fix: custom-version profile stays legacy before handover and recovers leftover unadopted receipt on macOS (including empty clean_exit, persist journal, and service lock)', async () => {
  const f = await makeProfile('darwin');
  mkdirSync(join(f.source, 'cindy-versions'), { recursive: true });
  writeFileSync(join(f.source, 'cindy-versions', 'selected.json'), JSON.stringify({ id: 'original' }));

  const { sharedProfileFingerprint } = await vi.importActual<{
    sharedProfileFingerprint(root: string): Promise<string>;
  }>('../../../../host/src/agent/retirement-coordinator');
  await expect(sharedProfileFingerprint(f.source)).rejects.toThrow(AdmissionError);

  expect(await managedRoute(f.input)).toBe('legacy');
  expect(lstatSync(f.receiptFile, { throwIfNoEntry: false })).toBeUndefined();
  expect(hasManagedRetirement()).toBe(false);

  const { id } = writeDarwinReceipt(f.source, f.boot, { withEmptyCleanExit: true });
  writeServiceLock(f.source);
  const cp = writeCheckpointOutsideProfile(f.appData, 'global', id, {
    id, boot: f.boot, owner: 'test-owner', generation: 1,
    binding: 'b'.repeat(64), fingerprint: 'f'.repeat(64), started: false,
  });

  expect(await managedRoute(f.input)).toBe('legacy');
  expect(lstatSync(f.receiptFile, { throwIfNoEntry: false })).toBeUndefined();
  expect(lstatSync(`${f.receiptFile}-journal`, { throwIfNoEntry: false })).toBeUndefined();
  expect(lstatSync(cp, { throwIfNoEntry: false })).toBeUndefined();
  expect(await managedRoute(f.input)).toBe('legacy');
});

it('handles all custom-version markers (selected.json, versions, launches/<uuid>.json, pending.json) across macOS, Windows, and Linux', async () => {
  const markers = [
    (root: string) => writeFileSync(join(root, 'cindy-versions', 'selected.json'), '{"id":"v1"}'),
    (root: string) => mkdirSync(join(root, 'cindy-versions', 'versions'), { recursive: true }),
    (root: string) => {
      mkdirSync(join(root, 'cindy-versions', 'launches'), { recursive: true });
      writeFileSync(join(root, 'cindy-versions', 'launches', `${randomUUID()}.json`), '{}');
    },
    (root: string) => writeFileSync(join(root, 'cindy-versions', 'pending.json'), '{"id":"x","pid":1}'),
  ];

  for (const setup of markers) {
    const mac = await makeProfile('darwin');
    mkdirSync(join(mac.source, 'cindy-versions'), { recursive: true });
    setup(mac.source);
    expect(await managedRoute(mac.input)).toBe('legacy');
    writeDarwinReceipt(mac.source, mac.boot);
    expect(await managedRoute(mac.input)).toBe('legacy');
    expect(lstatSync(mac.receiptFile, { throwIfNoEntry: false })).toBeUndefined();

    const win = await makeProfile('win32');
    mkdirSync(join(win.source, 'cindy-versions'), { recursive: true });
    setup(win.source);
    expect(await managedRoute(win.input)).toBe('legacy');
    publishWindowsTransportClose(win.source, win.boot, 'test-owner', 1, () => {});
    expect(await managedRoute(win.input)).toBe('legacy');
    expect(lstatSync(win.receiptFile, { throwIfNoEntry: false })).toBeUndefined();

    if (process.platform !== 'win32') {
      const lin = await makeProfile('linux');
      mkdirSync(join(lin.source, 'cindy-versions'), { recursive: true });
      setup(lin.source);
      expect(await managedRoute(lin.input)).toBe('legacy');
      publishLinuxRetirement(lin.paths, lin.source, lin.boot, 'test-owner', 1);
      const receipt = readLinuxCutover(lin.paths);
      const cp = writeCheckpointOutsideProfile(lin.appData, 'cn', receipt.id, {
        id: receipt.id, boot: receipt.boot, owner: receipt.owner, generation: receipt.generation,
        binding: 'b'.repeat(64), fingerprint: null, started: true,
      });
      writeServiceLock(lin.paths.target);
      expect(await managedRoute(lin.input)).toBe('legacy');
      expect(lstatSync(lin.paths.receipt, { throwIfNoEntry: false })).toBeUndefined();
      expect(lstatSync(`${lin.paths.receipt}.withdrawn-${receipt.id}`, { throwIfNoEntry: false })?.isDirectory()).toBe(true);
      expect(lstatSync(cp, { throwIfNoEntry: false })).toBeUndefined();
      expect(lstatSync(join(lin.paths.target, 'cindy-host-service.lock.db'), { throwIfNoEntry: false })).toBeUndefined();
      expect(linuxDesktopTarget(lin.paths, lin.source)).toBeUndefined();

      rmSync(join(lin.source, 'cindy-versions'), { recursive: true, force: true });
      expect(await managedRoute(lin.input)).toBe('retire');
      publishLinuxRetirement(lin.paths, lin.source, lin.boot, 'test-owner', 2);
      expect(readLinuxCutover(lin.paths).generation).toBe(2);
    }
  }
});

it('cancels armed retirement without writing receipt if custom versions appear mid-session', async () => {
  const f = await makeProfile('darwin');
  const resources = join(f.appData, 'Cindy.app', 'Contents', 'Resources');
  const hostBin = join(resources, 'cindy-host', 'bin');
  mkdirSync(hostBin, { recursive: true });
  writeFileSync(join(hostBin, 'node'), '');
  writeFileSync(join(hostBin, 'host.mjs'), '');
  writeFileSync(join(resources, 'cindy-host', 'release.json'), JSON.stringify({
    version: f.input.version, platform: f.input.platform, arch: process.arch, region: f.input.region,
  }));
  const macosDir = join(f.appData, 'Cindy.app', 'Contents', 'MacOS');
  mkdirSync(macosDir, { recursive: true });
  const fakeDesktop = join(macosDir, 'Cindy');
  linkSync(process.execPath, fakeDesktop);

  mkdirSync(join(f.source, 'cindy-versions', 'versions'), { recursive: true });
  const check = () => {};
  expect(await enterManagedDesktop(f.input, resources, async () => check)).toBe('legacy');
  expect(hasManagedRetirement()).toBe(false);

  rmSync(join(f.source, 'cindy-versions'), { recursive: true, force: true });
  expect(hasCustomVersionHandoverBlocker(f.source, f.input.platform)).toBe(false);
  mkdirSync(join(f.source, 'cindy-versions'), { recursive: true });
  writeFileSync(join(f.source, 'cindy-versions', 'selected.json'), '{"id":"v1"}');
  expect(hasCustomVersionHandoverBlocker(f.source, f.input.platform)).toBe(true);
  expect(requestManagedRetirement({ dataOwnerId: 'test-owner', generation: 1 })).toBe(false);
  expect(pendingManagedRetirement(f.source, { dataOwnerId: 'test-owner', generation: 1 })).toBeUndefined();
});

it('fails closed and preserves receipt when Host may have written or state cannot be proven unadopted (macOS & Windows)', async () => {
  {
    const f = await makeProfile('darwin');
    mkdirSync(join(f.source, 'cindy-versions', 'versions'), { recursive: true });
    writeDarwinReceipt(f.source, f.boot);
    const lease = await acquireHostAdmission(f.source, {
      async verifyRetirement() {},
      async fenceDatabases() {},
    }, true);
    lease.release();
    expect(await managedRoute(f.input)).toBe('coordinate');
    expect(lstatSync(f.receiptFile, { throwIfNoEntry: false })?.isFile()).toBe(true);
  }

  {
    const f = await makeProfile('darwin');
    mkdirSync(join(f.source, 'cindy-versions', 'versions'), { recursive: true });
    writeDarwinReceipt(f.source, f.boot);
    const db = new DatabaseSync(join(f.source, WRITER_ADMISSION_LEDGER_FILE));
    try {
      db.exec('CREATE TABLE handover(minimum INTEGER NOT NULL, state TEXT NOT NULL, profile TEXT NOT NULL)');
      db.prepare("INSERT INTO handover VALUES(1, 'pending', ?)").run(f.source);
    } finally { db.close(); }
    expect(await managedRoute(f.input)).toBe('coordinate');
    expect(lstatSync(f.receiptFile, { throwIfNoEntry: false })?.isFile()).toBe(true);
  }

  for (const setup of [
    (root: string) => writeFileSync(join(root, WRITER_ADMISSION_MARKER_FILE), JSON.stringify({ version: 1, profile: root })),
    (root: string) => writeFileSync(join(root, 'cindy-account.db.migration-runtime.json'), JSON.stringify({ version: 2 })),
  ]) {
    const f = await makeProfile('darwin');
    mkdirSync(join(f.source, 'cindy-versions', 'versions'), { recursive: true });
    writeDarwinReceipt(f.source, f.boot);
    setup(f.source);
    expect(await managedRoute(f.input)).toBe('coordinate');
    expect(lstatSync(f.receiptFile, { throwIfNoEntry: false })?.isFile()).toBe(true);
  }

  for (const setup of [
    (root: string) => writeFileSync(join(root, 'host-endpoint.json'), '{}'),
    (root: string) => writeFileSync(join(root, 'host-api-token'), 'secret'),
    (root: string) => mkdirSync(join(root, CLIENT_REGISTRY_DIRECTORY)),
    (root: string) => writeFileSync(join(root, 'cindy-host-runtime-owner.lock.db'), ''),
    (root: string) => writeFileSync(join(root, '.writer-admission.adopted.json.42-0123456789abcdef.tmp'), '{}'),
  ]) {
    const f = await makeProfile('darwin');
    mkdirSync(join(f.source, 'cindy-versions', 'versions'), { recursive: true });
    writeDarwinReceipt(f.source, f.boot);
    setup(f.source);
    const err = await managedRoute(f.input).catch(e => e);
    expect(err).toBeInstanceOf(AdmissionError);
    expect(recoveryStage(err)).toBe('VERIFY');
    expect(lstatSync(f.receiptFile, { throwIfNoEntry: false })?.isFile()).toBe(true);
  }

  {
    const f = await makeProfile('darwin');
    mkdirSync(join(f.source, 'cindy-versions', 'versions'), { recursive: true });
    writeDarwinReceipt(f.source, f.boot, { withCleanExitRow: true });
    const err = await managedRoute(f.input).catch(e => e);
    expect(err).toBeInstanceOf(AdmissionError);
    expect(recoveryStage(err)).toBe('VERIFY');
    expect(lstatSync(f.receiptFile, { throwIfNoEntry: false })?.isFile()).toBe(true);
  }

  {
    const f = await makeProfile('win32');
    mkdirSync(join(f.source, 'cindy-versions', 'versions'), { recursive: true });
    publishWindowsTransportClose(f.source, f.boot, 'test-owner', 1, () => {});
    const db = new DatabaseSync(f.receiptFile);
    try {
      const row = db.prepare('SELECT id,boot,scope,identity,owner,generation FROM transport_close').get()!;
      const digest = createHash('sha256').update(JSON.stringify(row)).digest('hex');
      db.exec('CREATE TABLE windows_reboot(id INTEGER PRIMARY KEY CHECK(id=1), receipt TEXT, scope TEXT, machine TEXT, boot TEXT, fingerprint TEXT, clean TEXT)');
      db.prepare('INSERT INTO windows_reboot VALUES(1,?,?,?,?,?,?)').run(
        digest, cutoverScope(f.source), 'm'.repeat(64), f.boot, 'f'.repeat(64), 'clean-id',
      );
    } finally { db.close(); }
    const err = await managedRoute(f.input).catch(e => e);
    expect(err).toBeInstanceOf(AdmissionError);
    expect(recoveryStage(err)).toBe('VERIFY');
    expect(lstatSync(f.receiptFile, { throwIfNoEntry: false })?.isFile()).toBe(true);
  }

  {
    const f = await makeProfile('darwin');
    mkdirSync(join(f.source, 'cindy-versions', 'versions'), { recursive: true });
    writeDarwinReceipt(f.source, f.boot);
    const lockPath = writeServiceLock(f.source);
    const holder = new DatabaseSync(lockPath);
    holder.exec('BEGIN EXCLUSIVE');
    dispose.push(() => holder.close());
    const err = await managedRoute(f.input).catch(e => e);
    expect(err).toBeInstanceOf(AdmissionError);
    expect(recoveryStage(err)).toBe('BUSY');
    expect(lstatSync(f.receiptFile, { throwIfNoEntry: false })?.isFile()).toBe(true);
  }
  {
    const f = await makeProfile('darwin');
    mkdirSync(join(f.source, 'cindy-versions', 'versions'), { recursive: true });
    writeDarwinReceipt(f.source, f.boot);
    const coordinatorLock = acquireManagedLock(f.input)!;
    expect(coordinatorLock).not.toBeNull();
    dispose.push(() => coordinatorLock.release());
    const err = await managedRoute(f.input).catch(e => e);
    expect(err).toBeInstanceOf(AdmissionError);
    expect(recoveryStage(err)).toBe('BUSY');
    expect(lstatSync(f.receiptFile, { throwIfNoEntry: false })?.isFile()).toBe(true);
  }
});

it('fails closed on Linux when target has imported data, sealed registry, or read-only .dev-instances, and rejects tampered cindy-versions markers', async () => {
  if (process.platform !== 'win32') {
    {
      const lin = await makeProfile('linux');
      mkdirSync(join(lin.source, 'cindy-versions', 'versions'), { recursive: true });
      publishLinuxRetirement(lin.paths, lin.source, lin.boot, 'test-owner', 1);
      writeFileSync(join(lin.paths.target, 'cindy-account.db'), 'imported');
      const err = await managedRoute(lin.input).catch(e => e);
      expect(err).toBeInstanceOf(AdmissionError);
      expect(recoveryStage(err)).toBe('VERIFY');
      expect(lstatSync(lin.paths.receipt, { throwIfNoEntry: false })?.isDirectory()).toBe(true);
    }

    {
      const lin = await makeProfile('linux');
      mkdirSync(join(lin.source, 'cindy-versions', 'versions'), { recursive: true });
      publishLinuxRetirement(lin.paths, lin.source, lin.boot, 'test-owner', 1);
      const receipt = readLinuxCutover(lin.paths);
      mkdirSync(join(lin.paths.receipt, 'registry'), { mode: 0o700 });
      chmodSync(join(lin.source, '.dev-instances'), 0o500);
      publishLinuxRecord(join(lin.paths.receipt, 'registry', 'sealed'), {
        receipt: receipt.id,
        ctime: String(lstatSync(join(lin.source, '.dev-instances'), { bigint: true }).ctimeNs),
      });
      const err = await managedRoute(lin.input).catch(e => e);
      expect(err).toBeInstanceOf(AdmissionError);
      expect(recoveryStage(err)).toBe('VERIFY');
      expect(lstatSync(lin.paths.receipt, { throwIfNoEntry: false })?.isDirectory()).toBe(true);
    }

    {
      const f = await makeProfile('darwin');
      const outside = mkdtempSync(join(tmpdir(), 'outside-versions-'));
      dispose.push(() => rm(outside, { recursive: true, force: true }));
      symlinkSync(outside, join(f.source, 'cindy-versions'));
      expect(hasCustomVersionHandoverBlocker(f.source, 'darwin')).toBe(false);
      expect(await managedRoute(f.input)).toBe('retire');
    }
    {
      const f = await makeProfile('darwin');
      mkdirSync(join(f.source, 'cindy-versions'), { recursive: true });
      const targetFile = join(f.source, 'other.json');
      writeFileSync(targetFile, '{"id":"x"}');
      linkSync(targetFile, join(f.source, 'cindy-versions', 'pending.json'));
      expect(hasCustomVersionHandoverBlocker(f.source, 'darwin')).toBe(false);
      expect(await managedRoute(f.input)).toBe('retire');
    }
  }
});

it('treats a launches directory that vanishes mid-scan as absent instead of failing startup routing', async () => {
  const withSelected = await makeProfile('darwin');
  mkdirSync(join(withSelected.source, 'cindy-versions', 'launches'), { recursive: true });
  writeFileSync(join(withSelected.source, 'cindy-versions', 'selected.json'), '{"id":"v1"}');
  const launchesOnly = await makeProfile('darwin');
  mkdirSync(join(launchesOnly.source, 'cindy-versions', 'launches'), { recursive: true });

  fsHooks.readdirSync = path => {
    if (typeof path === 'string' && path.endsWith(join('cindy-versions', 'launches'))) {
      throw Object.assign(new Error('ENOENT: no such file or directory, scandir'), { code: 'ENOENT' });
    }
    return undefined;
  };
  expect(hasCustomVersionHandoverBlocker(withSelected.source, 'darwin')).toBe(true);
  expect(await managedRoute(withSelected.input)).toBe('legacy');
  expect(hasCustomVersionHandoverBlocker(launchesOnly.source, 'darwin')).toBe(false);
});

it('removes the Linux service lock and journal only while the exclusive service lease is still held', async () => {
  if (process.platform === 'win32') return;
  const lin = await makeProfile('linux');
  mkdirSync(join(lin.source, 'cindy-versions'), { recursive: true });
  writeFileSync(join(lin.source, 'cindy-versions', 'selected.json'), '{"id":"v1"}');
  publishLinuxRetirement(lin.paths, lin.source, lin.boot, 'test-owner', 1);
  const lockPath = writeServiceLock(lin.paths.target);

  const leaseHeldDuringUnlink: boolean[] = [];
  fsHooks.unlinkSync = path => {
    if (path !== lockPath) return;
    const probe = new DatabaseSync(lockPath);
    try {
      probe.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
      probe.exec('ROLLBACK');
      leaseHeldDuringUnlink.push(false);
    } catch {
      leaseHeldDuringUnlink.push(true);
    } finally {
      probe.close();
    }
  };
  expect(await managedRoute(lin.input)).toBe('legacy');
  expect(leaseHeldDuringUnlink).toEqual([true]);
  expect(lstatSync(lockPath, { throwIfNoEntry: false })).toBeUndefined();
});
