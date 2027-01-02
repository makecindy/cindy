export interface RemoteSystemShortcut {
  id: string;
  labelKey: string;
  keysLabel: string;
  codes: string[];
}

const WINDOWS_SHORTCUTS: readonly RemoteSystemShortcut[] = [
  {
    id: 'ctrlAltDel',
    labelKey: 'remoteDesktop.viewer.shortcutCtrlAltDel',
    keysLabel: 'Ctrl+Alt+Del',
    codes: ['ControlLeft', 'AltLeft', 'Delete'],
  },
  {
    id: 'lockScreen',
    labelKey: 'remoteDesktop.viewer.shortcutLockScreen',
    keysLabel: 'Win+L',
    codes: ['MetaLeft', 'KeyL'],
  },
  {
    id: 'taskManager',
    labelKey: 'remoteDesktop.viewer.shortcutTaskManager',
    keysLabel: 'Ctrl+Shift+Esc',
    codes: ['ControlLeft', 'ShiftLeft', 'Escape'],
  },
  {
    id: 'switchWindow',
    labelKey: 'remoteDesktop.viewer.shortcutSwitchWindow',
    keysLabel: 'Alt+Tab',
    codes: ['AltLeft', 'Tab'],
  },
  {
    id: 'startMenu',
    labelKey: 'remoteDesktop.viewer.shortcutStartMenu',
    keysLabel: 'Win',
    codes: ['MetaLeft'],
  },
];

const MAC_SHORTCUTS: readonly RemoteSystemShortcut[] = [
  {
    id: 'spotlight',
    labelKey: 'remoteDesktop.viewer.shortcutSpotlight',
    keysLabel: '⌘+Space',
    codes: ['MetaLeft', 'Space'],
  },
  {
    id: 'switchApp',
    labelKey: 'remoteDesktop.viewer.shortcutSwitchApp',
    keysLabel: '⌘+Tab',
    codes: ['MetaLeft', 'Tab'],
  },
  {
    id: 'forceQuit',
    labelKey: 'remoteDesktop.viewer.shortcutForceQuit',
    keysLabel: '⌘+⌥+Esc',
    codes: ['MetaLeft', 'AltLeft', 'Escape'],
  },
  {
    id: 'lockScreen',
    labelKey: 'remoteDesktop.viewer.shortcutLockScreen',
    keysLabel: '⌃+⌘+Q',
    codes: ['ControlLeft', 'MetaLeft', 'KeyQ'],
  },
];

const LINUX_SHORTCUTS: readonly RemoteSystemShortcut[] = [
  {
    id: 'switchWindow',
    labelKey: 'remoteDesktop.viewer.shortcutSwitchWindow',
    keysLabel: 'Alt+Tab',
    codes: ['AltLeft', 'Tab'],
  },
  {
    id: 'overview',
    labelKey: 'remoteDesktop.viewer.shortcutOverview',
    keysLabel: 'Super',
    codes: ['MetaLeft'],
  },
  {
    id: 'lockScreen',
    labelKey: 'remoteDesktop.viewer.shortcutLockScreen',
    keysLabel: 'Super+L',
    codes: ['MetaLeft', 'KeyL'],
  },
];

export function remoteSystemShortcuts(platform: string | undefined): readonly RemoteSystemShortcut[] {
  if (platform === 'win32') return WINDOWS_SHORTCUTS;
  if (platform === 'darwin') return MAC_SHORTCUTS;
  if (platform === 'linux') return LINUX_SHORTCUTS;
  return [];
}
