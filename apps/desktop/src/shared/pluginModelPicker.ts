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

export interface PluginModelPickerPresentation extends PluginModelPickerRequest {
  deviceId?: string;
  remoteViewId?: string;
  pageAnchor?: { guestId: number; rect: PluginModelPickerRect; zoomFactor?: number };
  clearOption?: { label: string; selected: boolean };
}

export interface PluginModelPickerRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PluginPageModelPickerOptions {
  anchor: PluginModelPickerRect;
  initial?: PluginModelPickerRoute;
  allowRemote?: boolean;
  clearOption?: PluginModelPickerClearOption;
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
