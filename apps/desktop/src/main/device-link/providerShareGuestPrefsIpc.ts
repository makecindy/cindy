import { isIpcError } from '../../shared/ipc-errors.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { setProviderShareCredentialConsent } from './providerShareGuestPrefs.js';

export async function setProviderShareCredentialConsentFromIpc(
  ...args: Parameters<typeof setProviderShareCredentialConsent>
): Promise<void> {
  try {
    await setProviderShareCredentialConsent(...args);
  } catch (error) {
    if (isIpcError(error)) throw error;
    throwIpcError('INTERNAL', 'Failed to save provider share credential consent');
  }
}
