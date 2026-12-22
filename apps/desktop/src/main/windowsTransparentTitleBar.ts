import type { BrowserWindow } from 'electron';

const WM_SYSCOMMAND = 0x0112;
const SC_MAXIMIZE = 0xf030;
const SC_RESTORE = 0xf120;
const SYSTEM_COMMAND_MASK = 0xfff0;
const HTCAPTION = 2;

export function installWindowsTransparentTitleBar(
  win: Pick<
    BrowserWindow,
    | 'hookWindowMessage'
    | 'unhookWindowMessage'
    | 'once'
    | 'removeListener'
    | 'isDestroyed'
    | 'isMaximizable'
    | 'isFullScreen'
    | 'isMinimized'
    | 'isMaximized'
    | 'maximize'
    | 'unmaximize'
  >,
  beforeUnmaximize: () => void = () => {},
  platform: NodeJS.Platform = process.platform,
): () => void {
  if (platform !== 'win32') return () => {};

  let disposed = false;
  let pending: ReturnType<typeof setImmediate> | undefined;
  const onSystemCommand = (wParam: Buffer): void => {
    if (disposed || wParam.length < 4 || win.isDestroyed()) return;
    const command = wParam.readUInt32LE(0);
    if ((command & SYSTEM_COMMAND_MASK) === SC_RESTORE) {
      beforeUnmaximize();
      return;
    }
    if (
      pending !== undefined ||
      command !== (SC_MAXIMIZE | HTCAPTION) ||
      !win.isMaximizable() ||
      win.isFullScreen() ||
      win.isMinimized()
    )
      return;

    const wasMaximized = win.isMaximized();
    pending = setImmediate(() => {
      pending = undefined;
      if (
        disposed ||
        win.isDestroyed() ||
        !win.isMaximizable() ||
        win.isFullScreen() ||
        win.isMinimized() ||
        win.isMaximized() !== wasMaximized
      )
        return;
      if (wasMaximized) {
        beforeUnmaximize();
        win.unmaximize();
      } else {
        win.maximize();
      }
    });
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    if (pending !== undefined) clearImmediate(pending);
    pending = undefined;
    if (win.isDestroyed()) return;
    win.unhookWindowMessage(WM_SYSCOMMAND);
    win.removeListener('closed', dispose);
  };
  win.hookWindowMessage(WM_SYSCOMMAND, onSystemCommand);
  win.once('closed', dispose);
  return dispose;
}
