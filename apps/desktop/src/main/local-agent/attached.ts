import type { BrowserWindow } from 'electron';
import type { HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import type { HostIpcProxy } from '../host-ipc-proxy.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { isTrustedAppRendererWindow } from '../security/trustedAppRenderer.js';
import { confirmLocalAgent } from './confirmation.js';
import { relayLocalAgentConfirmations } from './attachedCore.js';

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
    confirm: confirmLocalAgent,
    changed: () => contents.send('local-agent:connections-changed'),
  });
}
