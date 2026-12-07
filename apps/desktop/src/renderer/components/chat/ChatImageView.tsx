/**
 * ChatImageView
 * ---------------------------------------------------------------------------
 * 聊天流里图片渲染的统一组件。把"用户上传图"和"agent 工具产物图"这两类
 * 视觉物收口到同一个组件,以后改样式 / 加交互(右键菜单、复制、reveal-in-folder
 * 等)只用改一处。
 *
 * variant 决定尺寸 + 边框,行为(click→ImageLightbox / error→placeholder /
 * draggable=false / hover opacity)完全一致:
 *   - 'user-attached': 用户附图。传 tileHeight 时(UserMessage 的 UserImageStrip)画成一行等高磁贴:
 *     高度按张数 176/132/104,宽度随比例夹在 0.7–2.4,长图顶部裁、横幅居中裁、小图在底色框里
 *     按原尺寸居中(见 @cindy/maker-shared/user-image-strip);不传时(群聊附件等)保持
 *     280×180 contain,高宽比 >3 时顶部预览 240×240。视觉上"附件"感,不抢主区域注意力。
 *   - 'tool-output':   agent 工具产出的图(art 出图、飞书拉图等),走 Markdown
 *     内嵌图同款规则 min(100%, 50vw, 480px) × min(40vh, 420px),带 tool-card
 *     border。消息流里只是预览(点开 lightbox 看全图),不该占掉半屏。
 *
 * lightbox state 自包含——每个 instance 自己 own 一个 ImageLightbox。
 * 因为 chat 流里同一时刻只可能开一个 lightbox(它会 lock 全局 scroll),所以
 * 让每个图自己管即可,父组件不用协调多个图共用一份 lightbox state。
 *
 * 唯一例外是 UserMessage 里的"Markdown 链接 → ImageLightbox" 路径,那是从
 * 文本链接触发的,没有对应的图片组件实例,只能由 UserMessage 自己保留一份
 * lightbox state——和这里的 self-owned lightbox 共存(两者不会同时弹,因为都
 * 走 ImageLightbox 的全局 scroll lock)。
 */

import { DownloadImageMenuItem } from '@/components/chat/DownloadImageMenuItem';
import {
  resolveUserImageTileGeometry,
  userImageTileMinWidth,
  type UserImageNaturalSize,
} from '@cindy/maker-shared/user-image-strip';
import { CHAT_FOCUS_CLASS } from './chatChrome';
import { useId, useRef, useState } from 'react';
import { Box, Copy, FolderOpen } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { Spinner } from '@/components/ui/spinner';
import { toast } from '@/lib/toast';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuFixedAnchor,
  DropdownMenuItem,
} from '@/components/ui/dropdown-menu';
import { extractIpcError } from '@/utils/ipcError';
import { ImageLightbox } from './ImageLightbox';
import type { GalleryOccurrence } from './ImageGalleryContext';
import { useImageClipboard } from './useImageClipboard';
import { ModelLightbox } from './ModelLightbox';
import { ImageMissingPlaceholder } from './ImageMissingPlaceholder';
import { ChatLoadingImage } from './ChatLoadingImage';
import { useRemoteMediaUrl } from '@/hooks/useRemoteMediaUrl';
import { useRemoteMediaErrorRetry } from '@/hooks/useRemoteMediaErrorRetry';
import { isRemoteMediaUrl } from '../../../shared/remoteMediaUrl';
import { useImageLoadFailure } from './useImageLoadFailure';
import type { ToolMediaModelFile } from './AgentActionRow';

/** A preview poster that opens the 3D viewer instead of the image viewer (not a gallery image). */
export function opensModelViewer(modelFile: ToolMediaModelFile | undefined): boolean {
  return Boolean(modelFile && ['GLB', 'GLTF'].includes(modelFile.format.toUpperCase()));
}

export type ChatImageVariant = 'user-attached' | 'tool-output';

/**
 * Remembered natural sizes of strip tiles, so a message scrolled back into view (or a
 * list row remounted) opens at its settled width instead of replaying placeholder →
 * real width. Bounded; the oldest entry is evicted first.
 */
const TILE_SIZE_MEMORY_LIMIT = 400;
const tileSizeMemory = new Map<string, UserImageNaturalSize>();

function rememberTileSize(src: string, size: UserImageNaturalSize): void {
  // Inline image bytes already live in the message; never retain them in a module cache.
  if (src.length > 512 || size.width <= 0 || size.height <= 0) return;
  tileSizeMemory.set(src, size);
  if (tileSizeMemory.size > TILE_SIZE_MEMORY_LIMIT) {
    const oldest = tileSizeMemory.keys().next().value;
    if (oldest !== undefined) tileSizeMemory.delete(oldest);
  }
}

interface ChatImageViewProps {
  src: string;
  recoverImage?: () => Promise<boolean>;
  resolveImage?: () => Promise<string>;
  filename: string;
  variant: ChatImageVariant;
  /**
   * 当这张图是一个 3D 模型任务的预览缩略图时,把对应模型文件的元数据传过来。
   * 设置后点击路由到 ModelLightbox(3D 查看器),右键菜单从默认的"复制图片 /
   * 打开图片所在目录"换成"打开模型 / 打开模型所在目录" — 操作的是模型文件
   * 本体(mivo fileId 懒下载 / cindy-media 总仓 GLB),不是预览图本身。
   * undefined 时菜单/行为完全不变,跟未引入这个 prop 之前等价。
   */
  modelFile?: ToolMediaModelFile;
  /**
   * 所在会话 id。远程(device-link)会话里图片字节在被控端,需把 src 改写成
   * cindy-remote-media:// 经 OSS 中转取;本地会话 / 不传 → 原样渲染。
   */
  sessionId?: string;
  /**
   * 非破坏性标注(历史带标注图):未烧录原图 url + 持久化矢量笔迹。两者齐备
   * 时,点击打开 lightbox 展示"原图 + 可编辑笔迹"(单张,可撤销旧笔迹后
   * 重新发送),而不是死的烧录位图。仅本地会话生效(远程媒体不改写此 url)。
   */
  annotationSourceUrl?: string;
  annotationStrokes?: Array<{ points: Array<{ x: number; y: number }> }>;
  /**
   * Which repeat of this image address the row shows (structuredImageOccurrence), so
   * the task image gallery opens at this copy when the row shows it more than once.
   */
  galleryOccurrence?: GalleryOccurrence;
  /**
   * Row height of the user image strip (`UserImageStrip`). When set on a 'user-attached'
   * image, it renders as a fixed-height tile whose width follows the image ratio (clamped
   * 0.7–2.4): tall screenshots crop from the top, banners from the sides, tiny images sit
   * at their own size in a soft well. The tile is the same size before, during and after
   * loading, and after a failure. Unset keeps the classic 280×180 attachment.
   */
  tileHeight?: number;
}

/** 各 variant 的尺寸/边框/className 规范集中在这里,以后调样式只用动这一处。 */
const VARIANT_STYLES: Record<
  ChatImageVariant,
  {
    style: React.CSSProperties;
    className: string;
  }
> = {
  'user-attached': {
    // 普通用户附图保持 contain 边界；长图在加载自然尺寸后使用顶部预览。
    style: { maxWidth: 280, maxHeight: 180 },
    className: 'rounded-xl object-contain cursor-pointer hover:opacity-90 transition-opacity',
  },
  'tool-output': {
    // 沿用 MarkdownRenderer 内嵌图规则,与飞书 doc 内嵌图、其他 agent 出图保持一致。
    // self-start: MessageStream 的 tool_media 包裹层是 flex-col(默认 stretch),
    // 竖图会被拉宽到 480px 后 object-contain 两侧留白(视觉上"图外黑边")——
    // 按自身宽高比渲染,maxWidth/maxHeight 仍然封顶。
    // maxWidth 三档:100% 相对消息列(右侧栏等把列压窄时跟随列宽缩,防溢出)、
    // 50vw 小窗口兜底、480px 大窗口封顶;50vw/40vh 都相对整个窗口,列宽约束
    // 只能靠 100% 这档提供。
    // maxHeight 双档:40vh 防竖图占掉半屏消息流、420px 防大显示器上跟着屏幕
    // 变大——消息流里只是预览,看细节走 lightbox 全屏。
    style: { maxWidth: 'min(100%, 50vw, 480px)', maxHeight: 'min(40vh, 420px)', height: 'auto' },
    className:
      'self-start rounded-xl border border-[var(--msg-tool-card-border)] object-contain cursor-pointer hover:opacity-90 transition-opacity',
  },
};

export function ChatImageView({
  src,
  recoverImage,
  resolveImage,
  filename,
  variant,
  modelFile,
  sessionId,
  annotationSourceUrl,
  annotationStrokes,
  galleryOccurrence,
  tileHeight,
}: ChatImageViewProps) {
  const { t } = useTranslation();
  // 远程会话改写到 cindy-remote-media://;本地会话原样。下游一律用 displaySrc(渲染 +
  // gallery + lightbox + 动作判定),保留远端归属。
  const displaySrc = useRemoteMediaUrl(src, sessionId);
  // 'image' = 2D 预览图 lightbox; 'model' = `<model-viewer>` 3D lightbox。
  // 同一个 state 槽位避免两种 lightbox 同时出现 (且统一受 scroll-lock 影响)。
  const [lightboxOpen, setLightboxOpen] = useState<{ kind: 'image' | 'model'; src?: string } | null>(null);
  const previewTriggerRef = useRef<HTMLImageElement>(null);
  const longImageHintId = useId();
  const [imageSize, setImageSize] = useState<{ src: string; width: number; height: number } | null>(null);
  const tile = variant === 'user-attached' && tileHeight !== undefined && tileHeight > 0;
  // Key the measurement by the resolved URL; a remounted tile starts from the remembered size.
  const tileSize = !tile
    ? null
    : imageSize?.src === displaySrc
      ? imageSize
      : displaySrc.length <= 512 ? tileSizeMemory.get(displaySrc) : null;
  const tileGeometry = tile ? resolveUserImageTileGeometry(tileSize, tileHeight) : null;
  const tileStyle: React.CSSProperties | undefined = tileGeometry
    ? {
        width: tileGeometry.width,
        height: tileGeometry.height,
        // A crowded row narrows each tile by up to a quarter before it scrolls sideways.
        minWidth: `min(100%, ${userImageTileMinWidth(tileGeometry.width, tileGeometry.height)}px)`,
        flex: '0 1 auto',
      }
    : undefined;
  // A tile crops any tall image, so it announces only the very long ones it used to
  // flag visually; the tile is too narrow for the overlay pill.
  const tileCropped = Boolean(
    tileGeometry?.anchor === 'top' && tileSize && tileSize.height / tileSize.width > 3,
  );
  // #6796: crop only the thumbnail; gallery, lightbox and clipboard retain displaySrc.
  // Key the measurement by the resolved URL so replacement/remote resolution cannot
  // temporarily apply the previous image's dimensions to a different attachment.
  const longImage =
    !tile && variant === 'user-attached' && !modelFile &&
    imageSize?.src === displaySrc && imageSize.width > 0 &&
    imageSize.height / imageSize.width > 3;
  const closePreview = () => {
    setLightboxOpen(null);
    previewTriggerRef.current?.focus({ preventScroll: true });
  };
  // Remote URLs retain bounded transport retries; local images share Markdown's
  // confirmed-missing diagnosis and focus/online retry, using the displayed URL.
  const { errored, onLoadError } = useRemoteMediaErrorRetry(displaySrc);
  const localFailure = useImageLoadFailure(displaySrc);
  const recoveryAttempted = useRef(false);
  const recoveryInFlight = useRef(false);
  function retryLocalImage() {
    if (!recoverImage || recoveryInFlight.current) return;
    recoveryInFlight.current = true;
    void recoverImage().then(recovered => { if (recovered) localFailure.retry(); }, () => undefined)
      .finally(() => { recoveryInFlight.current = false; });
  }
  const remote = isRemoteMediaUrl(displaySrc);
  const imageStatus = remote ? (errored ? 'unavailable' : null) : localFailure.status;
  // Right-click → 复制图片 / 打开图片所在目录. Mirrors MarkdownRenderer.LightboxImage
  // and ImageLightbox so user-attached 图和 assistant tool-output 图右键交互一致。
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  // 模型菜单项里某一项正在执行(下载 + open/reveal)时禁用整组菜单 — 模型
  // 第一次打开时需要从 mivo 拉文件,可能要 1-3 秒,菜单瞬时关闭看上去像
  // 没响应。pending 状态显示 spinner + 抑制重复点击。
  const [modelPending, setModelPending] = useState<'open' | 'reveal' | null>(null);

  const { canCopy, canReveal: canRevealInFolder, copyImage, revealImage } = useImageClipboard(displaySrc, resolveImage);

  if (imageStatus) {
    const placeholder = (
      <ImageMissingPlaceholder
        filename={filename}
        status={imageStatus}
        onRetry={remote ? undefined : recoverImage ? retryLocalImage : localFailure.canRetry ? localFailure.retry : undefined}
        compact={tile}
      />
    );
    // A failed tile keeps its place and height in the row instead of a 140px card.
    return tile ? (
      <span data-user-image-tile="" data-tile-state="failed" className="relative block" style={tileStyle}>
        {placeholder}
      </span>
    ) : placeholder;
  }

  const { style, className } = VARIANT_STYLES[variant];
  const tileImageStyle: React.CSSProperties | undefined = tileGeometry
    ? {
        position: 'absolute', inset: 0, width: '100%', height: '100%',
        objectFit: tileGeometry.fit === 'natural' ? 'scale-down' : 'cover',
        objectPosition: tileGeometry.anchor,
      }
    : undefined;
  const describedBy = longImage || tileCropped ? longImageHintId : undefined;

  const showMenu = modelFile !== undefined || canCopy || canRevealInFolder;

  async function handleCopyImage(): Promise<void> {
    setMenuPos(null);
    await copyImage();
  }

  async function handleRevealInFolder(): Promise<void> {
    setMenuPos(null);
    await revealImage();
  }

  async function handleModelAction(action: 'open' | 'reveal'): Promise<void> {
    if (!modelFile || modelPending) return;
    setModelPending(action);
    try {
      // 意识链路:GLB 已在媒体总仓,按 URL 解析本机文件即可,不依赖宿主
      // mivo key。open 的 IPC 失败以 throwIpcError 编码抛出,由 catch 统一 toast。
      if (action === 'open') {
        await window.electronAPI.openMediaWithDefaultApp({ url: modelFile.url });
      } else {
        const res = await window.electronAPI.showItemInFolder({ url: modelFile.url });
        if (!res.success) {
          toast.error(res.error ?? t('chat.media.openFolderFailed'));
        }
      }
    } catch (err) {
      // openMediaWithDefaultApp 走 throwIpcError 编码([CODE] message),按
      // 规则 13 用 extractIpcError 解码后展示;非 IPC 错误回退 i18n 兜底文案。
      toast.error(
        extractIpcError(err)?.message ??
          (action === 'open'
            ? t('chat.media.openModelFailed', 'Failed to open model')
            : t('chat.media.openFolderFailed')),
      );
    } finally {
      setModelPending(null);
      setMenuPos(null);
    }
  }

  return (
    <>
      <span
        className={
          tile
            ? cn(
                'relative block overflow-hidden rounded-xl bg-[var(--surface-chip)]',
                // Only the width settles once the size is known; the height never moves.
                'transition-[width,min-width] duration-[var(--motion-fast)] ease-[var(--motion-ease-out)] motion-reduce:transition-none',
              )
            : longImage ? 'relative inline-flex min-w-0 max-w-full' : 'contents'
        }
        style={tile ? tileStyle : longImage ? { width: 240, aspectRatio: '1' } : undefined}
        {...(tileGeometry
          ? { 'data-user-image-tile': '', 'data-tile-fit': tileGeometry.fit, 'data-tile-anchor': tileGeometry.anchor }
          : {})}
      >
        <ChatLoadingImage
          ref={previewTriggerRef}
          src={displaySrc}
          alt={filename}
          placeholderClassName={tile ? 'absolute inset-0' : undefined}
          style={tileImageStyle ?? (longImage ? {
            position: 'absolute', inset: 0,
            width: '100%', height: '100%',
            objectFit: 'cover', objectPosition: 'top',
          } : style)}
          aria-describedby={describedBy}
          onLoad={(event) => {
            recoveryAttempted.current = false;
            const image = event.currentTarget;
            if (!image.isConnected) return;
            const size = { width: image.naturalWidth, height: image.naturalHeight };
            if (tile) rememberTileSize(displaySrc, size);
            setImageSize({ src: displaySrc, ...size });
          }}
          className={tile
            ? 'cursor-pointer rounded-xl hover:opacity-90 transition-opacity motion-reduce:transition-none'
            : cn(className, CHAT_FOCUS_CLASS, 'motion-reduce:transition-none')}
          role="button"
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              event.currentTarget.click();
            }
          }}
          draggable={false}
          // 会话内翻图的数据源:lightbox 打开后会扫描所有带此属性的图,按 DOM
          // 顺序拼成可左右翻页的列表。见 ImageLightbox.collectGallery。
          data-gallery-src={displaySrc}
          // 3D 模型预览图 → 弹 ModelLightbox 直接渲真模型;普通图 → 走 ImageLightbox。
          // model-viewer 只原生支持 glTF/GLB,非此两者退回 2D 预览,
          // 用户仍可右键 "打开模型" 用系统程序打开。
          onClick={() => {
            const next = opensModelViewer(modelFile) ? 'model' : 'image';
            // 打 image lightbox 前,在被点的这张图上做个临时标记,让 lightbox
            // 精确定位到用户点的这张(而不是按 src 搜到的第一张)。model 路径
            // 不进 gallery,不标记。
            if (resolveImage) {
              void resolveImage().then(resolved => setLightboxOpen({ kind: next, src: resolved }), () => undefined);
            } else setLightboxOpen({ kind: next });
          }}
          onContextMenu={(e) => {
            if (!showMenu) return;
            e.preventDefault();
            e.stopPropagation();
            setMenuPos({ x: e.clientX, y: e.clientY });
          }}
          onError={remote ? onLoadError : () => {
            localFailure.onError();
            if (!recoverImage || recoveryAttempted.current) return;
            recoveryAttempted.current = true;
            retryLocalImage();
          }}
        />
        {longImage && (
          <span
            id={longImageHintId}
            data-share-exclude
            className="pointer-events-none absolute bottom-2 left-2 right-2 w-fit max-w-[calc(100%_-_16px)] rounded-full bg-[var(--surface-elevated)] px-2 py-1 text-12 leading-[1.33] text-[var(--text-primary)]"
          >
            {t('chat.media.longImagePreview')}
          </span>
        )}
        {tileCropped && (
          <span id={longImageHintId} data-share-exclude className="sr-only">
            {t('chat.media.longImagePreview')}
          </span>
        )}
      </span>
      {showMenu ? (
        <DropdownMenu
          open={menuPos !== null}
          onOpenChange={(open) => {
            // 下载/打开 in-flight 时不允许外部关闭菜单,避免用户以为没生效。
            if (!open && modelPending) return;
            if (!open) setMenuPos(null);
          }}
        >
          <DropdownMenuFixedAnchor x={menuPos?.x ?? 0} y={menuPos?.y ?? 0} />
          <DropdownMenuContent align="start" sideOffset={2}>
            <DownloadImageMenuItem src={displaySrc} resolveSrc={resolveImage} />
            {modelFile ? (
              <>
                <DropdownMenuItem
                  disabled={modelPending !== null}
                  onSelect={(e) => {
                    // 阻止 Radix 默认的 close-on-select,等下载完成再关菜单。
                    e.preventDefault();
                    void handleModelAction('open');
                  }}
                >
                  {modelPending === 'open' ? (
                    <Spinner size={16} className="mr-2" />
                  ) : (
                    <Box className="mr-2 h-4 w-4" />
                  )}
                  {t('chat.media.openModel', 'Open model')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={modelPending !== null}
                  onSelect={(e) => {
                    e.preventDefault();
                    void handleModelAction('reveal');
                  }}
                >
                  {modelPending === 'reveal' ? (
                    <Spinner size={16} className="mr-2" />
                  ) : (
                    <FolderOpen className="mr-2 h-4 w-4" />
                  )}
                  {t('chat.media.revealModel', 'Reveal model in folder')}
                </DropdownMenuItem>
              </>
            ) : (
              <>
                {canCopy && (
                  <DropdownMenuItem onClick={handleCopyImage}>
                    <Copy className="mr-2 h-4 w-4" />
                    {t('chat.media.copyImage')}
                  </DropdownMenuItem>
                )}
                {canRevealInFolder && (
                  <DropdownMenuItem onClick={handleRevealInFolder}>
                    <FolderOpen className="mr-2 h-4 w-4" />
                    {t('chat.media.revealImage')}
                  </DropdownMenuItem>
                )}
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {lightboxOpen?.kind === 'image' &&
        (annotationSourceUrl && annotationStrokes?.length && displaySrc === src ? (
          // 历史带标注图的再编辑视图:打开未烧录原图 + 持久化笔迹(可撤销/
          // 续画,出口是"发送到对话"生成新消息)。displaySrc !== src 说明是
          // 远程会话改写,原图在被控端拿不到,退回普通烧录图预览。
          // 画廊按烧录图(annotationFallbackSrc)定位,翻页照常;不在画廊里时单张展示。
          // 原图若已被清理,lightbox 退回烧录图(annotationFallbackSrc)供查看 / 叠加新标。
          <ImageLightbox
            filename={filename}
            src={annotationSourceUrl}
            initialStrokes={annotationStrokes}
            annotationFallbackSrc={displaySrc}
            galleryOccurrence={galleryOccurrence}
            enableGallery
            onClose={closePreview}
          />
        ) : (
          <ImageLightbox
            filename={filename}
            src={lightboxOpen.src ?? displaySrc}
            resolveOpeningSource={recoverImage ? resolveImage : undefined}
            galleryOccurrence={galleryOccurrence}
            enableGallery
            onClose={closePreview}
          />
        ))}
      {lightboxOpen?.kind === 'model' && modelFile && (
        <ModelLightbox
          source={{ kind: 'blob', url: modelFile.url, poster: displaySrc }}
          onClose={closePreview}
        />
      )}
    </>
  );
}
