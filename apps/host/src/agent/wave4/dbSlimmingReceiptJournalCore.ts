import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DbSlimmingRequestRecord } from '../../../../desktop/src/main/localDb/maintenanceStore.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../../../../desktop/src/main/utils/atomicWriteFile.js';

export const DB_SLIMMING_RECEIPT_JOURNAL_DIR = 'db-slimming-receipts';
const RECEIPT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type DbSlimmingReceiptActivePhase = 'scheduled' | 'running' | 'cancel-requested';
export type DbSlimmingReceiptTerminalPhase = 'completed' | 'cancelled' | 'failed';
export type DbSlimmingReceiptPhase = DbSlimmingReceiptActivePhase | DbSlimmingReceiptTerminalPhase;

export interface DbSlimmingReceiptRecord {
  readonly version: 1;
  readonly id: string;
  readonly ownerId: string;
  readonly botId: string;
  readonly pid: number;
  readonly processToken: string;
  readonly processIdentity: { readonly startedAtMs: number; readonly executablePath: string };
  readonly requestDigest: string;
  readonly databaseIdentity: string;
  readonly phase: DbSlimmingReceiptPhase;
  readonly targetsDigest?: string;
  readonly originalDatabaseRestored?: boolean;
}

const TERMINAL: ReadonlySet<string> = new Set(['completed', 'cancelled', 'failed']);
const PHASES: ReadonlySet<string> = new Set(['scheduled', 'running', 'cancel-requested', ...TERMINAL]);
const NEXT: Readonly<Record<DbSlimmingReceiptActivePhase, ReadonlySet<DbSlimmingReceiptPhase>>> = {
  scheduled: new Set(['running', 'cancel-requested', 'cancelled', 'completed', 'failed']),
  running: new Set(['cancel-requested', 'completed', 'failed']),
  'cancel-requested': new Set(['cancelled']),
};

export function isTerminalDbSlimmingReceiptPhase(phase: DbSlimmingReceiptPhase): phase is DbSlimmingReceiptTerminalPhase {
  return TERMINAL.has(phase);
}

export function dbSlimmingReceiptPath(profileDir: string, receiptId: string): string {
  if (!RECEIPT_ID_PATTERN.test(receiptId)) throw new Error('DB_SLIMMING_RECEIPT_ID_INVALID');
  return path.join(profileDir, DB_SLIMMING_RECEIPT_JOURNAL_DIR, `${receiptId.toLowerCase()}.json`);
}

export function dbSlimmingRequestDigest(request: DbSlimmingRequestRecord): string {
  const bound = [
    request.id,
    request.ownerId,
    request.createdAt,
    request.scannedAt,
    request.archivedBeforeMs,
    request.archiveAgeMonths,
    request.includeActiveTasks ?? null,
    request.estimatedMessageBytes ?? null,
    request.backupEnabled,
    request.backupDirectory ?? null,
    request.backupDirectoryIdentity ?? null,
  ];
  return createHash('sha256').update(JSON.stringify(bound)).digest('hex');
}

export function dbSlimmingTargetsDigest(request: DbSlimmingRequestRecord): string {
  const bound = [
    request.id,
    request.activeTaskCount ?? null,
    request.activeTaskIds ?? null,
    request.deletedTaskCount,
    request.archivedTaskCount,
    request.messageCount,
    request.beforeBytes,
  ];
  return createHash('sha256').update(JSON.stringify(bound)).digest('hex');
}

function targetsConsistent(request: DbSlimmingRequestRecord): boolean {
  const ids = request.activeTaskIds;
  if (!Array.isArray(ids) || ids.length !== request.activeTaskCount) return false;
  if (request.includeActiveTasks !== true && ids.length > 0) return false;
  return ids.every((id) => typeof id === 'string' && id.length > 0) && new Set(ids).size === ids.length;
}

export function dbSlimmingRequestMatchesReceipt(request: DbSlimmingRequestRecord, record: DbSlimmingReceiptRecord): boolean {
  if (request.id !== record.id || request.ownerId !== record.ownerId || dbSlimmingRequestDigest(request) !== record.requestDigest) {
    return false;
  }
  return request.phase === 'scheduled' || record.targetsDigest === dbSlimmingTargetsDigest(request);
}

export function readDatabaseFileIdentity(databasePath: string): string {
  const stat = fs.lstatSync(databasePath, { bigint: true });
  if (!stat.isFile() || !stat.ino) throw new Error('DB_SLIMMING_DATABASE_IDENTITY_UNAVAILABLE');
  return [stat.dev, stat.ino, stat.birthtimeNs].join('/');
}

function isRecord(value: unknown): value is DbSlimmingReceiptRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const identity = record.processIdentity as Record<string, unknown> | null | undefined;
  return (
    record.version === 1 &&
    typeof record.id === 'string' &&
    RECEIPT_ID_PATTERN.test(record.id) &&
    typeof record.ownerId === 'string' &&
    record.ownerId.length > 0 &&
    typeof record.botId === 'string' &&
    Number.isSafeInteger(record.pid) &&
    (record.pid as number) > 0 &&
    typeof record.processToken === 'string' &&
    !!identity &&
    typeof identity === 'object' &&
    typeof identity.startedAtMs === 'number' &&
    typeof identity.executablePath === 'string' &&
    typeof record.requestDigest === 'string' &&
    /^[0-9a-f]{64}$/.test(record.requestDigest) &&
    typeof record.databaseIdentity === 'string' &&
    record.databaseIdentity.length > 0 &&
    typeof record.phase === 'string' &&
    PHASES.has(record.phase) &&
    (record.targetsDigest === undefined || (typeof record.targetsDigest === 'string' && /^[0-9a-f]{64}$/.test(record.targetsDigest))) &&
    (record.originalDatabaseRestored === undefined || typeof record.originalDatabaseRestored === 'boolean')
  );
}

export type DbSlimmingReceiptRead =
  | { readonly state: 'absent' }
  | { readonly state: 'present'; readonly record: DbSlimmingReceiptRecord }
  | { readonly state: 'unreadable'; readonly reason: string };

export function readDbSlimmingReceipt(profileDir: string, receiptId: string): DbSlimmingReceiptRead {
  let raw: string | null;
  try {
    raw = readAtomicFileSync(dbSlimmingReceiptPath(profileDir, receiptId), { repair: false });
  } catch (error) {
    return { state: 'unreadable', reason: error instanceof Error ? error.message : String(error) };
  }
  if (raw === null) return { state: 'absent' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { state: 'unreadable', reason: error instanceof Error ? error.message : String(error) };
  }
  if (!isRecord(parsed) || parsed.id.toLowerCase() !== receiptId.toLowerCase()) {
    return { state: 'unreadable', reason: 'DB slimming receipt journal invalid structure' };
  }
  return { state: 'present', record: parsed };
}

export function dbSlimmingReceiptProvablyAbsent(profileDir: string, receiptId: string): boolean {
  const file = dbSlimmingReceiptPath(profileDir, receiptId);
  for (const candidate of [file, `${file}.bak`]) {
    try {
      fs.lstatSync(candidate, { bigint: true });
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
  }
  return true;
}

function write(profileDir: string, record: DbSlimmingReceiptRecord): void {
  atomicWriteFileSync(dbSlimmingReceiptPath(profileDir, record.id), JSON.stringify(record), { durable: true });
}

export function createDbSlimmingReceipt(profileDir: string, record: Omit<DbSlimmingReceiptRecord, 'version' | 'phase'>): DbSlimmingReceiptRecord {
  if (!dbSlimmingReceiptProvablyAbsent(profileDir, record.id)) throw new Error('DB_SLIMMING_RECEIPT_EXISTS');
  const created: DbSlimmingReceiptRecord = { ...record, version: 1, phase: 'scheduled' };
  if (!isRecord(created)) throw new Error('DB_SLIMMING_RECEIPT_INVALID');
  write(profileDir, created);
  return created;
}

export function advanceDbSlimmingReceipt(
  profileDir: string,
  expected: DbSlimmingReceiptRecord,
  phase: DbSlimmingReceiptPhase,
  originalDatabaseRestored?: boolean,
): DbSlimmingReceiptRecord {
  const live = readDbSlimmingReceipt(profileDir, expected.id);
  if (live.state !== 'present' || JSON.stringify(live.record) !== JSON.stringify(expected)) {
    throw new Error('DB_SLIMMING_RECEIPT_CHANGED');
  }
  if (live.record.phase === phase) return live.record;
  if (isTerminalDbSlimmingReceiptPhase(live.record.phase) || !NEXT[live.record.phase].has(phase)) {
    throw new Error('DB_SLIMMING_RECEIPT_TRANSITION_REFUSED');
  }
  const next: DbSlimmingReceiptRecord = {
    ...live.record,
    phase,
    ...(phase === 'failed' ? { originalDatabaseRestored: originalDatabaseRestored === true } : {}),
  };
  write(profileDir, next);
  return next;
}

export function bindDbSlimmingReceiptTargets(
  profileDir: string,
  expected: DbSlimmingReceiptRecord,
  request: DbSlimmingRequestRecord,
): DbSlimmingReceiptRecord {
  const live = readDbSlimmingReceipt(profileDir, expected.id);
  if (live.state !== 'present' || JSON.stringify(live.record) !== JSON.stringify(expected)) {
    throw new Error('DB_SLIMMING_RECEIPT_CHANGED');
  }
  if (
    live.record.phase !== 'running' ||
    request.phase !== 'scheduled' ||
    !dbSlimmingRequestMatchesReceipt(request, live.record) ||
    !targetsConsistent(request)
  ) {
    throw new Error('DB_SLIMMING_RECEIPT_TARGETS_REFUSED');
  }
  const targetsDigest = dbSlimmingTargetsDigest(request);
  if (live.record.targetsDigest === targetsDigest) return live.record;
  const next: DbSlimmingReceiptRecord = { ...live.record, targetsDigest };
  write(profileDir, next);
  return next;
}

export function discardScheduledDbSlimmingReceipt(profileDir: string, expected: DbSlimmingReceiptRecord): boolean {
  const live = readDbSlimmingReceipt(profileDir, expected.id);
  if (live.state === 'absent') return true;
  if (live.state !== 'present' || live.record.phase !== 'scheduled' || JSON.stringify(live.record) !== JSON.stringify(expected)) {
    return false;
  }
  const file = dbSlimmingReceiptPath(profileDir, expected.id);
  fs.rmSync(file, { force: true });
  fs.rmSync(`${file}.bak`, { force: true });
  return dbSlimmingReceiptProvablyAbsent(profileDir, expected.id);
}

export function listActiveDbSlimmingReceipts(profileDir: string, ownerId: string): DbSlimmingReceiptRecord[] {
  let names: string[];
  try {
    names = fs.readdirSync(path.join(profileDir, DB_SLIMMING_RECEIPT_JOURNAL_DIR));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const ids = new Set(
    names
      .map((name) => name.replace(/\.json(\.bak)?$/, ''))
      .filter((name) => RECEIPT_ID_PATTERN.test(name)),
  );
  const active: DbSlimmingReceiptRecord[] = [];
  for (const id of ids) {
    const read = readDbSlimmingReceipt(profileDir, id);
    if (read.state === 'present' && read.record.ownerId === ownerId && !isTerminalDbSlimmingReceiptPhase(read.record.phase)) {
      active.push(read.record);
    }
  }
  return active;
}
