import { BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { t } from '../i18n.desktop.js';
import { confirmInWindow } from '../mainConfirmation.js';
import { isTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { createSshProjectWindowCore } from './sshProjectWindowCore.js';

export { isSshProjectDirectory } from './sshProjectWindowCore.js';

export function createSshProjectWindow(
  ports: Omit<Parameters<typeof createSshProjectWindowCore<IpcMainInvokeEvent>>[0], 'trusted' | 'onBlur' | 'confirm'>,
) {
  return createSshProjectWindowCore<IpcMainInvokeEvent>({
    ...ports,
    trusted: event => isTrustedAppRendererEvent(event) && event.sender.isFocused() &&
      BrowserWindow.fromWebContents(event.sender)?.isFocused() === true,
    onBlur({ sender }, expire) {
      const window = BrowserWindow.fromWebContents(sender);
      if (!window) throw new Error('Original SSH project window unavailable');
      sender.on('blur', expire);
      window.on('blur', expire);
      return () => {
        sender.off('blur', expire);
        window.off('blur', expire);
      };
    },
    confirm(event, { user, hostname, port, root }, signal) {
      const parent = BrowserWindow.fromWebContents(event.sender);
      if (!parent || parent.webContents !== event.sender) return Promise.resolve(false);
      return confirmInWindow(parent, {
        message: t('newChat.addRemoteProject.allowDirectory'),
        detail: [user, hostname, String(port), root].map(value => '\u2068' + value + '\u2069').join('\n'),
        confirmText: t('newChat.addRemoteProject.allowWindow'),
        cancelText: t('newChat.addRemoteProject.cancel'),
        timeoutMs: 55_000,
      }, signal);
    },
  });
}
