import { sessionRecordFinalization } from '../session-record-finalization.js';
import { sessionRecordWrites } from '../session-record-writes.js';
import { sessionRecordsMount } from '../session-records-mount.js';

export const families = [
  sessionRecordFinalization,
  sessionRecordWrites,
  sessionRecordsMount,
] as const;
