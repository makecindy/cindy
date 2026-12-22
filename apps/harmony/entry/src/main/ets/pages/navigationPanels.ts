export function isAccountPanel(panel: string): boolean {
  return panel === 'shared-guest' || panel.startsWith('manage-');
}

export function isPagePanel(panel: string): boolean {
  return isAccountPanel(panel) || ['settings', 'device-name', 'task-files', 'task-desktop'].includes(panel);
}

export function panelAfterNotification(panel: string): string {
  return isPagePanel(panel) || panel === 'display' ? '' : panel;
}
