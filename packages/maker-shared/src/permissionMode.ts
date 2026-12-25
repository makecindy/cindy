export type SharedPermissionMode =
  | 'ask'
  | 'default'
  | 'acceptEdits'
  | 'plan'
  | 'auto'
  | 'bypassPermissions';

const PERMISSION_MODES = new Set<SharedPermissionMode>([
  'ask',
  'default',
  'acceptEdits',
  'plan',
  'auto',
  'bypassPermissions',
]);

export function isSharedPermissionMode(value: unknown): value is SharedPermissionMode {
  return typeof value === 'string' && PERMISSION_MODES.has(value as SharedPermissionMode);
}

export function equivalentPermissionModes(mode: SharedPermissionMode): readonly SharedPermissionMode[] {
  if (mode === 'ask') return ['ask', 'default'];
  if (mode === 'default') return ['default', 'ask'];
  return [mode];
}

export function matchSupportedPermissionMode<T extends string>(
  requested: unknown,
  supportedIds: readonly T[],
): T | null {
  if (!isSharedPermissionMode(requested)) return null;
  for (const candidate of equivalentPermissionModes(requested)) {
    const matched = supportedIds.find((id) => id === candidate);
    if (matched !== undefined) return matched;
  }
  return null;
}

export function resolvePermissionModeForOptions<T extends string>(
  requested: unknown,
  supportedIds: readonly T[],
  fallback?: string | null,
): T | SharedPermissionMode {
  const matched = matchSupportedPermissionMode(requested, supportedIds);
  if (matched !== null) return matched;
  const fallbackMatch =
    fallback === 'bypassPermissions'
      ? null
      : matchSupportedPermissionMode(fallback, supportedIds);
  if (fallbackMatch !== null && fallbackMatch !== 'bypassPermissions') return fallbackMatch;
  const safeDefault = matchSupportedPermissionMode('ask', supportedIds);
  if (safeDefault !== null) return safeDefault;
  const firstNonBypass = supportedIds.find((id) => id !== 'bypassPermissions');
  return firstNonBypass ?? 'ask';
}

export function permissionModeOrAsk(value: unknown): SharedPermissionMode {
  return isSharedPermissionMode(value) ? value : 'ask';
}

export function requiresFullAccessConfirmation(
  currentMode: unknown,
  nextMode: unknown,
): boolean {
  return permissionModeOrAsk(nextMode) === 'bypassPermissions'
    && permissionModeOrAsk(currentMode) !== 'bypassPermissions';
}
