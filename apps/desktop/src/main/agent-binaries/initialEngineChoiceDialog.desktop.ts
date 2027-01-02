import { dialog, type BrowserWindow } from 'electron';
import type { InitialEngineChoicePromptOptions } from './initialEngineChoiceCore.js';

function resolveLiveParent(parentWindow?: BrowserWindow | null): BrowserWindow | null {
  if (!parentWindow || parentWindow.isDestroyed()) return null;
  if (process.platform === 'darwin' && !parentWindow.isVisible()) {
    parentWindow.show();
  }
  return parentWindow;
}

export async function showInitialEngineChoicePrompt(
  options: InitialEngineChoicePromptOptions,
  parentWindow?: BrowserWindow | null,
): Promise<number> {
  const parent = resolveLiveParent(parentWindow);
  const result = parent
    ? await dialog.showMessageBox(parent, options)
    : await dialog.showMessageBox(options);
  return result.response;
}

export async function showInitialEngineChoiceWarning(
  message: string,
  parentWindow?: BrowserWindow | null,
): Promise<void> {
  const parent = resolveLiveParent(parentWindow);
  if (parent) {
    await dialog.showMessageBox(parent, { type: 'warning', message });
    return;
  }
  await dialog.showMessageBox({ type: 'warning', message });
}

export async function openInitialEngineRootDialog(
  title: string,
  parentWindow?: BrowserWindow | null,
): Promise<string | undefined> {
  const options: Electron.OpenDialogOptions = {
    title,
    properties: ['openDirectory', 'createDirectory'],
  };
  const parent = resolveLiveParent(parentWindow);
  const result = parent
    ? await dialog.showOpenDialog(parent, options)
    : await dialog.showOpenDialog(options);
  return result.canceled ? undefined : result.filePaths[0];
}
