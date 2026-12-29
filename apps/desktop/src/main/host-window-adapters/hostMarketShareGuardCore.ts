import { createIpcError } from '../../shared/ipc-errors.js';
import {
  isMarketSharePrepareChannel,
  recordHostIssuedShareUrl,
  type ShareClipboardEvent,
  type ShareClipboardFrame,
  type ShareClipboardSender,
} from './hostShareClipboardCore.js';

export const PREPARE_LOCAL_SHARE_CHANNEL = 'plugin-market:prepare-local-share';
export const RELEASE_LOCAL_SHARE_CHANNEL = 'plugin-market:release-local-share';

const OPERATION_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;
const MAX_OPERATIONS_PER_DOCUMENT = 16;
const OPERATION_TTL_MS = 30 * 60_000;

export interface HostMarketShareInvokeContext<E extends ShareClipboardEvent = ShareClipboardEvent> {
  readonly channel: string;
  readonly event: E;
  readonly args: readonly unknown[];
  readonly documentId: string;
  readonly documentSignal: AbortSignal;
  readonly captureScope?: (documentSignal: AbortSignal) => (() => boolean) | null;
  readonly isFocusedSender?: (event: E) => boolean;
  readonly dispatch: () => Promise<unknown>;
}

interface LocalShareBinding {
  readonly instanceId: string;
  readonly operationId: string;
  readonly version: string;
  readonly approvalToken: string;
}

interface TrackedLocalShare {
  readonly documentId: string;
  readonly sender: ShareClipboardSender;
  readonly frame: ShareClipboardFrame;
  readonly frameToken: string;
  readonly instanceId: string;
  readonly version: string;
  readonly approvalToken: string;
  readonly scope: () => boolean;
  readonly expiresAt: number;
  status: 'pending' | 'committed';
}

interface DocumentShareState {
  readonly operations: Map<string, TrackedLocalShare>;
  readonly releaseVersions: Map<string, number>;
}

export function isMarketShareGuardedChannel(channel: string): boolean {
  return isMarketSharePrepareChannel(channel) || channel === RELEASE_LOCAL_SHARE_CHANNEL;
}

function isLiveMainFrame(
  sender: ShareClipboardSender | null | undefined,
  frame: ShareClipboardFrame | null | undefined,
): frame is ShareClipboardFrame & { readonly frameToken: string } {
  try {
    if (!sender || !frame) return false;
    if (typeof sender.isDestroyed === 'function' && sender.isDestroyed()) return false;
    if (frame.detached === true) return false;
    if (typeof frame.isDestroyed === 'function' && frame.isDestroyed()) return false;
    if (sender.mainFrame !== frame) return false;
    if (frame.parent !== undefined && frame.parent !== null) return false;
    return typeof frame.frameToken === 'string' && frame.frameToken.length > 0;
  } catch {
    return false;
  }
}

function isScopeCurrent(scope: (() => boolean) | null | undefined): boolean {
  if (typeof scope !== 'function') return false;
  try {
    return scope() === true;
  } catch {
    return false;
  }
}

function isSenderFocused<E extends ShareClipboardEvent>(
  check: ((event: E) => boolean) | undefined,
  event: E,
): boolean {
  if (typeof check !== 'function') return false;
  try {
    return check(event) === true;
  } catch {
    return false;
  }
}

function parseLocalShareBinding(args: readonly unknown[]): LocalShareBinding | null {
  const instanceId = args[0];
  const operationId = args[1];
  const expected = args[3];
  if (typeof instanceId !== 'string' || !instanceId || instanceId.length > 256) return null;
  if (typeof operationId !== 'string' || !OPERATION_ID_RE.test(operationId)) return null;
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) return null;
  const row = expected as Record<string, unknown>;
  const version = row.version;
  const approvalToken = row.approvalToken;
  if (typeof version !== 'string' || !version || version.length > 128) return null;
  if (typeof approvalToken !== 'string' || !approvalToken || approvalToken.length > 256) return null;
  return { instanceId, operationId, version, approvalToken };
}

function extractShareUrl(result: unknown): string | null {
  if (!result || typeof result !== 'object' || !('url' in result)) return null;
  const url = (result as { url?: unknown }).url;
  return typeof url === 'string' ? url : null;
}

function isConfirmationRequiredResult(result: unknown): boolean {
  return Boolean(
    result &&
      typeof result === 'object' &&
      'confirmationRequired' in result &&
      (result as { confirmationRequired?: unknown }).confirmationRequired === true,
  );
}

export function createHostMarketShareProxyGuard() {
  const documents = new WeakMap<AbortSignal, DocumentShareState>();

  function getDocumentState(signal: AbortSignal): DocumentShareState {
    let state = documents.get(signal);
    if (state) return state;
    state = { operations: new Map(), releaseVersions: new Map() };
    documents.set(signal, state);
    signal.addEventListener(
      'abort',
      () => {
        state.operations.clear();
        state.releaseVersions.clear();
        documents.delete(signal);
      },
      { once: true },
    );
    return state;
  }

  function storeOperation(docState: DocumentShareState, operationId: string, entry: TrackedLocalShare): void {
    const existing = docState.operations.get(operationId);
    if (existing?.status === 'committed' && entry.status === 'pending') return;
    docState.operations.delete(operationId);
    docState.operations.set(operationId, entry);
    while (docState.operations.size > MAX_OPERATIONS_PER_DOCUMENT) {
      const oldest = docState.operations.keys().next().value;
      if (oldest === undefined) break;
      docState.operations.delete(oldest);
    }
  }

  return {
    async invoke<E extends ShareClipboardEvent>(ctx: HostMarketShareInvokeContext<E>): Promise<unknown> {
      if (ctx.channel === RELEASE_LOCAL_SHARE_CHANNEL) {
        const operationId = typeof ctx.args[0] === 'string' ? ctx.args[0] : null;
        const result = await ctx.dispatch();
        if (operationId) {
          const docState = documents.get(ctx.documentSignal);
          if (docState) {
            docState.operations.delete(operationId);
            docState.releaseVersions.set(operationId, (docState.releaseVersions.get(operationId) ?? 0) + 1);
          }
        }
        return result;
      }

      if (ctx.channel !== PREPARE_LOCAL_SHARE_CHANNEL) {
        const shareScope = ctx.captureScope?.(ctx.documentSignal) ?? null;
        const result = await ctx.dispatch();
        const url = extractShareUrl(result);
        if (url && shareScope && isScopeCurrent(shareScope)) {
          recordHostIssuedShareUrl(ctx.event, url, { signal: ctx.documentSignal, isCurrent: shareScope });
        }
        return result;
      }

      const uploadConfirmed = ctx.args[4];
      if (typeof uploadConfirmed !== 'boolean') {
        throw createIpcError('INVALID_PARAMS', 'Invalid upload confirmation');
      }

      const binding = parseLocalShareBinding(ctx.args);

      if (uploadConfirmed === false) {
        const shareScope = ctx.captureScope?.(ctx.documentSignal) ?? null;
        const sender = ctx.event.sender;
        const frame = ctx.event.senderFrame;
        const frameToken = frame?.frameToken;
        const docState = binding && !ctx.documentSignal.aborted ? getDocumentState(ctx.documentSignal) : null;
        const releaseVersion = docState && binding ? (docState.releaseVersions.get(binding.operationId) ?? 0) : 0;
        const result = await ctx.dispatch();
        const url = extractShareUrl(result);
        if (url && shareScope && isScopeCurrent(shareScope)) {
          recordHostIssuedShareUrl(ctx.event, url, { signal: ctx.documentSignal, isCurrent: shareScope });
        }
        if (
          docState &&
          binding &&
          !ctx.documentSignal.aborted &&
          shareScope &&
          isScopeCurrent(shareScope) &&
          sender &&
          isLiveMainFrame(sender, frame) &&
          frame.frameToken === frameToken &&
          (docState.releaseVersions.get(binding.operationId) ?? 0) === releaseVersion
        ) {
          if (isConfirmationRequiredResult(result)) {
            storeOperation(docState, binding.operationId, {
              documentId: ctx.documentId,
              sender,
              frame,
              frameToken,
              instanceId: binding.instanceId,
              version: binding.version,
              approvalToken: binding.approvalToken,
              scope: shareScope,
              expiresAt: Date.now() + OPERATION_TTL_MS,
              status: 'pending',
            });
          } else if (url) {
            storeOperation(docState, binding.operationId, {
              documentId: ctx.documentId,
              sender,
              frame,
              frameToken,
              instanceId: binding.instanceId,
              version: binding.version,
              approvalToken: binding.approvalToken,
              scope: shareScope,
              expiresAt: Date.now() + OPERATION_TTL_MS,
              status: 'committed',
            });
          }
        }
        return result;
      }

      if (!binding) {
        throw createIpcError('INVALID_PARAMS', 'Invalid local share request');
      }
      if (ctx.documentSignal.aborted || !isLiveMainFrame(ctx.event.sender, ctx.event.senderFrame)) {
        throw createIpcError('PERMISSION_DENIED', 'Original focused window is required to confirm local plugin upload');
      }
      const docState = documents.get(ctx.documentSignal);
      const tracked = docState?.operations.get(binding.operationId);
      if (!tracked) {
        throw createIpcError('PERMISSION_DENIED', 'Local plugin upload confirmation belongs to another window or expired');
      }
      const expired = Date.now() > tracked.expiresAt || !isScopeCurrent(tracked.scope);
      if (
        expired ||
        tracked.documentId !== ctx.documentId ||
        tracked.sender !== ctx.event.sender ||
        tracked.frame !== ctx.event.senderFrame ||
        tracked.frameToken !== ctx.event.senderFrame.frameToken ||
        tracked.instanceId !== binding.instanceId ||
        tracked.version !== binding.version ||
        tracked.approvalToken !== binding.approvalToken
      ) {
        if (expired) docState?.operations.delete(binding.operationId);
        throw createIpcError('PERMISSION_DENIED', 'Local plugin upload confirmation expired');
      }
      if (!isSenderFocused(ctx.isFocusedSender, ctx.event)) {
        throw createIpcError('PERMISSION_DENIED', 'Original focused window is required to confirm local plugin upload');
      }

      const releaseVersion = docState?.releaseVersions.get(binding.operationId) ?? 0;
      const result = await ctx.dispatch();
      const url = extractShareUrl(result);
      if (
        url &&
        docState?.operations.get(binding.operationId) === tracked &&
        (docState.releaseVersions.get(binding.operationId) ?? 0) === releaseVersion &&
        isScopeCurrent(tracked.scope)
      ) {
        tracked.status = 'committed';
        recordHostIssuedShareUrl(ctx.event, url, { signal: ctx.documentSignal, isCurrent: tracked.scope });
      }
      return result;
    },
  };
}
