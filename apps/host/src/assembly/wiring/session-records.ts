import { createSessionRecordWriteExecutor, type SessionRecordWriteServices } from '../../agent/wave4/sessionRecordWriteCore.js';
import type { SessionRecordFinalizationServices } from '../../agent/wave4/sessionRecordFinalizationCore.js';
import { wireSessionRecordFinalization } from '../session-record-finalization.js';
import { sessionRecordsBindings } from '../session-records-mount.js';

export type SessionRecordsServices = SessionRecordWriteServices & SessionRecordFinalizationServices;

export function wireSessionRecords(ports: SessionRecordsServices) {
  return {
    sessionRecordOperations: sessionRecordsBindings(ports),
    sessionRecordWrites: createSessionRecordWriteExecutor(ports),
    ...wireSessionRecordFinalization(ports),
  };
}
