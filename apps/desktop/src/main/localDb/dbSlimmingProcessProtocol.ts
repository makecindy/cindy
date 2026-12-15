import type {
  DbSlimmingMaintenanceProgress,
  DbSlimmingProjectSummary,
} from '../../shared/localDbMaintenance';
import type { RunDbSlimmingMaintenanceOutcome } from './dbSlimmingMaintenance';
import type { DbSlimmingTargetCriteria } from './dbSlimmingTargets';
import type { DbSlimmingRequestRecord } from './maintenanceStore';

export interface DbSlimmingProcessInput {
  userDataDir: string;
  dbFilePath: string;
  request: DbSlimmingRequestRecord;
  sqliteVecExtensionPath?: string;
}

export interface DbSlimmingScanRequest extends DbSlimmingTargetCriteria {
  dbFilePath: string;
}

export interface ScanAggregateRow {
  activeTaskCount: number;
  deletedTaskCount: number;
  archivedTaskCount: number;
  automationTaskCount: number;
  protectedCompanionTaskCount: number;
  messageCount: number;
  estimatedMessageBytes: number;
  projects: DbSlimmingProjectSummary[];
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
