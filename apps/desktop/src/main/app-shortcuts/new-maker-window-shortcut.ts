import type { BrowserWindow, WebContents } from 'electron';

import { matchesElectronInput } from '../../shared/appShortcuts.js';
import { getAppShortcutStore, isAppShortcutRecordingActive } from './index.js';

const installedWebContents = new WeakSet<WebContents>();

export function installNewMakerWindowShortcut(
  window: Pick<BrowserWindow, 'webContents'>,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === 'darwin' || installedWebContents.has(window.webContents)) return;
  installedWebContents.add(window.webContents);

  window.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.isAutoRepeat) return;
    if (isAppShortcutRecordingActive()) return;

    const combos = getAppShortcutStore().getEffectiveCombos('new-maker');
    if (!combos.some((combo) => matchesElectronInput(input, combo))) return;

    event.preventDefault();
    window.webContents.send('app-menu:command', 'new-maker-shortcut');
  });
}
