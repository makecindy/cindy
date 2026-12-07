export const LOCAL_NETWORK_LOCAL = {
  STATUS: 'local-network:status',
  REQUEST: 'local-network:request',
  CHANGED: 'local-network:changed',
} as const;

export type LocalNetworkAccess = 'granted' | 'denied' | 'unknown' | 'notRequired';

export type LocalNetworkSettingsStage = 'none' | 'standard' | 'separate';

export interface LocalNetworkRequestOptions {
  openSettings?: boolean;
  separateWindow?: boolean;
}

export type LocalNetworkReminder =
  | { reason: 'controlEnabled'; at: number; deviceIds: string[] }
  | { reason: 'relayOnly'; deviceIds: string[] };

export interface LocalNetworkState {
  access: LocalNetworkAccess;
  reminder: LocalNetworkReminder | null;
  appBundlePath?: string;
  settingsOpenStage?: LocalNetworkSettingsStage;
}

export interface LocalNetworkApi {
  status(options?: { probe?: boolean }): Promise<LocalNetworkState>;
  request(options?: LocalNetworkRequestOptions): Promise<LocalNetworkState>;
  onChanged(callback: (state: LocalNetworkState) => void): () => void;
}
