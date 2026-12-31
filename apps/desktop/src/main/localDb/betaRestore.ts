import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { compareAppUpdateVersions } from '../updateVersionPolicy';
import { assertBetaRecoveryAdmission } from '../betaRecoveryAdmission';
import { betaRestoreSuffix } from '../../shared/betaRecovery';
import { assertNoBetaSlimming, betaOwnerRoot, withBetaMaintenance } from './betaMaintenance';
import { NETWORK_RECOVERY_WAITS_FILENAME, USAGE_LIMIT_WAITS_FILENAME } from '../maker-ipc/recoveryWaitFiles';
import { openMaintenanceDirectory } from '../utils/maintenanceDirectory';
import { renameSyncWithRetry, stageExclusiveFileSync } from '../utils/atomicWriteFile';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile';
import { createBetterSqliteDatabase } from './betterSqliteFactory';
import { getMigrationRuntimeConfig } from './migrationRuntime';
import { createMigrationRuntimeManifest, migrationRuntimeManifestPath, prepareMigrationRuntimeManifest } from './migrationRunner';
import { planBetaOwner, type BetaOwnerPlan } from './betaPlan';
import { stageBetaDatabase } from './betaStage';

interface Protection {
  seal(value: string): string;
  open(value: string): string;
}

const retryFiles = [NETWORK_RECOVERY_WAITS_FILENAME, USAGE_LIMIT_WAITS_FILENAME] as const;
type RetryFiles = Partial<Record<typeof retryFiles[number], string>>;

interface Request {
  id: string;
  created: number;
  file: string;
  source: string;
  version: string;
  schema: number;
  plan: BetaOwnerPlan;
  snapshot?: string;
  sourceManifest?: string;
  retries?: RetryFiles;
  staged?: string;
  dismissed?: boolean;
}

const pending = (file: string) => file + betaRestoreSuffix;
const archive = (request: Request) => request.file + '.beta-archive-' + request.id;
const receipt = (request: Request) => request.file + '.beta-history-' + request.created + '-' + request.id;
const staging = (request: Request) => request.file + '.beta-stage-' + request.id;

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('BETA_RECOVERY_UNVERIFIED');
}

function inspectEntry(file: string) {
  return fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
}

function identity(file: string, links = 1): string {
  const info = inspectEntry(file);
  check(info && info.isFile() && info.ino && info.nlink === BigInt(links));
  return [info.dev, info.ino, info.birthtimeNs].join(':');
}

function snapshotIdentity(file: string): string {
  const info = fs.lstatSync(file, { bigint: true });
  return [identity(file), info.size, info.mtimeNs].join(':');
}

function samePersistedIdentity(live: string, recorded: string | undefined): boolean {
  if (!recorded) return false;
  if (live === recorded) return true;
  if (process.platform === 'win32') return false;
  const liveParts = live.split(':');
  const recParts = recorded.split(':');
  if (liveParts.length !== recParts.length || (liveParts.length !== 3 && liveParts.length !== 5)) return false;
  if (!/^\d+$/.test(recParts[0]!) || !/^[1-9]\d*$/.test(liveParts[1]!)) return false;
  for (let i = 1; i < liveParts.length; i += 1) {
    if (liveParts[i] !== recParts[i]) return false;
  }
  return true;
}

function readSourceManifest(file: string) {
  const manifest = migrationRuntimeManifestPath(file);
  if (!inspectEntry(manifest)) return;
  const before = snapshotIdentity(manifest);
  const content = readBoundedFileNoFollowSync(manifest, 2 * 1024 * 1024);
  check(content && snapshotIdentity(manifest) === before);
  return content.toString('base64');
}

function syncFolder(file: string) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(path.dirname(file), 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function handleRetries(request: Request, operation: 'capture' | 'archive' | 'discard') {
  const owner = betaOwnerRoot(request.file);
  if (!inspectEntry(owner) && !request.retries) return;
  const dir = openMaintenanceDirectory(owner, { createTail: 0 });
  try {
    for (const name of retryFiles) {
      const current = path.join(dir.path, name);
      const archived = current + '.beta-archive-' + request.id;
      const expected = request.retries?.[name];
      if (operation === 'discard') {
        if (expected && inspectEntry(archived)) {
          check(samePersistedIdentity(snapshotIdentity(archived), expected));
          fs.unlinkSync(archived);
          syncFolder(archived);
        }
        continue;
      }
      if (operation === 'capture') {
        check(!inspectEntry(archived));
        if (inspectEntry(current)) (request.retries ??= {})[name] = snapshotIdentity(current);
        continue;
      }
      if (inspectEntry(current)) {
        renameSyncWithRetry(current, archived, true, () => {
          assertBetaRecoveryAdmission(request.file);
          check(!inspectEntry(archived) && expected && samePersistedIdentity(snapshotIdentity(current), expected));
        });
      }
      check(!inspectEntry(current) && (expected ? samePersistedIdentity(snapshotIdentity(archived), expected) : !inspectEntry(archived)));
      if (expected) syncFolder(archived);
    }
  } finally {
    dir.close();
  }
}

function write(file: string, data: string) {
  const temp = stageExclusiveFileSync(file, data, 0o600);
  renameSyncWithRetry(temp, file, true);
  syncFolder(file);
}

function verifyArchiveSupport(file: string) {
  const probe = stageExclusiveFileSync(file, '', 0o600);
  const link = probe + '.link';
  const original = identity(probe);
  try {
    fs.linkSync(probe, link);
    check(identity(link, 2) === original);
    fs.unlinkSync(link);
  } finally {
    if (inspectEntry(probe)?.nlink === 1n && identity(probe) === original) fs.unlinkSync(probe);
  }
}

function ensureCold(file: string) {
  for (const suffix of ['-wal', '-shm', '-journal']) check(!inspectEntry(file + suffix));
}

function clearStage(stage: string) {
  const files = ['-wal', '-shm', '-journal', ''].map(suffix => stage + suffix).filter(inspectEntry);
  const expected = files.map(file => identity(file));
  files.forEach((file, index) => {
    check(identity(file) === expected[index]);
    fs.unlinkSync(file);
  });
}

function checkpoint(file: string) {
  if (!inspectEntry(file + '-wal') && !inspectEntry(file + '-shm')) return ensureCold(file);
  const db = createBetterSqliteDatabase(file, { fileMustExist: true });
  try {
    const result = db.pragma('wal_checkpoint(TRUNCATE)') as { busy: number }[];
    check(result[0]?.busy === 0);
  } finally {
    db.close();
  }
  ensureCold(file);
}

function samePlan(a: BetaOwnerPlan, b: BetaOwnerPlan) {
  return a.database === b.database && a.mode === b.mode && a.backup === b.backup && a.restoredAt === b.restoredAt;
}

export class BetaRestore {
  constructor(private readonly protection: Protection) {}

  private read(file: string, record: string): Request {
    identity(record);
    const content = readBoundedFileNoFollowSync(record, 4 * 1024 * 1024);
    check(content);
    const request: Request = JSON.parse(this.protection.open(content.toString('utf8')));
    check(request.file === file && request.plan.database === path.basename(file) &&
      /^[a-f0-9-]{36}$/.test(request.id));
    return request;
  }

  private save(record: string, request: Request) {
    const data = this.protection.seal(JSON.stringify(request));
    check(Buffer.byteLength(data) <= 4 * 1024 * 1024);
    write(record, data);
  }

  arm(root: string, version: string, schema: number, plans: BetaOwnerPlan[]) {
    const requests: Request[] = [];
    const previous = new Map<string, Request>();
    const cancel = () => {
      for (const request of requests) {
        const file = request.file;
        if (inspectEntry(pending(file)) && this.read(file, pending(file)).id === request.id && !inspectEntry(archive(request))) {
          const prior = previous.get(file);
          if (prior) this.save(pending(file), prior);
          else fs.unlinkSync(pending(file));
        }
      }
    };
    try {
      let space = 256n * 1024n * 1024n;
      for (const plan of plans) {
        if (plan.mode === 'current') continue;
        check(path.basename(plan.database) === plan.database);
        const file = path.join(root, plan.database);
        assertNoBetaSlimming(file);
        if (inspectEntry(pending(file))) {
          const prior = this.read(file, pending(file));
          check(!prior.staged && !inspectEntry(archive(prior)) && !inspectEntry(staging(prior)) &&
            samePersistedIdentity(identity(file), prior.source));
          previous.set(file, prior);
        }
        if (plan.backup) {
          check(path.basename(plan.backup) === plan.backup && plan.backup.startsWith(plan.database + '.bak.'));
          space += fs.lstatSync(path.join(root, plan.backup), { bigint: true }).size;
        }
        const snapshot = plan.backup ? snapshotIdentity(path.join(root, plan.backup)) : undefined;
        const request = {
          id: randomUUID(), file, version, schema, plan, created: Date.now(), source: identity(file), snapshot,
        };
        requests.push(request);
        check(!inspectEntry(archive(request)) && !inspectEntry(receipt(request)));
      }
      if (requests.length) {
        const disk = fs.statfsSync(root, { bigint: true });
        check(disk.bavail * disk.bsize >= space);
        verifyArchiveSupport(requests[0].file);
      }
      for (const request of requests) {
        const file = request.file;
        this.save(pending(file), request);
      }
      return cancel;
    } catch (error) {
      cancel();
      throw error;
    }
  }

  async apply(file: string, version: string, writer: boolean, stable = false) {
    if (!inspectEntry(pending(file))) return;
    check(writer);
    assertBetaRecoveryAdmission(file);
    return withBetaMaintenance(file, () => this.applyExclusive(file, version, stable));
  }

  private async applyExclusive(file: string, version: string, stable: boolean) {
    const assertExclusive = () => {
      assertBetaRecoveryAdmission(file);
      assertNoBetaSlimming(file);
    };
    assertExclusive();
    const request = this.read(file, pending(file));
    const saved = archive(request);
    const stage = staging(request);
    if (request.staged && inspectEntry(saved)) {
      if (inspectEntry(file)?.nlink === 1n) {
        check(samePersistedIdentity(identity(saved), request.source) && samePersistedIdentity(identity(file), request.staged));
        this.finish(request);
        return;
      }
      const liveFile = identity(file, 2);
      check(liveFile === identity(saved, 2) && samePersistedIdentity(liveFile, request.source));
      fs.unlinkSync(saved);
    }
    const liveSource = identity(file);
    check(!inspectEntry(saved) && samePersistedIdentity(liveSource, request.source));
    const newerStable = stable && !version.includes('-') && compareAppUpdateVersions(version, request.version) === 'newer';
    if (version !== request.version && !newerStable) {
      clearStage(stage);
      fs.unlinkSync(pending(file));
      return;
    }
    const { drizzleDir } = getMigrationRuntimeConfig();
    const schema = createMigrationRuntimeManifest(drizzleDir).migrations.at(-1)?.seq;
    check(schema !== undefined && (newerStable ? schema >= request.schema : schema === request.schema));
    const plan = await planBetaOwner(file, schema, request.plan);
    assertExclusive();
    check(this.read(file, pending(file)).id === request.id && identity(file) === liveSource);
    if (plan.mode === 'current') {
      clearStage(stage);
      fs.unlinkSync(pending(file));
      return;
    }
    check(samePlan(plan, request.plan));
    const backup = plan.backup ? path.join(path.dirname(file), plan.backup) : null;
    const liveBackup = backup ? snapshotIdentity(backup) : null;
    if (backup) check(samePersistedIdentity(liveBackup!, request.snapshot));
    const sourceManifest = readSourceManifest(file);
    prepareMigrationRuntimeManifest(file, drizzleDir, schema, false, () => {});
    checkpoint(file);
    const sourceSnapshot = snapshotIdentity(file);
    clearStage(stage);
    ensureCold(stage);
    await stageBetaDatabase(stage, backup, schema);
    assertExclusive();
    check(this.read(file, pending(file)).id === request.id && readSourceManifest(file) === sourceManifest);
    request.sourceManifest = sourceManifest;
    request.retries = undefined;
    handleRetries(request, 'capture');
    ensureCold(stage);
    if (backup) check(snapshotIdentity(backup) === liveBackup);
    request.staged = identity(stage);
    const fd = fs.openSync(stage, 'r+');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    this.save(pending(file), request);
    check(snapshotIdentity(file) === sourceSnapshot && this.read(file, pending(file)).id === request.id);
    ensureCold(file);
    fs.linkSync(file, saved);
    syncFolder(file);
    renameSyncWithRetry(stage, file, true, () => {
      assertExclusive();
      check(readSourceManifest(file) === sourceManifest);
      check(identity(file, 2) === liveSource && identity(saved, 2) === liveSource);
      check(identity(stage) === request.staged);
      ensureCold(file);
    });
    this.finish(request);
  }

  private finish(request: Request) {
    handleRetries(request, 'archive');
    this.save(receipt(request), request);
    fs.unlinkSync(pending(request.file));
    syncFolder(request.file);
  }

  private latest(file: string) {
    if (inspectEntry(pending(file))) return;
    const prefix = path.basename(file) + '.beta-history-';
    const name = fs.readdirSync(path.dirname(file))
      .filter(entry => entry.startsWith(prefix) && /^\d{13}-[a-f0-9-]{36}$/.test(entry.slice(prefix.length)))
      .sort().at(-1);
    if (!name) return;
    const record = path.join(path.dirname(file), name);
    const request = this.read(file, record);
    const saved = archive(request);
    check(receipt(request) === record);
    check(request.staged && !samePersistedIdentity(identity(file), request.source) && samePersistedIdentity(identity(saved), request.source));
    return request;
  }

  history(file: string) {
    const request = this.latest(file);
    if (!request) return;
    return { prompt: !request.dismissed, restoredAt: request.plan.restoredAt, saved: archive(request) };
  }

  dismiss(file: string) {
    const request = this.latest(file);
    check(request);
    this.save(receipt(request), { ...request, dismissed: true });
  }

  discard(file: string) {
    const request = this.latest(file);
    check(request);
    ensureCold(archive(request));
    if (request.retries) handleRetries(request, 'discard');
    fs.unlinkSync(archive(request));
    fs.unlinkSync(receipt(request));
  }
}
