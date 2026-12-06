import { requireOptionalNativeModule } from 'expo-modules-core';

export type LegacyHapticKind = 'selection' | 'commit';
export type HapticKind = LegacyHapticKind | 'read' | 'archive' | 'success';

interface CindyHapticsNativeModule {
  readonly supportedKinds?: readonly string[];
  play(kind: HapticKind): Promise<boolean>;
}

const LEGACY_FALLBACK: Record<HapticKind, LegacyHapticKind> = {
  selection: 'selection',
  commit: 'commit',
  read: 'commit',
  archive: 'commit',
  success: 'commit',
};

function resolveNativeKind(native: CindyHapticsNativeModule, kind: HapticKind): HapticKind {
  if (kind === 'selection' || kind === 'commit') return kind;
  if (Array.isArray(native.supportedKinds) && native.supportedKinds.includes(kind)) {
    return kind;
  }
  return LEGACY_FALLBACK[kind];
}

/** Optional enhancement: native hardware/policy gates run on every interaction.
 * Older builds fall back to their supported legacy kinds; builds without the
 * module and web stay silent. Haptic failures must never interrupt an action.
 */
export function playHaptic(kind: HapticKind): void {
  try {
    const native = requireOptionalNativeModule<CindyHapticsNativeModule>('CindyHaptics');
    if (!native) return;
    void native.play(resolveNativeKind(native, kind)).catch(() => {});
  } catch {
    // An unavailable native bridge is equivalent to unsupported hardware.
  }
}
