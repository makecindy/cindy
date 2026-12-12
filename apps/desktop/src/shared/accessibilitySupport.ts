export const ACCESSIBILITY_SUPPORT_GET = 'accessibility-support:get-sync';
export const ACCESSIBILITY_SUPPORT_CHANGED = 'accessibility-support:changed';

export interface AccessibilitySupportBridge {
  getSync(): boolean;
  onChanged(callback: (enabled: boolean) => void): () => void;
}
