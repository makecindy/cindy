import type { CindyMakeTaskOptions } from './cindyMakeDoctor';
import type { MakeFeatureAction } from './cindyMakeHistory';

export interface MakeFeatureMergePlan {
  runId: string;
  taskSessionId: string;
  action: MakeFeatureAction;
  taskTree: string;
  completionId?: string;
  mergeCommit?: string;
  steps: Array<{ before: string; after: string }>;
  nextStep: number;
  awaitingResolution?: boolean;
}

export const CINDY_MAKE_MERGE_SESSION_SOURCE = 'cindy-make-merge' as const;
export function isCindyMakeFamilySource(source: unknown): boolean {
  return source === 'cindy-make' || source === CINDY_MAKE_MERGE_SESSION_SOURCE;
}
export type CindyMakeMergeError =
  | 'busy'
  | 'dirty'
  | 'localMain'
  | 'localMainAhead'
  | 'unavailable'
  | 'gitFailed'
  | 'baselineChanged'
  | 'checksFailed'
  | 'interrupted'
  | 'startFailed'
  | 'cancelFailed';
export interface CindyMakeMergeState {
  id: string;
  status:
    | 'fetching'
    | 'merging'
    | 'conflict'
    | 'resolving'
    | 'checking'
    | 'merged'
    | 'failed'
    | 'cancelled';
  ref: string;
  upstreamCommit: string;
  baselineCommit?: string;
  baselineTree?: string;
  strategy?: 'rebase' | 'combine';
  rebaseBase?: string;
  rebaseReview?: boolean;
  feature?: MakeFeatureMergePlan;
  remote?: { base: string; commit?: string };
  taskOwned?: boolean;
  needsInput?: boolean;
  missing?: { count: number; commits: string[]; result?: string };
  reminded?: boolean;
  tree?: string;
  commit?: string;
  sessionId?: string;
  hasWorkspace?: boolean;
  cleanupPending?: boolean;
  cancellationRequested?: boolean;
  ownedByAnotherAccount?: boolean;
  error?: CindyMakeMergeError;
}
export type CindyMakeMergeAction = 'update' | 'resolve' | 'cancel' | 'status';
export interface CindyMakeMergeRequest {
  action: CindyMakeMergeAction;
  operationId?: string;
  createOptions?: CindyMakeTaskOptions;
}
