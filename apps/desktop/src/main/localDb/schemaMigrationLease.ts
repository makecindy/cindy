import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile';
import {
  isProvenDifferentBoot,
  isWindowsBootIdentityV2,
  readSchemaMigrationBootIdentity,
} from './schemaMigrationBootIdentity';

export type SchemaLeaseFailureReason =
  'writer-active' | 'readers-active' | 'lock-corrupt' | 'lock-unreadable' | 'recovery-busy';

export interface SchemaMigrationLease {
  kind: 'reader' | 'writer';
  release(): void;
}

export type AcquireSchemaMigrationLeaseResult =
  | { acquired: true; lease: SchemaMigrationLease }
  | { acquired: false; reason: SchemaLeaseFailureReason; activeReaderCount?: number };

export type EnsureSchemaMigrationReaderLeaseResult =
  | { acquired: true; newlyAcquired: boolean }
  | { acquired: false; reason: SchemaLeaseFailureReason };

export type SchemaStartupLeaseResult =
  | {
      acquired: true;
      kind: 'reader' | 'writer';
      lease: SchemaMigrationLease;
      newlyAcquired: boolean;
    }
  | {
      acquired: false;
      reason: SchemaLeaseFailureReason;
      activeReaderCount?: number;
    };

export interface AcquireSchemaStartupLeaseOptions {
  dbFilePath: string;
  packaged: boolean;
  sharedPassive: boolean;
  readerLifecycle?: SchemaMigrationReaderLeaseLifecycle;
}

export async function acquireSchemaStartupLease(
  options: AcquireSchemaStartupLeaseOptions,
): Promise<SchemaStartupLeaseResult> {
  const readerLifecycle = options.readerLifecycle ?? new SchemaMigrationReaderLeaseLifecycle();
  if (options.sharedPassive) {
    const result = await readerLifecycle.ensure(options.dbFilePath);
    return result.acquired
      ? {
          acquired: true,
          kind: 'reader',
          lease: readerLifecycleLease(readerLifecycle, result),
          newlyAcquired: result.newlyAcquired,
        }
      : result;
  }

  const writer = await acquireSchemaMigrationWriterLease(options.dbFilePath);
  if (writer.acquired) {
    return { acquired: true, kind: 'writer', lease: writer.lease, newlyAcquired: true };
  }
  if (!options.packaged || writer.reason !== 'readers-active') return writer;

  const packagedReader = await readerLifecycle.ensure(options.dbFilePath);
  return packagedReader.acquired
    ? {
        acquired: true,
        kind: 'reader',
        lease: readerLifecycleLease(readerLifecycle, packagedReader),
        newlyAcquired: packagedReader.newlyAcquired,
      }
    : packagedReader;
}

function readerLifecycleLease(
  lifecycle: SchemaMigrationReaderLeaseLifecycle,
  result: EnsureSchemaMigrationReaderLeaseResult,
): SchemaMigrationLease {
  return {
    kind: 'reader',
    release: () => {
      if ('newlyAcquired' in result && result.newlyAcquired) lifecycle.release();
    },
  };
}

interface LeaseOwner {
  pid: number;
  token: string;
  createdAt: string;
}

function leasePaths(dbFilePath: string): { writer: string; readers: string } {
  return {
    writer: `${dbFilePath}.schema-writer.lock`,
    readers: `${dbFilePath}.schema-readers`,
  };
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function parseOwner(bytes: Buffer): LeaseOwner | null {
  try {
    const parsed = JSON.parse(bytes.toString('utf8')) as Partial<LeaseOwner> | null;
    if (
      !parsed ||
      typeof parsed.pid !== 'number' ||
      !Number.isSafeInteger(parsed.pid) ||
      parsed.pid <= 0 ||
      typeof parsed.token !== 'string' ||
      parsed.token.length === 0 ||
      typeof parsed.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(parsed.createdAt))
    ) {
      return null;
    }
    return parsed as LeaseOwner;
  } catch {
    return null;
  }
}

type RecordSnapshot =
  | { state: 'missing' | 'unreadable' }
  | {
      state: 'readable';
      owner: LeaseOwner | null;
      fingerprint: string;
      identity: string;
      bytes: Buffer;
    };

function sidecarPath(filePath: string, suffix: string): string {
  const parent = path.dirname(filePath);
  return path.basename(parent).endsWith('.schema-readers')
    ? path.join(
        path.dirname(parent),
        `${path.basename(parent)}.${path.basename(filePath)}${suffix}`,
      )
    : `${filePath}${suffix}`;
}

function readRecord(filePath: string): RecordSnapshot {
  try {
    const before = fs.lstatSync(filePath, { bigint: true });
    const bytes = readBoundedFileNoFollowSync(filePath, 16 * 1024);
    const after = fs.lstatSync(filePath, { bigint: true });
    const identity = (stat: fs.BigIntStats) =>
      [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].join(':');
    if (!bytes || !before.isFile() || identity(before) !== identity(after)) {
      return { state: 'unreadable' };
    }
    return {
      state: 'readable',
      owner: parseOwner(bytes),
      bytes,
      identity: [after.dev, after.ino, after.size, after.mtimeNs, after.birthtimeNs].join(':'),
      fingerprint: crypto.createHash('sha256').update(identity(after)).update(bytes).digest('hex'),
    };
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
}

function writeOwnerExclusive(filePath: string, owner: LeaseOwner): boolean {
  const stagingPath = sidecarPath(filePath, `.candidate-${owner.pid}-${owner.token}`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(stagingPath, 'wx', 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(owner)}\n`, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.linkSync(stagingPath, filePath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try {
      fs.unlinkSync(stagingPath);
    } catch {
    }
  }
}

async function clearInactiveRecord(filePath: string): Promise<SchemaLeaseFailureReason | null> {
  const record = readRecord(filePath);
  if (record.state === 'missing') return null;
  if (record.state !== 'readable') return 'lock-unreadable';
  const legacyObservationPath = sidecarPath(filePath, '.recovery-observation');
  const v2ObservationPath = sidecarPath(filePath, '.recovery-observation.v2');
  let observationPath = legacyObservationPath;
  if (record.owner) {
    if (isProcessAlive(record.owner.pid)) return 'writer-active';
  } else {
    const boot = await readSchemaMigrationBootIdentity();
    if (!boot) return 'lock-corrupt';
    if (isWindowsBootIdentityV2(boot)) {
      observationPath = v2ObservationPath;
    }
    let previous: { boot?: string; fingerprint?: string } | null = null;
    try {
      const bytes = readBoundedFileNoFollowSync(observationPath, 4096);
      previous = bytes ? JSON.parse(bytes.toString('utf8')) : null;
    } catch {
    }
    if (
      !previous ||
      typeof previous.boot !== 'string' ||
      !isProvenDifferentBoot(previous.boot, boot) ||
      previous.fingerprint !== record.fingerprint
    ) {
      const candidate = `${observationPath}.${crypto.randomUUID()}.tmp`;
      let fd: number | undefined;
      try {
        fd = fs.openSync(candidate, 'wx', 0o600);
        fs.writeFileSync(fd, JSON.stringify({ boot, fingerprint: record.fingerprint }), 'utf8');
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = undefined;
        fs.renameSync(candidate, observationPath);
      } catch {
        return 'lock-unreadable';
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
        try {
          fs.unlinkSync(candidate);
        } catch {
        }
      }
      return 'lock-corrupt';
    }
  }

  const current = readRecord(filePath);
  if (current.state === 'missing') return null;
  if (current.state !== 'readable' || current.fingerprint !== record.fingerprint) {
    return 'recovery-busy';
  }
  const backup = sidecarPath(filePath, `.schema-lease-backup-${crypto.randomUUID()}`);
  try {
    fs.renameSync(filePath, backup);
    const isolated = readRecord(backup);
    if (
      isolated.state !== 'readable' ||
      isolated.identity !== record.identity ||
      !isolated.bytes.equals(record.bytes)
    ) {
      try {
        fs.linkSync(backup, filePath);
      } catch {
      }
      return 'recovery-busy';
    }
    try {
      fs.unlinkSync(legacyObservationPath);
    } catch {
    }
    try {
      fs.unlinkSync(v2ObservationPath);
    } catch {
    }
    return null;
  } catch {
    return 'lock-unreadable';
  }
}

async function withLeaseTransition(
  dbFilePath: string,
  task: () => Promise<AcquireSchemaMigrationLeaseResult>,
): Promise<AcquireSchemaMigrationLeaseResult> {
  const gate = `${dbFilePath}.schema-transition`;
  const boot = await readSchemaMigrationBootIdentity();
  const bootTag = boot ? crypto.createHash('sha256').update(boot).digest('hex') : null;
  const bootTagVersion = boot && isWindowsBootIdentityV2(boot) ? 'v2' : '';
  const bootTagSegment = bootTag
    ? `-boot-${bootTagVersion ? `${bootTagVersion}-` : ''}${bootTag}`
    : '';
  const marker = `owner-${process.pid}-${crypto.randomUUID()}${bootTagSegment}`;
  const candidate = `${gate}.${marker}.candidate`;
  let held = false;
  try {
    fs.mkdirSync(candidate, { mode: 0o700 });
    fs.writeFileSync(path.join(candidate, marker), '', { flag: 'wx', mode: 0o600 });
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.renameSync(candidate, gate);
        held = true;
        return await task();
      } catch (error) {
        if (held) throw error;
        let entries: string[];
        try {
          if (!fs.lstatSync(gate).isDirectory()) {
            return { acquired: false, reason: 'lock-unreadable' };
          }
          entries = fs.readdirSync(gate);
        } catch (readError) {
          if ((readError as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw readError;
        }
        if (entries.length > 0) {
          const owner =
            entries.length === 1 &&
            /^owner-([1-9]\d*)-[a-f0-9-]{36}(?:-boot-(?:(v2)-)?([a-f0-9]{64}))?$/.exec(entries[0]);
          if (!owner) return { acquired: false, reason: 'lock-unreadable' };
          const ownerVersion = owner[2] ?? '';
          const ownerBootTag = owner[3];
          const fromPreviousBoot = Boolean(
            bootTag && ownerBootTag && ownerVersion === bootTagVersion && ownerBootTag !== bootTag,
          );
          if (!fromPreviousBoot && isProcessAlive(Number(owner[1]))) {
            return { acquired: false, reason: 'recovery-busy' };
          }
          try {
            fs.unlinkSync(path.join(gate, entries[0]));
          } catch (unlinkError) {
            if ((unlinkError as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkError;
          }
        }
        try {
          fs.rmdirSync(gate);
        } catch (removeError) {
          const code = (removeError as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw removeError;
        }
      }
    }
    return { acquired: false, reason: 'recovery-busy' };
  } catch {
    return { acquired: false, reason: 'lock-unreadable' };
  } finally {
    const directory = held ? gate : candidate;
    try {
      fs.unlinkSync(path.join(directory, marker));
    } catch {
    }
    try {
      fs.rmdirSync(directory);
    } catch {
    }
  }
}

function createOwner(): LeaseOwner {
  return {
    pid: process.pid,
    token: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
  };
}

function releaseOwnedFile(filePath: string, owner: LeaseOwner): void {
  const current = readRecord(filePath);
  if (
    current.state !== 'readable' ||
    current.owner?.token !== owner.token ||
    current.owner.pid !== owner.pid
  )
    return;
  try {
    fs.unlinkSync(filePath);
  } catch {
  }
}

async function activeReaderFiles(
  readersDir: string,
): Promise<{ count: number; failure?: SchemaLeaseFailureReason }> {
  let entries: string[];
  try {
    entries = fs.readdirSync(readersDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { count: 0 };
    throw err;
  }
  let count = 0;
  for (const entry of entries) {
    const filePath = path.join(readersDir, entry);
    const failure = await clearInactiveRecord(filePath);
    if (failure === 'writer-active') count++;
    else if (failure) return { count, failure };
  }
  return { count };
}

export async function acquireSchemaMigrationReaderLease(
  dbFilePath: string,
): Promise<AcquireSchemaMigrationLeaseResult> {
  return withLeaseTransition(dbFilePath, async () => {
    const paths = leasePaths(dbFilePath);
    const failure = await clearInactiveRecord(paths.writer);
    if (failure) return { acquired: false, reason: failure };

    fs.mkdirSync(paths.readers, { recursive: true, mode: 0o700 });
    const owner = createOwner();
    const readerPath = path.join(paths.readers, `${owner.pid}-${owner.token}.json`);
    if (!writeOwnerExclusive(readerPath, owner)) {
      return { acquired: false, reason: 'writer-active' };
    }

    if (fs.existsSync(paths.writer)) {
      releaseOwnedFile(readerPath, owner);
      return { acquired: false, reason: 'writer-active' };
    }

    return {
      acquired: true,
      lease: {
        kind: 'reader',
        release: () => releaseOwnedFile(readerPath, owner),
      },
    };
  });
}

export async function acquireSchemaMigrationWriterLease(
  dbFilePath: string,
): Promise<AcquireSchemaMigrationLeaseResult> {
  return withLeaseTransition(dbFilePath, async () => {
    const paths = leasePaths(dbFilePath);
    const failure = await clearInactiveRecord(paths.writer);
    if (failure) return { acquired: false, reason: failure };
    const owner = createOwner();
    if (!writeOwnerExclusive(paths.writer, owner)) {
      return { acquired: false, reason: 'writer-active' };
    }

    let admitted = false;
    try {
      const readers = await activeReaderFiles(paths.readers);
      if (readers.failure || readers.count > 0) {
        return {
          acquired: false,
          reason: readers.failure ?? 'readers-active',
          activeReaderCount: readers.count,
        };
      }
      admitted = true;
      return {
        acquired: true,
        lease: { kind: 'writer', release: () => releaseOwnedFile(paths.writer, owner) },
      };
    } finally {
      if (!admitted) releaseOwnedFile(paths.writer, owner);
    }
  });
}

export class SchemaMigrationReaderLeaseLifecycle {
  private lease: SchemaMigrationLease | null = null;
  private dbFilePath: string | null = null;
  private generation = 0;
  private pending: {
    dbFilePath: string;
    result: Promise<EnsureSchemaMigrationReaderLeaseResult>;
  } | null = null;

  async ensure(dbFilePath: string): Promise<EnsureSchemaMigrationReaderLeaseResult> {
    if (this.lease && this.dbFilePath === dbFilePath) {
      return { acquired: true, newlyAcquired: false };
    }
    if (this.pending?.dbFilePath === dbFilePath) {
      const result = await this.pending.result;
      return result.acquired ? { acquired: true, newlyAcquired: false } : result;
    }
    this.release();
    const generation = this.generation;
    const result = acquireSchemaMigrationReaderLease(dbFilePath).then(
      (acquired): EnsureSchemaMigrationReaderLeaseResult => {
        if (generation !== this.generation) {
          if (acquired.acquired) acquired.lease.release();
          return { acquired: false, reason: 'recovery-busy' };
        }
        if (!acquired.acquired) return acquired;
        this.lease = acquired.lease;
        this.dbFilePath = dbFilePath;
        return { acquired: true, newlyAcquired: true };
      },
    );
    this.pending = { dbFilePath, result };
    try {
      return await result;
    } finally {
      if (this.pending?.result === result) this.pending = null;
    }
  }

  closeConnection(preserveSchemaMigrationLease = false): void {
    if (!preserveSchemaMigrationLease) this.release();
  }

  release(): void {
    this.generation++;
    this.pending = null;
    this.lease?.release();
    this.lease = null;
    this.dbFilePath = null;
  }
}
