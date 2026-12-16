import { createSessionRecordWriteExecutor, type SessionRecordWriteServices } from '../../agent/wave4/sessionRecordWriteCore.js';
import { sessionRecordsBindings } from '../session-records-mount.js';

export type SessionRecordsServices = SessionRecordWriteServices;

export function wireSessionRecords(ports: SessionRecordsServices) {
  return {
    sessionRecordOperations: sessionRecordsBindings(ports),
    sessionRecordWrites: createSessionRecordWriteExecutor(ports),
  };
}
