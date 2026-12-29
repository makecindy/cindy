import { subscribeWebContentsEvents } from '../webContentsEventHubCore.js';
import type { SharePreparation } from '../../shared/share.js';
import { throwIpcError } from '../utils/ipcValidate.js';

interface MarketWindow extends Pick<NodeJS.EventEmitter, 'on' | 'off'> {
  readonly id: number;
  readonly mainFrame: { readonly frameToken: string; readonly detached: boolean };
  isDestroyed(): boolean;
  isFocused(): boolean;
}

type Sender = { sender: MarketWindow; senderFrame: MarketWindow['mainFrame'] | null };

export function createM7MarketClipboard(window: MarketWindow, ports: {
  document: string;
  shareBase: string;
  signal: AbortSignal;
  assertAuthorized(): void;
  clipboard: { writeText(value: string): void; readText(): string };
}) {
  const { document, shareBase } = ports;
  const caller = window.id;
  const frame = window.mainFrame;
  const token = frame.frameToken;
  const lifetime = new AbortController();
  let detachWindow: (() => void) | undefined;
  const issued = new Set<string>();
  const retire = () => {
    if (lifetime.signal.aborted) return;
    issued.clear();
    ports.signal.removeEventListener('abort', retire);
    detachWindow?.();
    lifetime.abort();
  };
  function navigate(details: { isMainFrame?: boolean; isSameDocument?: boolean }, _url: string,
    inPlace?: boolean, main?: boolean) {
    if ((details.isMainFrame ?? main) && !(details.isSameDocument ?? inPlace)) retire();
  }
  function assertCurrent() {
    lifetime.signal.throwIfAborted();
    ports.signal.throwIfAborted();
    ports.assertAuthorized();
    if (!document || document !== ports.document || shareBase !== ports.shareBase || !token || window.isDestroyed()
      || window.id !== caller || frame.detached || window.mainFrame !== frame || frame.frameToken !== token) {
      retire();
      throwIpcError('PRECONDITION_FAILED', 'The original sharing window changed');
    }
  }
  function check(event: Sender) {
    assertCurrent();
    if (event.sender !== window || event.senderFrame !== frame)
      throwIpcError('PERMISSION_DENIED', 'Sharing requires the original document');
  }
  assertCurrent();
  detachWindow = subscribeWebContentsEvents(window,
    ['did-start-navigation', navigate],
    ['destroyed', retire],
    ['render-process-gone', retire],
  );
  ports.signal.addEventListener('abort', retire, { once: true });
  return {
    registration: { caller, document, signal: lifetime.signal, assertCurrent },
    retire,
    async prepare<T extends SharePreparation>(event: Sender, signal: AbortSignal, invoke: () => Promise<T>) {
      check(event);
      signal.throwIfAborted();
      const result = await invoke();
      check(event);
      signal.throwIfAborted();
      if ('url' in result) {
        const prefix = shareBase + '/s/';
        if (!shareBase || typeof result.url !== 'string' || !result.url.startsWith(prefix)
          || !/^[A-Za-z0-9_-]{32}$/.test(result.url.slice(prefix.length)))
          throwIpcError('PRECONDITION_FAILED', 'Unexpected market share URL');
        issued.add(result.url);
      }
      return result;
    },
    copy(event: Sender, text: string) {
      check(event);
      if (!window.isFocused() || !issued.has(text)) throwIpcError('PERMISSION_DENIED', 'Share link not issued here');
      ports.clipboard.writeText(text);
      if (ports.clipboard.readText() !== text) throwIpcError('INTERNAL', 'Unable to copy share link');
    },
  };
}
