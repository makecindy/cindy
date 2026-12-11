import type { ToolLoopErrorDetails } from '@cindy/maker-shared/tool-loop-error';

export type LearnSourceKind = 'freetext' | 'hub' | 'session';

export type LearnRunStatus =
  | 'collecting'
  | 'distilling'
  | 'awaiting-review'
  | 'applied'
  | 'discarded'
  | 'failed'
  | 'cancelled'
  | 'expired';

export const LEARN_TERMINAL_STATUSES: readonly LearnRunStatus[] = [
  'applied',
  'discarded',
  'failed',
  'cancelled',
  'expired',
];

export interface LearnProvenance {
  method: 'learn';
  sourceKind: LearnSourceKind;
  sourceRef?: string;
  usedSessionEvidence: boolean;
  personal: boolean;
  learnedAt: number;
  runId: string;
}

export interface LearnRunPublic {
  runId: string;
  status: LearnRunStatus;
  sourceKind: LearnSourceKind;
  dataOwnerId?: string;
  ownerUserId?: string;
  input: string;
  hubSlug?: string;
  hubCatalogScope?: 'market' | 'team';
  sessionId?: string;
  originSessionId?: string;
  skillName?: string;
  proposalFiles?: string[];
  proposalFingerprint?: string;
  reviewedProposalFingerprint?: string;
  reviewTargetFingerprint?: string | null;
  usedSessionEvidence: boolean;
  error?: string;
  errorReason?: string;
  toolLoop?: ToolLoopErrorDetails;
  assistantText?: string;
  redactionWarnings?: string[];
  createdAt: number;
  updatedAt: number;
}

export interface LearnStartRequest {
  input: string;
  sourceKind: LearnSourceKind;
  hubSlug?: string;
  hubCatalogScope?: 'market' | 'team';
  originSessionId?: string;
}

export interface LearnEventPayload {
  type: 'state-changed';
  run: LearnRunPublic;
}

export interface LearnFileChange {
  path: string;
  kind: 'added' | 'removed' | 'modified';
  isBinary: boolean;
  oldContent: string;
  newContent: string;
  oldSize: number;
  newSize: number;
}

export interface LearnProposalDiff {
  targetExists: boolean;
  targetPath?: string;
  changes: LearnFileChange[];
}
