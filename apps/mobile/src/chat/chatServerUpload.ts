import type { RemoteSerializedAttachment } from '@/session/types';
import { effectiveUploadMimeType, extractRemoteFileExt } from '@/session/attachments';
import type { MobileAttachmentUploadCandidate } from '@/session/mobileAttachmentUpload';
import {
  acknowledgeNativeBackgroundUpload,
  attachNativeBackgroundUpload,
  createBackgroundUploadTransferId,
  getNativeBackgroundUploadResult,
  isNativeBackgroundUploadSupported,
} from '@/session/nativeBackgroundUpload';
import type { ChatRequest } from './chatServerClient';
import { chatHttpsUrl, chatId } from './chatServerClient';

export interface ChatUploadPendingTransfer {
  transferId: string;
  kind: 'chat';
  mediaId: string;
  roomId: string;
  mimeType: string;
}

export interface ChatServerUploadOptions {
  pendingTransfer?: ChatUploadPendingTransfer;
  onPendingTransfer?: (transfer: ChatUploadPendingTransfer | null) => Promise<void> | void;
}

export function createChatServerUpload(deps: {
  request: ChatRequest;
  current(): boolean;
  operationId(): string;
  put(
    url: string,
    uri: string,
    mimeType: string,
    signal?: AbortSignal,
    transfer?: { transferId?: string; persistResult?: boolean },
  ): Promise<void>;
}) {
  return async (
    roomId: string,
    candidate: MobileAttachmentUploadCandidate,
    uri: string,
    signal?: AbortSignal,
    options?: ChatServerUploadOptions,
  ): Promise<RemoteSerializedAttachment> => {
    const check = () => {
      if (!deps.current()) throw new Error('OWNER_CHANGED');
      if (signal?.aborted) throw new Error('UPLOAD_CANCELLED');
    };
    check();
    if (!Number.isSafeInteger(candidate.size) || candidate.size <= 0) throw new Error('ATTACHMENT_UNAVAILABLE');
    if (candidate.size > 100 * 1024 * 1024) throw new Error('ATTACHMENT_TOO_LARGE');
    const room = chatId(roomId);
    const type = effectiveUploadMimeType(candidate.mimeType);

    if (
      options?.pendingTransfer?.kind === 'chat'
      && options.pendingTransfer.mediaId
      && options.pendingTransfer.roomId === room
      && isNativeBackgroundUploadSupported()
    ) {
      const pending = options.pendingTransfer;
      const query = await getNativeBackgroundUploadResult(pending.transferId);
      let recoveredOk = query.state === 'completed'
        && typeof query.status === 'number'
        && query.status >= 200
        && query.status < 300
        && !query.errorCode;
      if (!recoveredOk && query.state === 'active') {
        try {
          const attached = await attachNativeBackgroundUpload(pending.transferId, { signal });
          recoveredOk = !!attached && attached.status >= 200 && attached.status < 300;
        } catch {
          check();
          recoveredOk = false;
        }
      }
      await acknowledgeNativeBackgroundUpload(pending.transferId);
      await options.onPendingTransfer?.(null);
      if (recoveredOk) {
        check();
        const id = chatId(pending.mediaId);
        await deps.request(`/conversations/${room}/media/${id}/complete`, 'POST', { operationId: `seal:${id}` });
        check();
        return {
          id,
          name: candidate.name,
          category: type.startsWith('image/') ? 'image' : 'file',
          mimeType: type,
          size: candidate.size,
          path: '',
          ext: extractRemoteFileExt(candidate.name),
        };
      }
    }

    const upload = await deps.request<{ id: string; uploadUrl: string }>(`/conversations/${room}/media`, 'POST', {
      operationId: `media:${deps.operationId()}`, name: candidate.name, type, size: candidate.size,
    });
    check();
    const id = chatId(upload.id);
    const persistedTransferId = options?.onPendingTransfer && isNativeBackgroundUploadSupported()
      ? createBackgroundUploadTransferId()
      : undefined;
    if (persistedTransferId) {
      await options?.onPendingTransfer?.({
        transferId: persistedTransferId,
        kind: 'chat',
        mediaId: id,
        roomId: room,
        mimeType: type,
      });
    }
    try {
      if (persistedTransferId) {
        await deps.put(
          chatHttpsUrl(upload.uploadUrl),
          uri,
          type,
          signal,
          { transferId: persistedTransferId, persistResult: true },
        );
      } else {
        await deps.put(chatHttpsUrl(upload.uploadUrl), uri, type, signal);
      }
      check();
      await deps.request(`/conversations/${room}/media/${id}/complete`, 'POST', { operationId: `seal:${id}` });
      check();
      if (persistedTransferId) {
        await acknowledgeNativeBackgroundUpload(persistedTransferId);
        await options?.onPendingTransfer?.(null);
      }
    } catch (error) {
      if (persistedTransferId) {
        await acknowledgeNativeBackgroundUpload(persistedTransferId);
        await options?.onPendingTransfer?.(null);
      }
      throw error;
    }
    return {
      id,
      name: candidate.name,
      category: type.startsWith('image/') ? 'image' : 'file',
      mimeType: type,
      size: candidate.size,
      path: '',
      ext: extractRemoteFileExt(candidate.name),
    };
  };
}
