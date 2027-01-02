export interface CheckoutSession {
  id: string;
  name: string;
  running: boolean;
}
export type CheckoutBlock =
  | 'busy'
  | 'operation'
  | 'occupied'
  | 'changed'
  | 'conflict'
  | 'dirty'
  | 'dirtySubmodule'
  | 'diverged'
  | 'missing'
  | 'git';
export interface LinkedWorktreeInfo {
  path: string;
  branch: string;
  managed: boolean;
  dirtyFiles?: number;
  sessions: CheckoutSession[];
}
export interface CheckoutStatus {
  current: string;
  head: string;
  files: string[];
  fileDetails?: Record<string, { kind?: 'new' | 'deleted'; added?: number; removed?: number }>;
  fingerprint: string;
  sessions: CheckoutSession[];
  occupied: string[];
  linkedWorktrees?: LinkedWorktreeInfo[];
  blocked?: CheckoutBlock;
  carryAllowed: boolean;
  ignoredCollision?: { branch: string; paths: string[] };
  stashes: Array<{ id: string; branch: string }>;
}
export interface CheckoutReceipt {
  id: string;
  from: string;
  to: string;
  strategy: 'carry' | 'stash';
  hadChanges: boolean;
  fetchedCommits?: number;
  sessions: CheckoutSession[];
}
export type CheckoutRequest =
  | { baseRepo: string; action: 'status'; branch?: string }
  | {
      baseRepo: string;
      action: 'switch';
      branch: string;
      expected: string;
      fingerprint: string;
      strategy: 'carry' | 'stash';
      operationId: string;
    }
  | { baseRepo: string; action: 'undo'; receiptId: string; operationId: string }
  | { baseRepo: string; action: 'restore'; stashId: string; expected: string; operationId: string }
  | { baseRepo: string; action: 'result'; operationId: string };
export type CheckoutResult = {
  status: CheckoutStatus;
  receipt?: CheckoutReceipt;
  undoApplied?: boolean;
  blocked?: CheckoutBlock;
};
export type CheckoutReply = CheckoutResult | { pending: true; operationId: string };
