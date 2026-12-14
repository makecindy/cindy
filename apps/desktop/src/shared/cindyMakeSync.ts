export const CINDY_MAKE_SYNC_STEPS = [
  'resuming',
  'github',
  'combine',
  'official',
  'upload',
] as const;
export type CindyMakeSyncStep = (typeof CINDY_MAKE_SYNC_STEPS)[number];

export const CINDY_MAKE_SYNC_ERRORS = [
  'busy',
  'source',
  'github',
  'network',
  'diverged',
  'unavailable',
  'cancelled',
  'changed',
  'featurePending',
  'gitOutdated',
  'forkMissing',
  'forkArchived',
  'failed',
] as const;
export type CindyMakeSyncError = (typeof CINDY_MAKE_SYNC_ERRORS)[number];

export type CindyMakeSyncWaitReason =
  | 'working'
  | 'input'
  | 'interrupted'
  | 'missing'
  | 'stale'
  | 'paused'
  | 'otherAccount'
  | 'failed';

export interface CindyMakeSyncWaiting {
  kind: 'combine' | 'official';
  reason: CindyMakeSyncWaitReason;
  sessionId?: string;
  missing?: number;
  abandoning?: boolean;
}

export interface CindyMakeSyncDone {
  at: number;
  ref?: string;
  ahead?: boolean;
  held?: string;
  uploadAfterBuild?: boolean;
  buildFirst?: boolean;
  generateFirst?: string;
}

export interface CindyMakeSyncState {
  running?: boolean;
  step?: CindyMakeSyncStep;
  waiting?: CindyMakeSyncWaiting;
  error?: CindyMakeSyncError;
  abandoned?: 'combine' | 'official';
  done?: CindyMakeSyncDone;
}

export interface CindyMakeSyncRequest {
  action: 'sync' | 'status' | 'abandon' | 'accept' | 'keep';
  side?: 'github' | 'local';
  createOptions?: import('./cindyMakeDoctor').CindyMakeTaskOptions;
}
