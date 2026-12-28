export const IMPORT_SOURCE_IDS = [
  'claude',
  'codex',
  'pi',
  'antigravity',
  'opencode',
  'gemini',
  'cursor',
  'copilot',
  'cline',
  'roocode',
  'kilocode',
  'goose',
  'amp',
  'qwen',
  'kimi',
  'factory',
  'workbuddy',
  'deepseek',
  't3',
  'orca',
  'paseo',
] as const;

export type ImportSourceId = (typeof IMPORT_SOURCE_IDS)[number];

export const SESSION_IMPORT_KEY_RE = /^[a-z0-9-]+:[^\s]{1,512}$/;

export type NativeHarness = 'cc' | 'codex' | 'pi';

export type ImportTargetHarness = NativeHarness | 'acp';

export const SESSION_IMPORT_PROGRESS_CHANNEL = 'session-import:progress';

export function isImportSourceId(value: unknown): value is ImportSourceId {
  return typeof value === 'string' && (IMPORT_SOURCE_IDS as readonly string[]).includes(value);
}

export type HiddenCategory = 'cindy' | 'temp';

export interface ImportCandidate {
  key: string;
  source: ImportSourceId;
  id: string;
  title: string;
  cwd: string | null;
  groupKey: string;
  groupName: string;
  groupPath: string | null;
  dialogue: boolean;
  updatedAt: number;
  archived: boolean;
  sizeBytes: number;
  missingDir: boolean | null;
  hidden: HiddenCategory | null;
  unsupportedVersion: string | null;
}

export interface ImportScanResult {
  candidates: ImportCandidate[];
  hiddenCounts: { cindy: number; temp: number; internal: number; imported: number };
  sources: Array<{ id: ImportSourceId; label: string; count: number }>;
  sourceErrors: Array<{ id: ImportSourceId; message: string }>;
  scannedAt: number;
}

export function canQuickImport(candidate: ImportCandidate): boolean {
  return !candidate.hidden && !candidate.unsupportedVersion && candidate.missingDir === false;
}

export type ImportItemStatus = 'queued' | 'running' | 'ready' | 'action' | 'failed' | 'cancelled';

export type ImportItemIssue =
  | 'missing-dir'
  | 'directory-unconfirmed'
  | 'read-failed'
  | 'native-unloadable'
  | 'unsupported-version'
  | 'empty'
  | 'not-found'
  | 'disk-full';

export type ImportItemStep = 'copy' | 'messages' | 'verify';

export interface ImportItemView {
  key: string;
  source: ImportSourceId;
  title: string;
  status: ImportItemStatus;
  step: ImportItemStep | null;
  messagesWritten: number;
  mode: 'native' | 'handoff' | null;
  harness: ImportTargetHarness | null;
  harnessLabel?: string | null;
  issue: ImportItemIssue | null;
  sessionId: string | null;
}

export interface ImportJobView {
  requestId: string;
  status: 'running' | 'done' | 'cancelled';
  items: ImportItemView[];
  startedAt: number;
  finishedAt: number | null;
}

export interface OriginalSession {
  id: string;
  title: string | null;
  cwd: string;
  updatedAt: number | null;
  taskId: string | null;
  copied: boolean;
}

export type OriginalSessionIssue =
  | 'engine-unavailable'
  | 'signed-out'
  | 'timeout'
  | 'not-listed'
  | 'missing-dir'
  | 'directory-unconfirmed'
  | 'other-account'
  | 'cannot-continue'
  | 'failed';

export interface OriginalSessionList {
  listable: boolean;
  canContinue: boolean;
  sessions: OriginalSession[];
  truncated: boolean;
  issue: OriginalSessionIssue | null;
  detail: string | null;
}

export interface OriginalSessionOpening {
  taskId: string | null;
  history: 'shown' | 'unavailable' | null;
  issue: OriginalSessionIssue | null;
  detail: string | null;
}

export const IMPORT_CONFIRM_COUNT = 50;
export const IMPORT_CONFIRM_BYTES = 1024 * 1024 * 1024;
