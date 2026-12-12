import { throwIpcError } from '../utils/ipcValidate.js';
import { assertCindyMakeSessionAvailable } from '../cindy-make/featureGate.js';
import {
  CINDY_MAKE_SESSION_SOURCE,
  CINDY_MAKE_VENDOR_OPTION_KEY,
} from '../../shared/cindyMakeSession.js';

export interface CindyMakeStartOptions {
  id?: string;
  remoteHostId?: string | null;
  vendorOptions?: Record<string, unknown>;
}

export async function applyPersistedCindyMakeMarker(
  o: CindyMakeStartOptions,
  readSource: (sessionId: string) => Promise<string | null>,
): Promise<boolean> {
  if (typeof o.id !== 'string' || !o.id) return false;
  const source = await readSource(o.id);
  assertCindyMakeSessionAvailable(source);
  if (source !== CINDY_MAKE_SESSION_SOURCE) return false;
  if (o.remoteHostId) {
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Cindy Make tasks are local-only');
  }
  o.vendorOptions = { ...(o.vendorOptions ?? {}), [CINDY_MAKE_VENDOR_OPTION_KEY]: true };
  return true;
}
