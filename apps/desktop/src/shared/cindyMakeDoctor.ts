import type { DownloadProgress } from './downloadProgress';

export type MakeDoctorCheckId =
  'platform' | 'git' | 'gitLfs' | 'node' | 'pnpm' | 'python' | 'native' | 'storage';
export type MakeDoctorCheckStatus =
  | 'pending'
  | 'checking'
  | 'downloading'
  | 'installing'
  | 'passed'
  | 'missing'
  | 'incompatible'
  | 'failed'
  | 'warning'
  | 'cancelled';
export type MakeToolId = 'git' | 'gitLfs' | 'node' | 'pnpm' | 'python';
export type MakeDoctorReason =
  | 'detected'
  | 'unsupported'
  | 'notFound'
  | 'version'
  | 'probeFailed'
  | 'timeout'
  | 'dependency'
  | 'nativeWindows'
  | 'nativeMac'
  | 'nativeLinux'
  | 'storage'
  | 'lowDisk'
  | 'downloadFailed'
  | 'checksum'
  | 'installFailed'
  | 'busy'
  | 'cancelled';

export interface MakeDoctorCheck {
  id: MakeDoctorCheckId;
  status: MakeDoctorCheckStatus;
  reason?: MakeDoctorReason;
  version?: string;
  path?: string;
  freeGiB?: number;
  source?: 'system' | 'managed';
  progress?: { loaded: number; total: number | null; percent: number | null };
  download?: DownloadProgress;
}

export interface MakeDoctorReport {
  runId: string;
  platform: string;
  arch: string;
  status: 'running' | 'completed' | 'cancelled' | 'failed';
  checks: MakeDoctorCheck[];
  mode?: 'check' | 'prepare';
  forceManagedTools?: boolean;
  upstream?: MakeUpstreamQuery;
  source?: MakeSourcePreparation;
  task?: CindyMakeTaskPreparation;
}

export interface CindyMakeTaskPreparation {
  title?: string;
  request?: string;
  sessionId: string;
  originSessionId?: string;
  phase:
    | 'waiting'
    | 'environment'
    | 'source'
    | 'updatingSource'
    | 'workspace'
    | 'dependencies'
    | 'starting'
    | 'completed';
  dependencies?: MakeDependencyProgress;
  sessionStatus?: 'active' | 'archived' | 'deleted';
  executing?: boolean;
  integration?: 'integrated' | 'unintegrated' | 'unknown';
  cleanupPending?: boolean;
  finished?: boolean;
}

export interface MakeDependencyProgress {
  resolved?: number;
  reused?: number;
  downloaded?: number;
  added?: number;
  activity?: 'packages' | 'scripts';
}

export interface CindyMakeTaskOptions {
  agentKind?: 'cc' | 'codex' | 'pi';
  model?: string;
  effort?: string;
  providerId?: string | null;
  permissionMode?: string;
  fastMode?: boolean | 'ultrafast';
  planModeEnabled?: boolean;
}

export interface CindyMakeTaskStart {
  originSessionId?: string;
  createOptions?: CindyMakeTaskOptions;
  runId: string;
  request: string;
  title: string;
}

export interface CindyMakeOperationSnapshot {
  active: boolean;
  report: MakeDoctorReport;
}

export const CINDY_MAKE_TASK_ERROR_CODES = [
  'busy',
  'dirty',
  'conflict',
  'cleanupFailed',
  'unavailable',
  'directoryBusy',
] as const;
export type CindyMakeTaskError = (typeof CINDY_MAKE_TASK_ERROR_CODES)[number];
export interface CindyMakeTaskActionState {
  action: 'end' | 'finish' | 'delete';
  status: 'running' | 'failed';
  error?: CindyMakeTaskError;
}

export interface CindyMakeGlobalState {
  upstreamMerge?: import('./cindyMakeMerge').CindyMakeMergeState;
  personalRemote?: import('./cindyMakePersonalRemote').CindyMakePersonalRemoteState;
  personalSync?: import('./cindyMakeSync').CindyMakeSyncState;
  ownerStamp?: import('./dataOwnerPush').DataOwnerPushStamp;
  environmentCheck?: CindyMakeOperationSnapshot;
  environmentPrepare?: CindyMakeOperationSnapshot;
  sourcePrepare?: CindyMakeOperationSnapshot;
  sourceClear?: CindyMakeOperationSnapshot;
  source?: MakeSourceStatus;
  reports?: Record<string, MakeDoctorReport>;
  tasks?: Record<string, MakeDoctorReport>;
  personalBuildSessionIds?: string[];
  taskActions?: Record<string, CindyMakeTaskActionState>;
}

export interface MakeSourcePreparation {
  status: 'pending' | 'preparing' | 'missing' | 'ready' | 'failed' | 'cancelled';
  path: string;
  channel?: 'dev' | 'beta' | 'release';
  version?: string;
  ref?: string;
  commit?: string;
  branch?: string;
  currentBranch?: string | null;
  baseCommit?: string;
  mainCommit?: string;
  mainRemoteCommit?: string;
  mainBehind?: number;
  mainAhead?: number;
  personalBehind?: number;
  personalAhead?: number;
  error?:
    | 'unsupportedVersion'
    | 'tagNotFound'
    | 'dirty'
    | 'localCommits'
    | 'environmentNotReady'
    | 'gitUnavailable'
    | 'gitFailed'
    | 'installFailed'
    | 'locked'
    | 'cancelled';
  phase?:
    | 'waiting'
    | 'checking'
    | 'checkingRemote'
    | 'checkingLocal'
    | 'cloning'
    | 'fetching'
    | 'checkingOut'
    | 'preparingBranch'
    | 'caching'
    | 'installing';
  progress?: MakeSourceGitProgress;
  dependencies?: MakeDependencyProgress;
}

export interface MakeTaskWorkspace {
  path: string;
  branch: string;
  baseCommit: string;
}

export interface MakeSourceGitProgress {
  stage: 'counting' | 'compressing' | 'receiving' | 'resolving' | 'checkingOut';
  percent: number;
  message?: string;
}

export type MakeSourceLatestVersion = {
  channel: 'dev' | 'beta' | 'release';
} & (
  | { status: 'unavailable' }
  | { status: 'ready'; ref: string; commit: string; ahead?: number; behind?: number }
);

export interface MakeSourceStatus {
  status: 'missing' | 'preparing' | 'ready' | 'failed' | 'cancelled';
  path: string;
  channel?: 'dev' | 'beta' | 'release';
  version?: string;
  ref?: string;
  commit?: string;
  branch?: string;
  currentBranch?: string | null;
  baseCommit?: string;
  mainCommit?: string;
  mainRemoteCommit?: string;
  mainBehind?: number;
  mainAhead?: number;
  personalBehind?: number;
  personalAhead?: number;
  latestVersion?: MakeSourceLatestVersion;
  error?: MakeSourcePreparation['error'];
  phase?: MakeSourcePreparation['phase'];
  progress?: MakeSourceGitProgress;
  dependencies?: MakeDependencyProgress;
}

export interface MakeUpstreamItem {
  number: number;
  title: string;
  state: 'open' | 'merged' | 'closed' | 'unknown';
  kind: 'issue' | 'pr';
  htmlUrl: string;
  author?: string;
  updatedAt?: string;
  summary?: string;
  inclusion?: MakeUpstreamInclusion;
  draft?: boolean;
}

export type MakeUpstreamInclusion = 'included' | 'notIncluded' | 'unknown';

export interface MakeRuntimeVersion {
  channel: 'dev' | 'beta' | 'release';
  version: string;
  commit?: string;
  confidence: 'exact' | 'unknown';
}

export interface MakeUpstreamQuery {
  status: 'pending' | 'needsRequest' | 'searching' | 'notFound' | 'found' | 'failed' | 'cancelled';
  items: MakeUpstreamItem[];
  terms?: string[];
  runtime?: MakeRuntimeVersion;
  excludedIncluded?: number;
  hasMore?: boolean;
  failure?: 'network' | 'rateLimit' | 'timeout' | 'invalidResponse';
}

export type MakeUpstreamDecision = 'wait' | 'personal';

export function isMakeEnvironmentReady(report: MakeDoctorReport): boolean {
  return (
    MAKE_DOCTOR_CHECK_IDS.every((id) =>
      report.checks.some((check) => check.id === id && check.status === 'passed'),
    ) && report.checks.every((check) => check.status === 'passed')
  );
}

export interface MakeDoctorCommandContext {
  doctorRunId?: string;
  doctorAction?: 'cancel';
  remoteHostId?: string;
  forceManagedTools?: boolean;
  makeRequest?: string;
  makeAction?: 'prepare-source' | 'clear-source';
}

export const MAKE_DOCTOR_CHECK_IDS: readonly MakeDoctorCheckId[] = [
  'platform',
  'git',
  'gitLfs',
  'node',
  'pnpm',
  'python',
  'native',
  'storage',
];
