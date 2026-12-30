import { makerChatStore, type InteractionOutcome } from '@/lib/makerChatStore';
import type { DecisionSubmission } from './companionDecisions';

export const DECISION_SETTLE_MS = 3_000;

export interface DecisionCheckTarget {
  key: string;
  sessionId: string;
  waiting: boolean;
  hasContent: boolean;
  remote: boolean;
  reachable: boolean;
  generation: string;
}

interface CheckEntry {
  generation: string;
  hadContent: boolean;
  settleUntil: number;
  timer: ReturnType<typeof setTimeout> | null;
}

const checks = new Map<string, CheckEntry>();
const claims = new Map<symbol, ReadonlySet<string>>();
const submissionClaims = new Map<symbol, ReadonlySet<string>>();
const submissions = new Map<string, DecisionSubmission>();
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

function hasUnconfirmedSubmission(targetKey: string): boolean {
  return [...submissions].some(([key, submission]) =>
    submission.status === 'unconfirmed' && key.startsWith(`${targetKey}:`));
}

function recheck(target: DecisionCheckTarget): void {
  void makerChatStore.refreshPendingInteractions(target.sessionId).then((confirmed) => {
    if (!confirmed) return;
    let changed = false;
    for (const [key, submission] of submissions) {
      if (!key.startsWith(`${target.key}:`) || submission.status !== 'unconfirmed') continue;
      submissions.set(key, { ...submission, status: 'retry' });
      changed = true;
    }
    if (!changed) return;
    dropUnclaimedSubmissions();
    emit();
  });
}

export function syncDecisionChecks(owner: symbol, targets: readonly DecisionCheckTarget[]): void {
  let changed = false;
  claims.set(owner, new Set(targets.map((target) => target.key)));
  for (const target of targets) {
    const generation = `${target.generation}|${target.waiting}|${target.reachable}`;
    let entry = checks.get(target.key);
    const cleared = Boolean(entry?.hadContent && !target.hasContent);
    const stale = entry?.generation !== generation;
    const needsFetch = target.remote || !target.hasContent || hasUnconfirmedSubmission(target.key);
    if (!entry) {
      entry = { generation, hadContent: target.hasContent, settleUntil: 0, timer: null };
      checks.set(target.key, entry);
    }
    entry.generation = generation;
    entry.hadContent = target.hasContent;
    if (cleared && target.waiting) {
      startSettling(target.key, entry);
      changed = true;
    }
    if (target.reachable && (cleared || (stale && needsFetch))) recheck(target);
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
  return submissions.get(key);
}

export function beginDecisionSubmission(key: string, answer: DecisionSubmission['answer']): boolean {
  const current = submissions.get(key);
  if (current && current.status !== 'retry') return false;
  submissions.set(key, { status: 'submitting', answer });
  emit();
  return true;
}

export function finishDecisionSubmission(key: string, status: InteractionOutcome): void {
  const current = submissions.get(key);
  if (!current) return;
  submissions.set(key, { ...current, status });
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
  for (const [key, { status }] of submissions) {
    if (status === 'submitting' || status === 'unconfirmed' || claimed.some((keys) => keys.has(key))) continue;
    submissions.delete(key);
  }
}

export function resetCompanionDecisionStoreForTests(): void {
  for (const key of [...checks.keys()]) dropCheck(key);
  claims.clear();
  submissionClaims.clear();
  submissions.clear();
  emit();
}
