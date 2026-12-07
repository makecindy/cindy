import { createContext, useContext } from 'react';

import type { ReceivedSnapshot } from './providerShareStore';

/**
 * Shares as seen by another device (the cloud instance settings page): its received list and
 * the guest actions it runs itself. Absent locally, where this device's store and IPC apply.
 */
export interface ProviderShareSource {
  received: ReceivedSnapshot;
  command: Window['electronAPI']['providerShare']['command'];
  /** Shows the shares only: no guest changes, nor this computer's note on them. */
  readOnly?: boolean;
  /** Whether the device runs leaving or trust changes; absent runs both. */
  allows?: (action: 'leave' | 'set-credential-consent') => boolean;
}

export const ProviderShareSourceContext = createContext<ProviderShareSource | null>(null);

export function useProviderShareSource(): ProviderShareSource | null {
  return useContext(ProviderShareSourceContext);
}
