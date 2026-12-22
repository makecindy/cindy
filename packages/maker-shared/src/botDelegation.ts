export type BotDelegationStatus =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'timed-out';

export interface BotDelegationPendingInteraction {
  requestId: string;
  kind: 'permission' | 'ask_user_question' | 'plan_review';
  summary: string;
  raisedAt: number;
}

export interface BotDelegationArtifact {
  path: string;
  absolutePath: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
}

export interface BotDelegationView {
  id: string;
  requestingBotId: string;
  targetBotId: string | null;
  targetBotName: string;
  parentSessionId: string | null;
  childSessionId: string | null;
  title: string;
  objective: string;
  contextRefs: string[];
  permissionSnapshot: Record<string, unknown>;
  lineage: string[];
  targetProfileVersion: number | null;
  depth: number;
  status: BotDelegationStatus;
  pendingInteraction: BotDelegationPendingInteraction | null;
  resultSummary: string | null;
  artifacts: Array<Omit<BotDelegationArtifact, 'absolutePath'> & { absolutePath?: string }>;
  lastError: string | null;
  createdAt: number;
  acceptedAt: number | null;
  completedAt: number | null;
  updatedAt: number;
}

export type BotDelegationListResult =
  | { ok: true; delegations: BotDelegationView[] }
  | { ok: false; errorCode: string; message: string };
