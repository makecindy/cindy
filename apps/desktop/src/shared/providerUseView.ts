import type {
  ProviderDeviceStatusCode,
  ProviderEntryKind,
  ProviderUseIssue,
  ProviderUseMode,
  ProviderUseSource,
} from '@cindy/model-providers/provider-use';

import type { ProviderKeySyncView } from './providerKeySyncView';

export const PROVIDER_USE_VIEW_CHANNEL = 'maker:provider-use:view';
export const PROVIDER_USE_SET_CELL_CHANNEL = 'maker:provider-use:set-cell';
export const PROVIDER_USE_SET_ENABLED_CHANNEL = 'maker:provider-use:set-enabled';
export const PROVIDER_USE_CHANGED_CHANNEL = 'maker:provider-use:changed';

export interface ProviderUseViewDevice {
  deviceId: string;
  name: string;
  platform: string;
  self: boolean;
  addedAt: number;
  appVersion?: string;
  statusAt?: number;
}

export interface ProviderUseViewCell {
  mode: ProviderUseMode;
  via: string[];
  source: ProviderUseSource;
  issue?: ProviderUseIssue;
  status?: ProviderDeviceStatusCode;
  canDirect: boolean;
}

export interface ProviderUseViewEntry {
  key: string;
  kind: ProviderEntryKind;
  name: string;
  family?: string;
  homeDeviceId?: string;
  localProviderId?: string;
  autoOpened?: true;
  cells: Record<string, ProviderUseViewCell>;
}

export interface ProviderUseView {
  enabled: boolean;
  known: boolean;
  signedIn: boolean;
  forced: 'on' | 'off' | null;
  ready: boolean;
  selfDeviceId: string | null;
  devices: ProviderUseViewDevice[];
  entries: ProviderUseViewEntry[];
  keys?: ProviderKeySyncView;
}

export type ProviderUseChoiceInput =
  | { mode: 'direct' }
  | { mode: 'off' }
  | { mode: 'via'; via: string };

export interface ProviderUseSetCellInput {
  entryKey: string;
  deviceId: string;
  choice: ProviderUseChoiceInput;
  alsoOff?: string[];
}

export type ProviderUseSetCellResult =
  | { status: 'saved' }
  | { status: 'confirm'; dependents: string[] }
  | { status: 'refused'; reason: 'unavailable' | 'removed' | 'not-direct' | 'cannot-direct' | 'self' | 'rejected' };

export function isProviderUseSetCellInput(value: unknown): value is ProviderUseSetCellInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const input = value as Record<string, unknown>;
  if (typeof input.entryKey !== 'string' || !input.entryKey || input.entryKey.length > 200) return false;
  if (typeof input.deviceId !== 'string' || !input.deviceId || input.deviceId.length > 200) return false;
  if (input.alsoOff !== undefined) {
    if (!Array.isArray(input.alsoOff) || input.alsoOff.length > 64) return false;
    if (!input.alsoOff.every((item) => typeof item === 'string' && item.length > 0 && item.length <= 200)) return false;
  }
  const choice = input.choice as Record<string, unknown> | null;
  if (!choice || typeof choice !== 'object' || Array.isArray(choice)) return false;
  if (choice.mode === 'direct' || choice.mode === 'off') return true;
  return choice.mode === 'via' && typeof choice.via === 'string' && choice.via.length > 0 && choice.via.length <= 200;
}
