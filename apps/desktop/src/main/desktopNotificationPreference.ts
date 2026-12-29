let desktopNotificationsEnabled = true;

export function getDesktopNotificationsEnabled(): boolean {
  return desktopNotificationsEnabled;
}

export function setDesktopNotificationsEnabled(enabled: boolean): void {
  desktopNotificationsEnabled = enabled;
}
