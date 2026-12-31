import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { getRemoteLiveGeneration } from '@/features/device-link/remoteSessionActivityStore';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { makerChatStore, type InteractionOutcome } from '@/lib/makerChatStore';
import { subscribeRemoteInteractionRemovals } from '@/lib/remoteInteractionRemovals';
import { decisionSourceKey, type CompanionDecision, type DecisionSubmission } from './companionDecisions';

export const DECISION_SETTLE_MS = 3_000;
const MAX_REMOTE_DECISION_SUBMISSIONS = 256;

export interface DecisionCheckTarget {
  key: string;
  sessionId: string;
  waiting: boolean;
  hasContent: boolean;
  deviceId: string | null;
  reachable: boolean;
  generation: string;
}

interface CheckEntry {
  generation: string;
  hadContent: boolean;
  settleUntil: number;
  timer: ReturnType<typeof setTimeout> | null;
  read: DecisionCheckRead | null;
  requested: Map<string, StoredSubmission>;
}

type SubmissionTarget = Pick<CompanionDecision, 'key' | 'contentSessionId' | 'deviceId'> & { requestId: string };

interface StoredSubmission extends DecisionSubmission {
  sourceKey: string;
  requestId: string;
  deviceId: string | null;
  connection: string | null;
}

interface DecisionCheckRead {
  submissions: ReadonlyMap<string, StoredSubmission>;
  inFlight: boolean;
}

const checks = new Map<string, CheckEntry>();
const claims = new Map<symbol, ReadonlySet<string>>();
const submissionClaims = new Map<symbol, ReadonlySet<string>>();
const submissions = new Map<string, StoredSubmission>();
const listeners = new Set<() => void>();
let revision = 0;

function emit(): void {
  revision += 1;
  for (const listener of [...listeners]) listener();
}

export function subscribeCompanionDecisionStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getCompanionDecisionRevision(): number {
  return revision;
}

const focusListeners = new Set<() => void>();
let focusVersion = 0;

function onWindowFocus(): void {
  focusVersion += 1;
  for (const listener of [...focusListeners]) listener();
}

export function subscribeDecisionFocus(listener: () => void): () => void {
  if (focusListeners.size === 0) window.addEventListener('focus', onWindowFocus);
  focusListeners.add(listener);
  return () => {
    focusListeners.delete(listener);
    if (focusListeners.size === 0) window.removeEventListener('focus', onWindowFocus);
  };
}

export function getDecisionFocusVersion(): number {
  return focusVersion;
}

export function isDecisionSettling(key: string, hasContent?: boolean): boolean {
  const entry = checks.get(key);
  return Boolean(entry && (entry.settleUntil > Date.now() || (hasContent === false && entry.hadContent)));
}

function dropCheck(key: string): void {
  const entry = checks.get(key);
  if (entry?.timer) clearTimeout(entry.timer);
  checks.delete(key);
}

function startSettling(key: string, entry: CheckEntry): void {
  entry.settleUntil = Date.now() + DECISION_SETTLE_MS;
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    entry.timer = null;
    if (checks.get(key) === entry) emit();
  }, DECISION_SETTLE_MS);
}

function canRecheckSubmission({ status }: DecisionSubmission): boolean {
  return status === 'unconfirmed' || status === 'retry';
}

function decisionConnection(deviceId: string | null): string | null {
  if (deviceId === null) return null;
  const device = remoteProjectsStore.getDeviceList().find((entry) => entry.deviceId === deviceId);
  return `${device?.connected}|${remoteProjectsStore.getDeviceConnectionGeneration(deviceId)}|${getRemoteLiveGeneration(deviceId)}`;
}

function canRetry(submission: StoredSubmission): boolean {
  return submission.status === 'retry' && submission.connection === decisionConnection(submission.deviceId);
}

export function hasPendingDecisionSubmission(targetKey: string): boolean {
  return [...submissions.values()].some((submission) => submission.sourceKey === targetKey
    && (submission.status === 'submitting' || canRecheckSubmission(submission)));
}

function requestRecheck(entry: CheckEntry, key: string, submission: StoredSubmission): boolean {
  if (entry.requested.get(key) === submission) return false;
  if (entry.read?.inFlight && entry.read.submissions.get(key) === submission) return false;
  entry.requested.set(key, submission);
  return true;
}

export function recheckUnconfirmedDecisions(sources: readonly Pick<CompanionDecision, 'deviceId' | 'contentSessionId'>[]): void {
  const sourceKeys = new Set(sources.map(decisionSourceKey));
  let requested = false;
  for (const [key, submission] of submissions) {
    if (!sourceKeys.has(submission.sourceKey)
      || (submission.status !== 'unconfirmed' && (submission.status !== 'retry' || canRetry(submission)))) continue;
    const entry = checks.get(submission.sourceKey);
    if (entry && requestRecheck(entry, key, submission)) requested = true;
  }
  if (requested) emit();
}

function applyRecheckedSubmissions(sessionId: string, connection: string | null, read: ReadonlyMap<string, StoredSubmission>): boolean {
  const currentSubmissions = [...read].filter(([key, submission]) =>
    canRecheckSubmission(submission) && submissions.get(key) === submission);
  if (currentSubmissions.length === 0) return false;
  const content = makerChatStore.peekPendingInteractions(sessionId);
  let changed = false;
  for (const [key, submission] of currentSubmissions) {
    const requests = submission.answer.kind === 'text'
      ? [content?.pendingAskUser, ...(content?.pendingAskUserQueue ?? [])]
      : [content?.pendingPermission, ...(content?.pendingPermissionQueue ?? [])];
    const status = requests.some((request) => request?.requestId === submission.requestId) ? 'retry' : 'noLongerPending';
    if (status === submission.status && connection === submission.connection) continue;
    submissions.set(key, { ...submission, status, connection });
    changed = true;
  }
  if (changed) dropUnclaimedSubmissions();
  return changed;
}

function recheck(target: DecisionCheckTarget, entry: CheckEntry, connection: string | null, currentSubmissions: ReadonlyMap<string, StoredSubmission>): void {
  const generation = entry.generation;
  const read = { submissions: currentSubmissions, inFlight: true };
  entry.read = read;
  entry.requested.clear();
  void makerChatStore.refreshPendingInteractions(target.sessionId).then((confirmed) => {
    if (checks.get(target.key) !== entry || entry.generation !== generation || entry.read !== read) return;
    read.inFlight = false;
    const changed = confirmed && connection === decisionConnection(target.deviceId)
      && applyRecheckedSubmissions(target.sessionId, connection, read.submissions);
    if (changed || entry.requested.size > 0) emit();
  });
}

export function syncDecisionChecks(owner: symbol, targets: readonly DecisionCheckTarget[]): void {
  let changed = false;
  claims.set(owner, new Set(targets.map((target) => target.key)));
  for (const target of targets) {
    const connection = decisionConnection(target.deviceId);
    const generation = `${target.generation}|${connection}|${target.waiting}|${target.reachable}`;
    let entry = checks.get(target.key);
    const cleared = Boolean(entry?.hadContent && !target.hasContent);
    const stale = entry?.generation !== generation;
    if (!entry) {
      entry = { generation, hadContent: target.hasContent, settleUntil: 0, timer: null, read: null, requested: new Map() };
      checks.set(target.key, entry);
    }
    if (stale) {
      entry.read = null;
      if (target.deviceId !== null) {
        for (const [key, submission] of submissions) {
          if (submission.sourceKey !== target.key || submission.status !== 'retry'
            || (target.reachable && submission.connection === connection)) continue;
          submissions.set(key, { ...submission, status: 'unconfirmed' });
          changed = true;
        }
      }
    }
    entry.generation = generation;
    entry.hadContent = target.hasContent;
    if (cleared && target.waiting) {
      startSettling(target.key, entry);
      changed = true;
    }
    if (!target.reachable || entry.read?.inFlight) continue;
    const requested = [...entry.requested].some(([key, submission]) => submissions.get(key) === submission);
    if (!requested) entry.requested.clear();
    if (!cleared && !stale && !requested) continue;
    const read = new Map([...submissions].filter(([, submission]) => submission.sourceKey === target.key
      && (submission.status === 'submitting' || canRecheckSubmission(submission))));
    if (cleared || requested || target.deviceId !== null || !target.hasContent || [...read.values()].some(canRecheckSubmission)) {
      recheck(target, entry, connection, read);
    }
  }
  releaseUnclaimed();
  if (changed) emit();
}

function releaseUnclaimed(): void {
  const claimed = new Set([...claims.values()].flatMap((keys) => [...keys]));
  for (const key of [...checks.keys()]) if (!claimed.has(key)) dropCheck(key);
}

export function releaseDecisionChecks(owner: symbol): void {
  claims.delete(owner);
  releaseUnclaimed();
}

export function getDecisionSubmission(key: string): DecisionSubmission | undefined {
  const submission = submissions.get(key);
  return submission?.status === 'retry' && !canRetry(submission) ? { ...submission, status: 'unconfirmed' } : submission;
}

export function needsOriginalDecisionTopic({ deviceId, key }: Pick<CompanionDecision, 'deviceId' | 'key'>): boolean {
  if (deviceId === null || submissions.has(key)) return false;
  let count = 0;
  for (const submission of submissions.values()) {
    if (submission.deviceId !== null && (submission.status === 'submitting' || canRecheckSubmission(submission))) {
      count += 1;
      if (count === MAX_REMOTE_DECISION_SUBMISSIONS) return true;
    }
  }
  return false;
}

export function beginDecisionSubmission(target: SubmissionTarget, answer: DecisionSubmission['answer']): boolean {
  const { key, requestId, deviceId } = target;
  const sourceKey = decisionSourceKey(target);
  const current = submissions.get(key);
  if (needsOriginalDecisionTopic(target)) return false;
  if (current && (!canRetry(current) || current.sourceKey !== sourceKey || current.requestId !== requestId
    || (current.answer.kind === 'text') !== (answer.kind === 'text'))) return false;
  submissions.set(key, { status: 'submitting', answer, sourceKey, requestId, deviceId, connection: decisionConnection(deviceId) });
  emit();
  return true;
}

export function finishDecisionSubmission(key: string, outcome: InteractionOutcome, attempt?: DecisionSubmission): void {
  const current = submissions.get(key);
  if (!current || (attempt && attempt !== current)) return;
  const status = outcome === 'retry' && current.connection !== decisionConnection(current.deviceId) ? 'unconfirmed' : outcome;
  const answer = (status === 'unconfirmed' || status === 'retry') && current.answer.kind === 'text'
    ? { kind: 'text' as const, text: '' } : current.answer;
  const finished = { ...current, status, answer };
  submissions.set(key, finished);
  const entry = checks.get(current.sourceKey);
  if (status === 'unconfirmed' && current.status === 'submitting' && entry?.read?.submissions.get(key) === current) {
    requestRecheck(entry, key, finished);
  }
  dropUnclaimedSubmissions();
  emit();
}

export function claimDecisionSubmissions(owner: symbol, keys: readonly string[]): void {
  submissionClaims.set(owner, new Set(keys));
  dropUnclaimedSubmissions();
}

export function releaseDecisionSubmissions(owner: symbol): void {
  submissionClaims.delete(owner);
  dropUnclaimedSubmissions();
}

function dropUnclaimedSubmissions(): void {
  if (submissions.size === 0) return;
  const claimed = [...submissionClaims.values()];
  for (const [key, { status, deviceId }] of submissions) {
    if (status === 'submitting' || status === 'unconfirmed' || (status === 'retry' && deviceId !== null)
      || claimed.some((keys) => keys.has(key))) continue;
    submissions.delete(key);
  }
}

subscribeRemoteInteractionRemovals((sessionId, deviceId, scope) => {
  const sourceKey = decisionSourceKey({ contentSessionId: sessionId, deviceId });
  const tracked = [...submissions].filter(([, submission]) => submission.sourceKey === sourceKey
    && (canRecheckSubmission(submission) || (scope === 'deleted-session' && submission.status === 'submitting')));
  if (tracked.length === 0) return undefined;
  const owner = getDataOwnerGeneration();
  const connection = decisionConnection(deviceId);
  return (isRemoved) => {
    if (!isDataOwnerGenerationCurrent(owner) || decisionConnection(deviceId) !== connection) return;
    let changed = false;
    for (const [key, submission] of tracked) {
      if (submissions.get(key) !== submission) continue;
      const kind = submission.answer.kind === 'text' ? 'question' : 'permission';
      if (!isRemoved(kind, submission.requestId)) continue;
      submissions.set(key, { ...submission, status: 'noLongerPending' });
      changed = true;
    }
    if (changed) {
      dropUnclaimedSubmissions();
      emit();
    }
  };
});

function resetCompanionDecisionStore(): void {
  for (const key of [...checks.keys()]) dropCheck(key);
  claims.clear();
  submissionClaims.clear();
  submissions.clear();
  emit();
}

let dataOwnerId = getDataOwnerGeneration().dataOwnerId;
subscribeDataOwnerGeneration(() => {
  const next = getDataOwnerGeneration().dataOwnerId;
  if (next === dataOwnerId) return;
  dataOwnerId = next;
  resetCompanionDecisionStore();
});

export const resetCompanionDecisionStoreForTests = resetCompanionDecisionStore;
