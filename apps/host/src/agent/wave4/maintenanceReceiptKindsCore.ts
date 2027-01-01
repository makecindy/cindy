import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import {
  dbSlimmingRequestPath,
  readDbSlimmingRequest,
  readDbSlimmingResult,
} from '../../../../desktop/src/main/localDb/maintenanceStore.js';
import { ownerDatabasePath } from '../../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import {
  dbSlimmingReceiptProvablyAbsent,
  dbSlimmingRequestMatchesReceipt,
  isTerminalDbSlimmingReceiptPhase,
  readDbSlimmingReceipt,
  type DbSlimmingReceiptRecord,
} from './dbSlimmingReceiptJournalCore.js';
import { openMaintenanceDirectory } from '../../../../desktop/src/main/utils/maintenanceDirectory.js';
import { readBoundedFileNoFollow } from '../../../../desktop/src/main/utils/readBoundedFile.js';
import { withWorkspaceMaintenanceReceipt } from '../../../../desktop/src/main/workspace-migration/service.js';
import type { ColdStartLeftoverLookup, LookupColdStartLeftover } from '../../maintenance-launch.js';
import type { MaintenanceTarget } from '../../maintenance-restart.js';

export type ReceiptDiskState =
  | { readonly state: 'pending' }
  | {
      readonly state: 'terminal';
      readonly terminal: 'completed' | 'cancelled' | 'failed';
      readonly backupRemaining: boolean;
      readonly retainedForHold?: boolean;
    }
  | { readonly state: 'unknown'; readonly reason: string };

export interface MaintenanceReceiptKind {
  readonly kind: string;
  claims(botId: string): boolean;
  isPendingLive(input: { readonly profileDir: string; readonly target: MaintenanceTarget }): Promise<boolean>;
  classifyOnDisk(input: {
    readonly profileDir: string;
    readonly target: MaintenanceTarget;
    readonly registrarToken: string | undefined;
  }): Promise<ReceiptDiskState> | ReceiptDiskState;
  isAbsentSync(input: ReceiptRecordQuery): boolean;
  holdsRecordSync(input: ReceiptRecordQuery): boolean;
  lookupLeftover?(input: ReceiptRecordQuery): ColdStartLeftoverLookup;
}

export interface ReceiptRecordQuery {
  readonly profileDir: string;
  readonly ownerId: string;
  readonly receiptId: string;
  readonly botId: string;
}

export const DB_SLIMMING_MAINTENANCE_BOT_ID = '__db_slimming__';
const RESERVED_MAINTENANCE_BOT_IDS: ReadonlySet<string> = new Set([DB_SLIMMING_MAINTENANCE_BOT_ID]);

export const MANAGED_MAINTENANCE_TOKEN_PREFIX = 'maintenance-v1:';
const WORKSPACE_ACTIVE_PHASES = new Set(['pending', 'copying', 'prepared', 'switching', 'linked']);

export function workspaceJournalFileName(botId: string): string {
  return `${createHash('sha256').update(botId).digest('hex')}.json`;
}

function fileProvablyAbsentSync(filePath: string): boolean {
  try {
    fs.lstatSync(filePath, { bigint: true });
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

type WorkspaceJournalRecord = {
  version?: unknown;
  id?: unknown;
  botId?: unknown;
  pid?: unknown;
  processToken?: unknown;
  processIdentity?: { startedAtMs?: unknown; executablePath?: unknown } | null;
  phase?: unknown;
  backupRemaining?: unknown;
  exitHold?: unknown;
};

function referencesExitHold(record: WorkspaceJournalRecord, receiptId: string): boolean {
  if (!Array.isArray(record.exitHold)) return false;
  return record.exitHold.some(
    (entry) => Boolean(entry) && typeof entry === 'object' && (entry as { id?: unknown }).id === receiptId,
  );
}

async function readWorkspaceJournalRecord(
  directory: string,
  segments: readonly string[],
): Promise<{ record: WorkspaceJournalRecord } | { reason: string }> {
  let raw: Buffer | null;
  try {
    const dir = openMaintenanceDirectory(directory);
    try {
      raw = await readBoundedFileNoFollow(path.join(dir.path, ...segments), 16 * 1024);
    } finally {
      dir.close();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { reason: `Workspace migration journal unreadable: ${message}` };
  }
  if (!raw) {
    return { reason: 'Workspace migration journal missing or unreadable' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { reason: `Workspace migration journal corrupt: ${message}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { reason: 'Workspace migration journal invalid structure' };
  }
  return { record: parsed as WorkspaceJournalRecord };
}

function journalIdentityMismatch(
  receipt: WorkspaceJournalRecord,
  target: MaintenanceTarget,
  registrarToken: string | undefined,
): string | null {
  if (
    receipt.version !== 1 ||
    receipt.id !== target.receipt.receiptId ||
    receipt.botId !== target.receipt.botId ||
    receipt.pid !== target.receipt.registrar.pid ||
    typeof receipt.processToken !== 'string' ||
    !receipt.processToken.startsWith(MANAGED_MAINTENANCE_TOKEN_PREFIX) ||
    !receipt.processIdentity ||
    receipt.processIdentity.startedAtMs !== target.receipt.registrar.startedAtMs ||
    receipt.processIdentity.executablePath !== target.receipt.registrar.executablePath
  ) {
    return 'Workspace migration journal identity mismatch';
  }
  if (registrarToken !== undefined && receipt.processToken !== registrarToken) {
    return 'Workspace migration journal registrar token mismatch';
  }
  return null;
}

function classifyJournalPhase(receipt: WorkspaceJournalRecord): ReceiptDiskState {
  if (typeof receipt.phase !== 'string') {
    return { state: 'unknown', reason: 'Workspace migration journal phase missing' };
  }
  if (WORKSPACE_ACTIVE_PHASES.has(receipt.phase)) {
    return { state: 'pending' };
  }
  const backupRemaining = receipt.backupRemaining === true;
  if (receipt.phase === 'completed') {
    if (backupRemaining) return { state: 'pending' };
    return { state: 'terminal', terminal: 'completed', backupRemaining: false };
  }
  if (receipt.phase === 'cancelled' || receipt.phase === 'failed') {
    return { state: 'terminal', terminal: receipt.phase, backupRemaining };
  }
  return { state: 'unknown', reason: `Workspace migration journal unknown phase: ${receipt.phase}` };
}

async function classifySupersededWorkspaceReceipt(
  migrationsDir: string,
  target: MaintenanceTarget,
  registrarToken: string | undefined,
): Promise<ReceiptDiskState> {
  const botDigest = createHash('sha256').update(target.receipt.botId).digest('hex');
  const archived = await readWorkspaceJournalRecord(migrationsDir, ['history', botDigest, `${target.receipt.receiptId}.json`]);
  if ('reason' in archived) {
    return { state: 'unknown', reason: 'Workspace migration journal identity mismatch' };
  }
  const mismatch = journalIdentityMismatch(archived.record, target, registrarToken);
  if (mismatch) return { state: 'unknown', reason: mismatch };
  const verdict = classifyJournalPhase(archived.record);
  if (verdict.state !== 'terminal') {
    return { state: 'unknown', reason: 'Workspace migration journal superseded while still active' };
  }
  return verdict;
}

async function classifyWorkspaceReceiptOnDisk(
  ownerRoot: string,
  target: MaintenanceTarget,
  registrarToken: string | undefined,
): Promise<ReceiptDiskState> {
  const migrationsDir = path.join(ownerRoot, 'workspace-migrations');
  const current = await readWorkspaceJournalRecord(migrationsDir, [workspaceJournalFileName(target.receipt.botId)]);
  if ('reason' in current) {
    return { state: 'unknown', reason: current.reason };
  }
  if (
    typeof current.record.id === 'string' &&
    current.record.id !== target.receipt.receiptId &&
    current.record.botId === target.receipt.botId
  ) {
    const verdict = await classifySupersededWorkspaceReceipt(migrationsDir, target, registrarToken);
    if (verdict.state === 'terminal' && referencesExitHold(current.record, target.receipt.receiptId)) {
      return { ...verdict, retainedForHold: true };
    }
    return verdict;
  }
  const mismatch = journalIdentityMismatch(current.record, target, registrarToken);
  if (mismatch) return { state: 'unknown', reason: mismatch };
  const verdict = classifyJournalPhase(current.record);
  if (verdict.state === 'terminal' && referencesExitHold(current.record, target.receipt.receiptId)) {
    return { ...verdict, retainedForHold: true };
  }
  return verdict;
}

function workspaceJournalPath(profileDir: string, ownerId: string, botId: string): string {
  return path.join(ownerScopedPath(profileDir, ownerId), 'workspace-migrations', workspaceJournalFileName(botId));
}

function readWorkspaceJournalIdentitySync(filePath: string): { id?: unknown; botId?: unknown } | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as { id?: unknown; botId?: unknown }) : null;
  } catch {
    return null;
  }
}

export const workspaceMaintenanceReceiptKind: MaintenanceReceiptKind = {
  kind: 'workspace',
  claims: (botId) => !RESERVED_MAINTENANCE_BOT_IDS.has(botId),
  async isPendingLive({ profileDir, target }) {
    try {
      const ownerRoot = ownerScopedPath(profileDir, target.receipt.ownerId);
      const { botId, receiptId, registrar } = target.receipt;
      return await withWorkspaceMaintenanceReceipt(ownerRoot, botId, receiptId, async (receipt, phase) =>
        phase === 'pending' && receipt.pid === registrar.pid,
      );
    } catch {
      return false;
    }
  },
  classifyOnDisk({ profileDir, target, registrarToken }) {
    return classifyWorkspaceReceiptOnDisk(
      ownerScopedPath(profileDir, target.receipt.ownerId),
      target,
      registrarToken,
    );
  },
  isAbsentSync({ profileDir, ownerId, receiptId, botId }) {
    const filePath = workspaceJournalPath(profileDir, ownerId, botId);
    if (fileProvablyAbsentSync(filePath)) return true;
    const parsed = readWorkspaceJournalIdentitySync(filePath);
    return parsed !== null && (parsed.id !== receiptId || parsed.botId !== botId);
  },
  holdsRecordSync({ profileDir, ownerId, receiptId, botId }) {
    const parsed = readWorkspaceJournalIdentitySync(workspaceJournalPath(profileDir, ownerId, botId));
    if (parsed?.id === receiptId && parsed.botId === botId) return true;
    const botDigest = createHash('sha256').update(botId).digest('hex');
    const archived = path.join(
      ownerScopedPath(profileDir, ownerId),
      'workspace-migrations',
      'history',
      botDigest,
      `${receiptId}.json`,
    );
    return !fileProvablyAbsentSync(archived);
  },
};

function readDbSlimmingRequestQuietly(profileDir: string): ReturnType<typeof readDbSlimmingRequest> | undefined {
  try {
    return readDbSlimmingRequest(profileDir, false);
  } catch {
    return undefined;
  }
}

function readDbSlimmingResultQuietly(profileDir: string): ReturnType<typeof readDbSlimmingResult> | undefined {
  try {
    return readDbSlimmingResult(profileDir, false);
  } catch {
    return undefined;
  }
}

function dbSlimmingMarkerHoldsRecord({ profileDir, ownerId, receiptId }: ReceiptRecordQuery): boolean {
  if (readDbSlimmingRequestQuietly(profileDir)?.id === receiptId) return true;
  if (hasDbSlimmingArtifactForReceipt(profileDir, ownerId, receiptId)) return true;
  return readDbSlimmingResultQuietly(profileDir)?.id === receiptId;
}

function hasDbSlimmingArtifactForReceipt(profileDir: string, ownerId: string, receiptId: string): boolean {
  const dbPath = ownerDatabasePath(profileDir, ownerId);
  const prefix = `${path.basename(dbPath)}.slimming-${receiptId}.`;
  let entries: string[];
  try {
    entries = fs.readdirSync(path.dirname(dbPath));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  return entries.some((name) => name.startsWith(prefix));
}

function dbJournalIdentityMismatch(
  record: DbSlimmingReceiptRecord,
  target: MaintenanceTarget,
  registrarToken: string | undefined,
): string | null {
  const { receipt } = target;
  if (
    record.id.toLowerCase() !== receipt.receiptId.toLowerCase() ||
    record.botId !== receipt.botId ||
    record.ownerId !== receipt.ownerId ||
    record.pid !== receipt.registrar.pid ||
    record.processIdentity.startedAtMs !== receipt.registrar.startedAtMs ||
    record.processIdentity.executablePath !== receipt.registrar.executablePath ||
    !record.processToken.startsWith(MANAGED_MAINTENANCE_TOKEN_PREFIX)
  ) {
    return 'DB slimming receipt journal identity mismatch';
  }
  if (registrarToken !== undefined && record.processToken !== registrarToken) {
    return 'DB slimming receipt journal registrar token mismatch';
  }
  return null;
}

function classifyDbSlimmingReceiptOnDisk(
  profileDir: string,
  target: MaintenanceTarget,
  registrarToken: string | undefined,
): ReceiptDiskState {
  const { receiptId, ownerId } = target.receipt;
  const journal = readDbSlimmingReceipt(profileDir, receiptId);
  if (journal.state === 'absent') return { state: 'unknown', reason: 'DB slimming receipt journal missing' };
  if (journal.state === 'unreadable') {
    return { state: 'unknown', reason: `DB slimming receipt journal unreadable: ${journal.reason}` };
  }
  const mismatch = dbJournalIdentityMismatch(journal.record, target, registrarToken);
  if (mismatch) return { state: 'unknown', reason: mismatch };
  let request: ReturnType<typeof readDbSlimmingRequest>;
  try {
    request = readDbSlimmingRequest(profileDir, false);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { state: 'unknown', reason: `DB slimming request marker unreadable: ${message}` };
  }
  const requestIsThisReceipt = request?.id === receiptId;
  const { phase } = journal.record;
  if (isTerminalDbSlimmingReceiptPhase(phase)) {
    if (requestIsThisReceipt) return { state: 'unknown', reason: 'DB slimming receipt finished while its request remains' };
    return { state: 'terminal', terminal: phase, backupRemaining: false };
  }
  if (!request || !requestIsThisReceipt) {
    return { state: 'unknown', reason: 'DB slimming receipt outcome unrecorded' };
  }
  if (request.ownerId !== ownerId || !dbSlimmingRequestMatchesReceipt(request, journal.record)) {
    return { state: 'unknown', reason: 'DB slimming request marker identity mismatch' };
  }
  return { state: 'pending' };
}

function dbSlimmingHoldsRecord(query: ReceiptRecordQuery): boolean {
  if (!dbSlimmingReceiptProvablyAbsent(query.profileDir, query.receiptId)) return true;
  return dbSlimmingMarkerHoldsRecord(query);
}

function dbSlimmingReceiptAbsent(query: ReceiptRecordQuery): boolean {
  if (dbSlimmingHoldsRecord(query)) return false;
  if (readDbSlimmingResultQuietly(query.profileDir) === undefined) return false;
  const markerPath = dbSlimmingRequestPath(query.profileDir);
  if (fileProvablyAbsentSync(markerPath) && fileProvablyAbsentSync(`${markerPath}.bak`)) return true;
  return readDbSlimmingRequestQuietly(query.profileDir) !== undefined;
}

const LEFTOVER_ABSENT: ColdStartLeftoverLookup = Object.freeze({ state: 'absent' });
const LEFTOVER_UNKNOWN: ColdStartLeftoverLookup = Object.freeze({ state: 'unknown' });

function lookupDbSlimmingLeftover(query: ReceiptRecordQuery): ColdStartLeftoverLookup {
  const journal = readDbSlimmingReceipt(query.profileDir, query.receiptId);
  if (journal.state === 'absent') return dbSlimmingReceiptAbsent(query) ? LEFTOVER_ABSENT : LEFTOVER_UNKNOWN;
  if (journal.state !== 'present') return LEFTOVER_UNKNOWN;
  const { record } = journal;
  if (
    record.ownerId !== query.ownerId ||
    record.botId !== query.botId ||
    !record.processToken.startsWith(MANAGED_MAINTENANCE_TOKEN_PREFIX)
  ) {
    return LEFTOVER_UNKNOWN;
  }
  const request = readDbSlimmingRequestQuietly(query.profileDir);
  if (request === undefined) return LEFTOVER_UNKNOWN;
  const requestIsThisReceipt = request?.id === query.receiptId;
  if (isTerminalDbSlimmingReceiptPhase(record.phase)) return requestIsThisReceipt ? LEFTOVER_UNKNOWN : LEFTOVER_ABSENT;
  if (
    !request ||
    !requestIsThisReceipt ||
    request.ownerId !== query.ownerId ||
    !dbSlimmingRequestMatchesReceipt(request, record)
  ) {
    return LEFTOVER_UNKNOWN;
  }
  return {
    state: 'active',
    receipt: { id: record.id, botId: record.botId, pid: record.pid, processIdentity: { ...record.processIdentity } },
  };
}

export const dbSlimmingMaintenanceReceiptKind: MaintenanceReceiptKind = {
  kind: 'db-slimming',
  claims: (botId) => botId === DB_SLIMMING_MAINTENANCE_BOT_ID,
  async isPendingLive({ profileDir, target }) {
    const journal = readDbSlimmingReceipt(profileDir, target.receipt.receiptId);
    if (journal.state !== 'present' || journal.record.phase !== 'scheduled') return false;
    if (dbJournalIdentityMismatch(journal.record, target, undefined)) return false;
    const request = readDbSlimmingRequestQuietly(profileDir);
    return Boolean(
      request &&
        request.id === target.receipt.receiptId &&
        request.ownerId === target.receipt.ownerId &&
        request.phase === 'scheduled' &&
        dbSlimmingRequestMatchesReceipt(request, journal.record),
    );
  },
  classifyOnDisk({ profileDir, target, registrarToken }) {
    return classifyDbSlimmingReceiptOnDisk(profileDir, target, registrarToken);
  },
  isAbsentSync: dbSlimmingReceiptAbsent,
  holdsRecordSync: dbSlimmingHoldsRecord,
  lookupLeftover: lookupDbSlimmingLeftover,
};

function otherKindHoldsRecord(others: readonly MaintenanceReceiptKind[], query: ReceiptRecordQuery): boolean {
  return others.some((other) => other.holdsRecordSync(query));
}

function queryFor(profileDir: string, target: MaintenanceTarget): ReceiptRecordQuery {
  const { ownerId, receiptId, botId } = target.receipt;
  return { profileDir, ownerId, receiptId, botId };
}

function bindExclusiveReceiptKind(
  owner: MaintenanceReceiptKind,
  others: readonly MaintenanceReceiptKind[],
): MaintenanceReceiptKind {
  return {
    kind: owner.kind,
    claims: (botId) => owner.claims(botId),
    async isPendingLive(input) {
      if (otherKindHoldsRecord(others, queryFor(input.profileDir, input.target))) return false;
      return owner.isPendingLive(input);
    },
    async classifyOnDisk(input) {
      if (otherKindHoldsRecord(others, queryFor(input.profileDir, input.target))) {
        return { state: 'unknown', reason: 'Bound receipt claimed by more than one maintenance kind' };
      }
      return owner.classifyOnDisk(input);
    },
    isAbsentSync(input) {
      return !otherKindHoldsRecord(others, input) && owner.isAbsentSync(input);
    },
    holdsRecordSync: (input) => owner.holdsRecordSync(input),
    lookupLeftover(input) {
      if (!owner.lookupLeftover || otherKindHoldsRecord(others, input)) return LEFTOVER_UNKNOWN;
      return owner.lookupLeftover(input);
    },
  };
}

export function resolveMaintenanceReceiptKind(
  kinds: readonly MaintenanceReceiptKind[],
  botId: string,
): MaintenanceReceiptKind | undefined {
  if (new Set(kinds.map((kind) => kind.kind)).size !== kinds.length) return undefined;
  const claimants = kinds.filter((kind) => kind.claims(botId));
  if (claimants.length !== 1) return undefined;
  const [owner] = claimants;
  return bindExclusiveReceiptKind(owner, kinds.filter((kind) => kind !== owner));
}

export function resolveBoundReceiptKind(
  kinds: readonly MaintenanceReceiptKind[],
  botId: string,
  registeredKind: string | undefined,
): MaintenanceReceiptKind | { readonly unknown: string } {
  const kind = resolveMaintenanceReceiptKind(kinds, botId);
  if (!kind) return { unknown: 'Bound receipt kind unsupported' };
  if (registeredKind !== undefined && registeredKind !== kind.kind) {
    return { unknown: 'Bound receipt kind changed since registration' };
  }
  return kind;
}

export function createMaintenanceLeftoverLookup(
  kinds: readonly MaintenanceReceiptKind[],
  profileDir: string,
): LookupColdStartLeftover {
  return (leftover, owner) => {
    const kind = resolveMaintenanceReceiptKind(kinds, leftover.botId);
    if (!kind?.lookupLeftover) return LEFTOVER_UNKNOWN;
    return kind.lookupLeftover({ profileDir, ownerId: owner.ownerId, receiptId: leftover.receiptId, botId: leftover.botId });
  };
}

export const DEFAULT_MAINTENANCE_RECEIPT_KINDS: readonly MaintenanceReceiptKind[] = [
  workspaceMaintenanceReceiptKind,
  dbSlimmingMaintenanceReceiptKind,
];
