const SESSION_PERMISSION_MODES = new Set([
  'ask',
  'default',
  'acceptEdits',
  'plan',
  'auto',
  'bypassPermissions',
]);

export function isSessionPermissionMode(mode: string): boolean {
  return SESSION_PERMISSION_MODES.has(mode);
}

export function profilePermissionForSessionMode(mode: string): 'ask' | 'auto' | 'trusted' | null {
  if (mode === 'bypassPermissions') return 'trusted';
  if (mode === 'auto') return 'auto';
  if (mode === 'ask') return 'ask';
  return null;
}
