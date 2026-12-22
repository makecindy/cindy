import {
  GUEST_ADOPTION_ITEMS,
  isGuestAdoptionObserve,
  parseGuestAdoptionSelection,
  type GuestAdoptionCounts,
  type GuestAdoptionOffer,
  type GuestAdoptionPhase,
  type GuestAdoptionRequest,
  type GuestAdoptionSelection,
} from '../shared/guestAdoption.js';
import type { GuestAdoptionDbSummary } from './localDb/guestAdoptionSnapshot.js';
import type { GuestAdoptionFileSelection } from './guestAdoptionFiles.js';
import type {
  LocalProfileDataMigrationResult,
  LocalProfileDataOwnerRead,
  LocalProfileDatabaseAdoptionOptions,
} from './localProfileDataMigration.js';

export type GuestAdoptionRecordStatus = 'adopting' | 'adopted' | 'declined';

export interface GuestAdoptionRecord {
  status: GuestAdoptionRecordStatus;
  selection?: GuestAdoptionSelection;
  nativeTransferPending?: true;
  decidedAt: number;
}

export interface GuestAdoptionCoreDeps {
  guestOwnerId: string;
  ownerDbPath(ownerId: string): string;
  fileExists(file: string): boolean;
  readRecord(ownerId: string): string | null;
  writeRecord(ownerId: string, contents: string): void;
  readGuestDataOwner(): LocalProfileDataOwnerRead;
  readDbSummary(dbFile: string): GuestAdoptionDbSummary;
  isDbEmpty(dbFile: string): boolean;
  isOwnerDbOpen(ownerId: string): boolean;
  countMemoryFiles(ownerId: string): number;
  copyOwnerFiles(fromOwnerId: string, toOwnerId: string, selection: GuestAdoptionFileSelection): Promise<void>;
  discardCopiedOwnerFiles(ownerId: string): Promise<void>;
  forgetCopiedOwnerFiles(ownerId: string): Promise<void>;
  inspectNativeSubscriptions(ownerId: string): number | null;
  transferNativeSubscriptions(ownerId: string): boolean;
  keepNativeSubscriptionsWithGuest(ownerId: string): void;
  adoptDatabase(
    ownerId: string,
    options: LocalProfileDatabaseAdoptionOptions,
  ): Promise<LocalProfileDataMigrationResult>;
  recoverDatabasePublication(ownerId: string): Promise<boolean>;
  now(): number;
}

export type GuestAdoptionProgressListener = (
  phase: GuestAdoptionPhase,
  fraction: number,
  resumed: boolean,
) => void;

export type GuestAdoptionResolution =
  | { kind: 'not-applicable' }
  | { kind: 'decision-required'; offer: GuestAdoptionOffer }
  | { kind: 'waiting' }
  | { kind: 'declined' }
  | { kind: 'adopted' };

export type GuestAdoptionStep = 'inspect' | 'files' | 'database' | 'discard';

export class GuestAdoptionStepError extends Error {
  constructor(
    readonly step: GuestAdoptionStep,
    readonly code: string,
  ) {
    super(`guest content adoption failed at ${step} (${code})`);
    this.name = 'GuestAdoptionStepError';
  }
}

const RECORD_STATUSES: readonly GuestAdoptionRecordStatus[] = ['adopting', 'adopted', 'declined'];
const DB_COPY_PENDING_SUFFIX = '.local-profile-copy-pending';
const PROGRESS_STEP = 0.005;
const SAFE_ERROR_CODE = /^(E[A-Z]{2,15}|SQLITE_[A-Z_]{2,40})$/;
const KNOWN_ERRNO_CODES = [
  'EACCES',
  'EPERM',
  'ENOSPC',
  'EDQUOT',
  'EROFS',
  'EBUSY',
  'EEXIST',
  'ENOENT',
  'EIO',
  'EMFILE',
  'ENFILE',
  'EXDEV',
  'ENOTDIR',
  'EISDIR',
  'ENAMETOOLONG',
  'ETIMEDOUT',
  'EAGAIN',
] as const;

export function guestAdoptionFailureCode(error: unknown): string {
  if (error instanceof GuestAdoptionStepError) return error.code;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && SAFE_ERROR_CODE.test(code)) return code;
  const message = error instanceof Error ? error.message : '';
  return KNOWN_ERRNO_CODES.find((known) => new RegExp(`\\b${known}\\b`).test(message)) ?? 'UNKNOWN';
}

async function atStep<T>(step: GuestAdoptionStep, run: () => T | Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof GuestAdoptionStepError) throw error;
    throw new GuestAdoptionStepError(step, guestAdoptionFailureCode(error));
  }
}

export function parseGuestAdoptionRecord(raw: string | null): GuestAdoptionRecord | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<GuestAdoptionRecord> | null;
    if (!value || !RECORD_STATUSES.includes(value.status as GuestAdoptionRecordStatus)) return null;
    if (typeof value.decidedAt !== 'number') return null;
    const selection = value.selection === undefined ? undefined : parseGuestAdoptionSelection(value.selection);
    if (selection === null) return null;
    if (value.status !== 'declined' && !selection) return null;
    return {
      status: value.status as GuestAdoptionRecordStatus,
      decidedAt: value.decidedAt,
      ...(selection ? { selection } : {}),
      ...(value.nativeTransferPending === true ? { nativeTransferPending: true as const } : {}),
    };
  } catch {
    return null;
  }
}

function readRecord(deps: GuestAdoptionCoreDeps, ownerId: string): GuestAdoptionRecord | null {
  return parseGuestAdoptionRecord(deps.readRecord(ownerId));
}

function writeRecord(
  deps: GuestAdoptionCoreDeps,
  ownerId: string,
  status: GuestAdoptionRecordStatus,
  selection?: GuestAdoptionSelection,
  nativeTransferPending = false,
): void {
  const record: GuestAdoptionRecord = {
    status,
    decidedAt: deps.now(),
    ...(selection ? { selection } : {}),
    ...(nativeTransferPending ? { nativeTransferPending: true as const } : {}),
  };
  deps.writeRecord(ownerId, JSON.stringify(record));
}

function isCloudOwner(deps: GuestAdoptionCoreDeps, ownerId: string): boolean {
  const normalized = ownerId.trim();
  return normalized.length > 0 && normalized === ownerId && normalized !== deps.guestOwnerId;
}

function guestDataBelongsTo(deps: GuestAdoptionCoreDeps, ownerId: string): boolean {
  const claim = deps.readGuestDataOwner();
  if (claim.status === 'unreadable') throw new GuestAdoptionStepError('inspect', 'UNKNOWN');
  return claim.status === 'unclaimed' || (claim.status === 'claimed' && claim.ownerId === ownerId);
}

function ownsGuestData(deps: GuestAdoptionCoreDeps, ownerId: string): boolean {
  try {
    return guestDataBelongsTo(deps, ownerId);
  } catch {
    return false;
  }
}

const CORRUPT_SQLITE_CODES = new Set(['SQLITE_CORRUPT', 'SQLITE_NOTADB']);
const CORRUPT_SQLITE_MESSAGE = /database disk image is malformed|file is not a database/i;
const MALFORMED_PENDING_MARKER = /pending marker is malformed/i;

function isConfirmedCorruptDbError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && CORRUPT_SQLITE_CODES.has(code)) return true;
  const message = error instanceof Error ? error.message : '';
  return CORRUPT_SQLITE_MESSAGE.test(message);
}

function targetHasContent(
  deps: GuestAdoptionCoreDeps,
  ownerId: string,
  treatCorruptTargetAsContent: boolean,
): boolean {
  const targetDb = deps.ownerDbPath(ownerId);
  if (deps.fileExists(targetDb)) {
    if (deps.isOwnerDbOpen(ownerId)) return true;
    try {
      if (!deps.isDbEmpty(targetDb)) return true;
    } catch (error) {
      if (treatCorruptTargetAsContent && isConfirmedCorruptDbError(error)) return true;
      throw error;
    }
  }
  return deps.countMemoryFiles(ownerId) > 0;
}

interface InspectedOffer {
  offer: GuestAdoptionOffer;
  subscriptionsUnknown: boolean;
}

function inspectOffer(
  deps: GuestAdoptionCoreDeps,
  ownerId: string,
  treatCorruptTargetAsContent = false,
): InspectedOffer | null {
  if (!isCloudOwner(deps, ownerId)) return null;
  if (readRecord(deps, ownerId)) return null;
  if (!guestDataBelongsTo(deps, ownerId)) return null;
  if (targetHasContent(deps, ownerId, treatCorruptTargetAsContent)) return null;
  const guestDb = deps.ownerDbPath(deps.guestOwnerId);
  const db = deps.fileExists(guestDb)
    ? deps.readDbSummary(guestDb)
    : { tasks: 0, projects: 0, schedules: 0, partners: 0, customProviders: 0 };
  const subscriptions = deps.inspectNativeSubscriptions(ownerId);
  const counts: GuestAdoptionCounts = {
    ...db,
    memory: deps.countMemoryFiles(deps.guestOwnerId),
    nativeSubscriptions: subscriptions ?? 0,
  };
  if (!GUEST_ADOPTION_ITEMS.some((item) => counts[item] > 0)) return null;
  return { offer: { counts }, subscriptionsUnknown: subscriptions === null };
}

export function inspectGuestAdoptionOffer(
  deps: GuestAdoptionCoreDeps,
  ownerId: string,
): GuestAdoptionOffer | null {
  return inspectOffer(deps, ownerId)?.offer ?? null;
}

export function guestAdoptionDefersNativeTransfer(deps: GuestAdoptionCoreDeps, ownerId: string): boolean {
  if (!isCloudOwner(deps, ownerId)) return false;
  try {
    if (readRecord(deps, ownerId)) return true;
    if (deps.fileExists(`${deps.ownerDbPath(ownerId)}${DB_COPY_PENDING_SUFFIX}`)) return true;
    return inspectGuestAdoptionOffer(deps, ownerId) !== null;
  } catch {
    return true;
  }
}

function normalizeSelection(
  selection: GuestAdoptionSelection,
  { offer, subscriptionsUnknown }: InspectedOffer,
): GuestAdoptionSelection {
  const normalized = {} as GuestAdoptionSelection;
  for (const item of GUEST_ADOPTION_ITEMS) normalized[item] = selection[item] && offer.counts[item] > 0;
  if (subscriptionsUnknown) normalized.nativeSubscriptions = selection.nativeSubscriptions;
  return normalized;
}

function createProgressReporter(resumed: boolean, listener: GuestAdoptionProgressListener | undefined) {
  const ranges: Record<GuestAdoptionPhase, [number, number]> = {
    files: [0, 0.08],
    copying: [0.08, 0.8],
    pruning: [0.8, 0.96],
    finishing: [0.96, 1],
  };
  let lastPhase: GuestAdoptionPhase | null = null;
  let lastFraction = -1;
  return (phase: GuestAdoptionPhase, fraction: number) => {
    if (!listener) return;
    const [start, end] = ranges[phase];
    const overall = start + (end - start) * Math.min(1, Math.max(0, fraction));
    if (phase === lastPhase && overall < 1 && overall - lastFraction < PROGRESS_STEP) return;
    lastPhase = phase;
    lastFraction = overall;
    listener(phase, overall, resumed);
  };
}

function databaseSelection(selection: GuestAdoptionSelection) {
  return {
    tasks: selection.tasks,
    projects: selection.projects,
    schedules: selection.schedules,
    partners: selection.partners,
    customProviders: selection.customProviders,
  };
}

async function adoptDatabase(
  deps: GuestAdoptionCoreDeps,
  ownerId: string,
  selection: GuestAdoptionSelection,
  options: Omit<LocalProfileDatabaseAdoptionOptions, 'selection'> = {},
): Promise<void> {
  const result = await deps.adoptDatabase(ownerId, { ...options, selection: databaseSelection(selection) });
  if (result.status === 'failed') throw new Error(`guest adoption database copy failed: ${result.error}`);
  if (result.status === 'claimed-by-other-owner') {
    throw new Error('guest adoption database copy failed: guest data belongs to another account');
  }
}

async function settleTargetPublication(deps: GuestAdoptionCoreDeps, ownerId: string): Promise<boolean> {
  if (deps.isOwnerDbOpen(ownerId)) return true;
  try {
    return await deps.recoverDatabasePublication(ownerId);
  } catch (error) {
    if (error instanceof Error && MALFORMED_PENDING_MARKER.test(error.message)) return false;
    if (error instanceof GuestAdoptionStepError) throw error;
    throw new GuestAdoptionStepError('database', guestAdoptionFailureCode(error));
  }
}
async function databaseCommitted(deps: GuestAdoptionCoreDeps, ownerId: string): Promise<boolean> {
  if (!(await deps.recoverDatabasePublication(ownerId))) return false;
  const targetDb = deps.ownerDbPath(ownerId);
  try {
    return deps.fileExists(targetDb) && !deps.isDbEmpty(targetDb);
  } catch {
    return false;
  }
}

function settleNativeSubscriptions(
  deps: GuestAdoptionCoreDeps,
  ownerId: string,
  selection: GuestAdoptionSelection,
): boolean {
  try {
    if (selection.nativeSubscriptions) return deps.transferNativeSubscriptions(ownerId);
    deps.keepNativeSubscriptionsWithGuest(ownerId);
    return true;
  } catch {
    return !selection.nativeSubscriptions;
  }
}

async function finishAdoption(
  deps: GuestAdoptionCoreDeps,
  ownerId: string,
  selection: GuestAdoptionSelection,
): Promise<void> {
  writeRecord(deps, ownerId, 'adopted', selection, true);
  if (settleNativeSubscriptions(deps, ownerId, selection)) writeRecord(deps, ownerId, 'adopted', selection);
  await deps.forgetCopiedOwnerFiles(ownerId).catch(() => undefined);
}

async function applyAdoption(
  deps: GuestAdoptionCoreDeps,
  ownerId: string,
  selection: GuestAdoptionSelection,
  resumed: boolean,
  listener: GuestAdoptionProgressListener | undefined,
): Promise<void> {
  const report = createProgressReporter(resumed, listener);
  if (!resumed || !(await atStep('database', () => databaseCommitted(deps, ownerId)))) {
    report('files', 0);
    try {
      await atStep('files', () =>
        deps.copyOwnerFiles(deps.guestOwnerId, ownerId, {
          projects: selection.projects,
          memory: selection.memory,
          partners: selection.partners,
        }),
      );
      await atStep('database', () =>
        adoptDatabase(deps, ownerId, selection, {
          replaceEmptyTarget: (targetDb) => !deps.isOwnerDbOpen(ownerId) && deps.isDbEmpty(targetDb),
          onProgress: (phase, fraction) => {
            if (phase !== 'publishing') report(phase, fraction);
          },
        }),
      ).catch(async (error: unknown) => {
        if (!(await databaseCommitted(deps, ownerId).catch(() => false))) throw error;
      });
    } catch (error) {
      await deps.discardCopiedOwnerFiles(ownerId).catch(() => undefined);
      throw error;
    }
  }
  report('finishing', 0);
  await finishAdoption(deps, ownerId, selection);
  report('finishing', 1);
}

export async function resolveGuestAdoption(
  deps: GuestAdoptionCoreDeps,
  ownerId: string,
  request: GuestAdoptionRequest | undefined,
  listener?: GuestAdoptionProgressListener,
): Promise<GuestAdoptionResolution> {
  if (!isCloudOwner(deps, ownerId)) return { kind: 'not-applicable' };
  const observe = isGuestAdoptionObserve(request);
  const decision = isGuestAdoptionObserve(request) ? undefined : request;
  let record: GuestAdoptionRecord | null;
  try {
    record = readRecord(deps, ownerId);
  } catch (error) {
    if (observe) return { kind: 'waiting' };
    if (error instanceof GuestAdoptionStepError) throw error;
    throw new GuestAdoptionStepError('inspect', guestAdoptionFailureCode(error));
  }
  if (record?.status === 'declined') return { kind: 'declined' };
  if (record?.status === 'adopted' && record.selection) {
    const selection = record.selection;
    await atStep('database', async () => {
      const settled = await deps.adoptDatabase(ownerId, { selection: databaseSelection(selection) });
      if (settled.status === 'failed') throw new Error(`guest adoption database check failed: ${settled.error}`);
    });
    if (record.nativeTransferPending && settleNativeSubscriptions(deps, ownerId, selection)) {
      writeRecord(deps, ownerId, 'adopted', selection);
    }
    await deps.forgetCopiedOwnerFiles(ownerId).catch(() => undefined);
    return { kind: 'adopted' };
  }
  if (record?.status === 'adopting' && record.selection) {
    if (observe) return { kind: 'waiting' };
    if (decision?.accept === false) {
      if (await atStep('database', () => databaseCommitted(deps, ownerId))) {
        await finishAdoption(deps, ownerId, record.selection);
        return { kind: 'adopted' };
      }
      await atStep('discard', () => deps.discardCopiedOwnerFiles(ownerId));
      writeRecord(deps, ownerId, 'declined');
      deps.keepNativeSubscriptionsWithGuest(ownerId);
      return { kind: 'declined' };
    }
    await applyAdoption(deps, ownerId, record.selection, true, listener);
    return { kind: 'adopted' };
  }
  let publicationClean: boolean;
  try {
    publicationClean = await settleTargetPublication(deps, ownerId);
  } catch (error) {
    if (observe) return { kind: 'waiting' };
    throw error;
  }
  if (!publicationClean) {
    return { kind: 'not-applicable' };
  }
  if (decision?.accept === false) {
    writeRecord(deps, ownerId, 'declined');
    if (ownsGuestData(deps, ownerId)) deps.keepNativeSubscriptionsWithGuest(ownerId);
    return { kind: 'declined' };
  }
  let inspected: InspectedOffer | null;
  try {
    inspected = inspectOffer(deps, ownerId, true);
  } catch (error) {
    if (observe) return { kind: 'waiting' };
    if (error instanceof GuestAdoptionStepError) throw error;
    throw new GuestAdoptionStepError('inspect', guestAdoptionFailureCode(error));
  }
  if (!inspected) return { kind: 'not-applicable' };
  if (!decision) return { kind: 'decision-required', offer: inspected.offer };
  const selection = normalizeSelection(decision.selection, inspected);
  writeRecord(deps, ownerId, 'adopting', selection);
  await applyAdoption(deps, ownerId, selection, false, listener);
  return { kind: 'adopted' };
}
