import { sessionRecordsBindings } from '../session-records-mount.js';
import type { SharedWiringServices } from './services.js';

export type SessionRecordsServices = Pick<SharedWiringServices,
  'admission' | 'sessionControlAdmission' | 'taskWriteAdmission' | 'profileDir' | 'inputQueue'>;

export function wireSessionRecords(ports: SessionRecordsServices) {
  return { sessionRecordOperations: sessionRecordsBindings(ports) };
}
