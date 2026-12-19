import type { SharedWiringServices } from './services.js';
import { createSafeStorageOwner } from '../../agent/wave4/safeStorageOwnerCore.js';

export type SafeStorageServices = Pick<SharedWiringServices, 'profileDir' | 'taskWriteAdmission' | 'admission' | 'sessionControlAdmission'>;

export function wireSafeStorage(services: SafeStorageServices) {
  return { safeStorage: createSafeStorageOwner(services) };
}
