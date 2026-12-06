import { usePreviewFocusReturn } from './PreviewChrome';
/**
 * ImageLightbox
 * ---------------------------------------------------------------------------
 * 通过 React Portal 渲染的非模态图片预览浮窗。
 *
 * - 外壳：默认贴右的可拖动浮窗,可调尺寸,也能贴左或居中展开;背景对话保持可见、
 *   可滚动、可选中、可复制。共享 PreviewChrome 的其它查看器仍用原来的模态外壳。
 * - 图片：按浮窗可用宽高 `object-fit: contain`,不再固定四边 40px 全屏铺满。
 * - 缩放/平移(手势数学共用 `lightboxGestures`,与 MermaidLightbox 同一套):
 *   - 各平台一致:触控板双指捏合(macOS、Windows 精密触摸板的 pinch 都由 Chromium
 *     合成为带 ctrlKey 的 wheel 事件)/ Ctrl(⌘)+滚轮 / 鼠标滚轮 → 以光标为焦点缩放;
 *     触控板双指滑动在放大后平移,适配态不响应。鼠标还是触控板按事件特征推断
 *     (见 lightboxGestures.classifyWheelSample),判不准时按鼠标处理(缩放)。
 *   - 双击图片:1x ↔ 2x 切换(以双击点为焦点)。
 *   - 放大后左键拖拽平移;松手时若拖动超过阈值,该次 click 不触发关闭。
 *   - 键盘 +/- 步进缩放,0 重置。翻页(←/→ 或箭头按钮)时视口自动重置。
 *   - 缩放范围 1x(适配窗口)~ 8x,图片不缩到比适配尺寸更小。
 * - 关闭：关闭按钮或由最上层浮窗消费的 Esc。点击预览窗内空白背景仍关闭;点击背景对话不会关闭,
 *   以便选中/复制消息。点击图片本身**不再**关闭(为双击缩放让路)。
 * - 媒体动作(对齐手机版 lightbox 的功能集,底部胶囊操作栏 + 右键菜单双入口):
 *   复制图片 / 打开所在目录(右键) / 用默认应用打开 / 另存为 / 发送到对话。
 *   可用性按 src scheme 分层,见 `mediaActionCapabilities`:本地源
 *   (xdt-image:// / cindy-media:// / xdt-file://)全量;http(s)、data:image 与
 *   cindy-remote-media 的字节动作共用安全取件和原生剪贴板入口;目录定位仅
 *   用于真实本机文件或可定位的远端工作目录。其它 scheme 只读预览。
 * - 发送到对话:经 `media:cache-for-session` 为当前会话复制一份新缓存,再合入
 *   composerDraftStore(与手机版语义一致——加入输入框附件托盘,不直接发消息)。
 *   当前会话 id 来自 ChatSessionFileContext(portal 不断 context 链);聊天流外
 *   复用本组件(文件浏览器 / 输入框预览)拿到默认值 undefined,不显示该动作。
 * - 标注模式(笔按钮 / autoAnnotate / 托盘编辑):Pointer Events 落笔(鼠标、触屏、
 *   笔统一,pointer capture 保证移出图片仍能收尾),绘制中不经 React 重渲染;
 *   ⌘/Ctrl+Z 撤销、⇧⌘Z / Ctrl+Shift+Z(非 mac 另有 Ctrl+Y)重做;放大后按住 Space
 *   或中键拖拽平移;Esc / X 放弃——笔迹偏离基线时先经统一确认框确认。
 * - 右键：菜单关闭后的同一次背景点击不能顺带关闭 lightbox,见 `lastMenuCloseAt`。
 * - 动画：200ms 透明度淡入淡出。
 * - 焦点：打开时把焦点移入浮窗,但不圈禁 Tab;重新操作图片/标题栏会取回键盘焦点,
 *   卸载时还给打开前的焦点元素。
 * - 换图：宿主把 `src` 指向新图时先走同一套未保存标注确认,再以新源重建内容;
 *   复制、另存、发送到对话始终指向当前显示的图。
 * - 未保存标注：每笔提交、撤销、重做或放弃都立即写回待发附件草稿;发送/清空
 *   托盘或卸载浮窗都不会只剩 viewer-local 笔迹,背景交互无需临时守卫。
 * - 背景滚动：不锁定 `[data-scroll-container]`,预览窗之外的聊天仍可滚动。
 * - 关闭按钮：标题栏常驻关闭按钮,避免非模态浮窗只能靠 Esc 退出。
 * - 会话画廊：`enableGallery` 开启后，可用 ←/→ 或屏幕箭头在会话图片间翻页，并显示
 *   “n / 总数”计数。列表来自 `ImageGalleryContext`(任务里是 MessageStream 从已加载
 *   历史派生的全部图片，跨回合)；起始位置见 `galleryOpeningIndex`。不在列表里的
 *   图退回单张预览。
 */

import { saveImageAs } from './DownloadImageMenuItem';
import { useImageClipboard } from './useImageClipboard';
import {
  useImagePreviewWindow,
  type PreviewDockMode,
  type PreviewResizeDirection,
  type PreviewWindowMode,
} from './imagePreviewWindow';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FocusScope } from '@radix-ui/react-focus-scope';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import {
  Minus,
  Plus,
  Maximize,
  Maximize2,
  Grip,
  PanelLeft,
  PanelRight,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Globe,
  MessageSquarePlus,
  Pen,
  Redo2,
  Undo2,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';
import { isEditableKeyboardTarget } from '@/lib/editableKeyboardTarget';
import {
  activateLightboxLayer,
  isLightboxCovered,
  lightboxOwnsShortcutTarget,
  useLightboxLayerPresence,
} from '@/lib/lightboxLayer';
import { extractIpcError } from '@/utils/ipcError';
import { getMimeType, extractExt, type AttachedFile } from '@/lib/fileTypes';
import {
  blobToDataUrl,
  burnInAnnotations,
  isImageBytesReachable,
  loadImageSourceBase64,
} from '@/lib/annotationBurnIn';
import { parseRemoteMediaUrl } from '../../../shared/remoteMediaUrl';
import { toWorkdirRel } from '../../../shared/workdirPath';
import { openFileInSidebarFileBrowser } from '@/features/right-sidebar/lib/openInSidebarFileBrowser';
import { useSidebarTargetSessionId } from '@/features/cc-agent/embeddedSessionNavigation';
import {
  extendDraftSvgPath,
  normalizePoint,
  shouldAppendPoint,
  type AnnotationStroke,
  type DraftSvgPathCache,
} from './lightboxAnnotations';
import {
  INTERRUPTED_STROKE_DISCARD_SCREEN_PX,
  annotationStrokeScreenLength,
} from '@cindy/maker-shared/image-annotation';
import { AnnotationStrokesSvg, type AnnotationDraftPathRefs } from './AnnotationStrokesSvg';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { flushDraft, getDraft, saveDraft } from '@/lib/composerDraftStore';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useChatSessionFile } from './ChatSessionFileContext';
import {
  LIGHTBOX_MAX_SCALE,
  LIGHTBOX_WHEEL_IDLE_MS,
  LIGHTBOX_ZOOM_STEP,
  clampScale,
  createWheelSourceTracker,
  imageLightboxWheelIntent,
  type LightboxViewport,
  normalizeWheelDelta,
  wheelZoomFactor,
  zoomAtPoint,
} from './lightboxGestures';
import {
  galleryOpeningByTarget,
  galleryOpeningIndex,
  ImageGalleryContext,
  ImageGalleryScopeContext,
  type GalleryImage,
  type GalleryOccurrence,
} from './ImageGalleryContext';
import { containImageSize } from './imageDisplaySize';
import { useWorkspaceMediaPath } from './useWorkspaceMediaPath';
import {
  ActivePreviewCollection,
  AttachmentCollectionPreview,
  type CollectionImageProps,
  type PreviewLeaveGuard,
  type PreviewLeaveOutcome,
} from './AttachmentCollection';
import {
  AttachmentCollectionContext,
  MessageStreamPreviewRowScope,
  MessageStreamPreviewScope,
  PersistentWorkGroupPreviewScope,
  PreviewHostScope,
  WorkGroupPreviewAncestors,
  WorkGroupPreviewScope,
  normalizedLiveCollectionItem,
  readOnlyCollectionItem,
  type AttachmentCollectionItem,
} from './AttachmentCollectionContext';
import {
  PREVIEW_PANEL_CLASS,
  PreviewHeader,
  PreviewFooter,
  PreviewButton as LightboxToolbarButton,
} from './PreviewChrome';
import { previewAdjacentIndex, previewSourceName } from '@cindy/maker-shared/attachment-preview';
import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';

/** 图片不允许缩得比"适配窗口"更小,所以下限是 1 而不是共享常量的 0.2。 */
const IMAGE_MIN_SCALE = 1;
/** 双击放大的目标倍率(再次双击回到适配)。 */
const IMAGE_DOUBLE_CLICK_SCALE = 2;
/** 拖拽平移的位移阈值(px):超过则视为拖拽手势,松手后的 click 不关闭 lightbox。 */
const DRAG_CLICK_SUPPRESS_PX = 4;
/** 视口初始态:适配窗口、无平移。 */
const FIT_VIEWPORT: LightboxViewport = { scale: 1, tx: 0, ty: 0 };

const log = createLogger('ImageLightbox');

/** 新文案用稳定 key + 内联默认值,多语由 LQA 后续补齐。 */
const DOCK_ACTIONS = [
  {
    mode: 'left',
    key: 'chat.lightbox.dockLeft',
    defaultValue: 'Dock preview left',
    Icon: PanelLeft,
  },
  {
    mode: 'right',
    key: 'chat.lightbox.dockRight',
    defaultValue: 'Dock preview right',
    Icon: PanelRight,
  },
  {
    mode: 'center',
    key: 'chat.lightbox.expandPreview',
    defaultValue: 'Expand preview',
    Icon: Maximize2,
  },
] as const satisfies ReadonlyArray<{
  mode: PreviewDockMode;
  key: string;
  defaultValue: string;
  Icon: typeof PanelLeft;
}>;

function ImagePreviewWindowActions({
  mode,
  onDock,
}: {
  mode: PreviewWindowMode;
  onDock: (mode: PreviewDockMode) => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      {DOCK_ACTIONS.map(({ mode: actionMode, key, defaultValue, Icon }) => {
        const label = t(key, { defaultValue });
        const active = mode === actionMode;
        return (
          <Tip key={key} text={label}>
            <Button
              type="button"
              size="md"
              variant={active ? 'primary' : 'secondary'}
              tone={active ? 'default' : 'quiet'}
              aria-label={label}
              aria-pressed={active}
              data-preview-dock={actionMode}
              className="w-8 px-0"
              style={WINDOW_NO_DRAG_STYLE}
              onClick={() => onDock(actionMode)}
            >
              <Icon className="h-4 w-4" />
            </Button>
          </Tip>
        );
      })}
    </>
  );
}

/** A save/send commits one frozen stroke snapshot; a newer editor must re-settle its leave. */
type AnnotationSaveOutcome = 'applied' | 'failed' | 'resettle';

function ImagePreviewResizeHandle({
  onResizeStart,
}: {
  onResizeStart: (
    clientX: number,
    clientY: number,
    pointerId: number,
    direction: PreviewResizeDirection,
    target: EventTarget | null,
  ) => void;
}) {
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: 仅承接调整浮窗尺寸的指针手势;键盘用户用停靠按钮。
    <div
      aria-hidden
      data-preview-resize-handle="se"
      style={{
        position: 'absolute',
        right: 0,
        bottom: 0,
        zIndex: 20,
        width: 20,
        height: 20,
        display: 'flex',
        alignItems: 'flex-end',
        justifyContent: 'flex-end',
        padding: 2,
        color: 'var(--text-tertiary)',
        cursor: 'nwse-resize',
        touchAction: 'none',
        ...WINDOW_NO_DRAG_STYLE,
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        onResizeStart(event.clientX, event.clientY, event.pointerId, 'se', event.currentTarget);
      }}
      onClick={(event) => event.stopPropagation()}
    >
      <Grip className="h-3 w-3" />
    </div>
  );
}

/** 标注层与图片盒严格同尺寸;事件由 transform 容器接管。 */
const ANNOTATION_OVERLAY_STYLE: React.CSSProperties = {
  position: 'absolute',
  inset: 0,
  width: '100%',
  height: '100%',
  pointerEvents: 'none',
};

const EMPTY_STROKES: readonly AnnotationStroke[] = [];

/**
 * 画廊项可编辑的持久化笔迹:原图(annotationSourceUrl)与笔迹成对存在、且原图
 * 未被判定丢失时才返回笔迹;否则返回空(显示烧录图本身,在其上叠新标)。
 */
function editableItemStrokes(
  item: GalleryImage | undefined,
  failedSources: ReadonlySet<string>,
): readonly AnnotationStroke[] {
  if (!item?.annotationSourceUrl || !item.annotationStrokes?.length) return EMPTY_STROKES;
  return failedSources.has(item.annotationSourceUrl) ? EMPTY_STROKES : item.annotationStrokes;
}

/**
 * 标注模式下 Space 按住 = 平移修饰键;但焦点在可编辑控件或按钮类控件上时让位
 * (Space 在按钮上是激活键,键盘用户仍需用它操作工具栏 / 确认框)。
 */
function isSpacePanExemptTarget(target: EventTarget | null): boolean {
  if (isEditableKeyboardTarget(target)) return true;
  return (
    target instanceof Element &&
    target.closest('button, a[href], [role="button"], [role="menuitem"], [role="checkbox"]') !==
      null
  );
}

/** 标题栏的按钮、菜单与文件名区域:只有非交互区才启动"拖整个预览窗"。 */
function isPreviewHeaderInteractiveTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest(
      'button, a[href], input, textarea, select, [role="button"], [role="menuitem"], [data-preview-drag-handle-ignore]',
    ) !== null
  );
}

function isMacPlatform(): boolean {
  return typeof window !== 'undefined' && window.electronAPI?.platform === 'darwin';
}

interface ImageLightboxProps {
  trackPresence?: boolean;
  src: string;
  filename?: string;
  onClose: () => void;
  /**
   * Stable identity of the clicked gallery item. Needed when the source lives
   * inside an iframe, where the host DOM active-marker fallback cannot reach.
   */
  galleryId?: string;
  /** Markdown destination of a reply image; matches the gallery entry when the
   * rendered address was resolved differently. */
  galleryTarget?: string;
  /** Which repeat of `galleryTarget` was clicked when a reply shows it more than once. */
  galleryOccurrence?: GalleryOccurrence;
  /**
   * 会话内翻图。开启后,lightbox 提供左右箭头 + ←/→ 键盘翻页 + "n / 总数" 计数,
   * 在当前会话已加载的所有图片间切换(不限于同一条消息或同一回合)。
   *
   * 图片列表取 `ImageGalleryContext` 下发的列表(由 MessageStream 从未裁剪的
   * allRenderItems 派生),计数立刻覆盖整个已加载历史、也能直接翻到渲染窗口之外
   * 的早期图。`src` 是打开时显示的那张,与所在消息一起定位起始位置。
   * 打开后列表固定,新到的消息不会插入。
   *
   * 不传(默认 false)时行为和以前完全一致——只显示单张 `src`,无翻页 UI。
   * 这样上传预览条 / 输入框预览 / 文件浏览器等非会话场景不受影响。
   */
  enableGallery?: boolean;
  /**
   * "发送到对话"的目标会话。聊天流内不用传(从 ChatSessionFileContext 取);
   * 聊天流外的宿主(文件浏览器等)不在 provider 内,通过这个 prop 显式指定。
   * 两者都拿不到时不显示"发送到对话"。
   */
  sessionId?: string;
  /**
   * 托盘附件的"标注编辑"模式(非破坏性标注):调用方传入已有笔迹,lightbox
   * 打开即显示"原图 + 矢量笔迹",可继续画、也可撤销之前保存的笔迹。标注
   * 工具栏的出口从"发送到对话"换成"保存"——烧录结果经 onSave 交回调用方
   * 替换托盘附件;笔迹全部撤光时 onSave 收到空 strokes,调用方恢复原图。
   * 传入本 prop 时 src 应是**未烧录的原图**(annotationSourceUrl)。
   */
  annotationEdit?: {
    initialStrokes?: readonly AnnotationStroke[];
    /** 每笔提交、撤销、重做或放弃都先写回附件草稿;发送/清空托盘不会只剩浮窗里的笔迹。 */
    onDraftChange?: (result: { strokes: AnnotationStroke[] }) => void;
    /** 保存 = 只回传矢量笔迹(空数组 = 撤光恢复原图)。惰性烧录:位图在
     *  发送消息时才由 materializeAnnotatedAttachmentsForSend 统一生成。 */
    onSave: (result: { strokes: AnnotationStroke[] }) => void | Promise<void>;
  };
  /**
   * 打开时预置的笔迹(历史带标注图的"再编辑"场景:src 传未烧录原图,这里传
   * 持久化的笔迹)。与 annotationEdit 互斥使用;出口仍是"发送到对话"。
   */
  initialStrokes?: readonly AnnotationStroke[];
  /**
   * 与 initialStrokes 配套:该标注图的**烧录图** url。未烧录原图(src)加载失败
   * (原图缓存已被清理)时退回显示烧录图、清空预置笔迹——用户仍能查看并在其上
   * 叠加新标注,而不是提示"图片已丢失"后直接关闭(imageRef 注释的降级语义)。
   */
  annotationFallbackSrc?: string;
  /**
   * 打开即进入标注模式(等价于用户点了笔按钮)。「Mermaid/表格/公式 → 标注」
   * 这类"光栅化后直奔涂画"的入口用它省一次点击;默认 false 不影响既有场景。
   */
  autoAnnotate?: boolean;
  /** When the attachment owner cannot accept updates, the preview must stay read-only. */
  annotationDisabled?: boolean;
  /** Stable attachment ID used to select the initial item in a collection. */
  initialItemId?: string;
  /** Distinct identity for a host open request; re-opening the same source must settle again. */
  requestId?: number;
  /** Called when a source-retarget leave is rejected; hosts must restore their request to the displayed source snapshot. */
  onSourceChangeCancelled?: (displayed: ImageSourceSnapshot) => void;
  /** External preview hosts settle this guard before unmounting the image viewer. */
  leaveGuardRef?: { current: PreviewLeaveGuard | null };
  /**
   * Internal collection bridge: non-initial collection pages share the outer
   * host-source settlement state so a pending retarget suppresses close and is
   * settled when their independent annotation save completes.
   */
  pendingSourceRef?: { current: ImageSourceSnapshot | null };
  onLeaveSettled?: () => void;
}

/** Source fields frozen until the mounted content accepts them. */
export type ImageSourceSnapshot = Omit<
  ImageLightboxProps,
  | 'onClose'
  | 'onSourceChangeCancelled'
  | 'leaveGuardRef'
  | 'initialItemId'
  | 'pendingSourceRef'
  | 'onLeaveSettled'
  | 'trackPresence'
>;

function sourceSnapshotFromProps({
  onClose,
  onSourceChangeCancelled,
  leaveGuardRef,
  initialItemId,
  pendingSourceRef,
  onLeaveSettled,
  trackPresence,
  ...source
}: ImageLightboxProps): ImageSourceSnapshot {
  void onClose;
  void onSourceChangeCancelled;
  void leaveGuardRef;
  void initialItemId;
  void pendingSourceRef;
  void onLeaveSettled;
  void trackPresence;
  return source;
}

/** Immutable host identity only; draft strokes are owned by the mounted content. */
function imageSourceKey(source: ImageSourceSnapshot): string {
  return JSON.stringify([
    source.src,
    source.requestId ?? null,
    source.sessionId ?? null,
    source.filename ?? null,
    source.galleryId ?? null,
    source.galleryTarget ?? null,
    source.galleryOccurrence ?? null,
    source.enableGallery ?? false,
    source.annotationFallbackSrc ?? null,
    source.autoAnnotate ?? false,
  ]);
}

/** Freeze the collection that actually contains the accepted source. */
function collectionForSource(
  source: ImageSourceSnapshot,
  collection: readonly AttachmentCollectionItem[] | null,
): readonly AttachmentCollectionItem[] | null {
  const openingSource = source.annotationFallbackSrc ?? source.src;
  return collection &&
    collection.length > 1 &&
    collection.some((item) => item.source === openingSource)
    ? collection
    : null;
}

/** Single projection used by hosts to restore the displayed source identity after a rejected retarget. */
export function imageSourceSnapshotFields(displayed: ImageSourceSnapshot): {
  src: string;
  requestId?: number;
  sessionId?: string;
  filename?: string;
  galleryId?: string;
  galleryTarget?: string;
  galleryOccurrence?: GalleryOccurrence;
  enableGallery?: boolean;
  annotationFallbackSrc?: string;
  autoAnnotate?: boolean;
  annotationDisabled?: boolean;
} {
  return {
    src: displayed.src,
    requestId: displayed.requestId,
    sessionId: displayed.sessionId,
    filename: displayed.filename,
    galleryId: displayed.galleryId,
    galleryTarget: displayed.galleryTarget,
    galleryOccurrence: displayed.galleryOccurrence,
    enableGallery: displayed.enableGallery,
    annotationFallbackSrc: displayed.annotationFallbackSrc,
    autoAnnotate: displayed.autoAnnotate,
    annotationDisabled: displayed.annotationDisabled,
  };
}

/** `xdt-file://local/?path=<enc>` → 绝对路径;非该 scheme 或解析失败返回 null。 */
function xdtFileUrlToPath(url: string): string | null {
  if (!url.startsWith('xdt-file://')) return null;
  try {
    return new URL(url).searchParams.get('path');
  } catch {
    return null;
  }
}

/**
 * 复用现有 `showItemInFolder` / `copyMediaToClipboard` IPC 的参数形态:
 * xdt-image:// 走 url(main 侧 resolveSafe),xdt-file:// 解出绝对路径走 filePath。
 */
function legacyMediaIpcParams(src: string): { url?: string; filePath?: string } {
  const filePath = xdtFileUrlToPath(src);
  return filePath ? { filePath } : { url: src };
}

/**
 * 会话图片缓存原生支持的扩展名/mime 子集(与 main 侧 CACHEABLE_IMAGE_EXTS
 * 一致)。此外的可见图片格式(svg/bmp/ico、非四位图 data:)并非不可发送——
 * 发送时由 renderer 经 canvas 光栅化为 PNG 再入缓存,见 handleSendToChat。
 */
const DIRECT_CACHEABLE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const DIRECT_CACHEABLE_DATA_RE = /^data:image\/(png|jpeg|gif|webp);base64,/i;

/**
 * 能力判定 = 字节可达 + 语义适用两问(能力矩阵见文件头注释):
 * - 字节级动作(复制/另存/标注/发送):任何 lightbox 能显示的源字节都可达
 *   (本地 IPC 直读、data: 归一化、http 经 main 下载、remote 经协议取件),
 *   全部开放;
 * - 文件级动作按实体位置分语义:本地文件 → 系统打开/Finder 定位;远程会话
 *   图落临时文件打开、workdir 内文件经侧边栏文件浏览器定位(组件内解析);
 *   http 图换成"在浏览器打开原链接"。
 */
function mediaActionCapabilities(src: string, hasSession: boolean) {
  const isImageCache = src.startsWith('xdt-image://') || src.startsWith('cindy-media://');
  const localFilePath = xdtFileUrlToPath(src);
  const isLocalMedia = isImageCache || localFilePath !== null;
  const isHttp = /^https?:\/\//.test(src);
  const isRemoteMedia = src.startsWith('cindy-remote-media://');
  const bytesReachable = isImageBytesReachable(src);
  return {
    canCopy: bytesReachable,
    canReveal: isLocalMedia,
    canOpenWith: isLocalMedia || isRemoteMedia,
    canSaveAs: bytesReachable,
    canSendToChat: hasSession && bytesReachable,
    canOpenInBrowser: isHttp,
  };
}

/**
 * 该源能否直接交给 main 的 cache-for-session(否则走 renderer 光栅化 PNG)。
 * 本地源/data: 按扩展名/头部精确预判;http/remote 源 URL 无 MIME 语义,这里
 * 乐观返回 true 以保留 GIF 动图等原格式,读到字节后被缓存店拒收(svg/bmp/ico)
 * 时由 handleSendToChat 降级光栅化兜底。
 */
function isDirectCacheable(src: string): boolean {
  if (
    src.startsWith('xdt-image://') ||
    src.startsWith('cindy-media://') ||
    src.startsWith('cindy-remote-media://')
  )
    return true;
  if (/^https?:\/\//.test(src)) return true;
  if (DIRECT_CACHEABLE_DATA_RE.test(src)) return true;
  const localFilePath = xdtFileUrlToPath(src);
  return (
    localFilePath !== null && DIRECT_CACHEABLE_EXTS.has(extractExt(localFilePath).toLowerCase())
  );
}

/**
 * Address of the gallery entry being shown. A reply image written relative to the
 * task folder is resolved here, with the reply's own lookup, since the gallery may
 * have been built before that lookup settled.
 */
function useGalleryImageSrc(item: GalleryImage): { src: string; revision: number } {
  const workspace = item.workspace;
  const resolved = useWorkspaceMediaPath(workspace?.path, workspace?.workingDir ?? '', Boolean(workspace));
  // `revision` moves when a file that was missing is found, even at the same
  // address; the viewer reloads the image then, as the reply does.
  const { revision } = resolved;
  if (!workspace || resolved.pending) return { src: item.src, revision };
  return { src: workspace.address(resolved.src) ?? item.src, revision };
}

/** The mounted content owns unsaved annotation state; every source switch goes through it. */
type ImageLightboxContentProps = Omit<ImageLightboxProps, 'onSourceChangeCancelled'> & {
  onLeaveSettled?: () => void;
  pendingSourceRef?: { current: ImageSourceSnapshot | null };
  cancelPendingSource?: () => void;
  /** The parent attachment already owns committed strokes through onDraftChange. */
  draftOwnedByParent?: boolean;
};

/**
 * A host can retarget an already-mounted preview (Markdown editor, file tree).
 * The source shown by the content is the single owner of that state: a new
 * request is held until the content's leave guard has settled, then the content
 * remounts with the accepted source so gallery, actions and annotations agree.
 */
export function ImageLightbox(props: ImageLightboxProps) {
  const requestedSourceRef = useRef(sourceSnapshotFromProps(props));
  requestedSourceRef.current = sourceSnapshotFromProps(props);
  const requestedKey = imageSourceKey(requestedSourceRef.current);
  const [activeSource, setActiveSource] = useState(() => sourceSnapshotFromProps(props));
  // One accepted source keeps parent draft ownership once a writer has appeared;
  // a later composer lock must not make committed strokes look viewer-local.
  const draftOwnedByParentRef = useRef(
    Boolean(activeSource.annotationEdit?.onDraftChange),
  );
  const activeSourceRef = useRef(activeSource);
  const ownPendingSourceRef = useRef<ImageSourceSnapshot | null>(null);
  const pendingSourceRef = props.pendingSourceRef ?? ownPendingSourceRef;
  const sourceGuardInFlightRef = useRef(false);
  const settleSourceRef = useRef<(() => void) | null>(null);
  const sourceSettlementTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A cancelled request must be consumed once. Some hosts cannot roll their
  // source back immediately; the leave guard's onLeaveSettled must not reopen
  // the same confirmation before the host sends a genuinely new request.
  const cancelledSourceKeyRef = useRef<string | null>(null);
  const onLeaveSettledRef = useRef(props.onLeaveSettled);
  onLeaveSettledRef.current = props.onLeaveSettled;
  const requestSettleAfterLeave = useCallback(() => {
    settleSourceRef.current?.();
    onLeaveSettledRef.current?.();
  }, []);
  const ownContentLeaveGuardRef = useRef<PreviewLeaveGuard | null>(null);
  // An external preview host owns the same leave guard when it needs to settle
  // annotation changes before switching viewer kind.
  const contentLeaveGuardRef = props.leaveGuardRef ?? ownContentLeaveGuardRef;
  const liveCollection = useContext(AttachmentCollectionContext);
  const liveCollectionRef = useRef(liveCollection);
  liveCollectionRef.current = liveCollection;
  const sessionImages = useContext(ImageGalleryContext);
  const galleryScope = useContext(ImageGalleryScopeContext);
  // A task image browses every loaded image, across turns. The message's own
  // attachment list still serves files and videos opened from that message.
  // Keep one collection snapshot per accepted source: ordinary live updates must
  // not swap the viewer, but an accepted host retarget reselects its snapshot.
  const [browsesSession] = useState(
    () =>
      activeSource.enableGallery === true &&
      galleryOpeningIndex(sessionImages, {
        src: activeSource.annotationFallbackSrc ?? activeSource.src,
        galleryId: activeSource.galleryId,
        target: activeSource.galleryTarget,
        occurrence: activeSource.galleryOccurrence,
        scope: galleryScope,
      }) >= 0,
  );
  const [openingCollection, setOpeningCollection] = useState<
    readonly AttachmentCollectionItem[] | null
  >(() => collectionForSource(activeSource, liveCollection));
  const items: readonly AttachmentCollectionItem[] | null = useMemo(() => {
    if (!openingCollection) return null;
    return openingCollection.map((item): AttachmentCollectionItem => {
      const live = liveCollection?.find((next) => next.id === item.id);
      return live
        ? normalizedLiveCollectionItem({ ...item, image: live.image })
        : readOnlyCollectionItem(item);
    });
  }, [openingCollection, liveCollection]);
  // One published guard serves both source retargets and external host
  // replacements, including non-initial collection pages.
  const activeLeaveGuardRef = contentLeaveGuardRef;
  const [sourceToken, setSourceToken] = useState(0);
  const onSourceChangeCancelledRef = useRef(props.onSourceChangeCancelled);
  onSourceChangeCancelledRef.current = props.onSourceChangeCancelled;
  const cancelPendingSource = useCallback(() => {
    const requestedKey = imageSourceKey(requestedSourceRef.current);
    pendingSourceRef.current = null;
    if (requestedKey !== imageSourceKey(activeSourceRef.current)) {
      cancelledSourceKeyRef.current = requestedKey;
    }
    onSourceChangeCancelledRef.current?.(activeSourceRef.current);
  }, [pendingSourceRef]);
  useEffect(
    () => () => {
      if (sourceSettlementTimerRef.current) clearTimeout(sourceSettlementTimerRef.current);
    },
    [],
  );
  useEffect(() => {
    let disposed = false;
    const scheduleSettle = () => {
      if (sourceSettlementTimerRef.current) clearTimeout(sourceSettlementTimerRef.current);
      sourceSettlementTimerRef.current = setTimeout(() => {
        sourceSettlementTimerRef.current = null;
        settleSourceRef.current?.();
      }, 0);
    };
    const applySource = (next: ImageSourceSnapshot) => {
      pendingSourceRef.current = null;
      if (imageSourceKey(next) === imageSourceKey(activeSourceRef.current)) return;
      activeSourceRef.current = next;
      draftOwnedByParentRef.current = Boolean(next.annotationEdit?.onDraftChange);
      setOpeningCollection(collectionForSource(next, liveCollectionRef.current));
      setActiveSource(next);
      setSourceToken((token) => token + 1);
    };
    const settle = () => {
      if (disposed) return;
      const requested = requestedSourceRef.current;
      const nextKey = imageSourceKey(requested);
      if (cancelledSourceKeyRef.current && cancelledSourceKeyRef.current !== nextKey) {
        cancelledSourceKeyRef.current = null;
      }
      if (cancelledSourceKeyRef.current === nextKey) {
        pendingSourceRef.current = null;
        return;
      }
      pendingSourceRef.current = requested;
      if (sourceGuardInFlightRef.current) return;
      if (imageSourceKey(requested) === imageSourceKey(activeSourceRef.current)) {
        pendingSourceRef.current = null;
        cancelledSourceKeyRef.current = null;
        return;
      }
      const leave = () => {
        applySource(requestedSourceRef.current);
      };
      const guard = activeLeaveGuardRef.current;
      if (!guard) {
        leave();
        return;
      }
      sourceGuardInFlightRef.current = true;
      void guard(leave).then((outcome) => {
        sourceGuardInFlightRef.current = false;
        if (disposed) {
          scheduleSettle();
          return;
        }
        if (outcome === 'applied') {
          if (pendingSourceRef.current) scheduleSettle();
          return;
        }
        // A busy guard belongs to an independent leave operation. That
        // operation calls requestSettleAfterLeave when its confirm lock clears;
        // retrying here would only guess at its lifecycle.
        if (outcome === 'busy') return;
        cancelledSourceKeyRef.current = imageSourceKey(requestedSourceRef.current);
        pendingSourceRef.current = null;
        onSourceChangeCancelledRef.current?.(activeSourceRef.current);
      });
    };
    settleSourceRef.current = settle;
    settle();
    return () => {
      disposed = true;
      if (settleSourceRef.current === settle) settleSourceRef.current = null;
    };
  }, [requestedKey, activeLeaveGuardRef, pendingSourceRef]);

  const annotationDisabled = Boolean(requestedSourceRef.current.annotationDisabled);
  const latestAnnotationEdit = requestedSourceRef.current.annotationEdit;
  // The accepted source owns the stroke baseline; the current host owns the
  // capability and callbacks. A composer lock may lift while this source is
  // still mounted, so don't freeze a missing annotationEdit into the source.
  const acceptedAnnotationEdit = activeSource.annotationEdit ?? latestAnnotationEdit;
  if (acceptedAnnotationEdit?.onDraftChange || latestAnnotationEdit?.onDraftChange) {
    draftOwnedByParentRef.current = true;
  }
  // A present parent-owned draft with no strokes means it was cleared to [].
  // The direct-content path must not restore the frozen nonempty opening baseline.
  const hasLiveParentDraft = Boolean(
    latestAnnotationEdit?.onDraftChange || acceptedAnnotationEdit?.onDraftChange,
  );
  const latestInitialStrokes =
    requestedSourceRef.current.initialStrokes ??
    (hasLiveParentDraft ? latestAnnotationEdit?.initialStrokes ?? EMPTY_STROKES : undefined);
  const contentProps: ImageLightboxContentProps = {
    ...activeSource,
    trackPresence: props.trackPresence,
    onClose: props.onClose,
    onLeaveSettled: requestSettleAfterLeave,
    pendingSourceRef,
    cancelPendingSource,
    leaveGuardRef: contentLeaveGuardRef,
    draftOwnedByParent:
      draftOwnedByParentRef.current || Boolean(acceptedAnnotationEdit?.onDraftChange),
    annotationDisabled,
    initialStrokes:
      latestInitialStrokes ??
      (hasLiveParentDraft
        ? EMPTY_STROKES
        : activeSource.initialStrokes ?? acceptedAnnotationEdit?.initialStrokes),
    annotationEdit:
      !annotationDisabled && acceptedAnnotationEdit
        ? {
            ...acceptedAnnotationEdit,
            initialStrokes:
              latestAnnotationEdit?.initialStrokes ??
              latestInitialStrokes ??
              (hasLiveParentDraft
                ? EMPTY_STROKES
                : activeSource.annotationEdit?.initialStrokes ??
                  activeSource.initialStrokes ??
                  acceptedAnnotationEdit.initialStrokes),
            onDraftChange:
              latestAnnotationEdit?.onDraftChange ??
              acceptedAnnotationEdit.onDraftChange,
            onSave:
              latestAnnotationEdit?.onSave ??
              acceptedAnnotationEdit.onSave,
          }
        : undefined,
  };
  const mergeCollectionImageProps = (
    imageProps: CollectionImageProps | undefined,
  ): ImageLightboxContentProps => {
    const collectionAnnotationDisabled = Boolean(
      annotationDisabled || imageProps?.annotationDisabled,
    );
    // A live collection item owns its draft. Once it exists, a missing strokes
    // field means the attachment was cleared to [], never "use the frozen
    // opening baseline".
    const hasLiveImageProps = imageProps !== undefined;
    const baseAnnotationEdit = hasLiveImageProps ? undefined : contentProps.annotationEdit;
    const collectionAnnotationEdit = imageProps?.annotationEdit;
    const annotationEditSource =
      collectionAnnotationEdit ?? baseAnnotationEdit ?? latestAnnotationEdit;
    const liveInitialStrokes = hasLiveImageProps
      ? imageProps.initialStrokes ?? collectionAnnotationEdit?.initialStrokes ?? []
      : undefined;
    const annotationEdit =
      !collectionAnnotationDisabled && annotationEditSource
        ? {
            ...(baseAnnotationEdit ?? {}),
            ...(collectionAnnotationEdit ?? {}),
            ...(latestAnnotationEdit ?? {}),
            initialStrokes:
              liveInitialStrokes ??
              baseAnnotationEdit?.initialStrokes ??
              latestAnnotationEdit?.initialStrokes ??
              latestInitialStrokes,
            onDraftChange:
              collectionAnnotationEdit?.onDraftChange ??
              latestAnnotationEdit?.onDraftChange ??
              baseAnnotationEdit?.onDraftChange,
            onSave:
              collectionAnnotationEdit?.onSave ??
              latestAnnotationEdit?.onSave ??
              baseAnnotationEdit?.onSave,
          }
        : undefined;
    return {
      ...contentProps,
      ...imageProps,
      trackPresence: contentProps.trackPresence,
      onLeaveSettled: requestSettleAfterLeave,
      pendingSourceRef,
      cancelPendingSource,
      // The accepted source owns committed draft ownership; a transient composer
      // lock may remove the live writer, but the parent still owns the strokes.
      draftOwnedByParent: Boolean(
        contentProps.draftOwnedByParent || annotationEditSource?.onDraftChange,
      ),
      annotationDisabled: collectionAnnotationDisabled,
      initialStrokes: liveInitialStrokes ?? contentProps.initialStrokes,
      annotationEdit,
    } as ImageLightboxContentProps;
  };
  const contentKey = `${sourceToken}:${imageSourceKey(activeSource)}`;
  return items && !browsesSession ? (
    <AttachmentCollectionPreview
      key={contentKey}
      items={items}
      source={activeSource.annotationFallbackSrc ?? activeSource.src}
      initialItemId={props.initialItemId}
      onClose={props.onClose}
      leaveGuardRef={contentLeaveGuardRef}
      pendingSourceRef={pendingSourceRef}
      onLeaveSettled={requestSettleAfterLeave}
      initial={(imageProps) => (
        <ImageLightboxContent
          key={contentKey}
          {...mergeCollectionImageProps(imageProps)}
          enableGallery={false}
          trackPresence={false}
        />
      )}
    />
  ) : (
    <ImageLightboxContent
      key={contentKey}
      {...contentProps}
      leaveGuardRef={contentLeaveGuardRef}
    />
  );
}

function ImageLightboxContent({
  src,
  filename,
  onClose,
  enableGallery = false,
  galleryId,
  galleryTarget,
  galleryOccurrence,
  sessionId: sessionIdProp,
  annotationEdit,
  initialStrokes,
  annotationFallbackSrc,
  autoAnnotate = false,
  annotationDisabled = false,
  leaveGuardRef,
  onLeaveSettled,
  pendingSourceRef,
  cancelPendingSource,
  draftOwnedByParent = false,
  trackPresence = true,
}: ImageLightboxContentProps) {
  const { t } = useTranslation();
  // 会话全量图片列表(MessageStream 下发);非聊天场景无 Provider 时为 null。
  const restorePreviewFocus = usePreviewFocusReturn();
  const sessionImages = useContext(ImageGalleryContext);
  const galleryScope = useContext(ImageGalleryScopeContext);
  // 当前会话 id(发送到对话用):prop 优先(文件浏览器等 provider 外宿主),
  // 否则取聊天流 context;都没有则为 undefined → 不显示该动作。
  const { sessionId: contextSessionId, workingDir } = useChatSessionFile();
  const chatSessionId = sessionIdProp ?? contextSessionId;
  const sidebarTargetSessionId = useSidebarTargetSessionId(chatSessionId);
  const [isVisible, setIsVisible] = useState(false);
  const [loadFailed, setLoadFailed] = useState<string | null>(null);
  const [retryVersion, setRetryVersion] = useState(0);
  // 会话内翻图列表 + 起始下标。只在挂载时算一次,翻页只在已知列表内移动下标。
  // enableGallery 关时退化成单张 [src]。开启时用 context 的已加载历史全量列表
  // (含渲染窗口外的早期图),起始位置按 galleryId → 所在消息内同址 / 同 Markdown
  // 目标 → 全局同址定位。
  // 关键守卫:只有当 `src` 确实在候选列表里时才进画廊。否则(例如本地文件
  // **链接**复用同一个 lightbox 打开,但它们不是画廊图片)退回单张,
  // 不然会套用会话画廊、起始落到不相干的第 0 张图。
  const [gallery] = useState<{ items: readonly GalleryImage[]; start: number }>(() => {
    // 历史标注图再编辑:单张项带上烧录图 + 原图元数据,原图丢失时可退回烧录图
    // (与画廊翻到标注图走同一套 currentSrc 推导)。
    const single: GalleryImage =
      annotationFallbackSrc && !annotationEdit && initialStrokes?.length
        ? { src: annotationFallbackSrc, annotationSourceUrl: src, annotationStrokes: initialStrokes }
        : { src };
    if (!enableGallery) return { items: [single], start: 0 };
    // The gallery lists an annotated image by its burned address, with the same
    // original and strokes, so the re-edit view opens inside the task gallery.
    const opening = {
      src: single.src,
      galleryId,
      target: galleryTarget,
      occurrence: galleryOccurrence,
      scope: galleryScope,
    };
    const start = galleryOpeningIndex(sessionImages, opening);
    if (!sessionImages || start < 0) return { items: [single], start: 0 };
    const matched = sessionImages[start]!;
    if (single.annotationSourceUrl && !matched.annotationSourceUrl) {
      // A list without annotation metadata still opens the clicked re-edit view.
      const items = [...sessionImages];
      items[start] = { ...matched, ...single };
      return { items, start };
    }
    // A reply image matched by its written destination shows exactly what the
    // reply rendered (encoded URL, resolved folder path). Other matches already
    // carry their own address (plugin cards: the gallery's, possibly remote-rewritten).
    if (matched.src === src || !galleryOpeningByTarget(matched, opening))
      return { items: sessionImages, start };
    const items = [...sessionImages];
    items[start] = { ...matched, src, workspace: undefined };
    return { items, start };
  });
  const galleryItems = gallery.items;
  const [index, setIndex] = useState<number>(gallery.start);
  const hasMultiple = galleryItems.length > 1;
  // 翻页到持久化标注图:显示未烧录原图 + 预置笔迹(可编辑,与直接点击该图的
  // 再编辑分支同语义),而非把烧录图当普通图降级(review P2)。笔迹预置在
  // index effect 里(挂载首帧由 initialStrokes 承担)。
  const currentItem = galleryItems[index] ?? { src };
  // 已确认加载失败(被清理)的未烧录原图:该项退回烧录图 + 空笔迹。
  const [failedAnnotationSources, setFailedAnnotationSources] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const failedAnnotationSourcesRef = useRef(failedAnnotationSources);
  failedAnnotationSourcesRef.current = failedAnnotationSources;
  const itemImage = useGalleryImageSrc(currentItem);
  const currentSrc =
    currentItem.annotationSourceUrl &&
    currentItem.annotationStrokes?.length &&
    !failedAnnotationSources.has(currentItem.annotationSourceUrl)
      ? currentItem.annotationSourceUrl
      : itemImage.src;
  // A failure belongs to one load attempt: a found-later file (new revision) reloads.
  const currentLoad = `${itemImage.revision}:${currentSrc}`;
  const isClosingRef = useRef(false);
  // 右键菜单位置；行为与 LightboxImage 缩略图保持一致。
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  // 下拉菜单关闭时记录 performance.now()。overlay click 与 document Esc 会读取它,
  // 吞掉紧接着的同一次事件，避免 Radix 先关闭菜单后又把 lightbox 一起关掉。
  const lastMenuCloseAt = useRef(0);

  // ---- 缩放 / 平移(结构与 MermaidLightbox 一致,数学在 lightboxGestures) ----
  const [scale, setScale] = useState(1);
  const [translate, setTranslate] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [isWheeling, setIsWheeling] = useState(false);
  const overlayRef = useRef<HTMLDivElement>(null);
  useLightboxLayerPresence(trackPresence);
  // viewportRef 与 React state 同步写(applyViewport 是唯一写入口),让只绑一次的
  // native wheel listener / 拖拽 handler 读到的永远是最新视口,不受闭包过期影响。
  const viewportRef = useRef<LightboxViewport>(FIT_VIEWPORT);
  const dragStartRef = useRef<{ x: number; y: number; tx: number; ty: number } | null>(null);
  // Content pan keeps its pointer id so window/iframe release paths end one
  // gesture exactly once. Mouse events remain a fallback for jsdom and legacy
  // environments that do not deliver pointerdown.
  const panPointerIdRef = useRef<number | null>(null);
  const panCaptureTargetRef = useRef<HTMLElement | null>(null);
  // 本次按下-抬起手势是否发生过超阈值位移;为真时抑制随后的 overlay click 关闭。
  const dragMovedRef = useRef(false);
  // 拖/调整浮窗松手后的 click 可能落在空白背景上;复用同一标记避免误关。
  const suppressPanelGestureClick = useCallback(() => {
    dragMovedRef.current = true;
    setTimeout(() => {
      dragMovedRef.current = false;
    }, 0);
  }, []);
  const {
    rect: panelRect,
    mode: panelMode,
    dock,
    startDrag,
    startResize,
  } = useImagePreviewWindow({ onGestureEnd: suppressPanelGestureClick });
  const activatePreviewPanel = useCallback(() => {
    const panel = overlayRef.current;
    if (panel) activateLightboxLayer(panel);
  }, []);
  const focusPreviewPanel = useCallback(() => {
    const panel = overlayRef.current;
    if (!panel) return;
    activateLightboxLayer(panel);
    if (!panel.contains(document.activeElement)) panel.focus({ preventScroll: true });
  }, []);
  const handleHeaderPointerDown = useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      if (event.button !== 0 || isPreviewHeaderInteractiveTarget(event.target)) return;
      event.preventDefault();
      focusPreviewPanel();
      startDrag(event.clientX, event.clientY, event.pointerId, event.currentTarget);
    },
    [focusPreviewPanel, startDrag],
  );
  const isWheelingRef = useRef(false);
  const wheelIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ---- 标注模式状态(鼠标当笔圈点) ----
  // autoAnnotate 只作初值:打开即进标注,退出/放弃后的行为与手动进入一致。
  const [isAnnotating, setIsAnnotating] = useState(!annotationDisabled && autoAnnotate);
  // 当前图打开时的基线笔迹:放弃标注(X / Esc)恢复到这里而非一律清空——
  // 画廊翻到持久化标注图后,基线是该图的持久化笔迹。翻页 effect 同步更新。
  const baselineStrokesRef = useRef<readonly AnnotationStroke[]>(
    annotationEdit?.initialStrokes ??
      initialStrokes ??
      gallery.items[gallery.start]?.annotationStrokes ??
      [],
  );
  // 已保存的笔迹起步(托盘编辑或历史图再编辑)——"撤销之前的编辑"就是从
  // 这里往回 pop。
  const [strokes, setStrokes] = useState<AnnotationStroke[]>(() => [...baselineStrokesRef.current]);
  // 重做栈:撤销弹出的笔迹按序压栈;画新笔迹、放弃标注、翻页时清空。ref 供事件
  // handler 同步读写(按键连发),canRedo 驱动工具栏重做按钮的可用态。
  const redoStackRef = useRef<AnnotationStroke[]>([]);
  const [canRedo, setCanRedo] = useState(false);
  const setRedoStack = useCallback((next: AnnotationStroke[]) => {
    redoStackRef.current = next;
    setCanRedo(next.length > 0);
  }, []);
  // 标注模式下按住 Space = 平移修饰键(state 驱动光标,ref 供事件 handler 同步读)。
  const [spaceHeld, setSpaceHeld] = useState(false);
  const spaceHeldRef = useRef(false);
  // 放弃确认框在途:期间忽略 lightbox 自己的全部快捷键,避免同一次 Esc 既关确认框
  // 又再次触发放弃(Radix 在 capture 阶段处理 Esc,本组件的 document 监听随后
  // 仍会收到同一事件)。
  const confirmPendingRef = useRef(false);
  const onLeaveSettledRef = useRef(onLeaveSettled);
  onLeaveSettledRef.current = onLeaveSettled;
  const cancelPendingSourceRef = useRef(cancelPendingSource);
  cancelPendingSourceRef.current = cancelPendingSource;
  // A host leave that arrives while an independent annotation operation is
  // running is replayed once when that operation releases the editor lock.
  const leaveRequestedDuringOperationRef = useRef(false);
  type BusyLeaveIntent = 'navigation' | 'close';
  const busyLeaveIntentRef = useRef<BusyLeaveIntent | null>(null);
  const busyLeaveSettledRef = useRef(false);
  // The leave guard is assigned after requestClose is declared; busy-leave
  // settlement must re-enter that guard instead of storing a raw close callback.
  const requestCloseRef = useRef<(leave?: () => void) => Promise<PreviewLeaveOutcome>>(
    () => Promise.resolve('cancelled'),
  );
  const activeCollectionRef = useRef<{ onLeaveSettled?(): void } | null>(null);
  const settleBusyLeave = useCallback(() => {
    const intent = busyLeaveIntentRef.current;
    busyLeaveIntentRef.current = null;
    leaveRequestedDuringOperationRef.current = false;
    if (intent === 'close') {
      busyLeaveSettledRef.current = true;
      // A close intent supersedes a pending retarget; clear it so the
      // replayed guard can close instead of being blocked by stale state.
      cancelPendingSourceRef.current?.();
      // Success has a clean baseline; failure/resettle still has unsaved
      // strokes. Re-run the single leave guard in both cases.
      void requestCloseRef.current();
      busyLeaveSettledRef.current = true;
      return;
    }
    if (intent === 'navigation') {
      busyLeaveSettledRef.current = true;
      // Replay collection-local navigation before a host request can unmount it.
      activeCollectionRef.current?.onLeaveSettled?.();
      onLeaveSettledRef.current?.();
      return;
    }
    // A confirmation may unlock a source request whose guard never ran. Replay
    // it once, but do not resurrect an intent this cycle already settled.
    if (busyLeaveSettledRef.current) return;
    activeCollectionRef.current?.onLeaveSettled?.();
    onLeaveSettledRef.current?.();
  }, []);
  // Direct toolbar save/send and close-confirm save share one in-flight state so
  // a host source request waits instead of starting a second leave guard. The
  // state mirrors the ref so the render-window marker updates synchronously.
  const [annotationOperationInFlight, setAnnotationOperationInFlightState] = useState(false);
  const annotationOperationInFlightRef = useRef(false);
  const setAnnotationOperationInFlight = useCallback((inFlight: boolean) => {
    annotationOperationInFlightRef.current = inFlight;
    setAnnotationOperationInFlightState(inFlight);
    if (!inFlight && !confirmPendingRef.current && leaveRequestedDuringOperationRef.current) {
      settleBusyLeave();
    }
  }, [settleBusyLeave]);
  /** One predicate freezes every user-invoked annotation history mutation. */
  const annotationEditorLocked = useCallback(
    (): boolean => annotationOperationInFlightRef.current,
    [],
  );
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // 图片自然尺寸:SVG viewBox 与烧录 canvas 的坐标基准。onLoad 时设置。
  const [naturalSize, setNaturalSize] = useState<{ src: string; w: number; h: number } | null>(
    null,
  );
  // 图片适配尺寸跟随浮窗实际矩形;拖动、调整尺寸、贴边、窗口缩放都会重算。
  const viewportSize = { width: panelRect.width, height: panelRect.height };
  const imgRef = useRef<HTMLImageElement>(null);
  // once-bound keydown handler 需要读到最新标注态,与 viewportRef 同一模式。
  const isAnnotatingRef = useRef(false);
  const annotationDisabledRef = useRef(false);
  const annotationEditRef = useRef(annotationEdit);
  const strokesRef = useRef<AnnotationStroke[]>([]);
  const liveParentStrokes = annotationEdit?.initialStrokes ?? initialStrokes ?? [];
  const sameStrokePoints = (a: AnnotationStroke, b: AnnotationStroke): boolean =>
    a.points.length === b.points.length &&
    a.points.every((point, i) => point.x === b.points[i].x && point.y === b.points[i].y);
  const sameStrokeArray = (
    current: readonly AnnotationStroke[],
    snapshot: readonly AnnotationStroke[],
  ): boolean =>
    current.length === snapshot.length &&
    current.every((stroke, i) => sameStrokePoints(stroke, snapshot[i]));
  const parentDraftStrokesRef = useRef<readonly AnnotationStroke[]>(liveParentStrokes);
  const parentRevisionRef = useRef(0);
  const publishedStrokesRef = useRef<readonly AnnotationStroke[]>([
    ...baselineStrokesRef.current,
  ]);
  const publishedParentRevisionRef = useRef(0);
  if (!sameStrokeArray(liveParentStrokes, parentDraftStrokesRef.current)) {
    parentDraftStrokesRef.current = liveParentStrokes;
    parentRevisionRef.current += 1;
  }
  isAnnotatingRef.current = isAnnotating;
  annotationDisabledRef.current = annotationDisabled;
  annotationEditRef.current = annotationEdit;
  strokesRef.current = strokes;

  // A background voice/send lock can arrive while the preview is open. Leave
  // annotation mode immediately so no in-flight stroke can be saved into a
  // no-op attachment callback.
  useEffect(() => {
    if (!annotationDisabled) return;
    setIsAnnotating(false);
    resetDraftStroke();
  }, [annotationDisabled]);

  // 退出标注模式时复位 Space 平移修饰(keyup 可能落在模式切换之后)。
  useEffect(() => {
    if (isAnnotating || !spaceHeldRef.current) return;
    spaceHeldRef.current = false;
    setSpaceHeld(false);
  }, [isAnnotating]);

  // index 变化后的 effect 会在 commit 后清空状态；渲染阶段先按 src 校验，
  // 避免新图首帧沿用上一张图的宽高比（标注坐标也必须遵守同一约束）。
  const currentNaturalSize = naturalSize?.src === currentSrc ? naturalSize : null;
  const fittedImageSize = currentNaturalSize
    ? containImageSize(
        { width: currentNaturalSize.w, height: currentNaturalSize.h },
        viewportSize.width - 80,
        viewportSize.height - 160,
      )
    : null;

  /** Single writer for viewer strokes and the owning attachment draft. */
  const syncAnnotationDraft = useCallback((
    next: AnnotationStroke[],
    programmatic = false,
    preserveRedoStack = false,
  ) => {
    // A save/send has frozen its snapshot. Keep user-invoked edits unchanged
    // until the operation settles; programmatic page/source resets must still
    // install the newly displayed item's baseline.
    if (!programmatic && annotationEditorLocked()) return;
    const currentParentStrokes = parentDraftStrokesRef.current;
    const previousPublished = publishedStrokesRef.current;
    const previousLocalStrokes = strokesRef.current;
    let reconciled = next;
    // Another mounted editor may have published strokes through the same parent
    // draft. Reconcile only after the parent prop actually changed; hosts that
    // leave initialStrokes fixed are not treated as external writers.
    if (
      parentRevisionRef.current !== publishedParentRevisionRef.current &&
      !sameStrokeArray(currentParentStrokes, previousPublished)
    ) {
      const added = next.filter(
        (stroke) => !previousLocalStrokes.some((local) => sameStrokePoints(local, stroke)),
      );
      const removed = previousLocalStrokes.filter(
        (stroke) => !next.some((entry) => sameStrokePoints(entry, stroke)),
      );
      const parentBase = currentParentStrokes.filter(
        (stroke) => !removed.some((entry) => sameStrokePoints(entry, stroke)),
      );
      const externalAdded = currentParentStrokes.filter(
        (stroke) =>
          !previousPublished.some((published) => sameStrokePoints(published, stroke)),
      );
      const externalRemoved = previousPublished.filter(
        (stroke) =>
          !currentParentStrokes.some((parent) => sameStrokePoints(parent, stroke)),
      );
      // Only another editor's parent-draft deletions count as external. A
      // local undo/discard may already have removed a saved stroke from this
      // editor's published snapshot, so absence from the parent alone is not
      // evidence that the saved baseline should lose it.
      const savedBaseline = [
        ...baselineStrokesRef.current.filter(
          (stroke) =>
            !externalRemoved.some((entry) => sameStrokePoints(entry, stroke)),
        ),
        ...externalAdded.filter(
          (stroke) =>
            !externalRemoved.some((entry) => sameStrokePoints(entry, stroke)) &&
            !baselineStrokesRef.current.some((saved) => sameStrokePoints(saved, stroke)),
        ),
      ];
      reconciled = [
        ...parentBase,
        ...added.filter(
          (stroke) => !parentBase.some((base) => sameStrokePoints(base, stroke)),
        ),
      ];
      baselineStrokesRef.current = savedBaseline;
      // External strokes rebase the shared draft, but a local undo/redo has just
      // written the redo entry for this action and must keep it usable.
      if (!preserveRedoStack) setRedoStack([]);
    }
    strokesRef.current = reconciled;
    setStrokes(reconciled);
    publishedStrokesRef.current = reconciled;
    publishedParentRevisionRef.current = parentRevisionRef.current;
    if (annotationDisabledRef.current) return;
    annotationEditRef.current?.onDraftChange?.({
      strokes: reconciled.map((stroke) => ({ points: [...stroke.points] })),
    });
  }, [annotationEditorLocked, setRedoStack]);
  const syncAnnotationDraftRef = useRef(syncAnnotationDraft);
  syncAnnotationDraftRef.current = syncAnnotationDraft;

  const undoLastStroke = useCallback(() => {
    if (annotationEditorLocked()) return;
    const current = strokesRef.current;
    if (current.length === 0) return;
    setRedoStack([...redoStackRef.current, current[current.length - 1]]);
    syncAnnotationDraftRef.current(current.slice(0, -1), false, true);
  }, [annotationEditorLocked, setRedoStack]);

  const redoStroke = useCallback(() => {
    if (annotationEditorLocked()) return;
    const redo = redoStackRef.current;
    if (redo.length === 0) return;
    setRedoStack(redo.slice(0, -1));
    syncAnnotationDraftRef.current([...strokesRef.current, redo[redo.length - 1]], false, true);
  }, [annotationEditorLocked, setRedoStack]);

  /**
   * 放弃标注:恢复到打开时的笔迹(编辑模式=上次保存的;发送模式=空)并退出
   * 标注模式。X 按钮与标注中的 Esc 都走这里。
   *
   * autoAnnotate 宿主(Mermaid/表格/公式的「标注」入口)整个 lightbox 就是
   * 为标注而开的临时光栅化图,放弃标注后留在图片界面没有意义——直接关闭
   * 整个 lightbox 回到原界面。
   */
  const performDiscardAnnotation = () => {
    if (annotationEditorLocked()) return;
    if (autoAnnotate) {
      handleClose();
      return;
    }
    resetDraftStroke();
    setRedoStack([]);
    syncAnnotationDraftRef.current([...baselineStrokesRef.current]);
    setIsAnnotating(false);
  };
  // The once-bound keydown handler reads the current annotation writer through
  // this ref, so a late capability unlock cannot use the locked first frame.
  const annotationWriterRef = useRef({
    undo: undoLastStroke,
    redo: redoStroke,
    discard: performDiscardAnnotation,
  });
  annotationWriterRef.current = {
    undo: undoLastStroke,
    redo: redoStroke,
    discard: performDiscardAnnotation,
  };

  /**
   * 当前笔迹是否偏离基线(或有进行中的笔迹)。笔迹对象不可变、基线复制的是
   * 同一批对象引用,所以按长度 + 逐项身份比较即可:撤销后再重做回来的笔迹
   * 仍视为未改动。
   */
  const hasUnsavedStrokeChanges = (): boolean => {
    if (draftStrokeRef.current) return true;
    const current = strokesRef.current;
    const baseline = baselineStrokesRef.current;
    return current.length !== baseline.length || current.some((s, i) => s !== baseline[i]);
  };
  const sameStrokeSnapshot = (
    current: readonly AnnotationStroke[],
    snapshot: readonly AnnotationStroke[],
  ): boolean =>
    draftStrokeRef.current === null &&
    current.length === snapshot.length &&
    current.every((s, i) => s === snapshot[i]);

  const confirmDialog = useOptionalConfirmDialog();
  /**
   * 放弃标注入口(X 按钮 / 标注中的 Esc)。笔迹与基线相同时行为与以往完全一致
   * (立即恢复并退出);有改动时先经应用统一确认框确认,避免误触丢掉笔迹。
   * 裸渲染环境(无 ConfirmDialogProvider)退回旧行为。
   */
  const discardAnnotation = async (): Promise<void> => {
    if (confirmPendingRef.current || isClosingRef.current) return;
    busyLeaveSettledRef.current = false;
    if (!confirmDialog || !hasUnsavedStrokeChanges()) {
      annotationWriterRef.current.discard();
      return;
    }
    confirmPendingRef.current = true;
    let confirmed = false;
    try {
      confirmed = await confirmDialog.confirm({
        title: t('chat.media.annotateDiscardConfirmTitle'),
        description: t('chat.media.annotateDiscardConfirmDescription'),
        confirmText: t('chat.media.annotateDiscardConfirmAction'),
        cancelText: t('chat.media.annotateDiscardConfirmCancel'),
        confirmVariant: 'destructive',
      });
    } finally {
      // 推迟到下一个宏任务再解除:关闭确认框的那次 Esc 仍在派发中(微任务会在
      // 两个监听之间清空),立即解除会让本组件的 keydown 再放弃一次。
      setTimeout(() => {
        confirmPendingRef.current = false;
        settleBusyLeave();
      }, 0);
    }
    if (confirmed && mountedRef.current) annotationWriterRef.current.discard();
  };
  // once-bound keydown handler 通过 ref 调用最新的放弃逻辑(依赖 confirmDialog 等
  // 每次渲染的值)。
  const activeCollection = useContext(ActivePreviewCollection);
  activeCollectionRef.current = activeCollection;
  const messageStreamTrimHost = useContext(MessageStreamPreviewScope);
  const messageStreamRowKey = useContext(MessageStreamPreviewRowScope);
  const workGroupPreviewId = useContext(WorkGroupPreviewScope);
  const workGroupAncestors = useContext(WorkGroupPreviewAncestors);
  const persistentWorkGroupPreviewHost = useContext(PersistentWorkGroupPreviewScope);
  const previewHostId = useContext(PreviewHostScope);
  const previewAncestorHosts = useMemo(
    () =>
      Array.from(
        new Set(
          [...workGroupAncestors, previewHostId, workGroupPreviewId].filter(
            (id): id is string => typeof id === 'string',
          ),
        ),
      ),
    [workGroupAncestors, previewHostId, workGroupPreviewId],
  );
  /** Single leave guard for close, collection switch, source retarget and unmount. */
  const requestClose = async (leave = handleClose): Promise<PreviewLeaveOutcome> => {
    // A newer source still replaces a layer whose old content is fading out;
    // the remount cancels that layer's pending onClose timer.
    if (isClosingRef.current) {
      leave();
      return 'applied';
    }
    busyLeaveSettledRef.current = false;
    if (confirmPendingRef.current || annotationEditorLocked()) {
      const closeIntent = leave === handleClose;
      busyLeaveIntentRef.current = closeIntent ? 'close' : 'navigation';
      leaveRequestedDuringOperationRef.current = true;
      return 'busy';
    }
    const unsaved = hasUnsavedStrokeChanges();
    if (!unsaved) {
      leave();
      return 'applied';
    }
    // A background voice/send lock only blocks draft mutations. Committed
    // strokes are already written back by onDraftChange, so closing the existing
    // viewer must still work; source switches and other leaves keep the guard.
    if (annotationDisabledRef.current || !confirmDialog) {
      if (draftOwnedByParent && leave === handleClose) {
        leave();
        return 'applied';
      }
      return 'cancelled';
    }
    confirmPendingRef.current = true;
    try {
      const canSave =
        !annotationDisabledRef.current &&
        Boolean(annotationEditRef.current || chatSessionId);
      const choice = canSave
        ? await confirmDialog.confirmThree({
            title: t('chat.media.annotateDiscardConfirmTitle'),
            description: t('chat.media.annotateDiscardConfirmDescription'),
            confirmText: t('chat.media.annotateSave'),
            cancelText: t('chat.media.annotateDiscardConfirmCancel'),
            tertiaryText: t('chat.media.annotateDiscardConfirmAction'),
          })
        : (await confirmDialog.confirm({
              title: t('chat.media.annotateDiscardConfirmTitle'),
              confirmText: t('chat.media.annotateDiscardConfirmAction'),
              cancelText: t('chat.media.annotateDiscardConfirmCancel'),
            }))
          ? 'tertiary'
          : 'cancel';
      if (!mountedRef.current) return 'cancelled';
      if (choice === 'tertiary') {
        syncAnnotationDraftRef.current([...baselineStrokesRef.current]);
        leave();
        return 'applied';
      }
      if (choice === 'confirm') {
        if (annotationDisabledRef.current) return 'cancelled';
        const saved: AnnotationSaveOutcome = annotationEditRef.current
          ? await handleAnnotationSave(leave)
          : await handleSendToChat(leave);
        // A newer stroke set keeps the editor and re-opens this leave through
        // onLeaveSettled below; 'busy' stops the wrapper from cancelling it.
        if (saved === 'resettle') return 'busy';
        return saved === 'applied' ? 'applied' : 'cancelled';
      }
      return 'cancelled';
    } finally {
      setTimeout(() => {
        confirmPendingRef.current = false;
        settleBusyLeave();
      }, 0);
    }
  };
  requestCloseRef.current = requestClose;
  useEffect(() => {
    const scope = activeCollection?.scopeRef;
    const panel = overlayRef.current;
    if (!scope || !panel) return;
    scope.current = panel;
    // React clears the ref before passive-effect cleanup. Compare with the
    // captured node so a mixed collection never keeps a removed image panel.
    return () => {
      if (scope.current === panel) scope.current = null;
    };
  }, [activeCollection?.scopeRef]);
  useEffect(() => {
    if (!leaveGuardRef) return;
    leaveGuardRef.current = (leave) => requestCloseRef.current(leave);
    return () => {
      leaveGuardRef.current = null;
    };
  }, [leaveGuardRef]);
  useEffect(() => {
    if (!activeCollection) return;
    activeCollection.beforeLeave.current = (leave) => requestCloseRef.current(leave);
    return () => {
      activeCollection.beforeLeave.current = null;
    };
  }, [activeCollection?.beforeLeave]);

  const applyViewport = useCallback((next: LightboxViewport) => {
    viewportRef.current = next;
    setScale(next.scale);
    setTranslate({ x: next.tx, y: next.ty });
  }, []);

  // 滚轮连续事件期间关掉 transform 过渡动画,避免高频小步缩放被 80ms transition
  // 拖出"追不上手"的粘滞感;停止滚动 LIGHTBOX_WHEEL_IDLE_MS 后恢复。
  const markWheeling = useCallback(() => {
    if (!isWheelingRef.current) {
      isWheelingRef.current = true;
      setIsWheeling(true);
    }
    if (wheelIdleTimerRef.current) clearTimeout(wheelIdleTimerRef.current);
    wheelIdleTimerRef.current = setTimeout(() => {
      isWheelingRef.current = false;
      setIsWheeling(false);
      wheelIdleTimerRef.current = null;
    }, LIGHTBOX_WHEEL_IDLE_MS);
  }, []);

  useEffect(() => {
    return () => {
      if (wheelIdleTimerRef.current) clearTimeout(wheelIdleTimerRef.current);
    };
  }, []);

  const resetViewport = useCallback(() => {
    applyViewport(FIT_VIEWPORT);
  }, [applyViewport]);

  /** 以视口中心为焦点的步进缩放(键盘 +/- 用)。 */
  const zoomBy = useCallback(
    (factor: number) => {
      const current = viewportRef.current;
      const nextScale = clampScale(current.scale * factor, IMAGE_MIN_SCALE, LIGHTBOX_MAX_SCALE);
      if (nextScale === current.scale) return;
      // 回到 1x 时顺带清掉平移,否则图片会停在偏移位置。
      if (nextScale === 1) {
        applyViewport(FIT_VIEWPORT);
        return;
      }
      applyViewport({ ...current, scale: nextScale });
    },
    [applyViewport],
  );

  // 翻页时重置视口与标注:上一张的缩放/平移/笔迹不应带到下一张;
  // 自然尺寸也随 src 失效,等新图 onLoad 重新设置。跳过挂载首帧——
  // 初始笔迹(编辑模式)与初始视口本来就是正确状态,首帧清空会把
  // initialStrokes 抹掉。
  const indexEffectRanRef = useRef(false);
  useEffect(() => {
    if (!indexEffectRanRef.current) {
      indexEffectRanRef.current = true;
      return;
    }
    resetViewport();
    setIsAnnotating(false);
    // 翻到持久化标注图时预置其笔迹(配合 currentSrc 换到原图,进入可编辑
    // 视图);普通图照旧清空。基线同步更新,放弃标注恢复到该图的基线。
    baselineStrokesRef.current = editableItemStrokes(
      galleryItems[index],
      failedAnnotationSourcesRef.current,
    );
    resetDraftStroke();
    setRedoStack([]);
    syncAnnotationDraftRef.current([...baselineStrokesRef.current], true);
    setNaturalSize(null);
    // biome-ignore lint/correctness/useExhaustiveDependencies: galleryItems 挂载时固定。
  }, [index, resetViewport]);

  // 滚轮 / 触控板。native listener + passive:false 才能 preventDefault,阻止事件穿透
  // 到底下的聊天区,也阻止 Chromium 对 ctrl+wheel 的页面级缩放。路由见
  // imageLightboxWheelIntent(各平台一致):双指捏合(Chromium 合成为 ctrlKey=true 的
  // wheel)、⌘/Ctrl+滚轮与鼠标滚轮以光标为焦点缩放;触控板双指滑动在放大后平移。
  // 鼠标 / 触控板按事件特征推断(classifyWheelSample),每段连续滚动只判定一次。
  useEffect(() => {
    const overlay = overlayRef.current;
    if (!overlay) return;
    const trackWheelSource = createWheelSourceTracker();
    const onWheel = (e: globalThis.WheelEvent) => {
      e.preventDefault();
      focusPreviewPanel();
      const current = viewportRef.current;
      const source =
        e.ctrlKey || e.metaKey
          ? 'mouse'
          : trackWheelSource(
              {
                deltaMode: e.deltaMode,
                deltaX: e.deltaX,
                deltaY: e.deltaY,
                shiftKey: e.shiftKey,
                // 非标准的旧字段(Chromium 仍提供),推断设备类型的关键信号。
                wheelDeltaY: (e as globalThis.WheelEvent & { wheelDeltaY?: number }).wheelDeltaY,
              },
              e.timeStamp,
            );
      const intent = imageLightboxWheelIntent(e, source, current.scale);
      if (intent === 'none') return;
      if (intent === 'pan') {
        markWheeling();
        applyViewport({
          ...current,
          tx: current.tx - normalizeWheelDelta(e.deltaX, e.deltaMode),
          ty: current.ty - normalizeWheelDelta(e.deltaY, e.deltaMode),
        });
        return;
      }
      const rect = overlay.getBoundingClientRect();
      const point = {
        // 光标相对 overlay 中心的坐标。图片由 flex 居中,其盒中心与 overlay 中心
        // 重合,而 transform-origin 是图片中心,所以这就是焦点缩放的参考系。
        cx: e.clientX - rect.left - rect.width / 2,
        cy: e.clientY - rect.top - rect.height / 2,
      };
      const next = zoomAtPoint(
        current,
        point,
        wheelZoomFactor(e.deltaY, e.deltaMode),
        IMAGE_MIN_SCALE,
        LIGHTBOX_MAX_SCALE,
      );
      if (next === current) return;
      markWheeling();
      // 缩回 1x 时清平移,和 zoomBy 的语义保持一致。
      applyViewport(next.scale === 1 ? FIT_VIEWPORT : next);
    };
    overlay.addEventListener('wheel', onWheel, { passive: false });
    return () => overlay.removeEventListener('wheel', onWheel);
  }, [applyViewport, focusPreviewPanel, markWheeling]);

  /** 放大状态下开始拖拽平移(适配态没有可平移的范围,不响应)。 */
  const endPan = useCallback(() => {
    const target = panCaptureTargetRef.current;
    const pointerId = panPointerIdRef.current;
    if (target && pointerId !== null) {
      try {
        if (typeof target.hasPointerCapture !== 'function' || target.hasPointerCapture(pointerId)) {
          target.releasePointerCapture?.(pointerId);
        }
      } catch {
        // A detached surface or stale pointer id cannot keep the gesture alive.
      }
    }
    panCaptureTargetRef.current = null;
    panPointerIdRef.current = null;
    setIsDragging(false);
    dragStartRef.current = null;
    // click 事件在 mouseup 后同步派发,先让 overlay onClick 读到抑制标记;
    // 随后异步清零,避免拖拽落在 stopPropagation 的子元素上时标记残留,
    // 误吞下一次真正的背景点击。
    setTimeout(() => {
      dragMovedRef.current = false;
    }, 0);
  }, []);

  function startPan(
    clientX: number,
    clientY: number,
    pointerId?: number,
    target?: HTMLElement | null,
  ) {
    if (viewportRef.current.scale <= 1) return;
    dragMovedRef.current = false;
    setIsDragging(true);
    const current = viewportRef.current;
    dragStartRef.current = { x: clientX, y: clientY, tx: current.tx, ty: current.ty };
    panPointerIdRef.current = pointerId ?? null;
    panCaptureTargetRef.current = target ?? null;
    if (pointerId !== undefined && target && typeof target.setPointerCapture === 'function') {
      try {
        target.setPointerCapture(pointerId);
      } catch {
        // Pointer capture is best-effort; window pointerup/cancel/blur still end the gesture.
      }
    }
  }

  /** 放大状态下按住图片开始拖拽平移,并捕获指针以覆盖 iframe 内松手。 */
  function handleImagePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.preventDefault();
    focusPreviewPanel();
    startPan(e.clientX, e.clientY, e.pointerId, e.currentTarget);
  }

  /** 放大状态下按住图片开始拖拽平移(mouse event fallback)。 */
  function handleImageMouseDown(e: React.MouseEvent) {
    if (panPointerIdRef.current !== null || e.button !== 0) return;
    // preventDefault 同时抑制 <img> 的原生拖拽 ghost 与文字选区。
    e.preventDefault();
    focusPreviewPanel();
    startPan(e.clientX, e.clientY);
  }

  function handlePanLostPointerCapture(e: React.PointerEvent<HTMLDivElement>) {
    if (panPointerIdRef.current === e.pointerId) endPan();
  }

  // 拖拽期间 move/up 绑到 window,光标移出图片仍能继续拖;仅 isDragging 时挂载。
  // Pointer capture 让松手落在背景 iframe 时仍以 lostpointercapture / blur 收尾。
  useEffect(() => {
    if (!isDragging) return;
    const applyMove = (clientX: number, clientY: number) => {
      const start = dragStartRef.current;
      if (!start) return;
      const dx = clientX - start.x;
      const dy = clientY - start.y;
      if (Math.abs(dx) > DRAG_CLICK_SUPPRESS_PX || Math.abs(dy) > DRAG_CLICK_SUPPRESS_PX) {
        dragMovedRef.current = true;
      }
      applyViewport({
        scale: viewportRef.current.scale,
        tx: start.tx + dx,
        ty: start.ty + dy,
      });
    };
    const onPointerMove = (e: globalThis.PointerEvent) => {
      const pointerId = panPointerIdRef.current;
      if (pointerId !== null && e.pointerId !== pointerId) return;
      if (e.buttons === 0) {
        endPan();
        return;
      }
      applyMove(e.clientX, e.clientY);
    };
    const onMouseMove = (e: globalThis.MouseEvent) => {
      if (panPointerIdRef.current !== null) return;
      applyMove(e.clientX, e.clientY);
    };
    const onPointerUp = (e: globalThis.PointerEvent) => {
      if (panPointerIdRef.current === null || e.pointerId === panPointerIdRef.current) endPan();
    };
    const onMouseUp = () => {
      if (panPointerIdRef.current === null) endPan();
    };
    const onLostPointerCapture = (e: Event) => {
      const pointerId = (e as PointerEvent).pointerId;
      if (panPointerIdRef.current === null || pointerId === panPointerIdRef.current) endPan();
    };
    const onBlur = () => endPan();
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    window.addEventListener('lostpointercapture', onLostPointerCapture);
    window.addEventListener('mouseup', onMouseUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      window.removeEventListener('lostpointercapture', onLostPointerCapture);
      window.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [applyViewport, endPan, isDragging]);

  /** 双击:适配态放大到 IMAGE_DOUBLE_CLICK_SCALE(以双击点为焦点),否则回到适配。 */
  function handleImageDoubleClick(e: React.MouseEvent) {
    const current = viewportRef.current;
    if (current.scale !== 1) {
      resetViewport();
      return;
    }
    const overlay = overlayRef.current;
    if (!overlay) return;
    const rect = overlay.getBoundingClientRect();
    const point = {
      cx: e.clientX - rect.left - rect.width / 2,
      cy: e.clientY - rect.top - rect.height / 2,
    };
    applyViewport(
      zoomAtPoint(current, point, IMAGE_DOUBLE_CLICK_SCALE, IMAGE_MIN_SCALE, LIGHTBOX_MAX_SCALE),
    );
  }

  // ---- 标注模式手势与烧录(状态声明在视口区,几何/烧录纯函数在 lightboxAnnotations) ----

  // 进行中笔迹的事实源:ref(事件 handler 同步读写)。绘制中不经 React state——
  // 每个 move 事件只往 ref 里追加一点,再由 rAF 合帧直接改写两条草稿 path 的
  // `d`(描边层 / 红线层,见 AnnotationStrokesSvg),避免每次移动都复制整条点
  // 数组并重渲染整个 lightbox。
  // ⚠️ 提交笔迹绝不能写在 setState updater 内部——updater 必须是纯函数,
  // StrictMode(dev)会双调 updater,曾导致每笔被 push 两次:两条笔迹完全
  // 重叠肉眼不可见,表现为"撤销要点两次才生效"。
  const draftStrokeRef = useRef<AnnotationStroke | null>(null);
  /** 正在绘制的指针(pointer capture 的所有者);null = 未在绘制。 */
  const drawingPointerIdRef = useRef<number | null>(null);
  const draftPathCacheRef = useRef<DraftSvgPathCache | null>(null);
  const draftRafRef = useRef<number | null>(null);
  const draftOutlinePathRef = useRef<SVGPathElement>(null);
  const draftStrokePathRef = useRef<SVGPathElement>(null);
  const draftPathRefs = useRef<AnnotationDraftPathRefs>({
    outline: draftOutlinePathRef,
    stroke: draftStrokePathRef,
  }).current;
  // rAF 回调读取的自然尺寸(与 SVG viewBox 同源)。
  const naturalSizeRef = useRef<{ w: number; h: number } | null>(null);
  naturalSizeRef.current = currentNaturalSize;

  function writeDraftPath(d: string) {
    draftOutlinePathRef.current?.setAttribute('d', d);
    draftStrokePathRef.current?.setAttribute('d', d);
  }

  function paintDraftStroke() {
    draftRafRef.current = null;
    const draft = draftStrokeRef.current;
    const size = naturalSizeRef.current;
    if (!draft || !size) return;
    draftPathCacheRef.current = extendDraftSvgPath(
      draft.points,
      size.w,
      size.h,
      draftPathCacheRef.current,
    );
    writeDraftPath(draftPathCacheRef.current.d);
  }

  function scheduleDraftPaint() {
    if (draftRafRef.current !== null) return;
    draftRafRef.current = requestAnimationFrame(paintDraftStroke);
  }

  /** 丢弃进行中的笔迹(放弃标注 / 翻页 / 卸载)。 */
  function resetDraftStroke() {
    if (draftRafRef.current !== null) {
      cancelAnimationFrame(draftRafRef.current);
      draftRafRef.current = null;
    }
    draftStrokeRef.current = null;
    drawingPointerIdRef.current = null;
    draftPathCacheRef.current = null;
    writeDraftPath('');
  }

  useEffect(
    () => () => {
      if (draftRafRef.current !== null) cancelAnimationFrame(draftRafRef.current);
    },
    [],
  );

  // 提交后的笔迹由 React 渲染进已提交图层;在同一次提交的 layout 阶段(绘制前)
  // 再清空草稿 path,松手瞬间不会出现"笔迹消失一帧"的闪烁。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在笔迹列表变化时收尾草稿。
  useLayoutEffect(() => {
    if (drawingPointerIdRef.current === null && draftStrokeRef.current === null) {
      draftPathCacheRef.current = null;
      writeDraftPath('');
    }
  }, [strokes]);

  /** 当前指针位置 → 归一化图片坐标(rect 已含缩放/平移 transform)。 */
  function pointFromClient(clientX: number, clientY: number) {
    const rect = imgRef.current?.getBoundingClientRect();
    if (!rect) return null;
    return normalizePoint(clientX, clientY, rect);
  }

  /**
   * 标注模式的鼠标按下:只负责平移手势(中键拖拽 / 按住 Space 左键拖拽)与
   * 抑制原生拖拽 ghost、文字选区;画笔由 pointer 事件负责(鼠标 / 触屏 / 笔统一)。
   */
  function handleAnnotateMouseDown(e: React.MouseEvent) {
    if (panPointerIdRef.current !== null || annotationDisabled || (e.button !== 0 && e.button !== 1)) return;
    focusPreviewPanel();
    if (e.button === 1 || (e.button === 0 && spaceHeldRef.current)) {
      // 中键 preventDefault 同时阻止 Windows / Linux 的中键自动滚动。
      e.preventDefault();
      startPan(e.clientX, e.clientY);
      return;
    }
    if (e.button === 0) e.preventDefault();
  }

  /** 画笔起笔:仅主键(鼠标左键 / 触屏 / 笔尖接触),平移修饰键按住时不画。 */
  function handleAnnotatePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (
      annotationDisabled ||
      annotationEditorLocked() ||
      (e.button !== 0 && e.button !== 1)
    )
      return;
    focusPreviewPanel();
    // Middle-button / Space pan shares the same captured pointer lifecycle as
    // ordinary image pan, so releasing inside a background iframe still ends it.
    if (e.button === 1 || (e.button === 0 && spaceHeldRef.current)) {
      e.preventDefault();
      startPan(e.clientX, e.clientY, e.pointerId, e.currentTarget);
      return;
    }
    if (e.button !== 0 || spaceHeldRef.current) return;
    // 多点触控:已有指针在画时忽略其它手指。
    if (drawingPointerIdRef.current !== null) return;
    const point = pointFromClient(e.clientX, e.clientY);
    if (!point) return;
    draftStrokeRef.current = { points: [point] };
    draftPathCacheRef.current = null;
    drawingPointerIdRef.current = e.pointerId;
    // pointer capture:移出图片 / 窗口仍能继续画与收尾(等价旧实现的 window 监听)。
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      // 指针已失效(极端竞态)时 capture 失败不影响本笔绘制。
    }
    scheduleDraftPaint();
  }

  function handleAnnotatePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (annotationDisabled || e.pointerId !== drawingPointerIdRef.current) return;
    const draft = draftStrokeRef.current;
    if (!draft) return;
    const point = pointFromClient(e.clientX, e.clientY);
    if (!point || !shouldAppendPoint(draft, point)) return;
    // 草稿笔迹提交前只归本 ref 所有,原地追加(O(1));提交后不再修改。
    draft.points.push(point);
    scheduleDraftPaint();
  }

  /** Commit a pointer stroke, or finalize it before a save freezes the snapshot. */
  function commitDraftStroke(draft: AnnotationStroke | null) {
    drawingPointerIdRef.current = null;
    draftStrokeRef.current = null;
    if (draftRafRef.current !== null) {
      cancelAnimationFrame(draftRafRef.current);
      draftRafRef.current = null;
    }
    if (draft && draft.points.length > 0) {
      setRedoStack([]);
      syncAnnotationDraftRef.current([...strokesRef.current, draft], true);
    } else {
      draftPathCacheRef.current = null;
      writeDraftPath('');
    }
  }

  /** 收笔(pointerup / 失去 capture 走这里,较长的 pointercancel 也经此提交;幂等)。 */
  function finishAnnotateStroke(e: React.PointerEvent<HTMLDivElement>) {
    if (annotationDisabled || e.pointerId !== drawingPointerIdRef.current) return;
    commitDraftStroke(draftStrokeRef.current);
  }

  /** Freeze the exact committed stroke set an async save/send will publish. */
  function freezeStrokeSnapshot(): AnnotationStroke[] {
    if (draftStrokeRef.current) commitDraftStroke(draftStrokeRef.current);
    return [...strokesRef.current];
  }

  /**
   * pointercancel(系统 / 浏览器接管了这次触摸或笔输入,并非用户抬笔):很短的
   * 半笔视为误触丢弃,较长的笔迹照常保留,不丢用户真正画的内容。阈值与手机端
   * 多指打断共用。
   */
  function cancelAnnotateStroke(e: React.PointerEvent<HTMLDivElement>) {
    if (annotationDisabled || e.pointerId !== drawingPointerIdRef.current) return;
    const draft = draftStrokeRef.current;
    const rect = imgRef.current?.getBoundingClientRect();
    if (
      draft &&
      rect &&
      annotationStrokeScreenLength(draft.points, rect.width, rect.height) <
        INTERRUPTED_STROKE_DISCARD_SCREEN_PX
    ) {
      resetDraftStroke();
      return;
    }
    finishAnnotateStroke(e);
  }

  /** 即时烧录当前所见(复制/另存为用),实现在共享模块 annotationBurnIn。 */
  async function materializeAnnotatedImage(
    outMimeOverride?: 'image/png' | 'image/jpeg',
  ): Promise<{ blob: Blob; mimeType: string }> {
    const source = await loadImageSourceBase64(currentSrc);
    return burnInAnnotations(source, strokesRef.current, outMimeOverride);
  }

  // 挂载后触发淡入。
  useEffect(() => {
    const raf = requestAnimationFrame(() => setIsVisible(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  // Esc 由最上层浮窗消费一次;+/-/0 缩放;开启会话画廊时用 ←/→ 翻图。
  // biome-ignore lint/correctness/useExhaustiveDependencies: galleryItems 在挂载时固定；这里只订阅一次全局键盘事件，避免反复绑定 DOM listener。
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // 放弃确认框打开期间,按键归确认框(含关闭它的那次 Esc)。
      if (confirmPendingRef.current || e.defaultPrevented) return;
      const annotationShortcutsEnabled =
        !annotationDisabledRef.current && isAnnotatingRef.current;
      // Escape belongs to the foreground preview even when focus is in a
      // background editable control; ChatInput already yields its Escape there.
      if (e.key === 'Escape') {
        if (e.repeat || e.isComposing || e.keyCode === 229) return;
        const overlay = overlayRef.current;
        if (!overlay || isLightboxCovered(overlay)) return;
        if (performance.now() - lastMenuCloseAt.current < 150) return;
        if (
          e.target instanceof Element &&
          !overlay.contains(e.target) &&
          e.target.closest(
            '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]',
          )
        ) {
          return;
        }
        // One Escape is consumed by the foreground preview only. Other mounted
        // image previews observe defaultPrevented below and stay open.
        e.preventDefault();
        e.stopPropagation();
        // 标注模式中 Esc = 放弃标注(清笔迹退出),再按一次才关 lightbox。
        // Background focus closes through the same unsaved-annotation guard.
        if (annotationShortcutsEnabled && lightboxOwnsShortcutTarget(e.target, overlay)) {
          if (!hasUnsavedStrokeChanges()) annotationWriterRef.current.discard();
          else void requestCloseRef.current();
          return;
        }
        void requestCloseRef.current();
        return;
      }
      // Other shortcuts stay with the background conversation. Portaled Radix
      // menus own their keyboard work as well.
      if (isEditableKeyboardTarget(e.target)) return;
      if (e.target instanceof Element && e.target.closest('[role="menu"]')) return;
      // 非模态:焦点已经移到背景对话时,缩放/翻页/标注快捷键不能抢走键盘。
      if (!lightboxOwnsShortcutTarget(e.target, overlayRef.current)) return;
      // 标注模式按住 Space = 平移修饰键(焦点在输入 / 按钮类控件上时让位)。
      if (e.code === 'Space' || e.key === ' ') {
        if (annotationShortcutsEnabled && !isSpacePanExemptTarget(e.target)) {
          e.preventDefault();
          if (!spaceHeldRef.current) {
            spaceHeldRef.current = true;
            setSpaceHeld(true);
          }
        }
        return;
      }
      // 标注模式撤销 / 重做(在修饰键放行守卫之前拦截):⌘/Ctrl+Z 撤销,
      // ⇧⌘Z / Ctrl+Shift+Z 重做,非 mac 另支持 Ctrl+Y。
      if (annotationShortcutsEnabled && (e.metaKey || e.ctrlKey) && (e.key === 'z' || e.key === 'Z')) {
        e.preventDefault();
        if (e.shiftKey) annotationWriterRef.current.redo();
        else annotationWriterRef.current.undo();
        return;
      }
      if (
        annotationShortcutsEnabled &&
        !isMacPlatform() &&
        e.ctrlKey &&
        !e.metaKey &&
        !e.shiftKey &&
        (e.key === 'y' || e.key === 'Y')
      ) {
        e.preventDefault();
        annotationWriterRef.current.redo();
        return;
      }
      // 步进缩放。zoomBy / resetViewport 只读写 ref + 稳定 setter,首帧闭包即终身有效。
      // 带修饰键的组合(Cmd/Ctrl +/-/0 是应用级缩放快捷键)不劫持,原样放行。
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        zoomBy(LIGHTBOX_ZOOM_STEP);
        return;
      }
      if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        zoomBy(1 / LIGHTBOX_ZOOM_STEP);
        return;
      }
      if (e.key === '0') {
        e.preventDefault();
        resetViewport();
        return;
      }
      // gallery 翻页:列表 >1 张时才接管方向键。用 setIndex updater + 闭包里
      // 稳定的 galleryItems(useState 初始化后不变),所以空依赖 effect 不会拿到
      // 过期的下标。环形翻页,到头/到尾自动绕回。
      // 标注模式中禁用翻页(翻页会清空笔迹,误触代价高)。
      if (annotationShortcutsEnabled) return;
      if (galleryItems.length <= 1) return;
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        setIndex((i) => previewAdjacentIndex(i, 1, galleryItems.length));
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setIndex((i) => previewAdjacentIndex(i, -1, galleryItems.length));
      }
    };
    // Space 松开:结束平移修饰(只处理本组件接管过的那次按键)。
    const keyUpHandler = (e: KeyboardEvent) => {
      if ((e.code === 'Space' || e.key === ' ') && spaceHeldRef.current) {
        e.preventDefault();
        spaceHeldRef.current = false;
        setSpaceHeld(false);
      }
    };
    // 窗口失焦时收不到 keyup,修饰状态必须复位,否则回来后无法落笔。
    const blurHandler = () => {
      if (!spaceHeldRef.current) return;
      spaceHeldRef.current = false;
      setSpaceHeld(false);
    };
    document.addEventListener('keydown', handler);
    document.addEventListener('keyup', keyUpHandler);
    window.addEventListener('blur', blurHandler);
    return () => {
      document.removeEventListener('keydown', handler);
      document.removeEventListener('keyup', keyUpHandler);
      window.removeEventListener('blur', blurHandler);
    };
    // handleClose / gallery 都在组件生命周期内稳定(onClose 是调用方传的稳定
    // setState dispatch;gallery 由 useState 初始化后不再变)。只在挂载/卸载
    // 订阅一次是有意为之——每次渲染重订阅会带来无谓的 DOM listener 抖动。
  }, []);

  function handleClose() {
    if (isClosingRef.current || pendingSourceRef?.current) return;
    isClosingRef.current = true;
    setIsVisible(false);
    setTimeout(() => {
      if (mountedRef.current) onClose();
    }, 200);
  }

  const { copyImage } = useImageClipboard(currentSrc);

  // 有笔迹时动作不隐藏,而是按对象分层:位图级动作(复制/另存为)作用于
  // "当前所见"——烧录合成图;文件级动作(默认应用打开/定位目录)指向原图
  // 文件(合成图没有磁盘实体)。
  const { canCopy, canReveal, canOpenWith, canSaveAs, canSendToChat, canOpenInBrowser } =
    mediaActionCapabilities(currentSrc, Boolean(chatSessionId));
  // 远程会话图:origUrl 是 workdir 内文件时,"打开所在目录"经侧边栏文件浏览器
  // 定位远端目录(被控端文件本机 Finder 无从 reveal;缓存图在 workdir 外,
  // 文件浏览器根覆盖不到,不提供)。
  const remoteWorkdirRelPath = (() => {
    if (!currentSrc.startsWith('cindy-remote-media://') || !workingDir) return null;
    const parsed = parseRemoteMediaUrl(currentSrc);
    const origPath = parsed ? xdtFileUrlToPath(parsed.origUrl) : null;
    return origPath ? toWorkdirRel(workingDir, origPath) : null;
  })();
  const canRevealRemote = Boolean(chatSessionId && remoteWorkdirRelPath);
  const hasAnyAction =
    canCopy ||
    canReveal ||
    canRevealRemote ||
    canOpenWith ||
    canSaveAs ||
    canSendToChat ||
    canOpenInBrowser;

  // 画笔入口:发送场景要求能发送到对话(标注的出口是发送);编辑场景(托盘)
  // 出口是保存,不要求会话。源条件 = 字节可达(五种来源全覆盖:http/remote
  // 经 main 取字节进 canvas,无 taint 问题)。
  const canAnnotate =
    !annotationDisabled &&
    (annotationEditRef.current ? true : canSendToChat) &&
    naturalSize !== null &&
    isImageBytesReachable(currentSrc);

  async function handleRevealInFolder(): Promise<void> {
    const res = await window.electronAPI.showItemInFolder(legacyMediaIpcParams(currentSrc));
    if (!res.success) {
      toast.error(res.error ?? t('chat.media.openFolderFailed'));
    }
    setMenuPos(null);
  }

  /** 远程会话图:在侧边栏文件浏览器里定位该远端文件(展开所在目录并选中)。 */
  async function handleRevealRemote(): Promise<void> {
    setMenuPos(null);
    if (!sidebarTargetSessionId || !remoteWorkdirRelPath) return;
    try {
      await openFileInSidebarFileBrowser(sidebarTargetSessionId, remoteWorkdirRelPath);
    } catch {
      toast.error(t('chat.media.openFolderFailed'));
    }
  }

  /** http 图:在系统默认浏览器打开原链接(比"另存后再看"语义更直接)。 */
  async function handleOpenInBrowser(): Promise<void> {
    setMenuPos(null);
    try {
      await window.electronAPI.openExternal(currentSrc);
    } catch {
      toast.error(t('chat.media.openWithAppFailed'));
    }
  }

  async function handleCopyImage(): Promise<void> {
    setMenuPos(null);
    await copyImage(strokesRef.current);
  }

  async function handleOpenWithApp(): Promise<void> {
    try {
      await window.electronAPI.openMediaWithDefaultApp({ url: currentSrc });
    } catch (err) {
      toast.error(extractIpcError(err)?.message ?? t('chat.media.openWithAppFailed'));
    }
    setMenuPos(null);
  }

  async function handleSaveAs(): Promise<void> {
    try {
      // 有笔迹时另存"所见":烧录成 data: URL 交给同一个 save-as IPC
      // (main 侧 classify 原生支持 data:image),原图不动。
      let saveUrl = currentSrc;
      if (strokesRef.current.length > 0) {
        const { blob } = await materializeAnnotatedImage();
        saveUrl = await blobToDataUrl(blob);
      }
      const res = await saveImageAs(saveUrl);
      // 用户在系统对话框里取消不是错误,也不需要 toast。
      if (!res.canceled) toast.success(t('chat.media.imageSaved'));
    } catch (err) {
      toast.error(extractIpcError(err)?.message ?? t('chat.media.saveFailed'));
    }
    setMenuPos(null);
  }

  /**
   * 发送到对话:main 侧为当前会话复制一份新的 xdt-image:// 缓存(不能直接复用
   * 原 URL——托盘移除附件会删缓存文件,复用会误删历史消息的图),然后把
   * AttachedFile 合入 composerDraftStore。非 silent 写入会同时通知挂载中的
   * useAttachments(刷新托盘)与 ChatInput(重设文本并聚焦末尾——正好把焦点
   * 交还输入框,与手机版"回会话页聚焦 composer"一致)。成功后关闭 lightbox。
   */
  async function handleSendToChat(afterSave = handleClose): Promise<AnnotationSaveOutcome> {
    if (!chatSessionId || annotationEditorLocked()) return 'failed';
    // Reconcile with the live parent draft before freezing any terminal snapshot.
    syncAnnotationDraftRef.current(strokesRef.current);
    // Finalize an active pointer stroke before freezing the snapshot, then hold
    // the editor still until the async send settles.
    const strokes = freezeStrokeSnapshot();
    setAnnotationOperationInFlight(true);
    setMenuPos(null);
    try {
      let attached: AttachedFile;
      if (
        strokes.length > 0 &&
        (currentSrc.startsWith('xdt-image://') || currentSrc.startsWith('cindy-media://'))
      ) {
        // 带笔迹 + 会话缓存源(本会话历史图):零复制——直接**引用共享**原图,
        // 矢量笔迹随附件;烧录在发送消息时统一物化。cacheUrlShared 保证从
        // 托盘移除附件时不会误删历史消息仍在用的原图文件。
        // size/ext 在此为草稿期近似值(缓存文件名带扩展名,ext 推导通常准确;
        // size 未知记 0,托盘缩略图不展示大小)——发送物化时由
        // materializeAnnotatedAttachmentsForSend 更新为烧录图的准确值。
        const ext = extractExt(currentSrc) || '.png';
        const name = `annotated-${Date.now()}${ext}`;
        attached = {
          id: crypto.randomUUID(),
          name,
          path: `clipboard://lightbox-annotated-${Date.now()}`,
          ext,
          size: 0,
          category: 'image',
          mimeType: getMimeType(ext, 'image'),
          url: currentSrc,
          originalName: name,
          cacheUrlShared: true,
          annotationStrokes: strokes.map((stroke) => ({ points: [...stroke.points] })),
        };
      } else {
        // 缓存店不原生支持的格式:renderer 经 canvas 光栅化为 PNG 再入缓存
        // ——发送的是光栅化副本,与"模型只认位图"的语义一致;笔迹(若有)
        // 随附件惰性保存。本地源/data: 由 isDirectCacheable 预判;http/remote
        // 源 URL 无法预判 MIME,走 direct 失败后降级到这里。
        const rasterizeToAttachment = async (): Promise<AttachedFile> => {
          const source = await loadImageSourceBase64(currentSrc);
          const { blob, mimeType } = await burnInAnnotations(source, [], 'image/png');
          const name = `image-${Date.now()}.png`;
          const cached = await window.electronAPI.cacheImageFromBuffer({
            sessionId: chatSessionId,
            buffer: new Uint8Array(await blob.arrayBuffer()),
            mimeType,
            suggestedName: name,
          });
          return {
            id: crypto.randomUUID(),
            name,
            path: `clipboard://lightbox-send-${Date.now()}`,
            ext: '.png',
            size: blob.size,
            category: 'image',
            mimeType,
            url: cached.url,
            originalName: name,
            ...(strokes.length > 0
              ? {
                  annotationStrokes: strokes.map((stroke) => ({
                    points: [...stroke.points],
                  })),
                }
              : {}),
          };
        };
        if (!isDirectCacheable(currentSrc)) {
          attached = await rasterizeToAttachment();
        } else {
          // 其余源(xdt-file 四位图 / http / remote-media / base64 data:)或无
          // 笔迹:main 复制一份进会话缓存,附件私有(所有权隔离与既有行为一致)。
          try {
            const meta = await window.electronAPI.cacheMediaForSession({
              url: currentSrc,
              sessionId: chatSessionId,
            });
            attached = {
              id: crypto.randomUUID(),
              name: meta.name,
              // 与剪贴板粘贴的 `clipboard://paste-*` 同型:图片附件以 url 为准,
              // path 只是占位标识来源。
              path: `clipboard://lightbox-send-${Date.now()}`,
              ext: meta.ext,
              size: meta.size,
              category: 'image',
              mimeType: meta.mimeType,
              url: meta.url,
              originalName: meta.name,
              ...(strokes.length > 0
                ? {
                    annotationStrokes: strokes.map((stroke) => ({
                      points: [...stroke.points],
                    })),
                  }
                : {}),
            };
          } catch (err) {
            // http/remote 源的 MIME 只有读到字节后才知道:缓存店拒收的格式
            // (svg/bmp/ico 等,INVALID_PARAMS)降级光栅化 PNG,按钮不该
            // "可见却必失败"(review P2)。其它错误(网络/超限)原样上抛。
            if (extractIpcError(err)?.code !== 'INVALID_PARAMS') throw err;
            attached = await rasterizeToAttachment();
          }
        }
      }
      // 历史标注图的原图已丢失、当前显示的是烧录图:底图本身带红线,转发后仍是
      // 标注图(模型照常收到标注说明)。
      if (
        currentItem.annotationSourceUrl &&
        currentItem.annotationStrokes?.length &&
        failedAnnotationSources.has(currentItem.annotationSourceUrl)
      ) {
        attached = { ...attached, baseAnnotated: true };
      }
      flushDraft(chatSessionId);
      const existing = getDraft(chatSessionId);
      saveDraft(
        chatSessionId,
        {
          text: existing?.text ?? null,
          attachments: [...(existing?.attachments ?? []), attached],
          quotes: existing?.quotes ?? [],
          browserComments: existing?.browserComments ?? [],
        },
        { preserveRemoteOptimisticRecovery: true },
      );
      toast.success(t('chat.media.sentToChat'));
      if (!mountedRef.current) return 'failed';
      // The leave may only follow a snapshot still owned by this editor. An
      // out-of-band newer stroke set re-settles the leave instead of switching.
      if (!sameStrokeSnapshot(strokesRef.current, strokes)) return 'resettle';
      baselineStrokesRef.current = strokes;
      // A leave requested while this send was in flight is replayed by
      // settleBusyLeave; the automatic close must not discard that request.
      if (!leaveRequestedDuringOperationRef.current || afterSave !== handleClose) afterSave();
      return 'applied';
    } catch (err) {
      toast.error(extractIpcError(err)?.message ?? t('chat.media.sendToChatFailed'));
      return 'failed';
    } finally {
      setAnnotationOperationInFlight(false);
    }
  }

  /**
   * 编辑模式出口:把当前笔迹(可能为空——用户撤光了之前的编辑)交回调用方
   * 更新托盘附件。惰性烧录:这里不产位图,发送消息时统一物化。
   */
  async function handleAnnotationSave(afterSave = handleClose): Promise<AnnotationSaveOutcome> {
    const writer = annotationEditRef.current;
    if (
      annotationDisabledRef.current ||
      !writer ||
      annotationEditorLocked()
    )
      return 'failed';
    // Reconcile with the live parent draft before freezing any terminal snapshot.
    syncAnnotationDraftRef.current(strokesRef.current);
    // Finalize an active pointer stroke before freezing the snapshot, then hold
    // the editor still until the async save settles.
    const savedStrokes = freezeStrokeSnapshot();
    setAnnotationOperationInFlight(true);
    try {
      await writer.onSave({
        strokes: savedStrokes.map((stroke) => ({ points: [...stroke.points] })),
      });
      if (!mountedRef.current) return 'failed';
      // A newer stroke set keeps the editor and re-settles the pending leave.
      if (!sameStrokeSnapshot(strokesRef.current, savedStrokes)) return 'resettle';
      baselineStrokesRef.current = savedStrokes;
      // See handleSendToChat: a busy leave owns the next transition.
      if (!leaveRequestedDuringOperationRef.current || afterSave !== handleClose) afterSave();
      return 'applied';
    } catch (err) {
      toast.error(extractIpcError(err)?.message ?? t('chat.media.annotateSaveFailed'));
      return 'failed';
    } finally {
      setAnnotationOperationInFlight(false);
    }
  }

  // 只点预览窗内空白背景才关闭;菜单刚关、标注中、图片/浮窗拖拽松手都不关。
  // 退出时仍走标注保存/放弃确认,和标题栏按钮、集合翻页、换图一致。
  const closeFromBackdrop = () => {
    if (performance.now() - lastMenuCloseAt.current < 150) return;
    if (isAnnotating) return;
    if (dragMovedRef.current) {
      dragMovedRef.current = false;
      return;
    }
    void requestClose();
  };

  const panelStyle = {
    position: 'fixed',
    left: panelRect.x,
    top: panelRect.y,
    width: panelRect.width,
    height: panelRect.height,
    overflow: 'hidden',
    zIndex: Z_INDEX_LAYERS.fullscreen,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    transition: 'opacity 200ms ease',
    opacity: isVisible ? 1 : 0,
    cursor: 'default',
    '--preview-width': `${panelRect.width}px`,
    '--preview-height': `${panelRect.height}px`,
    ...WINDOW_NO_DRAG_STYLE,
  } as React.CSSProperties;

  // Parent-owned drafts survive outside the message render window. Only a
  // viewer-local unsaved/in-flight editor can be lost by trimming its host.
  const viewerLocalAnnotationPending =
    !draftOwnedByParent &&
    (hasUnsavedStrokeChanges() || annotationOperationInFlight);

  const overlay = (
    // FocusScope 只负责打开时把焦点移入浮窗、卸载时还给触发器;trapped=false
    // 让 Tab 能穿过非模态浮窗进入背景对话。
    <FocusScope
      onUnmountAutoFocus={restorePreviewFocus}
      asChild
      onMountAutoFocus={(event) => {
        event.preventDefault();
        focusPreviewPanel();
      }}
    >
    {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: 非模态浮窗的键盘关闭由全局 Escape 处理；点击空白背景关闭是 lightbox 本身的交互。 */}
    <div
      ref={overlayRef}
      data-lightbox-layer
      data-preview-window-mode={panelMode}
      data-preview-annotation-unsaved={viewerLocalAnnotationPending ? 'true' : undefined}
      data-preview-annotation-trim-host={
        viewerLocalAnnotationPending && messageStreamTrimHost ? messageStreamTrimHost : undefined
      }
      data-preview-annotation-row-key={
        viewerLocalAnnotationPending && messageStreamRowKey ? messageStreamRowKey : undefined
      }
      data-work-group-preview={workGroupPreviewId ?? undefined}
      data-preview-host={previewHostId ?? workGroupPreviewId ?? undefined}
      data-preview-ancestor-hosts={
        previewAncestorHosts.length ? JSON.stringify(previewAncestorHosts) : undefined
      }
      data-preview-persistent-narration={persistentWorkGroupPreviewHost ?? undefined}
      role="dialog"
      aria-modal={false}
      tabIndex={-1}
      aria-label={filename ?? t('attachmentPreview.image')}
      className={PREVIEW_PANEL_CLASS}
      style={panelStyle}
      // Pointer activation also owns keyboard focus: controls with keepPointerFocus
      // suppress native focus, so shortcuts would otherwise stay with the background.
      // focusPreviewPanel is a no-op for focus already inside this layer.
      onPointerDownCapture={focusPreviewPanel}
      onFocusCapture={activatePreviewPanel}
      onClick={(e) => {
        // 右键菜单刚关闭、标注模式(防误触丢笔迹)、拖拽平移松手时都不关闭;
        // 只有点在空白背景上才关闭,点在图片(或其它子元素)上不关,给双击缩放让路。
        if (e.target !== e.currentTarget) return;
        closeFromBackdrop();
      }}
    >
        <PreviewHeader
          name={
            // The opener's name only describes the image it opened on; after
            // switching, each image shows its own name.
            (index === gallery.start ? filename : undefined) ||
            currentItem.name ||
            previewSourceName(currentSrc, t('attachmentPreview.image'))
          }
          detail={
            currentNaturalSize ? `${currentNaturalSize.w} × ${currentNaturalSize.h}` : undefined
          }
          onClose={() => {
            void requestClose();
          }}
          onSave={canSaveAs ? handleSaveAs : undefined}
          actions={<ImagePreviewWindowActions mode={panelMode} onDock={dock} />}
          isDraggable
          onPointerDown={handleHeaderPointerDown}
          onMenuClose={() => {
            lastMenuCloseAt.current = performance.now();
          }}
          menu={
            <>
              {canCopy ? (
                <DropdownMenuItem onClick={handleCopyImage}>
                  <Copy className="mr-2 h-4 w-4" />
                  {t('chat.media.copyImage')}
                </DropdownMenuItem>
              ) : null}
              {canOpenWith ? (
                <DropdownMenuItem onClick={handleOpenWithApp}>
                  <ExternalLink className="mr-2 h-4 w-4" />
                  {t('chat.media.openWithApp')}
                </DropdownMenuItem>
              ) : null}
              {canOpenInBrowser ? (
                <DropdownMenuItem onClick={handleOpenInBrowser}>
                  <Globe className="mr-2 h-4 w-4" />
                  {t('chat.media.openInBrowser')}
                </DropdownMenuItem>
              ) : null}
              {canSendToChat ? (
                <DropdownMenuItem onClick={() => void handleSendToChat()}>
                  <MessageSquarePlus className="mr-2 h-4 w-4" />
                  {t('chat.media.sendToChat')}
                </DropdownMenuItem>
              ) : null}
            </>
          }
        />
        {loadFailed === currentLoad ? (
          <div
            className="absolute z-[2] flex flex-col items-center gap-3 rounded-xl bg-[var(--surface)] p-6 text-[var(--text-secondary)]"
            role="status"
          >
            <p>{t('chat.media.imageMissing')}</p>
            <button
              type="button"
              className="rounded-full border border-[var(--border-default)] px-4 py-2 text-sm"
              onClick={() => {
                setLoadFailed(null);
                setRetryVersion((value) => value + 1);
              }}
            >
              {t('attachmentPreview.retry')}
            </button>
          </div>
        ) : null}
        {/* 图片 + 标注层的公共 transform 容器:缩放/平移作用在容器上,SVG 笔迹
          天然跟随图片。容器是 flex item,尺寸自适应贴合图片盒。 */}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: 容器接管缩放/平移/画笔手势;点击背景关闭由 overlay 处理。 */}
      <div
        style={{
          position: 'relative',
          transform: `translate(${translate.x}px, ${translate.y}px) scale(${scale})`,
          transformOrigin: 'center center',
          // 拖拽/连续滚轮期间关过渡,跟手;步进缩放(键盘/双击)时 80ms 平滑。
          transition: isDragging || isWheeling ? 'none' : 'transform 80ms ease-out',
          cursor: isAnnotating
            ? isDragging
              ? 'grabbing'
              : spaceHeld
                ? scale > 1
                  ? 'grab'
                  : 'default'
                : 'crosshair'
            : scale > 1
              ? isDragging
                ? 'grabbing'
                : 'grab'
              : 'default',
          // 标注模式下触屏 / 笔的拖动全部交给画笔,不触发浏览器滚动 / 缩放手势。
          touchAction: isAnnotating ? 'none' : undefined,
        }}
        onMouseDown={isAnnotating ? handleAnnotateMouseDown : handleImageMouseDown}
        onPointerDown={isAnnotating ? handleAnnotatePointerDown : handleImagePointerDown}
        onPointerMove={isAnnotating ? handleAnnotatePointerMove : undefined}
        onPointerUp={isAnnotating ? finishAnnotateStroke : undefined}
        onPointerCancel={isAnnotating ? cancelAnnotateStroke : undefined}
        onLostPointerCapture={isAnnotating ? finishAnnotateStroke : handlePanLostPointerCapture}
        onDoubleClick={isAnnotating ? undefined : handleImageDoubleClick}
      >
        <img
            key={`${retryVersion}:${itemImage.revision}`}
            ref={imgRef}
          src={currentSrc}
          alt=""
          draggable={false}
          style={{
            display: 'block',
            // viewBox-only SVG 在 shrink-to-fit 容器中仅靠 max-* 会塌成 0×0；
            // onLoad 后写入 contain 结果，同时让标注层与真实图片盒严格同尺寸。
            width: fittedImageSize?.width,
            height: fittedImageSize?.height,
            maxWidth: 'calc(var(--preview-width) - 80px)',
            maxHeight: 'calc(var(--preview-height) - 160px)',
            objectFit: 'contain',
            userSelect: 'none',
          }}
          onLoad={(e) => {
              setLoadFailed(null);
              setNaturalSize({
              src: currentSrc,
              w: e.currentTarget.naturalWidth,
              h: e.currentTarget.naturalHeight,
            });
          }}
          // 右键 context-menu 单独在下面处理。
          onContextMenu={(e) => {
            // 标注模式中不弹菜单(菜单项都作用于原图,与画笔态语义冲突)。
            if (!hasAnyAction || isAnnotating) return;
            e.preventDefault();
            e.stopPropagation();
            setMenuPos({ x: e.clientX, y: e.clientY });
          }}
          // image-local-cache F4：lightbox 只放大已知可用图片。底层文件消失时
          // (例如缓存被清理)，关闭 lightbox 并提示；背后的缩略图卡片会显示自己的
          // ImageMissingPlaceholder，用户仍能看到上下文。
          // 例外:历史标注图的未烧录原图丢失而烧录图仍在时,退回烧录图、清空预置
          // 笔迹(在烧录图上叠新标),不关闭。
          onError={() => {
            const sourceUrl = currentItem.annotationSourceUrl;
            if (sourceUrl && currentSrc === sourceUrl && currentItem.src !== sourceUrl) {
              log.info('annotation source missing, falling back to burned image');
              setFailedAnnotationSources((prev) => new Set(prev).add(sourceUrl));
              baselineStrokesRef.current = EMPTY_STROKES;
              resetDraftStroke();
              setRedoStack([]);
              syncAnnotationDraftRef.current([], true);
              return;
            }
              setLoadFailed(currentLoad);
          }}
        />
        {/* 标注层:viewBox = 图片自然尺寸,归一化笔迹 × 自然尺寸 = path 坐标,
            与烧录坐标一致(所见即所得)。pointerEvents 关闭,事件由容器接管。 */}
        {currentNaturalSize && (strokes.length > 0 || isAnnotating) ? (
          <AnnotationStrokesSvg
            strokes={strokes}
            naturalWidth={currentNaturalSize.w}
            naturalHeight={currentNaturalSize.h}
            style={ANNOTATION_OVERLAY_STYLE}
            draftRefs={draftPathRefs}
          />
        ) : null}
      </div>
      {hasAnyAction ? (
        <DropdownMenu
          open={menuPos !== null}
          onOpenChange={(open) => {
            if (!open) {
              setMenuPos(null);
              lastMenuCloseAt.current = performance.now();
            }
          }}
        >
          <DropdownMenuTrigger asChild>
            <span
              aria-hidden
              style={{
                position: 'fixed',
                left: menuPos?.x ?? 0,
                top: menuPos?.y ?? 0,
                width: 0,
                height: 0,
                pointerEvents: 'none',
              }}
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            sideOffset={2}
          >
            {canAnnotate && !isAnnotating ? (
              <DropdownMenuItem
                onClick={() => {
                  setIsAnnotating(true);
                  setMenuPos(null);
                }}
              >
                <Pen className="mr-2 h-4 w-4" />
                {t('chat.media.annotate')}
              </DropdownMenuItem>
            ) : null}
            {canCopy ? (
              <DropdownMenuItem onClick={handleCopyImage}>
                <Copy className="mr-2 h-4 w-4" />
                {t('chat.media.copyImage')}
              </DropdownMenuItem>
            ) : null}
            {canReveal ? (
              <DropdownMenuItem onClick={handleRevealInFolder}>
                <FolderOpen className="mr-2 h-4 w-4" />
                {t('chat.media.revealImage')}
              </DropdownMenuItem>
            ) : null}
            {canRevealRemote ? (
              <DropdownMenuItem onClick={handleRevealRemote}>
                <FolderOpen className="mr-2 h-4 w-4" />
                {t('chat.media.revealImageSidebar')}
              </DropdownMenuItem>
            ) : null}
            {canOpenInBrowser ? (
              <DropdownMenuItem onClick={handleOpenInBrowser}>
                <Globe className="mr-2 h-4 w-4" />
                {t('chat.media.openInBrowser')}
              </DropdownMenuItem>
            ) : null}
            {canOpenWith ? (
              <DropdownMenuItem onClick={handleOpenWithApp}>
                <ExternalLink className="mr-2 h-4 w-4" />
                {t('chat.media.openWithApp')}
              </DropdownMenuItem>
            ) : null}
            {canSaveAs ? (
              <DropdownMenuItem onClick={handleSaveAs}>
                <Download className="mr-2 h-4 w-4" />
                {t('chat.media.saveAs')}
              </DropdownMenuItem>
            ) : null}
            {canSendToChat ? (
              <DropdownMenuItem onClick={() => void handleSendToChat()}>
                <MessageSquarePlus className="mr-2 h-4 w-4" />
                {t('chat.media.sendToChat')}
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
        <PreviewFooter>
          <LightboxToolbarButton
            label={t('chat.mermaidLightbox.zoomOut')}
            disabled={scale <= IMAGE_MIN_SCALE}
            onClick={() => zoomBy(1 / LIGHTBOX_ZOOM_STEP)}
          >
            <Minus className="h-4 w-4" />
          </LightboxToolbarButton>
          <DropdownMenu
            onOpenChange={(open) => {
              if (!open) lastMenuCloseAt.current = performance.now();
            }}
          >
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="min-w-16 rounded-full px-3 py-2 text-xs tabular-nums hover:bg-[var(--surface-hover)]"
              >
                {Math.round(
                  scale *
                    (fittedImageSize && currentNaturalSize
                      ? fittedImageSize.width / currentNaturalSize.w
                      : 1) *
                    100,
                )}
                %
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem onClick={resetViewport}>
                {t('attachmentPreview.fit')}
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => {
                  if (fittedImageSize && currentNaturalSize)
                    applyViewport({
                      scale: Math.max(1, currentNaturalSize.w / fittedImageSize.width),
                      tx: 0,
                      ty: 0,
                    });
                }}
              >
                {t('attachmentPreview.actualSize')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <LightboxToolbarButton
            label={t('chat.mermaidLightbox.zoomIn')}
            disabled={scale >= LIGHTBOX_MAX_SCALE}
            onClick={() => zoomBy(LIGHTBOX_ZOOM_STEP)}
          >
            <Plus className="h-4 w-4" />
          </LightboxToolbarButton>
          <LightboxToolbarButton label={t('attachmentPreview.fit')}
          onClick={resetViewport}>
            <Maximize className="h-4 w-4" />
          </LightboxToolbarButton>
          <div className="mx-2 h-5 w-px bg-[var(--border-default)]" />
          {isAnnotating ? (
            <>
          <LightboxToolbarButton
            onClick={() => void discardAnnotation()}
            label={t('chat.media.annotateDiscard')}
            keepPointerFocus
          >
            <X className="h-4 w-4" />
          </LightboxToolbarButton>
          <LightboxToolbarButton
            onClick={undoLastStroke}
            label={t('chat.media.annotateUndo')}
            disabled={strokes.length === 0}
            keepPointerFocus
          >
            <Undo2 className="h-4 w-4" />
          </LightboxToolbarButton>
          <LightboxToolbarButton
            onClick={redoStroke}
            label={t('chat.media.annotateRedo')}
            disabled={!canRedo}
            keepPointerFocus
          >
            <Redo2 className="h-4 w-4" />
          </LightboxToolbarButton>
          <LightboxToolbarButton
              onClick={() =>
                void (annotationEditRef.current
                  ? handleAnnotationSave()
                  : handleSendToChat())
              }
              label={t(
                annotationEditRef.current
                  ? 'chat.media.annotateSave'
                  : 'chat.media.sendToChat',
              )}
              keepPointerFocus
            >
              <Check className="h-4 w-4" />
            </LightboxToolbarButton>
            </>
          ) : (
            <>
              {canAnnotate ? (
                <LightboxToolbarButton
                  onClick={() => setIsAnnotating(true)}
                  label={t('chat.media.annotate')}
                >
                  <Pen className="h-4 w-4" />
                </LightboxToolbarButton>
              ) : null}
              {canSendToChat ? (
                <LightboxToolbarButton
                  onClick={() => void handleSendToChat()}
                  label={t('chat.media.sendToChat')}
                >
                  <MessageSquarePlus className="h-4 w-4" />
                </LightboxToolbarButton>
              ) : null}
            </>
          )}
      {hasMultiple && !isAnnotating ? (
        <>
          <div className="mx-2 h-5 w-px bg-[var(--border-default)]" />
              <LightboxToolbarButton
                label={t('chat.media.prevImage')}
                disabled={index === 0}
                onClick={() =>
                  setIndex((value) => previewAdjacentIndex(value, -1, galleryItems.length))}
          >
            <ChevronLeft className="h-4 w-4" />
          </LightboxToolbarButton>
              <DropdownMenu
                onOpenChange={(open) => {
                  if (!open) lastMenuCloseAt.current = performance.now();
                }}
              >
                <DropdownMenuTrigger asChild>
          <button
            type="button"
                    className="rounded-full px-3 py-2 text-xs tabular-nums hover:bg-[var(--surface-hover)]"
                  >
            {index + 1} / {galleryItems.length}
          </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent className="max-h-72 overflow-auto">
                  {galleryItems.map((item, itemIndex) => (
                    <DropdownMenuItem
                      key={item.galleryId ?? `${itemIndex}:${item.src}`}
                      onClick={() => setIndex(itemIndex)}
                    >
                      {itemIndex + 1}.{' '}
                      {item.name || previewSourceName(item.src, t('attachmentPreview.image'))}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
              <LightboxToolbarButton
                label={t('chat.media.nextImage')}
                disabled={index === galleryItems.length - 1}
                onClick={() =>
                  setIndex((value) => previewAdjacentIndex(value, 1, galleryItems.length))
                }
              >
                <ChevronRight className="h-4 w-4" />
              </LightboxToolbarButton>
        </>
      ) : null}
        </PreviewFooter>
        <ImagePreviewResizeHandle onResizeStart={startResize} />
      </div>
    </FocusScope>
  );

  return createPortal(overlay, document.body);
}
