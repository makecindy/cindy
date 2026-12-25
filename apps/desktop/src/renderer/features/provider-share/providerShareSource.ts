import { createContext, useContext } from 'react';

import type { ReceivedSnapshot } from './providerShareStore';

export interface ProviderShareSource {
  received: ReceivedSnapshot;
  command: Window['electronAPI']['providerShare']['command'];
  readOnly?: boolean;
  allows?: (action: 'leave' | 'set-credential-consent') => boolean;
}

export const ProviderShareSourceContext = createContext<ProviderShareSource | null>(null);

export function useProviderShareSource(): ProviderShareSource | null {
  return useContext(ProviderShareSourceContext);
}
