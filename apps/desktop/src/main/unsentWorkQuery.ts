import { BrowserWindow, ipcMain, type WebContents } from 'electron';
import {
  UNSENT_WORK_ANSWER_CHANNEL,
  UNSENT_WORK_READY_CHANNEL,
  UNSENT_WORK_REQUEST_CHANNEL,
  UNSENT_WORK_WINDOW_TIMEOUT_MS,
  parseUnsentWorkKinds,
  type UnsentWorkKind,
} from '../shared/unsentWork.js';
import {
  assertTrustedAppRendererEvent,
  guardTrustedAppRendererIpcOnEvent,
  isTrustedAppRendererWindow,
} from './security/trustedAppRenderer.js';
import { onWebContentsEvent, onceWebContentsEvent } from './webContentsEventHubCore.js';
import { WindowDecisionBridge } from './windowConfirmationBridge.js';

export type UnsentWork = UnsentWorkKind | 'window-not-responding';

const NOT_RESPONDING: readonly UnsentWork[] = ['window-not-responding'];
const bridge = new WindowDecisionBridge<object, readonly UnsentWork[]>(NOT_RESPONDING, {
  timeoutMs: UNSENT_WORK_WINDOW_TIMEOUT_MS,
});
const ready = new Set<number>();
const tracked = new WeakSet<WebContents>();

function track(contents: WebContents): void {
  if (tracked.has(contents)) return;
  tracked.add(contents);
  const gone = () => {
    ready.delete(contents.id);
    bridge.cancelRequester(contents.id);
  };
  onceWebContentsEvent(contents, 'destroyed', gone);
  onWebContentsEvent(contents, 'render-process-gone', gone);
}

export function registerUnsentWorkIpc(): void {
  ipcMain.on(UNSENT_WORK_READY_CHANNEL, (event, value: unknown) => {
    if (!guardTrustedAppRendererIpcOnEvent(event, UNSENT_WORK_READY_CHANNEL)) return;
    if (value !== true) {
      ready.delete(event.sender.id);
      return;
    }
    track(event.sender);
    ready.add(event.sender.id);
  });
  ipcMain.handle(UNSENT_WORK_ANSWER_CHANNEL, (event, requestId: unknown, value: unknown) => {
    assertTrustedAppRendererEvent(event);
    const kinds = parseUnsentWorkKinds(value);
    return typeof requestId === 'string' && kinds !== null
      && bridge.resolveDecision(event.sender.id, requestId, kinds);
  });
}

export async function readUnsentWork(): Promise<UnsentWork[]> {
  const windows = BrowserWindow.getAllWindows()
    .filter((win) => isTrustedAppRendererWindow(win) && ready.has(win.webContents.id));
  const answers = await Promise.all(windows.map(({ webContents: contents }) => bridge.request({
    id: contents.id,
    send(request) {
      contents.send(UNSENT_WORK_REQUEST_CHANNEL, request);
      return true;
    },
    dismiss() {},
  }, {}).catch(() => NOT_RESPONDING)));
  return [...new Set(answers.flat())];
}
