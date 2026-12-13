export type InputMonitoringBadgeVisibilityInput = {
  supportsGlobalShortcut: boolean;
  shortcutNeedsPermission: boolean;
  fnRecordingBlocked: boolean;
  permissionStatus: string;
};

export function shouldShowInputMonitoringBadge(
  input: InputMonitoringBadgeVisibilityInput,
): boolean {
  if (!input.supportsGlobalShortcut) return false;
  if (input.permissionStatus === 'not-required') return false;
  return input.shortcutNeedsPermission || input.fnRecordingBlocked;
}
