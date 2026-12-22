import type { PluginModelPickerRequest, PluginModelSelection } from '@cindy/device-link';
export type PluginModelPickerRoute = PluginModelSelection;
export {
  isPluginModelSelection as isPluginModelPickerRoute,
  type PluginModelPickerRequest,
} from '@cindy/device-link';

export interface PluginModelPickerOptions {
  allowRemote?: boolean;
  initial?: PluginModelPickerRoute;
  mobilePageId?: string;
}

export interface PluginModelPickerClearOption {
  label: string;
  selected?: boolean;
}

export interface PluginAgentModelPickerPresentation extends PluginModelPickerRequest {
  kind?: 'agent';
  deviceId?: string;
  remoteViewId?: string;
  pageAnchor?: PluginModelPickerPageAnchor;
  clearOption?: { label: string; selected: boolean };
}

export interface PluginDecisionModelSelection {
  model: string;
  providerId: string;
  name: string;
  source: 'cindy' | 'own' | 'remote';
  subscription?: boolean;
  agentDeviceId?: string;
  deviceName?: string;
  shared?: boolean;
}

export interface PluginDecisionModelPickerInitial {
  model: string;
  providerId?: string;
  agentDeviceId?: string;
}

export interface PluginDecisionModelPickerExtraOption {
  id: string;
  label: string;
  description?: string;
  selected?: boolean;
}

export interface PluginDecisionModelPickerItem {
  model: string;
  providerId: string;
  name: string;
  modelName: string;
  groupName: string;
  source: 'cindy' | 'own' | 'remote';
  subscription: boolean;
  agentKind?: 'claude-code' | 'codex' | 'pi';
  icon?: string;
  agentDeviceId?: string;
  deviceName?: string;
  shared?: boolean;
}

export type PluginDecisionModelPickerChoice =
  | { kind: 'model'; model: string; providerId: string; agentDeviceId?: string }
  | { kind: 'extra'; id: string };

export interface PluginDecisionModelPickerPresentation {
  kind: 'decisions';
  requestId: string;
  ghostId: string;
  ghostName: string;
  allowRemote?: boolean;
  initial?: PluginDecisionModelPickerInitial;
  expiresAt: number;
  deviceId?: string;
  remoteViewId?: string;
  pageAnchor?: PluginModelPickerPageAnchor;
  clearOption?: { label: string; selected: boolean };
  extraOptions?: Array<{ id: string; label: string; description?: string; selected: boolean }>;
  models: PluginDecisionModelPickerItem[];
  remoteLoading?: boolean;
}

export type PluginModelPickerPresentation =
  | PluginAgentModelPickerPresentation
  | PluginDecisionModelPickerPresentation;

export function isDecisionModelPickerPresentation(
  value: PluginModelPickerPresentation,
): value is PluginDecisionModelPickerPresentation {
  return value.kind === 'decisions';
}

export interface PluginModelPickerRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PluginModelPickerPageAnchor {
  guestId: number;
  rect: PluginModelPickerRect;
  zoomFactor?: number;
  nativeSlot?: { bounds: PluginModelPickerRect; generation: number };
}

export const NATIVE_PLUGIN_MODEL_PICKER_ARG = '--cindy-native-plugin-model-picker';
export const NATIVE_PLUGIN_MODEL_PICKER_AVOIDANCE = 'ghost-page:model-picker-avoidance';
export const NATIVE_PLUGIN_MODEL_PICKER_CONTROL = 'ghost-page:model-picker-control';

export interface PluginModelPickerAvoidance {
  callId: string;
  requestId: string;
  generation: number;
  reason: 'picker-avoidance';
}

export interface PluginPageModelPickerOptions {
  anchor: PluginModelPickerRect;
  initial?: PluginModelPickerRoute;
  allowRemote?: boolean;
  clearOption?: PluginModelPickerClearOption;
}

export interface PluginPageDecisionModelPickerOptions {
  anchor: PluginModelPickerRect;
  initial?: PluginDecisionModelPickerInitial;
  allowRemote?: boolean;
  clearOption?: PluginModelPickerClearOption;
  extraOptions?: PluginDecisionModelPickerExtraOption[];
}

const DECISION_AGENT_DEVICE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export function isPluginDecisionModelPickerInitial(
  value: unknown,
): value is PluginDecisionModelPickerInitial {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const initial = value as Record<string, unknown>;
  if (Object.keys(initial).some((key) => !['model', 'providerId', 'agentDeviceId'].includes(key))) {
    return false;
  }
  if (typeof initial.model !== 'string' || !initial.model.trim() || initial.model.length > 256) {
    return false;
  }
  if (
    initial.providerId !== undefined &&
    (typeof initial.providerId !== 'string' ||
      !initial.providerId.trim() ||
      initial.providerId.length > 128)
  ) {
    return false;
  }
  if (
    initial.agentDeviceId !== undefined &&
    (typeof initial.agentDeviceId !== 'string' ||
      !DECISION_AGENT_DEVICE_ID_RE.test(initial.agentDeviceId) ||
      initial.agentDeviceId === 'local')
  ) {
    return false;
  }
  return true;
}

export function isPluginDecisionModelPickerExtraOptions(
  value: unknown,
): value is PluginDecisionModelPickerExtraOption[] {
  if (!Array.isArray(value) || value.length > 8) return false;
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const option = item as Record<string, unknown>;
    if (
      Object.keys(option).some(
        (key) => !['id', 'label', 'description', 'selected'].includes(key),
      )
    ) {
      return false;
    }
    if (typeof option.id !== 'string') return false;
    const id = option.id.trim();
    if (!id || id.length > 64 || seen.has(id)) return false;
    seen.add(id);
    if (typeof option.label !== 'string') return false;
    const label = option.label.trim();
    if (!label || label.length > 80) return false;
    if (option.description !== undefined) {
      if (typeof option.description !== 'string' || option.description.trim().length > 160) {
        return false;
      }
    }
    if (option.selected !== undefined && typeof option.selected !== 'boolean') return false;
  }
  return true;
}

export function isPluginDecisionModelPickerChoice(
  value: unknown,
): value is PluginDecisionModelPickerChoice {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const choice = value as Record<string, unknown>;
  if (choice.kind === 'extra') {
    return (
      Object.keys(choice).every((key) => key === 'kind' || key === 'id') &&
      typeof choice.id === 'string' &&
      choice.id.trim().length > 0 &&
      choice.id.length <= 64
    );
  }
  if (choice.kind === 'model') {
    return (
      Object.keys(choice).every((key) =>
        ['kind', 'model', 'providerId', 'agentDeviceId'].includes(key),
      ) &&
      typeof choice.model === 'string' &&
      choice.model.trim().length > 0 &&
      choice.model.length <= 256 &&
      typeof choice.providerId === 'string' &&
      choice.providerId.trim().length > 0 &&
      choice.providerId.length <= 128 &&
      (choice.agentDeviceId === undefined ||
        (typeof choice.agentDeviceId === 'string' &&
          DECISION_AGENT_DEVICE_ID_RE.test(choice.agentDeviceId) &&
          choice.agentDeviceId !== 'local'))
    );
  }
  return false;
}

export function isPluginModelPickerClearOption(value: unknown): value is PluginModelPickerClearOption {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const option = value as Record<string, unknown>;
  if (Object.keys(option).some((key) => key !== 'label' && key !== 'selected')) return false;
  if (typeof option.label !== 'string') return false;
  const label = option.label.trim();
  if (!label || label.length > 80) return false;
  if (option.selected !== undefined && typeof option.selected !== 'boolean') return false;
  return true;
}

export function isPluginModelPickerRect(value: unknown): value is PluginModelPickerRect {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rect = value as Record<string, unknown>;
  return (
    Object.keys(rect).length === 4 &&
    ['x', 'y', 'width', 'height'].every(
      (key) =>
        typeof rect[key] === 'number' &&
        Number.isFinite(rect[key]) &&
        Math.abs(rect[key] as number) <= 100_000,
    ) &&
    (rect.width as number) > 0 &&
    (rect.height as number) > 0
  );
}

export type PluginModelPickerResult =
  | { ok: true; route: PluginModelPickerRoute; cleared?: false }
  | { ok: true; route: null; cleared: true }
  | {
      ok: false;
      errorCode:
        | 'INVALID_REQUEST'
        | 'PERMISSION_DENIED'
        | 'BUSY'
        | 'RATE_LIMITED'
        | 'CANCELLED'
        | 'UNAVAILABLE';
      message: string;
    };

export function toDecisionModelSelection(
  item: PluginDecisionModelPickerItem,
): PluginDecisionModelSelection {
  return {
    model: item.model,
    providerId: item.providerId,
    name: item.name,
    source: item.source,
    ...(item.source !== 'cindy' ? { subscription: item.subscription } : {}),
    ...(item.agentDeviceId
      ? {
          agentDeviceId: item.agentDeviceId,
          ...(item.deviceName ? { deviceName: item.deviceName } : {}),
          ...(item.shared ? { shared: true } : {}),
        }
      : {}),
  };
}

export function findMatchingDecisionPickerItem(
  items: readonly PluginDecisionModelPickerItem[],
  choice: Extract<PluginDecisionModelPickerChoice, { kind: 'model' }>,
): PluginDecisionModelPickerItem | undefined {
  return items.find(
    (item) =>
      item.model === choice.model &&
      item.providerId === choice.providerId &&
      (item.agentDeviceId ?? '') === (choice.agentDeviceId ?? ''),
  );
}

export type PluginDecisionModelPickerResult =
  | { ok: true; selection: PluginDecisionModelSelection; extraOptionId?: undefined; cleared?: false }
  | { ok: true; selection: null; extraOptionId: string; cleared?: false }
  | { ok: true; selection: null; cleared: true; extraOptionId?: undefined }
  | {
      ok: false;
      errorCode:
        | 'INVALID_REQUEST'
        | 'PERMISSION_DENIED'
        | 'BUSY'
        | 'RATE_LIMITED'
        | 'CANCELLED'
        | 'UNAVAILABLE';
      message: string;
    };
