import { onceWebContentsEvent, onWebContentsEvent } from '../webContentsEventHubCore.js';
import { answerLocalAgentConfirmation } from './settingsCore.js';
import { ipcMain, type BrowserWindow, type WebContents } from 'electron';
import type { LocalAgentConfirmation } from '../../shared/localAgent.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../appSessionState.js';
import { assertTrustedAppRendererEvent, isTrustedAppRendererWindow } from '../security/trustedAppRenderer.js';
import { createLocalAgentDecisions } from './decisionCore.js';

type Copy = Omit<LocalAgentConfirmation, 'requestId'>;
const decisions = createLocalAgentDecisions<WebContents, Copy>();
let getWindow: () => BrowserWindow | null = () => null;
const tracked = new WeakSet<WebContents>();

export function registerLocalAgentConfirmationIpc(window: () => BrowserWindow | null): void {
  getWindow = window;
  ipcMain.handle('local-agent:confirmation:answer', (event, requestId: unknown, confirmed: unknown) => {
    assertTrustedAppRendererEvent(event);
    return answerLocalAgentConfirmation(requestId, confirmed, isAppSessionBoundaryPending,
      (id, answer) => decisions.answer(event.sender, event.senderFrame, id, answer));
  });
}

export function cancelLocalAgentConfirmations(): void { decisions.cancelAll(); }

export async function confirmLocalAgent(
  copy: Copy, signal?: AbortSignal, register?: (current: () => boolean) => void,
): Promise<boolean> {
  const parent = getWindow();
  if (!parent || !isTrustedAppRendererWindow(parent) || !parent.isVisible() ||
    signal?.aborted || isAppSessionBoundaryPending()) return false;
  const contents = parent.webContents;
  const frame = contents.mainFrame;
  const owner = activeOwnerScopeKey();
  if (!tracked.has(contents)) {
    tracked.add(contents);
    const cancel = () => decisions.retire(contents);
    parent.on('close', cancel);
    onceWebContentsEvent(contents, 'destroyed', cancel);
    onWebContentsEvent(contents, 'render-process-gone', cancel);
    onWebContentsEvent(contents, 'did-start-navigation', (_event, _url, _sameDocument, mainFrame) => {
      if (mainFrame) cancel();
    });
  }
  const current = () => getWindow() === parent && parent.webContents === contents &&
    contents.mainFrame === frame && !isAppSessionBoundaryPending() && activeOwnerScopeKey() === owner &&
    isTrustedAppRendererWindow(parent);
  const boundary = new AbortController();
  const unsubscribe = onAppSessionInvalidated(() => boundary.abort());
  try {
    return await decisions.request({
      contents, frame, current,
      send: request => contents.send('local-agent:confirmation', request),
      dismiss: requestId => {
        if (contents.mainFrame === frame && isTrustedAppRendererWindow(parent))
          contents.send('local-agent:confirmation:dismissed', requestId);
      },
    }, copy, signal ? AbortSignal.any([boundary.signal, signal]) : boundary.signal, register);
  } finally {
    unsubscribe();
  }
}
