import { MAKER_PUSH } from '../maker-ipc/channels.js';
import { describeErrorChain } from '../utils/errorChain.js';

export interface SelectableModelsBroadcastPorts {
  refreshCapabilities(): void;
  refreshModelGroups(): void;
  refreshProviderAccess(): void;
  windows(): readonly {
    isDestroyed(): boolean;
    webContents: { send(channel: string, payload: unknown): void };
  }[];
  notifyRemote(channel: string, payload: unknown): void;
  notifyLocalProviders(): void;
  refreshReferencePricing(): void;
  warn(message: string, details: { error: string }): void;
}

export function createSelectableModelsBroadcast(ports: SelectableModelsBroadcastPorts) {
  const attempt = (run: () => void, failure: string) => {
    try {
      run();
    } catch (error) {
      ports.warn(failure, { error: describeErrorChain(error) });
    }
  };
  return (payload: Record<string, unknown>, remoteVisible = true): void => {
    attempt(ports.refreshCapabilities, 'active catalog capabilities refresh failed');
    attempt(ports.refreshModelGroups, 'model group runtime refresh listener failed');
    attempt(ports.refreshProviderAccess, 'provider access runtime refresh listener failed');
    for (const win of ports.windows()) {
      if (win.isDestroyed()) continue;
      try {
        win.webContents.send(MAKER_PUSH.PROVIDER_CHANGED, payload);
      } catch {
      }
    }
    if (remoteVisible) ports.notifyRemote(MAKER_PUSH.PROVIDER_CHANGED, payload);
    ports.notifyLocalProviders();
    ports.refreshReferencePricing();
  };
}
