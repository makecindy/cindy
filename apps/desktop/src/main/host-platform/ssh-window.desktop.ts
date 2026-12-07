import { BrowserWindow, dialog } from 'electron';
import { randomUUID } from 'node:crypto';
import { isSshWindowRequest } from '@cindy/maker-shared/host-ssh-window';
import { t } from '../i18n.desktop.js';
import { trackIsolatedRenderer } from '../lifecycle.js';
import { isTrustedAppRendererWindow } from '../security/trustedAppRenderer.js';
import { ResourceUsageWindowController } from '../resource-usage-window/controller.js';

const promptWorld = 1004;
const promptDocument = `<!doctype html><meta charset="utf-8">
  <meta name="color-scheme" content="light dark">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
  <style>body{font-family:system-ui,sans-serif;font-size:14px;margin:24px}form,input{box-sizing:border-box;width:100%}
  input{height:36px;margin:8px 0 16px}.actions{display:flex;justify-content:end;gap:8px}
  button{min-height:32px}p{overflow-wrap:anywhere}</style>
  <p></p><form autocomplete="off"><label><span></span>
  <input type="password" autocomplete="off" maxlength="4096" required></label><div class="actions">
  <button type="button"></button><button type="submit"></button></div></form>`;

interface PassphrasePresentation {
  id: string;
  target: string;
  window?: BrowserWindow;
  finish(answer: string | null): void;
}

const passphraseWindows = new WeakMap<BrowserWindow, ResourceUsageWindowController>();
const activePrompts = new WeakMap<BrowserWindow, PassphrasePresentation>();
const passphraseTails = new WeakMap<BrowserWindow, Promise<void>>();

function runInPrompt(window: BrowserWindow, code: string): Promise<unknown> {
  return window.webContents.executeJavaScriptInIsolatedWorld(promptWorld, [{ code }]);
}

function preparePrompt(window: BrowserWindow, prompt: PassphrasePresentation) {
  const labels = [prompt.target, t('settings.remote.keys.passLabel'), t('settings.remote.add.cancel'),
    t('settings.remote.keys.unlockSubmit')];
  return runInPrompt(window, `(() => {
    globalThis.sshPrompt?.reset();
    const [target, label, cancelLabel, submitLabel] = ${JSON.stringify(labels)};
    const heading = document.querySelector('p');
    const form = document.querySelector('form');
    const input = form.querySelector('input');
    const cancel = form.querySelector('[type=button]');
    const handlers = new AbortController();
    const options = { signal: handlers.signal };
    let settle;
    const answer = new Promise(resolve => { settle = resolve; });
    const finish = value => {
      handlers.abort();
      input.value = '';
      heading.textContent = '';
      delete globalThis.sshPrompt;
      settle(value);
    };
    globalThis.sshPrompt = { id: ${JSON.stringify(prompt.id)}, answer, reset: () => finish(null) };
    heading.textContent = target;
    form.querySelector('span').textContent = label;
    cancel.textContent = cancelLabel;
    form.querySelector('[type=submit]').textContent = submitLabel;
    input.value = '';
    form.addEventListener('submit', event => { event.preventDefault(); finish(input.value); }, options);
    cancel.addEventListener('click', () => finish(null), options);
    input.focus();
    return true;
  })()`);
}

function passphraseController(parent: BrowserWindow): ResourceUsageWindowController {
  const cached = passphraseWindows.get(parent);
  if (cached) return cached;
  const ready = new WeakMap<BrowserWindow, Promise<void>>();
  const controller = new ResourceUsageWindowController({
    activityChannel: null,
    prewarmWork: false,
    pauseWhenHidden: false,
    requirePresentationReady: true,
    keepPendingOpenOnNativeHide: true,
    resolveNativeTitle: () => t('settings.remote.keys.passLabel'),
    isOpenSender: sender => sender === parent.webContents && isTrustedAppRendererWindow(parent) && parent.isVisible(),
    onCloseRequested: () => activePrompts.get(parent)?.finish(null),
    onUnavailable: () => activePrompts.get(parent)?.finish(null),
    recoverHiddenWindow: () => controller.prewarm(),
    createWindow() {
      const window = new BrowserWindow({
        parent, modal: true, show: false, width: 420, height: 230, resizable: false,
        minimizable: false, maximizable: false, autoHideMenuBar: true,
        webPreferences: {
          sandbox: true, contextIsolation: true, nodeIntegration: false,
          nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false, webSecurity: true,
          allowRunningInsecureContent: false, experimentalFeatures: false, plugins: false,
          spellcheck: false, devTools: false, navigateOnDragDrop: false,
          partition: `ssh-confirm-${randomUUID()}`,
        },
      });
      const contents = window.webContents;
      // A crashed prompt is rebuilt by the controller; it must not shut Desktop down.
      trackIsolatedRenderer(contents, 'SSH passphrase prompt');
      contents.session.setPermissionCheckHandler(() => false);
      contents.session.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      contents.on('will-frame-navigate', event => event.preventDefault());
      contents.on('before-input-event', (_event, input) => {
        const prompt = activePrompts.get(parent);
        if (input.key === 'Escape' && prompt?.window === window) prompt.finish(null);
      });
      const cancel = () => {
        const prompt = activePrompts.get(parent);
        if (prompt?.window === window) prompt.finish(null);
      };
      window.once('closed', cancel);
      const mounted = Promise.resolve().then(async () => {
        if (window.isDestroyed()) return;
        await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(promptDocument)}`);
        if (!window.isDestroyed()) controller.markRendererReady(contents);
      });
      ready.set(window, mounted);
      void mounted.catch(() => { if (!window.isDestroyed()) controller.rendererFailed(contents); });
      return window;
    },
    onActivityChanged(window, active) {
      const prompt = activePrompts.get(parent);
      if (!active || !prompt || prompt.window) return;
      prompt.window = window;
      void (async () => {
        await ready.get(window);
        if (activePrompts.get(parent) !== prompt || window.isDestroyed()) return;
        if (await preparePrompt(window, prompt) !== true) { prompt.finish(null); return; }
        if (activePrompts.get(parent) !== prompt || window.isDestroyed()) return;
        const answer = runInPrompt(window, 'globalThis.sshPrompt?.answer ?? null');
        controller.markPresentationReady(window.webContents);
        const value = await answer;
        prompt.finish(typeof value === 'string' && value.length <= 4096 ? value : null);
      })().catch(() => prompt.finish(null));
    },
  });
  parent.once('closed', () => controller.dispose());
  passphraseWindows.set(parent, controller);
  return controller;
}

export function prewarmSshPassphraseWindow(parent: BrowserWindow): void {
  if (isTrustedAppRendererWindow(parent) && parent.isVisible()) passphraseController(parent).prewarm();
}

async function requestPassphrase(parent: BrowserWindow, target: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const previous = passphraseTails.get(parent);
  const { promise: done, resolve: release } = Promise.withResolvers<void>();
  const tail = previous ? previous.then(() => done) : done;
  passphraseTails.set(parent, tail);
  void tail.then(() => {
    if (passphraseTails.get(parent) === tail) passphraseTails.delete(parent);
  });
  try {
    if (previous) {
      const { promise: cancelled, reject } = Promise.withResolvers<never>();
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      try { await Promise.race([previous, cancelled]); }
      finally { signal.removeEventListener('abort', abort); }
    }
    signal.throwIfAborted();
    return await presentPassphrase(parent, target, signal);
  } finally {
    release();
  }
}

async function presentPassphrase(parent: BrowserWindow, target: string, signal: AbortSignal) {
  const controller = passphraseController(parent);
  const { promise, resolve } = Promise.withResolvers<string | null>();
  const prompt: PassphrasePresentation = { id: randomUUID(), target, finish: resolve };
  const abort = () => resolve(null);
  signal.throwIfAborted();
  signal.addEventListener('abort', abort, { once: true });
  activePrompts.set(parent, prompt);
  try {
    controller.resetPresentation();
    if (!controller.open(parent.webContents)) return null;
    return await promise;
  } finally {
    signal.removeEventListener('abort', abort);
    activePrompts.delete(parent);
    controller.hideWithOwner();
    const window = prompt.window;
    if (window && !window.isDestroyed()) {
      void runInPrompt(window, `if (globalThis.sshPrompt?.id === ${JSON.stringify(prompt.id)}) globalThis.sshPrompt.reset()`)
        .catch(() => { if (!window.isDestroyed() && !activePrompts.has(parent)) controller.rendererFailed(window.webContents); });
    }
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
