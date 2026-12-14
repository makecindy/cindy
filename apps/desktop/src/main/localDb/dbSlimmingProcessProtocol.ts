import type { DbSlimmingMaintenanceProgress } from '../../shared/localDbMaintenance';
import type { RunDbSlimmingMaintenanceOutcome } from './dbSlimmingMaintenance';
import type { DbSlimmingRequestRecord } from './maintenanceStore';
import type { DbSlimmingScanCounts, DbSlimmingScanRequest } from './dbSlimmingScan';

export interface DbSlimmingProcessInput {
  userDataDir: string;
  dbFilePath: string;
  request: DbSlimmingRequestRecord;
  sqliteVecExtensionPath?: string;
}

export type DbSlimmingProcessCommand =
  | { type: 'scan'; input: DbSlimmingScanRequest }
  | { type: 'start'; input: DbSlimmingProcessInput }
  | { type: 'commit' };

export type DbSlimmingProcessMessage =
  | { type: 'scan-result'; counts: DbSlimmingScanCounts }
  | { type: 'scan-error'; code: string }
  | { type: 'ready' }
  | { type: 'progress'; progress: DbSlimmingMaintenanceProgress }
  | { type: 'commit-ready' }
  | {
      type: 'log';
      level: 'info' | 'warn' | 'error';
      message: string;
      meta?: unknown;
    }
  | { type: 'result'; outcome: RunDbSlimmingMaintenanceOutcome }
  | { type: 'error'; error: { message: string; stack?: string } };
