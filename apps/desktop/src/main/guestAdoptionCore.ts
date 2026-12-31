import type { GuestAdoptionWorkspace } from './guestAdoptionPaths.js';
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

export type GuestAdoptionRecordStatus = 'adopting' | 'adopted' | 'declined' | 'skipped';

export interface GuestAdoptionRecord {
  status: GuestAdoptionRecordStatus;
  selection?: GuestAdoptionSelection;
  nativeTransferPending?: true;
  selectionPending?: true;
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
  isDatabaseAdopted(ownerId: string): boolean;
  hasPendingDatabasePublication(ownerId: string): boolean;
  isOwnerDbOpen(ownerId: string): boolean;
  countMemoryFiles(ownerId: string): number;
  copyOwnerFiles(fromOwnerId: string, toOwnerId: string, selection: GuestAdoptionFileSelection): Promise<readonly GuestAdoptionWorkspace[] | void>;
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
  | { kind: 'skipped' }
  | { kind: 'publication-recovery-failed'; code: string }
  | { kind: 'decision-required'; offer: GuestAdoptionOffer }
  | { kind: 'waiting' }
  | { kind: 'declined' }
  | { kind: 'adopted'; databaseCheckErrorCode?: string };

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

const RECORD_STATUSES: readonly GuestAdoptionRecordStatus[] = ['adopting', 'adopted', 'declined', 'skipped'];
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
    if (value.status !== 'declined' && value.status !== 'skipped' && !selection) return null;
    return {
      status: value.status as GuestAdoptionRecordStatus,
      decidedAt: value.decidedAt,
      ...(selection ? { selection } : {}),
      ...(value.nativeTransferPending === true ? { nativeTransferPending: true as const } : {}),
      ...(value.status === 'adopting' && value.selectionPending === true ? { selectionPending: true as const } : {}),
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
  selectionPending = false,
): void {
  const record: GuestAdoptionRecord = {
    status,
    ...(selectionPending ? { selectionPending: true } : {}),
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

function ownsGuestData(deps: GuestAdoptionCoreDeps, ownerId: string): boolean {
  try {
    return guestDataBelongsTo(deps, ownerId);
  } catch {
    return false;
  }
}

interface InspectedOffer {
  offer: GuestAdoptionOffer;
  subscriptionsUnknown: boolean;
}

type OfferInspection =
  | { kind: 'not-applicable' }
  | { kind: 'skipped' }
  | { kind: 'offer'; inspected: InspectedOffer };

function inspectAdoptionCandidate(deps: GuestAdoptionCoreDeps, ownerId: string, allowPendingSelection = false): OfferInspection {
  if (!isCloudOwner(deps, ownerId)) return { kind: 'not-applicable' };
  const record = readRecord(deps, ownerId);
  if (record && !(allowPendingSelection && record.selectionPending)) return { kind: 'not-applicable' };
  if (!guestDataBelongsTo(deps, ownerId)) return { kind: 'not-applicable' };
  const targetDb = deps.ownerDbPath(ownerId);
  if (deps.fileExists(targetDb) && (deps.isOwnerDbOpen(ownerId) || !deps.isDbEmpty(targetDb))) {
    return { kind: 'not-applicable' };
  }
  const guestDb = deps.ownerDbPath(deps.guestOwnerId);
  const hasGuestDb = deps.fileExists(guestDb);
  if (deps.countMemoryFiles(ownerId) > 0) {
    return { kind: 'skipped' };
  }
  const db = hasGuestDb
    ? deps.readDbSummary(guestDb)
    : { tasks: 0, projects: 0, schedules: 0, partners: 0, customProviders: 0 };
  const subscriptions = deps.inspectNativeSubscriptions(ownerId);
  const counts: GuestAdoptionCounts = {
    ...db,
    memory: deps.countMemoryFiles(deps.guestOwnerId),
    nativeSubscriptions: subscriptions ?? 0,
  };
  if (!GUEST_ADOPTION_ITEMS.some((item) => counts[item] > 0)) {
    return hasGuestDb ? { kind: 'skipped' } : { kind: 'not-applicable' };
  }
  return {
    kind: 'offer',
    inspected: { offer: { counts }, subscriptionsUnknown: subscriptions === null },
  };
}

export function inspectGuestAdoptionOffer(
  deps: GuestAdoptionCoreDeps,
  ownerId: string,
): GuestAdoptionOffer | null {
  const result = inspectAdoptionCandidate(deps, ownerId);
  return result.kind === 'offer' ? result.inspected.offer : null;
}

export function guestAdoptionDefersNativeTransfer(deps: GuestAdoptionCoreDeps, ownerId: string): boolean {
  if (!isCloudOwner(deps, ownerId)) return false;
  if (readRecord(deps, ownerId)) return true;
  if (!deps.isOwnerDbOpen(ownerId) && deps.hasPendingDatabasePublication(ownerId)) return true;
  const inspection = inspectAdoptionCandidate(deps, ownerId);
  return inspection.kind === 'offer' || inspection.kind === 'skipped';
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
  if (result.status === 'failed') {
    if (result.reason === 'unmigrated-checkout') throw new GuestAdoptionStepError('database', result.reason);
    throw new Error(`guest adoption database copy failed: ${result.error}`);
  }
  if (result.status === 'claimed-by-other-owner') {
    throw new Error('guest adoption database copy failed: guest data belongs to another account');
  }
}

type DatabaseCommitState =
  | { kind: 'committed' }
  | { kind: 'uncommitted' }
  | { kind: 'ambiguous'; code: string };

async function checkDatabaseCommitState(
  deps: GuestAdoptionCoreDeps,
  ownerId: string,
): Promise<DatabaseCommitState> {
  let clean: boolean;
  try {
    clean = await deps.recoverDatabasePublication(ownerId);
  } catch (error) {
    return { kind: 'ambiguous', code: guestAdoptionFailureCode(error) };
  }
  if (!clean) return { kind: 'ambiguous', code: 'AMBIGUOUS_PUBLICATION' };
  const targetDb = deps.ownerDbPath(ownerId);
  try {
    if (!deps.fileExists(targetDb)) return { kind: 'uncommitted' };
    if (deps.isDatabaseAdopted(ownerId)) return { kind: 'committed' };
    return deps.isDbEmpty(targetDb) ? { kind: 'uncommitted' } : { kind: 'committed' };
  } catch (error) {
    return { kind: 'ambiguous', code: guestAdoptionFailureCode(error) };
  }
}

async function recoverPendingDatabasePublication(
  deps: GuestAdoptionCoreDeps,
  ownerId: string,
  observe: boolean,
): Promise<GuestAdoptionResolution | null> {
  if (deps.isOwnerDbOpen(ownerId) || !deps.hasPendingDatabasePublication(ownerId)) return null;
  if (observe) return { kind: 'waiting' };
  let clean: boolean;
  try {
    clean = await deps.recoverDatabasePublication(ownerId);
  } catch (error) {
    return { kind: 'publication-recovery-failed', code: guestAdoptionFailureCode(error) };
  }
  if (!clean) return { kind: 'publication-recovery-failed', code: 'AMBIGUOUS_PUBLICATION' };
  return null;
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

type ApplyAdoptionResult = Extract<GuestAdoptionResolution, {
  kind: 'adopted' | 'decision-required' | 'publication-recovery-failed';
}>;

async function applyAdoption(
  deps: GuestAdoptionCoreDeps,
  ownerId: string,
  selection: GuestAdoptionSelection,
  resumed: boolean,
  listener: GuestAdoptionProgressListener | undefined,
  alreadyCommitted = false,
  selectionPending = false,
): Promise<ApplyAdoptionResult> {
  const report = createProgressReporter(resumed, listener);
  if (!alreadyCommitted) {
    report('files', 0);
    let ambiguousFailureCode: string | null = null;
    let canReselect = false;
    try {
      const workspaces = await atStep('files', () =>
        deps.copyOwnerFiles(deps.guestOwnerId, ownerId, {
          projects: selection.projects,
          memory: selection.memory,
          partners: selection.partners,
        }),
      );
      const confirm = selectionPending ? () => writeRecord(deps, ownerId, 'adopting', selection) : undefined;
      const validateWorkspaceBindings = selection.schedules || workspaces?.some(({ linkedCheckouts }) => linkedCheckouts?.length);
      if (!validateWorkspaceBindings) confirm?.();
      await atStep('database', () =>
        adoptDatabase(deps, ownerId, selection, {
          ...(validateWorkspaceBindings && confirm ? { confirmSelection: confirm } : {}),
          ...(workspaces?.length ? { workspaces } : {}),
          replaceEmptyTarget: (targetDb) => !deps.isOwnerDbOpen(ownerId) && deps.isDbEmpty(targetDb),
          onProgress: (phase, fraction) => {
            if (phase !== 'publishing') report(phase, fraction);
          },
        }),
      ).catch(async (error: unknown) => {
        const state = await checkDatabaseCommitState(deps, ownerId);
        if (state.kind === 'committed') return;
        if (state.kind === 'ambiguous') {
          ambiguousFailureCode = state.code;
          return;
        }
        canReselect = !!validateWorkspaceBindings && !!confirm && error instanceof GuestAdoptionStepError
          && error.code === 'unmigrated-checkout';
        throw error;
      });
    } catch (error) {
      const discarded = await deps.discardCopiedOwnerFiles(ownerId).then(() => true, () => false);
      if (canReselect && discarded && readRecord(deps, ownerId)?.selectionPending) {
        const inspection = inspectAdoptionCandidate(deps, ownerId, true);
        if (inspection.kind === 'offer') {
          return {
            kind: 'decision-required',
            offer: { ...inspection.inspected.offer, reselection: { reason: 'unmigrated-checkout', selection } },
          };
        }
      }
      throw error;
    }
    if (ambiguousFailureCode !== null) {
      return { kind: 'publication-recovery-failed', code: ambiguousFailureCode };
    }
  }
  report('finishing', 0);
  await finishAdoption(deps, ownerId, selection);
  report('finishing', 1);
  return { kind: 'adopted' };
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
  const pendingRecovery = await recoverPendingDatabasePublication(deps, ownerId, observe);
  if (pendingRecovery) return pendingRecovery;
  const record = readRecord(deps, ownerId);
  if (record?.status === 'declined') return { kind: 'declined' };
  if (record?.status === 'skipped') return { kind: 'skipped' };
  if (record?.status === 'adopted' && record.selection) {
    const selection = record.selection;
    if (observe) return deps.isOwnerDbOpen(ownerId) ? { kind: 'adopted' } : { kind: 'waiting' };
    let databaseCheckErrorCode: string | undefined;
    try {
      await atStep('database', async () => {
        const settled = await deps.adoptDatabase(ownerId, { selection: databaseSelection(selection) });
        if (settled.status === 'failed') throw new Error(`guest adoption database check failed: ${settled.error}`);
      });
    } catch (error) {
      if (decision?.accept !== false) throw error;
      const postCheckRecovery = await recoverPendingDatabasePublication(deps, ownerId, false);
      if (postCheckRecovery) return postCheckRecovery;
      databaseCheckErrorCode = guestAdoptionFailureCode(error);
    }
    if (record.nativeTransferPending && settleNativeSubscriptions(deps, ownerId, selection)) {
      writeRecord(deps, ownerId, 'adopted', selection);
    }
    await deps.forgetCopiedOwnerFiles(ownerId).catch(() => undefined);
    return databaseCheckErrorCode ? { kind: 'adopted', databaseCheckErrorCode } : { kind: 'adopted' };
  }
  if (record?.status === 'adopting' && record.selection) {
    if (observe) return { kind: 'waiting' };
    const commitState = await checkDatabaseCommitState(deps, ownerId);
    if (commitState.kind === 'ambiguous') {
      return { kind: 'publication-recovery-failed', code: commitState.code };
    }
    if (decision?.accept === false) {
      if (commitState.kind === 'committed') {
        await finishAdoption(deps, ownerId, record.selection);
        return { kind: 'adopted' };
      }
      await atStep('discard', () => deps.discardCopiedOwnerFiles(ownerId));
      writeRecord(deps, ownerId, 'declined');
      deps.keepNativeSubscriptionsWithGuest(ownerId);
      return { kind: 'declined' };
    }
    if (record.selectionPending && commitState.kind === 'uncommitted' && decision?.accept) {
      await atStep('discard', () => deps.discardCopiedOwnerFiles(ownerId));
      const inspection = inspectAdoptionCandidate(deps, ownerId, true);
      if (inspection.kind !== 'offer') return { kind: inspection.kind };
      const selection = normalizeSelection(decision.selection, inspection.inspected);
      const selectionPending = selection.partners || selection.schedules;
      writeRecord(deps, ownerId, 'adopting', selection, false, selectionPending);
      return applyAdoption(deps, ownerId, selection, true, listener, false, selectionPending);
    }
    return applyAdoption(
      deps,
      ownerId,
      record.selection,
      true,
      listener,
      commitState.kind === 'committed',
      record.selectionPending,
    );
  }
  if (decision?.accept === false) {
    writeRecord(deps, ownerId, 'declined');
    if (ownsGuestData(deps, ownerId)) deps.keepNativeSubscriptionsWithGuest(ownerId);
    return { kind: 'declined' };
  }
  let inspection: OfferInspection;
  try {
    inspection = inspectAdoptionCandidate(deps, ownerId);
  } catch (error) {
    if (observe) return { kind: 'waiting' };
    throw new GuestAdoptionStepError('inspect', guestAdoptionFailureCode(error));
  }
  if (inspection.kind === 'not-applicable') return { kind: 'not-applicable' };
  if (inspection.kind === 'skipped') {
    if (observe) return { kind: 'waiting' };
    writeRecord(deps, ownerId, 'skipped');
    return { kind: 'skipped' };
  }
  if (!decision) return { kind: 'decision-required', offer: inspection.inspected.offer };
  const selection = normalizeSelection(decision.selection, inspection.inspected);
  const selectionPending = selection.partners || selection.schedules;
  writeRecord(deps, ownerId, 'adopting', selection, false, selectionPending);
  return applyAdoption(deps, ownerId, selection, false, listener, false, selectionPending);
}
