import type { BrowserWindow, IpcMain, IpcMainEvent } from 'electron';
import { expect, it, vi } from 'vitest';
import { registerWindowImTaskDefaults } from '../taskDefaultsAdmission.js';

vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent(event: IpcMainEvent) {
    if (event.senderFrame?.url !== 'app://fixture') throw Error('untrusted');
  },
}));

it('relays preferences only from the current trusted main window top frame', () => {
  const mainFrame = { url: 'app://fixture' };
  const main = { webContents: { mainFrame }, isDestroyed: () => false };
  const receive = vi.fn();
  const on = vi.fn<IpcMain['on']>();
  registerWindowImTaskDefaults({ on } as unknown as IpcMain, () => main as unknown as BrowserWindow, receive);
  const [[channel, deliver]] = on.mock.calls;
  expect(channel).toBe('desktop:cc-prefs-changed');
  const emit = (sender: unknown, senderFrame: unknown) => deliver({ sender, senderFrame } as IpcMainEvent, 'prefs', 'owner');
  emit({ mainFrame }, mainFrame);
  emit(main.webContents, { ...mainFrame });
  mainFrame.url = 'https://invalid.example';
  emit(main.webContents, mainFrame);
  expect(receive).not.toHaveBeenCalled();
  mainFrame.url = 'app://fixture';
  emit(main.webContents, mainFrame);
  expect(receive.mock.calls).toEqual([['prefs', 'owner']]);
});
