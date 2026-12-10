import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import {
  absoluteToWorkdirRelative,
  editedPathsOfToolCall,
  isSameWorkdirPath,
} from '@/features/right-sidebar/lib/lastTurnChangedFiles';
import { makerChatStore, type ChatMessage } from '@/lib/makerChatStore';

import { ImageLightbox, imageSourceSnapshotFields } from './ImageLightbox';
import { ImageGalleryContext, ImageGalleryScopeContext, type GalleryImage } from './ImageGalleryContext';
import {
  AttachmentCollectionContext,
  MessageStreamPreviewScope,
  type AttachmentCollectionItem,
  type PreviewLeaveGuard,
  type PreviewLeaveOutcome,
} from './AttachmentCollectionContext';
import { ChatSessionFileProvider, type ChatSessionFileContextValue, useChatSessionFile } from './ChatSessionFileContext';
import { focusAnnotationPreviewForHost } from './messageStreamAnnotationGuard';
import { TextLightbox } from './lazyPreviewLightboxes';
import { ToolPayloadLightbox, type ToolPayloadMode } from './ToolPayloadLightbox';

type FilePreviewImageSource = ReturnType<typeof imageSourceSnapshotFields>;

export type FilePreviewRequest =
  | ({
      kind: 'image';
      file: ChatSessionFileContextValue;
      images: readonly GalleryImage[] | null;
      scope: string | null;
      attachments: readonly AttachmentCollectionItem[] | null;
    } & FilePreviewImageSource)
  | {
      kind: 'document';
      sessionId: string | undefined;
      filePath: string;
      fileName?: string;
      triggerRef?: RefObject<HTMLElement | null>;
    }
  | {
      kind: 'diff';
      sessionId: string | undefined;
      payload: ToolPayloadMode;
      triggerRef?: RefObject<HTMLElement | null>;
    };

interface FilePreviewLightboxContextValue {
  open(request: FilePreviewRequest): void;
}

const FilePreviewLightboxContext = createContext<FilePreviewLightboxContextValue | null>(null);

export function useFilePreviewLightbox(): FilePreviewLightboxContextValue | null {
  return useContext(FilePreviewLightboxContext);
}

export function FileChangedBadge({ onClick }: { onClick(): void }) {
  const { t } = useTranslation();
  return (
    <Tip text={t('chat.filePreview.refreshHint')}>
      <Button variant="secondary" size="md" compact onClick={onClick}>
        <RefreshCw size={14} aria-hidden />
        {t('chat.filePreview.changed')}
      </Button>
    </Tip>
  );
}

export function FilePreviewLightboxProvider({ children, messageStreamId = null }: { children?: ReactNode; messageStreamId?: string | null }) {
  const { workingDir } = useChatSessionFile();
  const [preview, setPreview] = useState<FilePreviewRequest | null>(null);
  const previewRef = useRef<FilePreviewRequest | null>(null);
  previewRef.current = preview;
  const imageLeaveGuardRef = useRef<PreviewLeaveGuard | null>(null);
  const pendingPreviewRef = useRef<FilePreviewRequest | null | undefined>(undefined);
  const guardInFlightRef = useRef(false);
  const [changed, setChanged] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);
  const changeGen = useRef(0);
  const refreshGen = useRef(0);
  const documentHostBlocked = useCallback(() => {
    const current = previewRef.current;
    return Boolean(
      current?.kind === 'document' && focusAnnotationPreviewForHost(current.filePath),
    );
  }, []);

  const applyPreview = useCallback((request: FilePreviewRequest | null) => {
    pendingPreviewRef.current = undefined;
    previewRef.current = request;
    setPreview(request);
    setChanged(false);
    setRefreshToken(0);
  }, []);
  const open = useCallback(
    (request: FilePreviewRequest) => {
      if (guardInFlightRef.current) {
        pendingPreviewRef.current = request;
        return;
      }
      if (documentHostBlocked()) return;
      if (previewRef.current?.kind === 'image' && request.kind !== 'image') {
        const guard = imageLeaveGuardRef.current;
        if (guard) {
          guardInFlightRef.current = true;
          pendingPreviewRef.current = request;
          const applyLatest = () => {
            const pending = pendingPreviewRef.current;
            applyPreview(pending === undefined ? request : pending);
          };
          void guard(applyLatest).then((outcome: PreviewLeaveOutcome) => {
            guardInFlightRef.current = false;
            if (outcome === 'applied') return;
            const pending = pendingPreviewRef.current;
            if (pending === null || pending?.kind === 'image') applyPreview(pending);
            else if (outcome !== 'busy') pendingPreviewRef.current = undefined;
          });
          return;
        }
      }
      applyPreview(request);
    },
    [applyPreview, documentHostBlocked],
  );
  const settlePendingPreviewAfterLeave = useCallback(() => {
    const pending = pendingPreviewRef.current;
    if (pending === undefined || pending === null || pending.kind === 'image') return;
    void open(pending);
  }, [open]);

  const close = useCallback(() => {
    if (guardInFlightRef.current) {
      pendingPreviewRef.current = null;
      return;
    }
    if (documentHostBlocked()) return;
    applyPreview(null);
  }, [applyPreview, documentHostBlocked]);

  const refresh = useCallback(() => {
    if (documentHostBlocked()) return;
    refreshGen.current = changeGen.current;
    setRefreshToken((token) => token + 1);
  }, [documentHostBlocked]);

  const handleRefreshed = useCallback((fresh: boolean) => {
    if (fresh && changeGen.current === refreshGen.current) setChanged(false);
  }, []);

  const documentPath = preview?.kind === 'document' ? preview.filePath : null;

  useEffect(() => {
    const sessionId = preview?.sessionId;
    if (!sessionId || !documentPath) return;
    const target = absoluteToWorkdirRelative(documentPath, workingDir);
    if (!target) return;

    const inFlight = new Map<string, string[]>();
    const known = new Set<string>();
    for (const message of makerChatStore.getSnapshot(sessionId).messages) {
      known.add(message.clientId);
      const paths = editedPathsOfToolCall(message, workingDir);
      if (paths.length && message.toolUseId) inFlight.set(message.toolUseId, paths);
    }

    const check = () => {
      const messages = makerChatStore.getSnapshot(sessionId).messages;
      const fresh: ChatMessage[] = [];
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const message = messages[i]!;
        if (known.has(message.clientId)) break;
        fresh.push(message);
        known.add(message.clientId);
      }
      if (fresh.length === 0) return;
      fresh.reverse();
      let changed = false;
      for (const message of fresh) {
        if (message.role === 'tool_use') {
          const paths = editedPathsOfToolCall(message, workingDir);
          if (paths.length && message.toolUseId) inFlight.set(message.toolUseId, paths);
          continue;
        }
        if (message.role !== 'tool_result' || !message.toolUseId) continue;
        const paths = inFlight.get(message.toolUseId);
        if (!paths) continue;
        inFlight.delete(message.toolUseId);
        if (paths.some((path) => isSameWorkdirPath(path, target))) changed = true;
      }
      if (changed) {
        changeGen.current += 1;
        setChanged(true);
      }
    };
    return makerChatStore.subscribe(sessionId, check);
  }, [preview?.sessionId, documentPath, workingDir]);

  const value = useMemo(() => ({ open }), [open]);

  return (
    <FilePreviewLightboxContext.Provider value={value}>
      <MessageStreamPreviewScope.Provider value={messageStreamId}>
        {children}
      </MessageStreamPreviewScope.Provider>
      {preview?.kind === 'diff' ? (
        <ToolPayloadLightbox
          payload={preview.payload}
          triggerRef={preview.triggerRef}
          onClose={close}
        />
      ) : preview?.kind === 'image' ? (
        <ChatSessionFileProvider value={preview.file}>
          <AttachmentCollectionContext.Provider value={preview.attachments}>
            <ImageGalleryContext.Provider value={preview.images}>
              <ImageGalleryScopeContext.Provider value={preview.scope}>
                <ImageLightbox
                  {...imageSourceSnapshotFields(preview)}
                  onClose={close}
                  leaveGuardRef={imageLeaveGuardRef}
                  onLeaveSettled={settlePendingPreviewAfterLeave}
                  onSourceChangeCancelled={(displayed) =>
                    setPreview((current) =>
                      current?.kind === 'image'
                        ? ({
                            ...current,
                            ...imageSourceSnapshotFields(displayed),
                          } as FilePreviewRequest)
                        : current,
                    )
                  }
                />
              </ImageGalleryScopeContext.Provider>
            </ImageGalleryContext.Provider>
          </AttachmentCollectionContext.Provider>
        </ChatSessionFileProvider>
      ) : preview ? (
        <TextLightbox
          filePath={preview.filePath}
          fileName={preview.fileName}
          triggerRef={preview.triggerRef}
          onClose={close}
          refreshToken={refreshToken}
          onRefreshed={handleRefreshed}
          changedBadge={changed ? <FileChangedBadge onClick={refresh} /> : undefined}
        />
      ) : null}
    </FilePreviewLightboxContext.Provider>
  );
}
