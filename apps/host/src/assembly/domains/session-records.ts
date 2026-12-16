import { sessionRecordWrites } from '../session-record-writes.js';
import { sessionRecordsMount } from '../session-records-mount.js';

export const families = [
  sessionRecordWrites,
  sessionRecordsMount,
] as const;
