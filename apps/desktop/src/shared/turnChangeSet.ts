import type { DiffChangeKind, FileDiff } from './gitReviewWire';

export const TURN_CHANGE_SET_MAX_DIFF_BYTES = 12 * 1024 * 1024;

export type TurnChangeProvider = 'codex' | 'claude-code' | 'pi' | 'acp';
export type TurnChangeSetState = 'complete' | 'partial';
export type TurnChangeWorkspaceState = 'applied' | 'undone';
export type TurnChangeAction = 'undo' | 'reapply';
export type TurnChangeIncompleteReason =
  | 'opaque-tool'
  | 'outside-workspace'
  | 'remote-session'
  | 'file-too-large'
  | 'binary-file'
  | 'sensitive-file'
  | 'read-failed'
  | 'diff-too-large'
  | 'provider-diff-conflict'
  | 'turn-failed'
  | 'concurrent-workspace';

export interface TurnChangeFileSummary {
  id: string;
  path: string;
  oldPath: string | null;
  status: DiffChangeKind;
  additions: number;
  deletions: number;
}

export interface TurnChangeSetSummary {
  id: string;
  sessionId: string;
  anchorClientId: string;
  provider: TurnChangeProvider;
  providerTurnId: string | null;
  cwd: string;
  state: TurnChangeSetState;
  workspaceState: TurnChangeWorkspaceState;
  isReversible: boolean;
  incompleteReasons: TurnChangeIncompleteReason[];
  createdAt: number;
  completedAt: number;
  files: TurnChangeFileSummary[];
  fileCount: number;
  additions: number;
  deletions: number;
}

export interface TurnChangeSetDetail extends TurnChangeSetSummary {
  diffs: FileDiff[];
}

export interface PersistedTurnChangeSetV1 {
  dataOwnerId?: string;
  version: 1;
  reversibleFormat?: 'exact-text-v1';
  pathBase?: 'cwd';
  id: string;
  sessionId: string;
  anchorClientId: string;
  provider: TurnChangeProvider;
  providerTurnId: string | null;
  cwd: string;
  state: TurnChangeSetState;
  incompleteReasons: TurnChangeIncompleteReason[];
  createdAt: number;
  completedAt: number;
  unifiedDiff: string;
  files: TurnChangeFileSummary[];
}

export function hasReviewableTurnChanges(summary: TurnChangeSetSummary): boolean {
  return summary.fileCount > 0 || summary.files.length > 0;
}

const TURN_CHANGE_CAPTURE_FAILURE_REASONS: ReadonlySet<TurnChangeIncompleteReason> = new Set([
  'turn-failed',
  'read-failed',
  'provider-diff-conflict',
]);

export function hasTurnChangeCaptureFailure(
  reasons: readonly TurnChangeIncompleteReason[],
): boolean {
  return reasons.some((reason) => TURN_CHANGE_CAPTURE_FAILURE_REASONS.has(reason));
}

export interface TurnChangeSetUpdatedPayload {
  sessionId: string;
  summary: TurnChangeSetSummary;
}

export interface TurnChangeActionResult {
  action: TurnChangeAction;
  changed: boolean;
  summary: TurnChangeSetSummary;
}
