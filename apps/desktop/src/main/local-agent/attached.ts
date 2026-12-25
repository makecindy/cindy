import type { BrowserWindow } from 'electron';
import type { HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import type { HostIpcProxy } from '../host-ipc-proxy.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { isTrustedAppRendererWindow } from '../security/trustedAppRenderer.js';
import { confirmLocalAgent } from './confirmation.js';
import { localAgentRegistration, relayLocalAgentConfirmations } from './attachedCore.js';

export function serveLocalAgentWindow(
  main: () => BrowserWindow | null, original: BrowserWindow,
  proxy: HostIpcProxy, control: HostIpcEntry, document: { id: string; signal: AbortSignal },
) {
  const owner = activeOwnerScopeKey();
  const contents = original.webContents;
  const frame = contents.mainFrame;
  return relayLocalAgentConfirmations(proxy, control, document, {
    current: () => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === owner &&
      main() === original && !original.isDestroyed() && isTrustedAppRendererWindow(original) &&
      original.webContents === contents && !contents.isDestroyed() && contents.mainFrame === frame && !frame.detached,
    confirm: (copy, signal, register) => confirmLocalAgent(copy, signal, register, { focusWindow: true }),
    changed: () => contents.send('local-agent:connections-changed'),
  });
}

export function hostLocalAgentControl(entries: readonly HostIpcEntry[]) {
  return localAgentRegistration(entries, true).control!;
}

export function hostLocalAgentControls(entries: readonly HostIpcEntry[]) {
  return localAgentRegistration(entries, true).controls;
}

export function superviseLocalAgentWindow(input: {
  main(): BrowserWindow | null;
  proxy: HostIpcProxy;
  control: HostIpcEntry;
  document(contents: BrowserWindow['webContents']): { id: string; signal: AbortSignal } | undefined;
  warn(): void;
}) {
  let active: AbortSignal | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  let stopped = false;
  function kick() {
    clearTimeout(timer);
    timer = undefined;
    if (stopped) return;
    const window = input.main();
    if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return;
    const document = input.document(window.webContents);
    if (!document || document.signal.aborted || active === document.signal) return;
    active = document.signal;
    void serveLocalAgentWindow(input.main, window, input.proxy, input.control, document)
      .then(() => { attempt = 0; }, () => { attempt += 1; input.warn(); })
      .finally(() => {
        if (active === document.signal) active = undefined;
        if (stopped) return;
        timer = setTimeout(kick, Math.min(1_000 * 2 ** attempt, 30_000));
        timer.unref?.();
      });
  }
  return {
    kick,
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
