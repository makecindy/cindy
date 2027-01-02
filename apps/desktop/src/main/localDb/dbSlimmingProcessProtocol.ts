import type { DbSlimmingMaintenanceProgress } from '../../shared/localDbMaintenance';
import type { RunDbSlimmingMaintenanceOutcome } from './dbSlimmingMaintenance';
import type { DbSlimmingRequestRecord } from './maintenanceStore';

export interface DbSlimmingProcessInput {
  userDataDir: string;
  dbFilePath: string;
  request: DbSlimmingRequestRecord;
  sqliteVecExtensionPath?: string;
}

export interface DbSlimmingScanRequest {
  dbFilePath: string;
  archivedBeforeMs: number;
  includeActiveTasks: boolean;
}

export interface ScanAggregateRow {
  activeTaskCount: number;
  deletedTaskCount: number;
  archivedTaskCount: number;
  messageCount: number;
  estimatedMessageBytes: number;
  auxReclaimableCount?: number;
  auxReclaimableBytes?: number;
}

export type DbSlimmingProcessCommand =
  | { type: 'scan'; input: DbSlimmingScanRequest }
  | { type: 'start'; input: DbSlimmingProcessInput }
  | { type: 'commit' };

export type DbSlimmingProcessMessage =
  | { type: 'ready' }
  | { type: 'scan-result'; row: ScanAggregateRow }
  | { type: 'progress'; progress: DbSlimmingMaintenanceProgress }
  | { type: 'commit-ready' }
  | {
      type: 'log';
      level: 'info' | 'warn' | 'error';
      message: string;
      meta?: unknown;
    }
  | { type: 'result'; outcome: RunDbSlimmingMaintenanceOutcome }
  | { type: 'error'; error: { message: string; stack?: string; code?: string } };
