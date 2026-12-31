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
      initialLine?: number;
      initialFragment?: string;
      triggerRef?: RefObject<HTMLElement | null>;
      file: ChatSessionFileContextValue;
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
  const hostFileContext = useChatSessionFile();
  const [preview, setPreview] = useState<FilePreviewRequest | null>(null);
  const [changed, setChanged] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);
  const changeGen = useRef(0);
  const refreshAttempt = useRef<{ token: number; changeGen: number | null }>({ token: 0, changeGen: null });

  const open = useCallback((request: FilePreviewRequest) => {
    refreshAttempt.current.changeGen = null;
    setPreview(request);
    setChanged(false);
    setRefreshToken(0);
  }, []);

  const close = useCallback(() => {
    refreshAttempt.current.changeGen = null;
    setPreview(null);
    setChanged(false);
  }, []);

  const refresh = useCallback(() => {
    const token = refreshAttempt.current.token + 1;
    refreshAttempt.current = { token, changeGen: changeGen.current };
    setRefreshToken(token);
  }, []);

  const handleRefreshed = useCallback((fresh: boolean, token?: number) => {
    const attempt = refreshAttempt.current;
    if (fresh && (token === undefined || token === attempt.token) && changeGen.current === attempt.changeGen) {
      setChanged(false);
    }
  }, []);

  const documentPath = preview?.kind === 'document' ? preview.filePath : null;
  const documentFileContext = useMemo<ChatSessionFileContextValue | null>(() => {
    if (preview?.kind !== 'document') return null;
    if (preview.file.sessionId === undefined || preview.file.sessionId !== hostFileContext.sessionId) {
      return preview.file;
    }
    return {
      ...hostFileContext,
      disableFileSidebar: preview.file.disableFileSidebar ?? hostFileContext.disableFileSidebar,
    };
  }, [preview, hostFileContext]);
  const documentWorkingDir = documentFileContext?.workingDir ?? hostFileContext.workingDir;

  useEffect(() => {
    const sessionId = preview?.sessionId;
    if (!sessionId || !documentPath) return;
    const target = absoluteToWorkdirRelative(documentPath, documentWorkingDir);
    if (!target) return;

    const inFlight = new Map<string, string[]>();
    const known = new Set<string>();
    for (const message of makerChatStore.getSnapshot(sessionId).messages) {
      known.add(message.clientId);
      const paths = editedPathsOfToolCall(message, documentWorkingDir);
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
          const paths = editedPathsOfToolCall(message, documentWorkingDir);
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
  }, [preview?.sessionId, documentPath, documentWorkingDir]);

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
        <ChatSessionFileProvider value={documentFileContext ?? preview.file}>
          <TextLightbox
            filePath={preview.filePath}
            fileName={preview.fileName}
            initialLine={preview.initialLine}
            initialFragment={preview.initialFragment}
            triggerRef={preview.triggerRef}
            onClose={close}
            refreshToken={refreshToken}
            onRefreshed={handleRefreshed}
            changedBadge={changed ? <FileChangedBadge onClick={refresh} /> : undefined}
          />
        </ChatSessionFileProvider>
      ) : null}
    </FilePreviewLightboxContext.Provider>
  );
}
