export function isSessionSettingsOnlyPatch(p: Record<string, unknown>): boolean {
  const SETTINGS_ONLY_FIELDS = new Set([
    'model',
    'effort',
    'permissionMode',
    'fastMode',
    'planModeEnabled',
    'providerId',
    'contextWindowBudget',
    'orcaRole',
    'extraDirs',
    'writableDirs',
    'pinnedAt',
    'notificationsMuted',
    'snoozedUntil',
    'inboxHandled',
    'projectDir',
    'workingDir',
    'workspaceKind',
    'title',
  ]);
  const isSettingsOnly = Object.keys(p).every((k) => SETTINGS_ONLY_FIELDS.has(k));
  return isSettingsOnly;
}
