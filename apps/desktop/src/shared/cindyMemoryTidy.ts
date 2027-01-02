import type { BotMemoryType } from './botMemory.js';

export const CINDY_MEMORY_CHANGE_KINDS = ['duplicate', 'conflict', 'misplaced', 'outdated'] as const;
export type CindyMemoryChangeKind = (typeof CINDY_MEMORY_CHANGE_KINDS)[number];

export type CindyMemoryChangeStatus = 'applying' | 'done' | 'undone';
export type CindyMemoryTidyFailure = 'no-model' | 'timeout' | 'failed';

export interface CindyMemoryChangeEntry {
  scopeName: string | null;
  type: BotMemoryType;
  title: string;
  body: string;
}

export interface CindyMemoryChange {
  id: string;
  kind: CindyMemoryChangeKind;
  status: CindyMemoryChangeStatus;
  reason: string;
  at: number;
  before: CindyMemoryChangeEntry[];
  after: CindyMemoryChangeEntry | null;
}

export interface CindyMemoryTidyStatus {
  enabled: boolean;
  running: boolean;
  lastRunAt: number | null;
  failure: CindyMemoryTidyFailure | null;
  changes: CindyMemoryChange[];
}

export type CindyMemoryTidyOutcome = 'updated' | 'none' | 'skipped' | 'failed';
export interface CindyMemoryTidyResult {
  outcome: CindyMemoryTidyOutcome;
  changed: number;
  status: CindyMemoryTidyStatus;
}

export type CindyMemoryUndoOutcome = 'done' | 'changed' | 'not-found';
export interface CindyMemoryUndoResult {
  outcome: CindyMemoryUndoOutcome;
  status: CindyMemoryTidyStatus;
}
