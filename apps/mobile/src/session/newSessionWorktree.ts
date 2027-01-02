import type {
  MobileNewMakerDefaults,
  MobileWorktreeBranchPreferenceSnapshot,
  MobileWorktreeCreateResult,
  MobileWorktreeDetectCwdResult,
} from '@/device-link/mobileMakerTransport';
import { isDeviceUnresponsiveRemoteError } from '@cindy/maker-shared/device-link-contract';
import { isTransientRemoteError } from '@/device-link/remoteRetry';

export type NewSessionWorktreeIneligibleReason =
  | 'gitMissing'
  | 'notGitRepo'
  | 'alreadyInWorktree';

export type NewSessionWorktreeEligibility =
  | { status: 'probing' }
  | { status: 'recovering' }
  | { status: 'eligible'; baseRepo: string; sourceBranch: string }
  | { status: 'ineligible'; reason: NewSessionWorktreeIneligibleReason }
  | { status: 'unsupported' }
  | { status: 'detect-failed' };

export interface NewSessionWorktreeBranchTarget {
  deviceId: string;
  workingDir: string;
}

export interface NewSessionWorktreeProbeTarget extends NewSessionWorktreeBranchTarget {
  probeGeneration: string;
}

export interface NewSessionWorktreeProbeSnapshot {
  target: NewSessionWorktreeProbeTarget;
  eligibility: NewSessionWorktreeEligibility;
  supportsRecoveryKeyDiscard?: boolean;
  supportsOnDemand?: boolean;
  recommendOnDemand?: boolean;
  supportsCheckout?: boolean;
}

export function canSelectOnDemandWorktree(
  eligibility: NewSessionWorktreeEligibility,
  supportsOnDemand: boolean | undefined,
  hasExternalAgent: boolean,
): boolean {
  return eligibility.status === 'eligible' && supportsOnDemand === true && !hasExternalAgent;
}

export interface NewSessionWorktreeBranchSelectionSnapshot {
  target: NewSessionWorktreeBranchTarget;
  sourceBranch: string;
}

export function shouldAcceptWorktreeBranchListResult(input: {
  requestSeq: number;
  latestSeq: number;
  requestTarget: NewSessionWorktreeBranchTarget;
  latestTarget: NewSessionWorktreeBranchTarget;
}): boolean {
  return input.requestSeq === input.latestSeq
    && input.requestTarget.deviceId === input.latestTarget.deviceId
    && input.requestTarget.workingDir.trim() === input.latestTarget.workingDir.trim();
}

export function worktreeEligibilityForTarget(
  snapshot: NewSessionWorktreeProbeSnapshot | null,
  target: NewSessionWorktreeProbeTarget,
): NewSessionWorktreeEligibility {
  if (
    !snapshot
    || snapshot.target.deviceId !== target.deviceId
    || snapshot.target.workingDir.trim() !== target.workingDir.trim()
    || snapshot.target.probeGeneration !== target.probeGeneration
  ) {
    return { status: 'probing' };
  }
  return snapshot.eligibility;
}

export function worktreeSourceBranchForTarget(
  snapshot: NewSessionWorktreeBranchSelectionSnapshot | null,
  target: NewSessionWorktreeBranchTarget,
  eligibility: NewSessionWorktreeEligibility,
): string {
  if (
    snapshot
    && snapshot.target.deviceId === target.deviceId
    && snapshot.target.workingDir.trim() === target.workingDir.trim()
    && snapshot.sourceBranch.trim()
  ) {
    return snapshot.sourceBranch.trim();
  }
  return eligibility.status === 'eligible'
    ? eligibility.sourceBranch.trim() || 'HEAD'
    : 'HEAD';
}

export function worktreeSourceBranchFromPreference(
  snapshot: MobileWorktreeBranchPreferenceSnapshot | null,
  eligibility: NewSessionWorktreeEligibility,
): string {
  if (
    eligibility.status === 'eligible'
    && isValidWorktreeBranchPreferenceSnapshot(snapshot, eligibility.baseRepo)
  ) {
    return snapshot.sourceBranch.trim();
  }
  return eligibility.status === 'eligible'
    ? eligibility.sourceBranch.trim() || 'HEAD'
    : 'HEAD';
}

export function isValidWorktreeBranchPreferenceSnapshot(
  snapshot: unknown,
  expectedBaseRepo: string,
): snapshot is MobileWorktreeBranchPreferenceSnapshot {
  if (!snapshot || typeof snapshot !== 'object') return false;
  const candidate = snapshot as Partial<MobileWorktreeBranchPreferenceSnapshot>;
  return typeof candidate.baseRepo === 'string'
    && candidate.baseRepo.trim() === expectedBaseRepo.trim()
    && typeof candidate.sourceBranch === 'string'
    && candidate.sourceBranch.trim().length > 0
    && typeof candidate.revision === 'number'
    && Number.isInteger(candidate.revision)
    && candidate.revision >= 0;
}

export async function isExactRemoteSessionClaimed(
  sessionId: string,
  getSession: (sessionId: string) => Promise<unknown>,
): Promise<boolean> {
  return await probeExactRemoteSessionClaim(sessionId, getSession) !== 'absent';
}

export async function probeExactRemoteSessionClaim(
  sessionId: string,
  getSession: (sessionId: string) => Promise<unknown>,
): Promise<'absent' | 'claimed' | 'deleted'> {
  try {
    const session = await getSession(sessionId);
    if (
      !session
      || typeof session !== 'object'
      || Array.isArray(session)
      || (session as { id?: unknown }).id !== sessionId
    ) {
      throw new Error('Invalid remote session ownership response');
    }
    return (session as { status?: unknown }).status === 'deleted' ? 'deleted' : 'claimed';
  } catch (error) {
    if (isExplicitRemoteNotFoundError(error)) return 'absent';
    throw error;
  }
}

export function isMissingRemoteSessionRow(error: unknown): error is Error {
  return error instanceof Error && error.message === '[NOT_FOUND] Session 不存在';
}

export function isExplicitRemoteNotFoundError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : '';
  if (/(?:no local IPC handler|handler not registered|no handler registered)/i.test(message)) {
    return false;
  }
  if (error && typeof error === 'object' && !Array.isArray(error)) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code.trim().toUpperCase() === 'NOT_FOUND') {
      return true;
    }
  }
  if (!(error instanceof Error)) return false;
  return /^(?:\[NOT_FOUND\]|Error invoking remote method(?: '[^']+')?: Error: \[NOT_FOUND\])(?:\s|$)/.test(message);
}

export function resolveWorktreeEligibility(
  result: MobileWorktreeDetectCwdResult,
  workingDir: string,
): NewSessionWorktreeEligibility {
  if (result.supportsRecoveryKeyDiscard !== true) return { status: 'unsupported' };
  if (!result.gitInstalled) return { status: 'ineligible', reason: 'gitMissing' };
  if (!result.isGitRepo) return { status: 'ineligible', reason: 'notGitRepo' };
  if (result.isInsideWorktree) return { status: 'ineligible', reason: 'alreadyInWorktree' };
  return {
    status: 'eligible',
    baseRepo: result.repoRoot?.trim() || workingDir,
    sourceBranch: result.currentBranch?.trim() || 'HEAD',
  };
}

const RETRYABLE_WORKTREE_ERROR_CODES = new Set([
  'REQUEST_TIMEOUT',
  'NETWORK_UNAVAILABLE',
  'PEER_RESET',
  'FILE_PEER_TIMEOUT',
  'FILE_PEER_UNAVAILABLE',
  'FILE_PEER_CLOSED',
  'FILE_PEER_CHANGED',
]);

function isRecoverableWorktreeRemoteError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current; depth += 1) {
    if (isTransientRemoteError(current) || isDeviceUnresponsiveRemoteError(current)) return true;
    if (typeof current === 'object') {
      const obj = current as { code?: unknown; retryable?: unknown };
      if (obj.retryable === true) return true;
      if (typeof obj.code === 'string' && RETRYABLE_WORKTREE_ERROR_CODES.has(obj.code)) return true;
    }
    const message = current instanceof Error ? current.message : typeof current === 'string' ? current : '';
    if (
      message.includes('FILE_PEER_TIMEOUT')
      || message.includes('FILE_PEER_UNAVAILABLE')
      || message.includes('FILE_PEER_CLOSED')
      || message.includes('FILE_PEER_CHANGED')
    ) {
      return true;
    }
    if (typeof current !== 'object' || !('cause' in current)) break;
    const next = (current as { cause?: unknown }).cause;
    if (!next || next === current) break;
    current = next;
  }
  return false;
}

export function worktreeEligibilityFromError(error: unknown): NewSessionWorktreeEligibility {
  if (isWorktreeChannelNotAllowedError(error)) return { status: 'unsupported' };
  if (isRecoverableWorktreeRemoteError(error)) return { status: 'recovering' };
  return { status: 'detect-failed' };
}

export function initialWorktreeProbeEligibility(input: {
  hasDevice: boolean;
  hasWorkingDir: boolean;
  online: boolean;
}): NewSessionWorktreeEligibility {
  if (input.hasDevice && input.hasWorkingDir && !input.online) return { status: 'recovering' };
  return { status: 'probing' };
}

export const WORKTREE_PROBE_MAX_RETRIES = 6;

const WORKTREE_PROBE_RETRY_BASE_MS = 1_500;
const WORKTREE_PROBE_RETRY_MAX_MS = 12_000;

export function nextWorktreeProbeRetryMs(attempt: number, active: boolean): number | null {
  if (!active || attempt >= WORKTREE_PROBE_MAX_RETRIES) return null;
  return Math.min(WORKTREE_PROBE_RETRY_BASE_MS * 2 ** attempt, WORKTREE_PROBE_RETRY_MAX_MS);
}

export interface WorktreeProbeRetryTracker {
  sync(key: string | null): void;
  begin(): void;
  succeeded(): void;
  failed(): void;
  resume(): boolean;
  dispose(): void;
}

export function createWorktreeProbeRetryTracker(input: {
  isActive: () => boolean;
  shouldRetry?: () => boolean;
  onRetry: () => void;
}): WorktreeProbeRetryTracker {
  let key: string | null = null;
  let attempt = 0;
  let pending = false;
  let live = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clearTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const stillNeeded = () => !input.shouldRetry || input.shouldRetry();
  return {
    sync(next) {
      if (next === key) return;
      key = next;
      attempt = 0;
      pending = false;
    },
    begin() {
      live = true;
      clearTimer();
      pending = false;
    },
    succeeded() {
      attempt = 0;
      pending = false;
    },
    failed() {
      if (!live || timer) return;
      const delay = nextWorktreeProbeRetryMs(attempt, input.isActive());
      if (delay === null) {
        pending = true;
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        if (!live) return;
        if (!input.isActive()) {
          pending = true;
          return;
        }
        if (!stillNeeded()) {
          pending = false;
          return;
        }
        attempt += 1;
        input.onRetry();
      }, delay);
    },
    resume() {
      if (!pending || !input.isActive()) return false;
      pending = false;
      if (!stillNeeded()) return false;
      input.onRetry();
      return true;
    },
    dispose() {
      live = false;
      clearTimer();
    },
  };
}

export function seedWorktreeEnabled(
  defaults: MobileNewMakerDefaults | null | undefined,
): boolean | null {
  return typeof defaults?.worktreeEnabled === 'boolean'
    ? defaults.worktreeEnabled
    : null;
}

export type WorktreePreferenceSeedClassification =
  | { status: 'ready'; enabled: boolean }
  | { status: 'missing' }
  | { status: 'invalid' };

export function classifyWorktreePreferenceSeed(
  defaults: unknown,
): WorktreePreferenceSeedClassification {
  if (defaults === null || defaults === undefined) return { status: 'invalid' };
  if (typeof defaults !== 'object') return { status: 'invalid' };
  if (!Object.prototype.hasOwnProperty.call(defaults, 'worktreeEnabled')) {
    return { status: 'missing' };
  }
  const enabled = (defaults as { worktreeEnabled?: unknown }).worktreeEnabled;
  return typeof enabled === 'boolean'
    ? { status: 'ready', enabled }
    : { status: 'invalid' };
}

export async function applyWorktreePreferenceOnHost(input: {
  enabled: boolean;
  apply: (enabled: boolean) => Promise<void>;
  mirror: (enabled: boolean) => void;
  allowUnsupportedDisableFallback?: boolean;
}): Promise<'accepted' | 'compatibility-mirrored'> {
  try {
    await input.apply(input.enabled);
    return 'accepted';
  } catch (error) {
    if (
      input.enabled
      || input.allowUnsupportedDisableFallback !== true
      || !isWorktreeChannelNotAllowedError(error)
    ) throw error;
  }
  input.mirror(input.enabled);
  return 'compatibility-mirrored';
}

function remoteErrorText(error: unknown): string {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : String(error);
  return `${typeof code === 'string' ? code : ''} ${message}`;
}

export function isWorktreeChannelNotAllowedError(error: unknown): boolean {
  return remoteErrorText(error).includes('CHANNEL_NOT_ALLOWED');
}

export type NewSessionWorktreeSettledEligibility = Extract<
  NewSessionWorktreeEligibility,
  { status: 'eligible' | 'ineligible' | 'unsupported' }
>;

export interface NewSessionWorktreeSettledSnapshot {
  target: NewSessionWorktreeBranchTarget;
  eligibility: NewSessionWorktreeSettledEligibility;
}

export interface NewSessionWorktreeSettledBranchSnapshot {
  target: NewSessionWorktreeBranchTarget;
  sourceBranch: string;
}

function isSettledWorktreeEligibility(
  eligibility: NewSessionWorktreeEligibility,
): eligibility is NewSessionWorktreeSettledEligibility {
  return eligibility.status === 'eligible'
    || eligibility.status === 'ineligible'
    || eligibility.status === 'unsupported';
}

export function settleWorktreeEligibilityForDisplay(
  eligibility: NewSessionWorktreeEligibility,
  target: NewSessionWorktreeBranchTarget,
  previous: NewSessionWorktreeSettledSnapshot | null,
): NewSessionWorktreeSettledSnapshot | null {
  if (isSettledWorktreeEligibility(eligibility)) return { target, eligibility };
  if (
    previous
    && previous.target.deviceId === target.deviceId
    && previous.target.workingDir.trim() === target.workingDir.trim()
  ) {
    return previous;
  }
  return null;
}

export function settleWorktreeSourceBranchForDisplay(input: {
  target: NewSessionWorktreeBranchTarget;
  eligibility: NewSessionWorktreeEligibility;
  sourceBranch: string;
  preferenceReady: boolean;
  preferenceSaving: boolean;
  hasExplicitSelection: boolean;
  hasValidPreferenceSnapshot: boolean;
  previous: NewSessionWorktreeSettledBranchSnapshot | null;
}): NewSessionWorktreeSettledBranchSnapshot | null {
  const normalizedWorkingDir = input.target.workingDir.trim();
  if (!input.target.deviceId || !normalizedWorkingDir) return null;
  const sameTargetPrevious =
    input.previous
    && input.previous.target.deviceId === input.target.deviceId
    && input.previous.target.workingDir.trim() === normalizedWorkingDir
      ? input.previous
      : null;

  if (
    input.eligibility.status === 'ineligible'
    || input.eligibility.status === 'unsupported'
  ) {
    return null;
  }

  if (input.eligibility.status === 'eligible') {
    const normalizedBranch = input.sourceBranch.trim();
    if (
      normalizedBranch
      && (
        input.preferenceReady
        || input.preferenceSaving
        || input.hasExplicitSelection
        || input.hasValidPreferenceSnapshot
      )
    ) {
      return {
        target: {
          deviceId: input.target.deviceId,
          workingDir: normalizedWorkingDir,
        },
        sourceBranch: normalizedBranch,
      };
    }
    return sameTargetPrevious;
  }

  return sameTargetPrevious;
}

export function shouldShowWorktreeToggle(input: {
  workspaceKind: 'project' | 'dialogue';
  workingDir: string;
  eligibility: NewSessionWorktreeEligibility;
  settled: NewSessionWorktreeSettledEligibility | null;
  enabled: boolean;
}): boolean {
  if (input.workspaceKind !== 'project' || input.workingDir.trim().length === 0) return false;
  if (input.settled?.status === 'eligible') return true;
  if (!input.enabled) return false;
  return input.eligibility.status === 'recovering'
    || input.eligibility.status === 'detect-failed'
    || input.settled?.status === 'unsupported';
}

export function shouldBlockNewSessionCreateForWorktree(input: {
  applicable: boolean;
  enabled: boolean;
  eligibility: NewSessionWorktreeEligibility;
  preferenceSaving: boolean;
  allowDeferred?: boolean;
}): boolean {
  if (!input.applicable) return false;
  if (input.eligibility.status === 'ineligible') return false;
  if (input.preferenceSaving) return true;
  if (!input.enabled) return false;
  if (input.eligibility.status === 'eligible') return false;
  if (
    input.allowDeferred === true
    && (input.eligibility.status === 'probing' || input.eligibility.status === 'recovering')
  ) {
    return false;
  }
  return true;
}

export function worktreeEligibilityCaptionKey(
  eligibility: NewSessionWorktreeEligibility,
): string | null {
  switch (eligibility.status) {
    case 'probing':
      return 'session.new.worktreeDetecting';
    case 'recovering':
      return 'session.new.worktreeRecovering';
    case 'ineligible':
      switch (eligibility.reason) {
        case 'gitMissing':
          return 'session.new.worktreeGitMissing';
        case 'notGitRepo':
          return 'session.new.worktreeNotGitRepo';
        case 'alreadyInWorktree':
          return 'session.new.worktreeAlreadyInWorktree';
      }
      return null;
    case 'detect-failed':
      return 'session.new.worktreeDetectFailed';
    case 'unsupported':
      return 'session.new.worktreeUnsupported';
    default:
      return null;
  }
}

export function fallbackWorktreeName(now = Date.now()): string {
  return `auto-${now.toString(36).slice(-6)}`;
}

export function normalizeSuggestedWorktreeName(value: unknown, now?: number): string {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  return fallbackWorktreeName(now);
}

export interface WorktreeCreateRequest {
  onDemand?: true;
  agentKind?: string;
  sessionId: string;
  baseRepo: string;
  name: string;
  sourceBranch: string;
  recoveryKey: string;
}

export function parseWorktreeCreateResult(
  value: unknown,
  request: Pick<
    WorktreeCreateRequest,
    'sessionId' | 'baseRepo' | 'sourceBranch' | 'recoveryKey'
  >,
): MobileWorktreeCreateResult | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as {
    ok?: unknown;
    meta?: Record<string, unknown>;
    error?: Record<string, unknown>;
  };
  if (candidate.ok === false) {
    if (candidate.meta !== undefined) return null;
    const error = candidate.error;
    if (
      !error
      || typeof error.kind !== 'string'
      || !error.kind.trim()
      || typeof error.message !== 'string'
      || !error.message.trim()
    ) return null;
    if (error.hint !== undefined && typeof error.hint !== 'string') return null;
    if (error.rawStderr !== undefined && typeof error.rawStderr !== 'string') return null;
    return value as MobileWorktreeCreateResult;
  }
  if (candidate.ok !== true || !candidate.meta || candidate.error !== undefined) return null;
  const meta = candidate.meta;
  for (const field of ['sessionId', 'name', 'path', 'baseRepo', 'branch', 'sourceBranch', 'createdAt']) {
    if (typeof meta[field] !== 'string' || !(meta[field] as string).trim()) return null;
  }
  if ((meta.sessionId as string) !== request.sessionId) return null;
  if ((meta.baseRepo as string).trim() !== request.baseRepo.trim()) return null;
  if ((meta.sourceBranch as string).trim() !== request.sourceBranch.trim()) return null;
  if (typeof meta.recoveryKey !== 'string' || meta.recoveryKey !== request.recoveryKey) return null;
  return value as MobileWorktreeCreateResult;
}

export function buildWorktreeCreateRequest(input: {
  onDemand?: true;
  agentKind?: string;
  sessionId: string;
  eligibility: Extract<NewSessionWorktreeEligibility, { status: 'eligible' }>;
  sourceBranch?: string | null;
  suggestedName: string | null | undefined;
  recoveryKey: string;
  now?: number;
}): WorktreeCreateRequest {
  return {
    sessionId: input.sessionId,
    baseRepo: input.eligibility.baseRepo,
    name: normalizeSuggestedWorktreeName(input.suggestedName, input.now),
    ...(input.onDemand && input.agentKind ? { onDemand: true, agentKind: input.agentKind } : {}),
    sourceBranch: input.sourceBranch?.trim() || input.eligibility.sourceBranch,
    recoveryKey: input.recoveryKey,
  };
}

export function formatWorktreeCreateFailure(error: { message: string; hint?: string }): string {
  const message = error.message.trim();
  const hint = error.hint?.trim();
  return hint ? `${message}\n${hint}` : message;
}
