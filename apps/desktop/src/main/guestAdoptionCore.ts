import {
  GUEST_ADOPTION_ITEMS,
  parseGuestAdoptionSelection,
  type GuestAdoptionCounts,
  type GuestAdoptionDecision,
  type GuestAdoptionOffer,
  type GuestAdoptionPhase,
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
  inspectNativeSubscriptions(ownerId: string): number;
  transferNativeSubscriptions(ownerId: string): boolean;
  keepNativeSubscriptionsWithGuest(ownerId: string): void;
  adoptDatabase(
    ownerId: string,
    options: LocalProfileDatabaseAdoptionOptions,
  ): Promise<LocalProfileDataMigrationResult>;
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
  | { kind: 'declined' }
  | { kind: 'adopted' };

const RECORD_STATUSES: readonly GuestAdoptionRecordStatus[] = ['adopting', 'adopted', 'declined'];
const PROGRESS_STEP = 0.005;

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
  return claim.status === 'unclaimed' || (claim.status === 'claimed' && claim.ownerId === ownerId);
}

function targetHasContent(deps: GuestAdoptionCoreDeps, ownerId: string): boolean {
  const targetDb = deps.ownerDbPath(ownerId);
  if (deps.fileExists(targetDb)) {
    if (deps.isOwnerDbOpen(ownerId) || !deps.isDbEmpty(targetDb)) return true;
  }
  return deps.countMemoryFiles(ownerId) > 0;
}

export function inspectGuestAdoptionOffer(
  deps: GuestAdoptionCoreDeps,
  ownerId: string,
): GuestAdoptionOffer | null {
  if (!isCloudOwner(deps, ownerId)) return null;
  if (readRecord(deps, ownerId)) return null;
  if (!guestDataBelongsTo(deps, ownerId)) return null;
  if (targetHasContent(deps, ownerId)) return null;
  const guestDb = deps.ownerDbPath(deps.guestOwnerId);
  const db = deps.fileExists(guestDb)
    ? deps.readDbSummary(guestDb)
    : { tasks: 0, projects: 0, schedules: 0, customProviders: 0 };
  const counts: GuestAdoptionCounts = {
    ...db,
    memory: deps.countMemoryFiles(deps.guestOwnerId),
    nativeSubscriptions: deps.inspectNativeSubscriptions(ownerId),
  };
  return GUEST_ADOPTION_ITEMS.some((item) => counts[item] > 0) ? { counts } : null;
}

export function guestAdoptionDefersNativeTransfer(deps: GuestAdoptionCoreDeps, ownerId: string): boolean {
  if (!isCloudOwner(deps, ownerId)) return false;
  if (readRecord(deps, ownerId)) return true;
  return inspectGuestAdoptionOffer(deps, ownerId) !== null;
}

function normalizeSelection(
  selection: GuestAdoptionSelection,
  counts: GuestAdoptionCounts,
): GuestAdoptionSelection {
  const normalized = {} as GuestAdoptionSelection;
  for (const item of GUEST_ADOPTION_ITEMS) normalized[item] = selection[item] && counts[item] > 0;
  return normalized;
}

function createProgressReporter(
  selection: GuestAdoptionSelection,
  resumed: boolean,
  listener: GuestAdoptionProgressListener | undefined,
) {
  const prunes = !selection.tasks || !selection.projects || !selection.schedules || !selection.customProviders;
  const ranges: Record<GuestAdoptionPhase, [number, number]> = {
    files: [0, 0.08],
    copying: [0.08, prunes ? 0.76 : 0.96],
    pruning: [0.76, 0.96],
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

function databaseCommitted(deps: GuestAdoptionCoreDeps, ownerId: string): boolean {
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
  const settled = settleNativeSubscriptions(deps, ownerId, selection);
  writeRecord(deps, ownerId, 'adopted', selection, !settled);
  await deps.forgetCopiedOwnerFiles(ownerId).catch(() => undefined);
}

async function applyAdoption(
  deps: GuestAdoptionCoreDeps,
  ownerId: string,
  selection: GuestAdoptionSelection,
  resumed: boolean,
  listener: GuestAdoptionProgressListener | undefined,
): Promise<void> {
  const report = createProgressReporter(selection, resumed, listener);
  if (!resumed || !databaseCommitted(deps, ownerId)) {
    report('files', 0);
    try {
      await deps.copyOwnerFiles(deps.guestOwnerId, ownerId, {
        projects: selection.projects,
        memory: selection.memory,
      });
      await adoptDatabase(deps, ownerId, selection, {
        replaceEmptyTarget: (targetDb) => !deps.isOwnerDbOpen(ownerId) && deps.isDbEmpty(targetDb),
        onProgress: (phase, fraction) => {
          if (phase !== 'publishing') report(phase, fraction);
        },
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
  decision: GuestAdoptionDecision | undefined,
  listener?: GuestAdoptionProgressListener,
): Promise<GuestAdoptionResolution> {
  if (!isCloudOwner(deps, ownerId)) return { kind: 'not-applicable' };
  const record = readRecord(deps, ownerId);
  if (record?.status === 'declined') return { kind: 'declined' };
  if (record?.status === 'adopted' && record.selection) {
    const settled = await deps.adoptDatabase(ownerId, { selection: databaseSelection(record.selection) });
    if (settled.status === 'failed') throw new Error(`guest adoption database check failed: ${settled.error}`);
    if (record.nativeTransferPending && settleNativeSubscriptions(deps, ownerId, record.selection)) {
      writeRecord(deps, ownerId, 'adopted', record.selection);
    }
    return { kind: 'adopted' };
  }
  if (record?.status === 'adopting' && record.selection) {
    if (decision?.accept === false) {
      if (databaseCommitted(deps, ownerId)) {
        await finishAdoption(deps, ownerId, record.selection);
        return { kind: 'adopted' };
      }
      await deps.discardCopiedOwnerFiles(ownerId);
      writeRecord(deps, ownerId, 'declined');
      deps.keepNativeSubscriptionsWithGuest(ownerId);
      return { kind: 'declined' };
    }
    await applyAdoption(deps, ownerId, record.selection, true, listener);
    return { kind: 'adopted' };
  }
  let offer: GuestAdoptionOffer | null;
  try {
    offer = inspectGuestAdoptionOffer(deps, ownerId);
  } catch (error) {
    if (decision) throw error;
    return { kind: 'not-applicable' };
  }
  if (!offer) return { kind: 'not-applicable' };
  if (!decision) return { kind: 'decision-required', offer };
  if (!decision.accept) {
    writeRecord(deps, ownerId, 'declined');
    deps.keepNativeSubscriptionsWithGuest(ownerId);
    return { kind: 'declined' };
  }
  const selection = normalizeSelection(decision.selection, offer.counts);
  writeRecord(deps, ownerId, 'adopting', selection);
  await applyAdoption(deps, ownerId, selection, false, listener);
  return { kind: 'adopted' };
}
