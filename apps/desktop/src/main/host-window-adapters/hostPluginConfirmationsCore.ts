import {
  HOST_IPC_CALLER_DOCUMENT_HEADER,
  matchesHostIpcOwnerStamp,
  type HostIpcOwnerStamp,
} from '@cindy/maker-shared/host-ipc-registry';
import { MODEL_CONNECTION_HEADER } from '../../shared/officialModelPaging.js';

export type HostPluginConfirmPromptChannel =
  | 'ghosts:confirm-request'
  | 'ghosts:install-consent:request'
  | 'ghosts:form-request'
  | 'ghosts:model-picker:request'
  | 'forge-oidc-install:confirm-request'
  | 'plugin-publisher:confirm';

export type HostPluginConfirmDismissChannel =
  | 'ghosts:confirm-dismissed'
  | 'ghosts:install-consent:dismissed'
  | 'ghosts:form-dismissed'
  | 'ghosts:model-picker:dismissed'
  | 'forge-oidc-install:confirm-dismissed';

export type HostPluginPromptChannel =
  | HostPluginConfirmPromptChannel
  | HostPluginConfirmDismissChannel;

interface PendingPrompt<TWindow> {
  readonly window: TWindow;
  readonly channel: HostPluginConfirmPromptChannel;
  readonly requestId: string;
  readonly document?: string;
  readonly streamId?: string;
}

export interface HostPluginPromptStream {
  readonly id: string;
  readonly signal: AbortSignal;
  readonly owner: HostIpcOwnerStamp;
}

export interface HostPluginConfirmationsBridgeDeps<TWindow, TSender> {
  readStream(): HostPluginPromptStream | undefined;
  readOwner(): HostIpcOwnerStamp | null | undefined;
  findDocumentWindow(documentId: string): TWindow | undefined;
  getFallbackWindow(): TWindow | null | undefined;
  getMainWindow(): TWindow | null | undefined;
  isSecondaryWindow(window: TWindow): boolean;
  isTrustedWindow(window: TWindow | null | undefined): window is TWindow;
  isWindowDestroyed(window: TWindow): boolean;
  matchesSender(window: TWindow, sender: TSender): boolean;
  currentDocumentIdForSender(sender: TSender): string | null;
  sendToWindow(window: TWindow, channel: string, payload: unknown, ownerStamp?: HostIpcOwnerStamp): void;
  watchWindow(window: TWindow, onCancel: () => void): void;
  cancelHostPrompt(path: string, body: Record<string, unknown>, headers?: Record<string, string>): void;
}

const PUBLISHER_PROGRESS_CHANNEL = 'plugin-publisher:progress';
const GITHUB_RELEASE_PROGRESS_CHANNEL = 'ghosts:github-release:progress';

const REQUEST_TO_DISMISS: Readonly<Record<HostPluginConfirmPromptChannel, { channel: string; payload(id: string): unknown }>> = {
  'ghosts:confirm-request': { channel: 'ghosts:confirm-dismissed', payload: requestId => ({ requestId }) },
  'ghosts:install-consent:request': { channel: 'ghosts:install-consent:dismissed', payload: requestId => ({ requestId }) },
  'ghosts:form-request': { channel: 'ghosts:form-dismissed', payload: requestId => ({ requestId }) },
  'ghosts:model-picker:request': { channel: 'ghosts:model-picker:dismissed', payload: requestId => ({ requestId }) },
  'forge-oidc-install:confirm-request': { channel: 'forge-oidc-install:confirm-dismissed', payload: requestId => ({ requestId }) },
  'plugin-publisher:confirm': { channel: 'plugin-publisher:confirm', payload: requestId => ({ dismissed: requestId }) },
};

const DISMISS_TO_REQUEST: Readonly<Record<HostPluginConfirmDismissChannel, HostPluginConfirmPromptChannel>> = {
  'ghosts:confirm-dismissed': 'ghosts:confirm-request',
  'ghosts:install-consent:dismissed': 'ghosts:install-consent:request',
  'ghosts:form-dismissed': 'ghosts:form-request',
  'ghosts:model-picker:dismissed': 'ghosts:model-picker:request',
  'forge-oidc-install:confirm-dismissed': 'forge-oidc-install:confirm-request',
};

const GLOBAL_ALLOWED_REQUESTS = new Set<HostPluginConfirmPromptChannel>([
  'ghosts:confirm-request',
  'ghosts:install-consent:request',
]);

const GLOBAL_ALLOWED_DISMISSALS = new Set<HostPluginConfirmDismissChannel>([
  'ghosts:confirm-dismissed',
  'ghosts:install-consent:dismissed',
]);

function isConfirmPromptChannel(channel: string): channel is HostPluginConfirmPromptChannel {
  return Object.prototype.hasOwnProperty.call(REQUEST_TO_DISMISS, channel);
}

function isConfirmDismissChannel(channel: string): channel is HostPluginConfirmDismissChannel {
  return Object.prototype.hasOwnProperty.call(DISMISS_TO_REQUEST, channel);
}

function keyOf(channel: HostPluginConfirmPromptChannel, requestId: string): string {
  return `${channel}\0${requestId}`;
}

function resolvePathFor(channel: HostPluginConfirmPromptChannel): string | null {
  if (channel === 'ghosts:confirm-request') return '/api/ghosts/confirm/resolve';
  if (channel === 'ghosts:install-consent:request') return '/api/ghosts/install-consent/resolve';
  return null;
}

export function createHostPluginConfirmationsBridge<TWindow extends object, TSender>(
  deps: HostPluginConfirmationsBridgeDeps<TWindow, TSender>,
) {
  const pending = new Map<string, PendingPrompt<TWindow>>();
  const watchedWindows = new WeakSet<TWindow>();

  function resolveOriginalDocument(payload: Record<string, unknown>): {
    window: TWindow;
    document: string;
    streamId: string;
  } | null {
    const stream = deps.readStream();
    const owner = deps.readOwner();
    const document = typeof payload.document === 'string' && payload.document ? payload.document : null;
    const streamId = typeof payload.streamId === 'string' && payload.streamId ? payload.streamId : null;
    if (
      !document
      || !streamId
      || !owner?.dataOwnerId
      || !stream
      || stream.signal.aborted
      || stream.id !== streamId
      || !matchesHostIpcOwnerStamp(stream.owner, owner)
      || !matchesHostIpcOwnerStamp(payload.ownerStamp as HostIpcOwnerStamp | undefined, owner)
    ) {
      return null;
    }
    const window = deps.findDocumentWindow(document);
    if (!window || !deps.isTrustedWindow(window)) return null;
    return { window, document, streamId };
  }

  function dismissEntry(entry: PendingPrompt<TWindow>, sendToRenderer = true): void {
    if (sendToRenderer && deps.isTrustedWindow(entry.window) && !deps.isWindowDestroyed(entry.window)) {
      const dismiss = REQUEST_TO_DISMISS[entry.channel];
      deps.sendToWindow(entry.window, dismiss.channel, dismiss.payload(entry.requestId));
    }
  }

  function cancelWindow(window: TWindow): void {
    for (const [key, entry] of [...pending]) {
      if (entry.window !== window) continue;
      pending.delete(key);
      dismissEntry(entry, true);
      const resolvePath = resolvePathFor(entry.channel);
      if (!resolvePath) continue;
      if (entry.document && entry.streamId) {
        deps.cancelHostPrompt(
          resolvePath,
          { requestId: entry.requestId, cancel: true },
          {
            [HOST_IPC_CALLER_DOCUMENT_HEADER]: entry.document,
            [MODEL_CONNECTION_HEADER]: entry.streamId,
          },
        );
      } else {
        deps.cancelHostPrompt(resolvePath, { requestId: entry.requestId, confirmed: false });
      }
    }
  }

  function dismissAll(): void {
    for (const entry of pending.values()) {
      dismissEntry(entry, true);
    }
    pending.clear();
  }

  function handleDismissal(
    requestChannel: HostPluginConfirmPromptChannel,
    dismissChannel: string,
    requestId: string,
    payload: Record<string, unknown>,
    originalWindow?: TWindow,
  ): boolean {
    const key = keyOf(requestChannel, requestId);
    const entry = pending.get(key);
    if (!entry) return false;
    if (originalWindow && entry.window !== originalWindow) return false;
    pending.delete(key);
    if (deps.isTrustedWindow(entry.window) && !deps.isWindowDestroyed(entry.window)) {
      deps.sendToWindow(entry.window, dismissChannel, payload);
    }
    return true;
  }

  function handleHostPrompt(channel: string, rawPayload: unknown): boolean {
    if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) return false;
    const payload = rawPayload as Record<string, unknown>;
    if (channel === PUBLISHER_PROGRESS_CHANNEL) {
      const original = resolveOriginalDocument(payload);
      if (!original || deps.isWindowDestroyed(original.window)) return false;
      const { document: _document, streamId: _streamId, ownerStamp: _ownerStamp, ...progress } = payload;
      deps.sendToWindow(original.window, channel, progress);
      return true;
    }
    if (channel === GITHUB_RELEASE_PROGRESS_CHANNEL) {
      const original = resolveOriginalDocument(payload);
      if (!original || deps.isWindowDestroyed(original.window)) return false;
      const { document: _document, streamId: _streamId, ownerStamp, ...progress } = payload;
      deps.sendToWindow(original.window, channel, progress, ownerStamp as HostIpcOwnerStamp);
      return true;
    }
    const hasDocument = 'document' in payload;
    const isPublisherDismiss = channel === 'plugin-publisher:confirm'
      && typeof payload.dismissed === 'string'
      && payload.dismissed.length > 0;
    const isDismissChannel = isConfirmDismissChannel(channel);

    if (isDismissChannel || isPublisherDismiss) {
      const requestChannel: HostPluginConfirmPromptChannel = isPublisherDismiss
        ? 'plugin-publisher:confirm'
        : DISMISS_TO_REQUEST[channel as HostPluginConfirmDismissChannel];
      const requestId = isPublisherDismiss ? (payload.dismissed as string) : payload.requestId;
      if (typeof requestId !== 'string' || !requestId) return false;
      if (hasDocument) {
        const original = resolveOriginalDocument(payload);
        if (!original) return false;
        return handleDismissal(requestChannel, channel, requestId, payload, original.window);
      }
      if (!isDismissChannel || !GLOBAL_ALLOWED_DISMISSALS.has(channel)) return false;
      return handleDismissal(requestChannel, channel, requestId, payload);
    }

    if (!isConfirmPromptChannel(channel)) return false;
    const requestId = payload.requestId;
    if (typeof requestId !== 'string' || !requestId) return false;
    const key = keyOf(channel, requestId);
    if (pending.has(key)) return false;

    if (hasDocument) {
      const original = resolveOriginalDocument(payload);
      if (!original) return false;
      if (!watchedWindows.has(original.window)) {
        watchedWindows.add(original.window);
        deps.watchWindow(original.window, () => cancelWindow(original.window));
      }
      pending.set(key, {
        window: original.window,
        channel,
        requestId,
        document: original.document,
        streamId: original.streamId,
      });
      deps.sendToWindow(original.window, channel, payload);
      return true;
    }

    if (!GLOBAL_ALLOWED_REQUESTS.has(channel)) return false;
    const focused = deps.getFallbackWindow();
    const fallback = focused && deps.isSecondaryWindow(focused) ? focused : deps.getMainWindow();
    if (deps.isTrustedWindow(fallback) && !deps.isWindowDestroyed(fallback)) {
      if (!watchedWindows.has(fallback)) {
        watchedWindows.add(fallback);
        deps.watchWindow(fallback, () => cancelWindow(fallback));
      }
      pending.set(key, { window: fallback, channel, requestId });
      deps.sendToWindow(fallback, channel, payload);
      return true;
    }
    const resolvePath = resolvePathFor(channel);
    if (resolvePath) {
      deps.cancelHostPrompt(resolvePath, { requestId, confirmed: false });
    }
    return false;
  }

  function authorizeResolve(
    sender: TSender,
    channel: 'ghosts:confirm:resolve' | 'ghosts:install-consent:resolve',
    args: readonly unknown[],
  ): { authorized: true; headers?: Record<string, string> } | { authorized: false } {
    const requestId = (args[0] as { requestId?: unknown } | null)?.requestId;
    if (typeof requestId !== 'string' || !requestId) return { authorized: false };
    const requestChannel: HostPluginConfirmPromptChannel = channel === 'ghosts:confirm:resolve'
      ? 'ghosts:confirm-request'
      : 'ghosts:install-consent:request';
    const entry = pending.get(keyOf(requestChannel, requestId));
    if (!entry || deps.isWindowDestroyed(entry.window) || !deps.matchesSender(entry.window, sender)) {
      return { authorized: false };
    }
    if (entry.document && entry.streamId) {
      const stream = deps.readStream();
      if (!stream || stream.signal.aborted || stream.id !== entry.streamId) {
        return { authorized: false };
      }
      const currentDoc = deps.currentDocumentIdForSender(sender);
      if (currentDoc !== entry.document) {
        return { authorized: false };
      }
      return {
        authorized: true,
        headers: {
          [HOST_IPC_CALLER_DOCUMENT_HEADER]: entry.document,
          [MODEL_CONNECTION_HEADER]: entry.streamId,
        },
      };
    }
    return { authorized: true };
  }

  function hasPendingHostPrompt(channel: HostPluginConfirmPromptChannel, requestId: string): boolean {
    return pending.has(keyOf(channel, requestId));
  }

  return {
    handleHostPrompt,
    authorizeResolve,
    cancelWindow,
    dismissAll,
    hasPendingHostPrompt,
    get pendingCount(): number {
      return pending.size;
    },
  };
}
