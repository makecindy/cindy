import type { SharedWiringServices } from './services.js';

export type SessionRecordsServices = Pick<SharedWiringServices, never>;

export function wireSessionRecords(_ports: SessionRecordsServices) {
  return {};
}
