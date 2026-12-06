import { BrowserWindow, dialog } from 'electron';
import { randomUUID } from 'node:crypto';
import { isSshWindowRequest } from '@cindy/maker-shared/host-ssh-window';
import { t } from '../i18n.desktop.js';
import { isTrustedAppRendererWindow } from '../security/trustedAppRenderer.js';

const PASS_INPUT = `new Promise(resolve => {
  const form = document.querySelector('form');
  const input = form.querySelector('input');
  input.focus();
  form.addEventListener('submit', event => {
    event.preventDefault();
    const value = input.value;
    input.value = '';
    resolve(value);
  }, { once: true });
  form.querySelector('[type=button]').addEventListener('click', () => resolve(null), { once: true });
})`;

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** The password field lives in a short-lived, isolated modal owned by Main. The
 * app renderer and its preload have no access to the value. */
async function requestPassphrase(parent: BrowserWindow, target: string, signal: AbortSignal) {
  const label = t('settings.remote.keys.passLabel');
  const win = new BrowserWindow({
    parent, modal: true, show: false, width: 420, height: 230, resizable: false,
    minimizable: false, maximizable: false, autoHideMenuBar: true, title: label,
    webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false, webSecurity: true,
      allowRunningInsecureContent: false, experimentalFeatures: false, plugins: false,
      spellcheck: false, devTools: false, navigateOnDragDrop: false,
      partition: `ssh-confirm-${randomUUID()}`,
    },
  });
  const close = () => { if (!win.isDestroyed()) win.destroy(); };
  signal.addEventListener('abort', close, { once: true });
  win.webContents.session.setPermissionCheckHandler(() => false);
  win.webContents.session.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-frame-navigate', event => event.preventDefault());
  win.webContents.on('before-input-event', (_event, input) => { if (input.key === 'Escape') close(); });
  try {
    const document = `<!doctype html><meta charset="utf-8">
      <meta name="color-scheme" content="light dark">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
      <style>body{font:message-box;margin:24px}form,input{box-sizing:border-box;width:100%}
      input{height:36px;margin:8px 0 16px}.actions{display:flex;justify-content:end;gap:8px}
      button{min-height:32px}p{overflow-wrap:anywhere}</style>
      <p>${escapeHtml(target)}</p><form autocomplete="off"><label>${escapeHtml(label)}
      <input type="password" autocomplete="off" maxlength="4096" required></label><div class="actions">
      <button type="button">${escapeHtml(t('settings.remote.add.cancel'))}</button>
      <button type="submit">${escapeHtml(t('settings.remote.keys.unlockSubmit'))}</button></div></form>`;
    signal.throwIfAborted();
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(document)}`);
    signal.throwIfAborted();
    const result = new Promise<string | null>((resolve) => {
      win.once('closed', () => resolve(null));
      void win.webContents.executeJavaScriptInIsolatedWorld(1004, [{ code: PASS_INPUT }]).then(
        answer => resolve(typeof answer === 'string' && answer.length <= 4096 ? answer : null),
        () => resolve(null),
      );
    });
    win.show();
    return await result;
  } finally {
    signal.removeEventListener('abort', close);
    close();
  }
}

/** Invoke only after platform RPC has verified the Host instance and owner. */
export async function runSshWindowRequest(
  parent: BrowserWindow | null | undefined, request: unknown, signal: AbortSignal,
): Promise<boolean | string | null> {
  if (!isSshWindowRequest(request)) throw Error('PLATFORM_OPERATION_INVALID');
  if (!parent || !isTrustedAppRendererWindow(parent) || !parent.isVisible()) return null;
  const frame = parent.webContents.mainFrame;
  const lost = new AbortController();
  const abort = () => lost.abort();
  const navigation = (
    details: Electron.Event & { isMainFrame?: boolean; isSameDocument?: boolean },
    _url: string, sameDocument: boolean, mainFrame: boolean,
  ) => {
    if ((details.isMainFrame ?? mainFrame) && !(details.isSameDocument ?? sameDocument)) abort();
  };
  parent.once('closed', abort);
  parent.once('hide', abort);
  parent.webContents.on('did-start-navigation', navigation);
  const contents = parent.webContents;
  const scope = AbortSignal.any([signal, lost.signal]);
  const target = `[${request.host}]:${request.port}`;
  try {
    scope.throwIfAborted();
    let answer: boolean | string | null;
    if (request.method === 'ssh.hostKey') {
      const changed = request.previous !== null;
      const detail = changed
        ? t('settings.remote.hostKey.explanation').replace('{{host}}', () => target)
        : t('settings.remote.hostKey.firstCheck');
      const { response } = await dialog.showMessageBox(parent, {
        type: 'warning',
        title: t(changed ? 'settings.remote.hostKey.title' : 'settings.remote.hostKey.review'),
        message: changed ? `${request.previous}\n→ ${request.fingerprint}` : `${target}\n${request.fingerprint}`,
        detail,
        buttons: [t('settings.remote.add.cancel'), t('settings.remote.hostKey.trustFingerprint')],
        defaultId: 0, cancelId: 0, noLink: true, signal: scope,
      });
      answer = response === 1;
    } else {
      answer = await requestPassphrase(parent, target, scope);
    }
    scope.throwIfAborted();
    return isTrustedAppRendererWindow(parent) && parent.isVisible() && contents.mainFrame === frame ? answer : null;
  } finally {
    parent.removeListener('closed', abort);
    parent.removeListener('hide', abort);
    if (!contents.isDestroyed()) contents.removeListener('did-start-navigation', navigation);
  }
}
