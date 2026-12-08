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
import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  findPluginFilePreviewCandidates,
  tryOpenLocalFileInPluginSidebar,
} from '@/features/right-sidebar/lib/openPluginFilePreview';
import * as filePreviewModule from '@/lib/filePreview';
import { makerChatStore, type ChatMessage } from '@/lib/makerChatStore';

import { ImageLightbox } from './ImageLightbox';
import { ImageGalleryContext, ImageGalleryScopeContext, type GalleryImage } from './ImageGalleryContext';
import { AttachmentCollectionContext, type AttachmentCollectionItem } from './AttachmentCollectionContext';
import { ChatSessionFileProvider, type ChatSessionFileContextValue, useChatSessionFile } from './ChatSessionFileContext';
import { TextLightbox } from './lazyPreviewLightboxes';
import { ToolPayloadLightbox, type ToolPayloadMode } from './ToolPayloadLightbox';

export type FilePreviewRequest =
  | {
      kind: 'image';
      sessionId: string | undefined;
      src: string;
      file: ChatSessionFileContextValue;
      images: readonly GalleryImage[] | null;
      scope: string | null;
      attachments: readonly AttachmentCollectionItem[] | null;
    }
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

export function FilePreviewLightboxProvider({ children }: { children?: ReactNode }) {
  const { workingDir, origin, localConfirmed, taskSidebarReachable, disableFileSidebar } = useChatSessionFile();
  const [preview, setPreview] = useState<FilePreviewRequest | null>(null);
  const [changed, setChanged] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);
  const changeGen = useRef(0);
  const refreshGen = useRef(0);
  const openGen = useRef(0);

  useEffect(() => {
    openGen.current += 1;
  }, [origin, localConfirmed, workingDir]);

  useEffect(() => subscribeDataOwnerGeneration(() => {
    openGen.current += 1;
  }), []);

  useEffect(() => () => {
    openGen.current += 1;
  }, []);

  const open = useCallback((request: FilePreviewRequest) => {
    filePreviewModule.cancelPendingSharedFileOpen?.();
    const gen = ++openGen.current;
    if (request.kind === 'document' && origin.kind === 'local' && localConfirmed === true) {
      const previewReq = {
        filePath: request.filePath,
        sessionId: request.sessionId,
        workingDir,
        origin,
        localConfirmed,
        taskSidebarReachable: taskSidebarReachable !== false && !disableFileSidebar,
      };
      if (findPluginFilePreviewCandidates(previewReq).length > 0) {
        void tryOpenLocalFileInPluginSidebar(previewReq, {
          isCancelled: () => openGen.current !== gen,
        }).then((handled) => {
          if (openGen.current !== gen) return;
          if (!handled) {
            setPreview(request);
            setChanged(false);
            setRefreshToken(0);
          }
        });
        return;
      }
    }
    setPreview(request);
    setChanged(false);
    setRefreshToken(0);
  }, [disableFileSidebar, localConfirmed, origin, taskSidebarReachable, workingDir]);

  const close = useCallback(() => {
    filePreviewModule.cancelPendingSharedFileOpen?.();
    openGen.current += 1;
    setPreview(null);
    setChanged(false);
  }, []);

  const refresh = useCallback(() => {
    refreshGen.current = changeGen.current;
    setRefreshToken((token) => token + 1);
  }, []);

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
      {children}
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
                <ImageLightbox src={preview.src} onClose={close} />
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
