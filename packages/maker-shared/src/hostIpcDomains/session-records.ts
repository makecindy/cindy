import { SESSION_RECORD_FINALIZATION_IPC } from '../hostIpcEntries/sessionRecordFinalization.js';
import { SESSION_RECORD_WRITES_IPC } from '../hostIpcEntries/sessionRecordWrites.js';
import { SESSION_RECORDS_MOUNT_IPC } from '../hostIpcEntries/sessionRecordsMount.js';

export const families = {
  'session-record-finalization': SESSION_RECORD_FINALIZATION_IPC,
  'session-record-writes': SESSION_RECORD_WRITES_IPC,
  'session-records-mount': SESSION_RECORDS_MOUNT_IPC,
};
