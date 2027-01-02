import type { RemoteSerializedAttachment } from '@/session/types';
import { effectiveUploadMimeType, extractRemoteFileExt } from '@/session/attachments';
import type { MobileAttachmentUploadCandidate } from '@/session/mobileAttachmentUpload';
import {
  acknowledgeNativeBackgroundUpload,
  attachNativeBackgroundUpload,
  getNativeBackgroundUploadResult,
  isNativeBackgroundUploadSupported,
} from '@/session/nativeBackgroundUpload';
import type { ChatRequest } from './chatServerClient';
import { chatHttpsUrl, chatId } from './chatServerClient';

export const CHAT_ATTACHMENT_MAX_BYTES = 100 * 1024 ** 2;

export interface ChatUploadPendingTransfer {
  transferId: string;
  kind: 'chat';
  mediaId: string;
  roomId: string;
  mimeType: string;
}

interface ChatUploadProgress {
  onProgress?: (loaded: number, total: number) => void;
  restartProgress?: () => (loaded: number, total: number) => void;
}

export interface ChatServerUploadOptions extends ChatUploadProgress {
  pendingTransfer?: ChatUploadPendingTransfer;
  onPendingTransfer?: (transfer: ChatUploadPendingTransfer | null) => Promise<void> | void;
  isCurrent?: () => boolean;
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
    onTransferAttempt?: (transferId: string) => Promise<void> | void,
    assertCurrent?: () => void,
    progress?: ChatUploadProgress & { sizeBytes: number },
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
      if (!deps.current() || options?.isCurrent?.() === false) throw new Error('OWNER_CHANGED');
      if (signal?.aborted) throw new Error('UPLOAD_CANCELLED');
    };
    check();
    if (!Number.isSafeInteger(candidate.size) || candidate.size <= 0) throw new Error('ATTACHMENT_UNAVAILABLE');
    if (candidate.size > CHAT_ATTACHMENT_MAX_BYTES) throw new Error('ATTACHMENT_TOO_LARGE');
    let onProgress = options?.onProgress;
    const room = chatId(roomId);
    const type = effectiveUploadMimeType(candidate.mimeType);
    const post = <T>(path: string, body: unknown) => signal
      ? deps.request<T>(path, 'POST', body, undefined, signal)
      : deps.request<T>(path, 'POST', body);
    const seal = async (id: string): Promise<RemoteSerializedAttachment> => {
      check();
      await post(`/conversations/${room}/media/${id}/complete`, { operationId: `seal:${id}` });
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
    };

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
          const attached = await attachNativeBackgroundUpload(pending.transferId, {
            signal,
            onProgress: loaded => options.onProgress?.(loaded, candidate.size),
          });
          recoveredOk = !!attached && attached.status >= 200 && attached.status < 300;
        } catch {
          check();
          recoveredOk = false;
        }
      }
      check();
      if (recoveredOk) return seal(chatId(pending.mediaId));
      if (options.restartProgress) onProgress = options.restartProgress();
      await options.onPendingTransfer?.(null);
      await acknowledgeNativeBackgroundUpload(pending.transferId);
    }

    check();
    const upload = await post<{ id: string; uploadUrl: string }>(`/conversations/${room}/media`, {
      operationId: `media:${deps.operationId()}`, name: candidate.name, type, size: candidate.size,
    });
    check();
    const id = chatId(upload.id);
    const onPendingTransfer = options?.onPendingTransfer;
    const onTransferAttempt = onPendingTransfer && isNativeBackgroundUploadSupported()
      ? (transferId: string) => onPendingTransfer({ transferId, kind: 'chat', mediaId: id, roomId: room, mimeType: type })
      : undefined;
    await deps.put(chatHttpsUrl(upload.uploadUrl), uri, type, signal, onTransferAttempt, check, {
      sizeBytes: candidate.size, onProgress, restartProgress: options?.restartProgress,
    });
    return seal(id);
  };
}
