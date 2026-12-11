import type { BrowserWindow, WebContents } from 'electron';

export function getRenderWatchdogContext(
  contents: Pick<WebContents, 'id' | 'isDestroyed' | 'getOSProcessId' | 'getBackgroundThrottling'>,
  win: Pick<BrowserWindow, 'id' | 'isDestroyed' | 'isVisible' | 'isMinimized'> | null,
) {
  const identity = { webContentsId: contents.id, windowId: win?.id ?? null };
  try {
    if (contents.isDestroyed() || win?.isDestroyed()) {
      return { ...identity, nativeStateUnavailable: true };
    }
    return {
      ...identity,
      nativeObservedAt: Date.now(),
      rendererPid: contents.getOSProcessId(),
      backgroundThrottling: contents.getBackgroundThrottling(),
      nativeVisible: win?.isVisible() ?? null,
      nativeMinimized: win?.isMinimized() ?? null,
    };
  } catch {
    return { ...identity, nativeStateUnavailable: true };
  }
}
