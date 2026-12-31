import { PickerBrand } from './modelBrand';
import { PreferenceOption } from './workspace';

export interface UnifiedFilterQuery {
  filter?: string;
  subTab?: string;
  query?: string;
  locale?: string;
}

export interface PickerFilterTile {
  id: string;
  label: string;
  kind: string;
  brand?: PickerBrand;
  remoteDeviceId?: string;
  remoteDeviceName?: string;
  quotaRemaining?: number;
  quotaLevel?: string;
  quotaLabel?: string;
  disabledReason?: string;
}

export interface PickerSubTab {
  key: string;
  label: string;
}

export function formatContextWindow(tokens?: number): string;
export function agentDisplayLabel(agent: string): string;
export function agentShortBadge(agent: string): string;
export function effortDisplayLabel(effort: string, locale: string, customNames?: Record<string, string>): string;
export function codexEffortDescription(agent: string | undefined, efforts: string[] | undefined, effort: string | undefined, locale: string): string;
export function speedDisplayLabel(fast: boolean | 'ultrafast', locale: string): string;
export function filterUnifiedOptions(options: PreferenceOption[], query: UnifiedFilterQuery): PreferenceOption[];
