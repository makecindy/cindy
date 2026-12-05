/**
 * FilePreviewLightboxHost — 文件预览浮层的会话级宿主(issue #12851)。
 *
 * 预览原本是 AgentActionRow 的局部 state:那一行被卸载,浮层跟着消失 ——
 * 运行中的实时预览区收起、「最近 3 条」把旧行挤出、work group 换 key 重挂,
 * 都会让用户正看着的文件预览凭空不见(用户并没有点关闭)。
 *
 * 预览属于「用户正在看这个文件」这件事,不属于任何一行工具,所以提升到这里:
 * 宿主挂在 MessageStream 顶层,上面三条卸载路径都碰不到它。
 *
 * 「文件已变更」角标也挂在同一个宿主:Agent 在预览期间改了正在看的文件时只提示,
 * 不自动换内容(正在读的内容不该被突然替换),用户点一下才重新读。
 *
 * 提示只在编辑**执行完**之后出现:工具调用(tool_use)发出时文件还没写,权限确认或
 * 慢执行都可能拖很久,那时提示「文件已变更」会让用户读到旧内容;等对应的执行结果
 * (tool_result)到达才算这次编辑落地。
 *
 * 图片预览保留打开时的消息图集、附件集合与文件来源。
 */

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

/** 一次「打开文件预览」的请求。 */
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
      /** 会话 id:决定「文件已变更」看哪个会话的消息。 */
      sessionId: string | undefined;
      /** 预览文件的绝对路径。 */
      filePath: string;
      /** 工具栏显示名;缺省用路径 basename。 */
      fileName?: string;
      /** 关闭后焦点回到的入口元素。 */
      triggerRef?: RefObject<HTMLElement | null>;
    }
  | {
      kind: 'diff';
      sessionId: string | undefined;
      /** 文件改动 diff(Edit / Write / file_change 工具产出)。 */
      payload: ToolPayloadMode;
      triggerRef?: RefObject<HTMLElement | null>;
    };

interface FilePreviewLightboxContextValue {
  open(request: FilePreviewRequest): void;
}

const FilePreviewLightboxContext = createContext<FilePreviewLightboxContextValue | null>(null);

/**
 * 消费入口:没有宿主时为 null —— 调用方保留自己就地渲染的退路,
 * 不因为宿主缺席就失去「点开文件」的能力。
 */
export function useFilePreviewLightbox(): FilePreviewLightboxContextValue | null {
  return useContext(FilePreviewLightboxContext);
}

/** 预览期间文件被改动时的提示:点一下才刷新内容。 */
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

/**
 * 宿主组件:持有「当前打开的预览」,并在 Agent 改动该文件时给出提示。
 *
 * 挂在 MessageStream 顶层(会话文件上下文之内),所以远程会话的文件来源与
 * 工作目录都跟着会话走,浮层内容与右侧栏文件浏览器一致。
 */
export function FilePreviewLightboxProvider({ children, messageStreamId = null }: { children?: ReactNode; messageStreamId?: string | null }) {
  const { workingDir } = useChatSessionFile();
  const [preview, setPreview] = useState<FilePreviewRequest | null>(null);
  const previewRef = useRef<FilePreviewRequest | null>(null);
  previewRef.current = preview;
  const imageLeaveGuardRef = useRef<PreviewLeaveGuard | null>(null);
  // `undefined` = no later request, `null` = close requested during a guard.
  const pendingPreviewRef = useRef<FilePreviewRequest | null | undefined>(undefined);
  const guardInFlightRef = useRef(false);
  const [changed, setChanged] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);
  // 变化代次:每检测到一次新的文件变化 +1。
  // 刷新开始时记下当时的代次,刷新完成后只有代次没变才收提示 —— 刷新在途时又来了
  // 新变化,取到的还是旧版本,提示必须留着让用户能再点一次。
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
      // While a leave guard is settling, every later request (including image
      // retargets and close) queues; only the newest one is applied.
      if (guardInFlightRef.current) {
        pendingPreviewRef.current = request;
        return;
      }
      if (documentHostBlocked()) return;
      // Switching away from an image unmounts ImageLightbox. Settle its
      // annotation leave guard first so unsaved strokes are not silently lost.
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
            // A later image request can retarget the still-mounted viewer; a
            // queued close still closes it. Cancelled non-image switches drop.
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
    // 只递增加计数,不在这里清提示:刷新可能只拿到历史副本(远端不可达)或直接失败,
    // 那时提示要留着,用户才能再点一次 —— 清了就再也看不到「视图不是最新的」。
    refreshGen.current = changeGen.current;
    setRefreshToken((token) => token + 1);
  }, [documentHostBlocked]);

  // 预览真的换成了最新内容才收起提示(issue #12851)。
  // 代次对不上 = 刷新在途时又来了新变化:面板里的还是旧版本,提示留着。
  const handleRefreshed = useCallback((fresh: boolean) => {
    if (fresh && changeGen.current === refreshGen.current) setChanged(false);
  }, []);

  // 只有文稿预览有「文件已变更」这回事(diff 是打开瞬间的快照)。
  const documentPath = preview?.kind === 'document' ? preview.filePath : null;

  // 预览期间 Agent 改了正在看的文件 → 只提示,不自动换内容。
  useEffect(() => {
    const sessionId = preview?.sessionId;
    if (!sessionId || !documentPath) return;
    const target = absoluteToWorkdirRelative(documentPath, workingDir);
    if (!target) return;

    // 打开预览时已经在执行的编辑:先记下,等执行结果到达(文件真的写完)再提示。
    const inFlight = new Map<string, string[]>();
    const known = new Set<string>();
    for (const message of makerChatStore.getSnapshot(sessionId).messages) {
      known.add(message.clientId);
      const paths = editedPathsOfToolCall(message, workingDir);
      if (paths.length && message.toolUseId) inFlight.set(message.toolUseId, paths);
    }

    const check = () => {
      const messages = makerChatStore.getSnapshot(sessionId).messages;
      // 流式期间新消息追加在尾部:从尾往前扫到已知 id 为止,只看新增量。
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
          // 编辑工具发起了,但文件还没写完(权限确认 / 慢执行都可能拖很久)。
          const paths = editedPathsOfToolCall(message, workingDir);
          if (paths.length && message.toolUseId) inFlight.set(message.toolUseId, paths);
          continue;
        }
        // 编辑完成的信号是执行结果(tool_result):Claude / PI 都在执行结束时才发它。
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
