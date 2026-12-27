import type { NativeSurfaceRect } from './nativeSurfaceGeometry.js';

export const RSB_NOOPENER_HINT_CHANNEL = 'rsb-native-popup:noopener-hint';
export const RSB_NATIVE_POPUP_CLAIM_CHANNEL = 'rsb-native-popup:claim';
export const RSB_NATIVE_POPUP_SET_BOUNDS_CHANNEL = 'rsb-native-popup:set-bounds';
export const RSB_NATIVE_POPUP_COMMAND_CHANNEL = 'rsb-native-popup:command';
export const RSB_NATIVE_POPUP_CLOSE_CHANNEL = 'rsb-native-popup:close';
export const RSB_NATIVE_POPUP_EVENT_CHANNEL = 'rsb-native-popup:event';

export type RsbNativePopupBounds = NativeSurfaceRect;

export interface RsbNativePopupBoundsUpdate {
  surfaceId: string;
  bounds: RsbNativePopupBounds;
  visible: boolean;
  focus?: boolean;
  revision?: number;
}

export interface RsbNativePopupSnapshot {
  url: string;
  title: string;
  favicon: string | null;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  isAudible: boolean;
  crash: { reason: string } | null;
}

export type RsbNativePopupEvent =
  | { surfaceId: string; type: 'state'; snapshot: RsbNativePopupSnapshot }
  | { surfaceId: string; type: 'closed' };

export type RsbNativePopupCommand =
  { command: 'navigate'; url: string } | { command: 'reload' | 'go-back' | 'go-forward' | 'stop' };

export interface RsbNativePopupClaimInput {
  surfaceId: string;
  sessionId: string;
  tabId: string;
}

export type RsbNativePopupClaimResult =
  { alive: true; snapshot: RsbNativePopupSnapshot; popupGeometry?: boolean; popupOverlay?: boolean } | { alive: false };
