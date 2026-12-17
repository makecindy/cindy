import { onceWebContentsEvent, onWebContentsEvent } from '../webContentsEventHubCore.js';
import { answerLocalAgentConfirmation } from './settingsCore.js';
import { ipcMain, type BrowserWindow, type WebContents } from 'electron';
import type { LocalAgentConfirmation } from '../../shared/localAgent.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { assertTrustedAppRendererEvent, isTrustedAppRendererWindow } from '../security/trustedAppRenderer.js';
import { WindowConfirmationBridge } from '../windowConfirmationBridge.js';

type Copy = Omit<LocalAgentConfirmation, 'requestId'>;
const bridge = new WindowConfirmationBridge<Copy>();
let getWindow: () => BrowserWindow | null = () => null;
const tracked = new WeakSet<WebContents>();

export function registerLocalAgentConfirmationIpc(window: () => BrowserWindow | null): void {
  getWindow = window;
  ipcMain.handle('local-agent:confirmation:answer', (event, requestId: unknown, confirmed: unknown) => {
    assertTrustedAppRendererEvent(event);
    return answerLocalAgentConfirmation(requestId, confirmed, isAppSessionBoundaryPending,
      (id, answer) => bridge.resolve(event.sender.id, id, answer));
  });
}

export function cancelLocalAgentConfirmations(): void { bridge.cancelAll(); }

export async function confirmLocalAgent(copy: Copy, signal?: AbortSignal): Promise<boolean> {
  const parent = getWindow();
  if (!parent || !isTrustedAppRendererWindow(parent) || !parent.isVisible() ||
    signal?.aborted || isAppSessionBoundaryPending()) return false;
  const contents = parent.webContents;
  const owner = activeOwnerScopeKey();
  if (!tracked.has(contents)) {
    tracked.add(contents);
    const cancel = () => bridge.cancelRequester(contents.id);
    parent.on('close', cancel);
    onceWebContentsEvent(contents, 'destroyed', cancel);
    onWebContentsEvent(contents, 'render-process-gone', cancel);
    onWebContentsEvent(contents, 'did-start-navigation', (_event, _url, _sameDocument, mainFrame) => {
      if (mainFrame) cancel();
    });
  }
  const current = () => !signal?.aborted && !isAppSessionBoundaryPending() &&
    activeOwnerScopeKey() === owner && isTrustedAppRendererWindow(parent);
  try {
    const approved = await bridge.request({
      id: contents.id,
      send: request => {
        if (!current()) return false;
        contents.send('local-agent:confirmation', request);
        return true;
      },
      dismiss: requestId => {
        if (isTrustedAppRendererWindow(parent))
          contents.send('local-agent:confirmation:dismissed', requestId);
      },
    }, copy, { signal });
    return approved && current();
  } catch {
    return false;
  }
}
