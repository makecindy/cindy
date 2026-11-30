/** OS-owned login startup setting; only the local desktop may change it. */
export interface LoginItemState {
  available: boolean;
  /** installation: Linux build without a stable package launcher (AppImage, moved binary). */
  unavailableReason?: 'development' | 'platform' | 'installation';
  enabled: boolean;
  requiresApproval: boolean;
}

export const LOGIN_ITEM_GET_CHANNEL = 'login-item:get';
export const LOGIN_ITEM_SET_CHANNEL = 'login-item:set';
