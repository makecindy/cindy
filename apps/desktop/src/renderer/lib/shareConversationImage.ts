/**
 * shareConversationImage — 「把选中的对话生成一张图」的光栅化管线(renderer)。
 *
 * 做法是**克隆聊天流里已渲染好的消息 DOM**,而不是拿消息数据重新渲染一遍 React。
 * 理由:正文里的 mermaid(懒加载 + 异步 render)、KaTeX、代码高亮、已 decode 的图片
 * 在流里都已是最终形态,克隆即可拿到;重新渲染要自己判定「什么时候算渲染完」,
 * 风险和代码量都高得多。被勾选的消息一定是用户当时看得见的,所以它的 DOM 必然在
 * MessageStream 的 render-window 内。
 *
 * 关键一步是**图片必须先转 data URL**:自定义协议(cindy-media:// 等)的图打进
 * canvas 会 taint,随后 toBlob 被跨源拦截 —— 这条教训已记录在 annotationBurnIn.ts
 * 文件头,那里的 `loadImageSourceBase64` 正是为此存在,这里直接复用。
 *
 * 脱敏只做凭证(产品口径):复用 maker-shared 的 redactSensitiveText,逐 text node
 * 改写,不碰 DOM 结构。
 */

import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { resolveUserImageTileGeometry, userImageTileMinWidth } from '@cindy/maker-shared/user-image-strip';
import { diffChars } from 'diff';

import { isImageBytesReachable, loadImageSourceBase64 } from '@/lib/annotationBurnIn';
import { createLogger } from '@/lib/logger';
import {
  computeExportScale,
  domToPngBlob,
  EXPORT_MAX_OUTPUT_PIXELS,
  resolveExportBackground,
} from '@/lib/rasterizeToImage';

const log = createLogger('ShareConversationImage');

/**
 * Desktop 长图可安全使用比共享默认值更长的单边；像素总量仍沿用 4096² 预算，
 * 所以窄长聊天记录不会因“塞不进正方形”被误拒绝，也不会放大位图内存峰值。
 */
const SHARE_IMAGE_MAX_EDGE_PX = 16_384;

/** 消息行挂的定位属性 —— 与 MessageStream 的 wrapper 保持一致。 */
export const SHARE_SESSION_ATTR = 'data-share-session-id';
export const SHARE_MESSAGE_ATTR = 'data-share-message-id';
/** 打了这个标记的元素是纯交互件(操作栏、复选框、hover 工具栏),不进图。 */
export const SHARE_EXCLUDE_ATTR = 'data-share-exclude';
/**
 * 消息来源标注(来源标签、设备 / 插件标签、Hook 卡片渠道头、共享任务作者行)。
 * 分享图一律不带来源:这些是本机视角的归属信息(任务名、设备名、渠道、成员名),
 * 发给别人既无意义又可能泄露身份;正文保留。
 */
export const SHARE_SOURCE_ATTR = 'data-share-source';
/**
 * 流里尚未加载完、暂时隐藏的图片(ChatLoadingImage)。分享管线自己读图片字节,
 * 克隆时恢复显示,不能因为流里还在转圈就让图从产物里消失。
 */
export const SHARE_PENDING_IMAGE_ATTR = 'data-share-image-pending';
/**
 * 远程任务里还没滚到附近、尚未开始取的图片(ChatLoadingImage 按需加载):`<img>` 暂不带
 * src,地址放在这个属性上。克隆时还原成 src,分享产物不因用户没滚到而缺图。
 */
export const SHARE_DEFERRED_IMAGE_SRC_ATTR = 'data-share-image-src';
/** 选择态临时附加的布局类(如勾选框留出的 ml-8 / ml-10),克隆进导出图时剥离。 */
export const SHARE_STRIP_CLASS_ATTR = 'data-share-strip-class';
/** 群聊消息的发言人标识键:用于判定导出序列中是否需要补全头像与名字。 */
export const SHARE_SPEAKER_ATTR = 'data-share-speaker-key';
/** 消息流将本条归入上一发言段。 */
export const SHARE_CONTINUED_ATTR = 'data-share-continued';
/**
 * 群聊分享图的身份元素标记:
 * - `show`: 流内隐藏、当本条在导出图中作为新发言段首条时展示(如自己的头像/名字,或跳选出的连发消息头像/名字)
 * - `spacer`: 流内隐藏、当本条与导出图前一条同发言人连续时占位对齐
 * - `continued-only`: 流内连发消息的 hover 时间占位,导出时移除
 */
export const SHARE_IDENTITY_ATTR = 'data-share-identity';
/** 头像图片内联失败时的首字兜底文本,避免头像退化成空色圆。 */
export const SHARE_AVATAR_FALLBACK_ATTR = 'data-share-avatar-fallback';

/**
 * 克隆体里必须清掉的锚点属性:离屏容器挂在 document 内,这些 data 属性会让
 * 全局 querySelector(PrevMessageJumpChip 的 data-user-msg-id、消息导航的
 * data-message-client-id(s)、本模块自己的定位属性)命中克隆节点,干扰真实
 * 聊天流的滚动/跳转逻辑。
 * 注意**不清 `id`** —— mermaid / KaTeX 产物内部有 `url(#…)` 自引用,清掉会破图。
 */
const CLONE_STRIPPED_ATTRS = [
  'data-user-msg-id',
  'data-message-client-id',
  'data-message-client-ids',
  SHARE_SESSION_ATTR,
  SHARE_MESSAGE_ATTR,
  SHARE_SPEAKER_ATTR,
  SHARE_CONTINUED_ATTR,
  SHARE_STRIP_CLASS_ATTR,
  SHARE_IDENTITY_ATTR,
] as const;

export interface BuildShareImageOptions {
  /** 会话 id —— 与 sessionId 一起定位,避免命中内嵌的第二个 MessageStream。 */
  sessionId: string;
  /** 已选 clientId,**必须按消息流顺序**传入(顺序即图片里的顺序)。 */
  orderedSelectedIds: readonly string[];
  /** 内容宽度(px),与聊天流同宽,保证换行与流里所见一致。 */
  contentWidth: number;
  /** 页脚品牌 logo 的 URL(打包资源,同源)。 */
  logoSrc: string;
  /** 页脚 Cindy 角色主视觉的 URL(打包资源,同源)。 */
  characterSrc?: string;
}

/** 找不到任何选中消息的 DOM 时抛这个 —— 调用方据此 toast。 */
export class ShareImageNoContentError extends Error {
  constructor() {
    super('no selected message nodes found');
    this.name = 'ShareImageNoContentError';
  }
}

/** 找不到仍挂载的已选消息时抛这个 —— 调用方应引导用户滚回后重试。 */
export class ShareImageSelectionNotMountedError extends Error {
  constructor() {
    super('one or more selected message nodes are not mounted');
    this.name = 'ShareImageSelectionNotMountedError';
  }
}

/** 选区过长或过宽、只能缩成低于 1x 的不可读缩略图时抛这个。 */
export class ShareImageTooLargeError extends Error {
  constructor() {
    super('selected content exceeds the readable share image size');
    this.name = 'ShareImageTooLargeError';
  }
}

/**
 * 当前**已渲染**的可选消息 id,按文档顺序(= 消息流顺序)。
 *
 * 为什么以 DOM 而不是 messages 数组为事实源:MessageStream 有 render-window,
 * 长会话里较早的消息还没 mount。若「全选」按 messages 全集来,窗口外那些消息会被
 * 选上却克隆不到,产物图静默缺内容 —— 用户看不出少了东西。而选择框本身也只长在
 * 已渲染的消息上(看不见的消息点不到),所以「可选 = 已渲染」本就是用户看到的语义。
 */
export function queryShareableMessageIds(sessionId: string): string[] {
  const selector = `[${SHARE_SESSION_ATTR}="${cssAttrValue(sessionId)}"][${SHARE_MESSAGE_ATTR}]`;
  return Array.from(document.querySelectorAll<HTMLElement>(selector))
    .map((el) => el.getAttribute(SHARE_MESSAGE_ATTR) ?? '')
    .filter(Boolean);
}

/**
 * 删掉纯交互件。给元素打 `data-share-exclude` 比在这里靠 class 名猜稳:
 * 组件改样式不会让清洗失效。
 */
export function stripInteractiveElements(root: HTMLElement): void {
  root.querySelectorAll(`[${SHARE_EXCLUDE_ATTR}]`).forEach((el) => el.remove());
}

/** 删掉消息来源标注(见 SHARE_SOURCE_ATTR),只留正文。 */
export function stripMessageSources(root: HTMLElement): void {
  root.querySelectorAll(`[${SHARE_SOURCE_ATTR}]`).forEach((el) => el.remove());
}

function isSafeDeferredImageSrc(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../')) return true;
  try {
    const protocol = new URL(trimmed).protocol.toLowerCase();
    if (
      protocol === 'https:'
      || protocol === 'http:'
      || protocol === 'cindy-media:'
      || protocol === 'cindy-remote-media:'
      || protocol === 'xdt-image:'
      || protocol === 'xdt-file:'
      || protocol === 'blob:'
      || protocol === 'file:'
    ) {
      return true;
    }
    if (protocol === 'data:') {
      return /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|x-icon);base64,/i.test(trimmed);
    }
    return false;
  } catch {
    return false;
  }
}

const DEFERRED_IMAGE_SRC_META_MAP: Record<string, string> = {
  '<': '%3C',
  '>': '%3E',
  '"': '%22',
};

function sanitizeDeferredImageSrc(value: string): string | null {
  const trimmed = value.trim();
  if (!isSafeDeferredImageSrc(trimmed)) return null;
  return trimmed.replace(/[<">]/g, (ch) => DEFERRED_IMAGE_SRC_META_MAP[ch] ?? ch);
}

/** 恢复流里仍在加载、被隐藏的图片(见 SHARE_PENDING_IMAGE_ATTR)。 */
export function revealPendingImages(root: HTMLElement): void {
  root.querySelectorAll<HTMLImageElement>(`img[${SHARE_PENDING_IMAGE_ATTR}]`).forEach((el) => {
    el.removeAttribute(SHARE_PENDING_IMAGE_ATTR);
    el.style.removeProperty('display');
    const deferredSrc = el.getAttribute(SHARE_DEFERRED_IMAGE_SRC_ATTR);
    if (deferredSrc) {
      el.removeAttribute(SHARE_DEFERRED_IMAGE_SRC_ATTR);
      const safeSrc = sanitizeDeferredImageSrc(deferredSrc);
      if (safeSrc) el.setAttribute('src', safeSrc);
    }
  });
}

/** 清掉会污染全局 querySelector 的锚点属性(见 CLONE_STRIPPED_ATTRS 注释)。 */
export function stripCloneAnchors(root: HTMLElement): void {
  for (const attr of CLONE_STRIPPED_ATTRS) {
    if (root.hasAttribute(attr)) root.removeAttribute(attr);
    root.querySelectorAll(`[${attr}]`).forEach((el) => el.removeAttribute(attr));
  }
}

/**
 * 纯布局容器标签:清洗后若只剩这些且没有文字,就是空壳。判空用「只剩容器」而不是
 * 「有某几种媒体」—— 音频播放器、分隔线等非文字元素种类多且会增加,白名单漏一种
 * 就会把整条有内容的消息误删。
 */
const SHARE_LAYOUT_ONLY_TAGS = new Set(['DIV', 'SPAN', 'P', 'SECTION', 'BR']);

/** 剥离仅用于选择态布局的临时 class(见 SHARE_STRIP_CLASS_ATTR)。 */
function stripSelectionClasses(root: HTMLElement): void {
  const targets: HTMLElement[] = [];
  if (root.hasAttribute(SHARE_STRIP_CLASS_ATTR)) targets.push(root);
  root.querySelectorAll<HTMLElement>(`[${SHARE_STRIP_CLASS_ATTR}]`).forEach((el) => targets.push(el));
  for (const el of targets) {
    const tokens = (el.getAttribute(SHARE_STRIP_CLASS_ATTR) ?? '').split(/\s+/).filter(Boolean);
    if (tokens.length > 0) el.classList.remove(...tokens);
    el.removeAttribute(SHARE_STRIP_CLASS_ATTR);
  }
}

/** 根据本条在导出序列中的位置,展开或收起群聊分享图的发言人身份元素。 */
function resolveShareSpeakerIdentity(root: HTMLElement, startSpeakerBlock: boolean): void {
  root.querySelectorAll<HTMLElement>(`[${SHARE_IDENTITY_ATTR}]`).forEach((el) => {
    const role = el.getAttribute(SHARE_IDENTITY_ATTR);
    if (role === 'show') {
      if (startSpeakerBlock) {
        el.classList.remove('hidden');
        el.style.removeProperty('display');
        el.removeAttribute(SHARE_IDENTITY_ATTR);
      } else {
        el.remove();
      }
      return;
    }
    if (role === 'spacer') {
      if (!startSpeakerBlock) {
        el.classList.remove('hidden');
        el.style.removeProperty('display');
        el.removeAttribute(SHARE_IDENTITY_ATTR);
      } else {
        el.remove();
      }
      return;
    }
    if (role === 'continued-only') {
      el.remove();
    }
  });
}

/**
 * 克隆一条消息并做完全部清洗(交互件、来源标注、收起态、锚点)。清洗后没有文字、
 * 也只剩纯布局容器时返回 null:例如只发了 `$指令` 的消息,插件标注被剥掉后只剩
 * 空壳,留着会在图里占一段空白,单独分享时更会生成只有页脚的空图。
 */
export function prepareShareMessageClone(
  node: HTMLElement,
  options?: { startSpeakerBlock?: boolean },
): HTMLElement | null {
  const clone = node.cloneNode(true) as HTMLElement;
  stripSelectionClasses(clone);
  stripInteractiveElements(clone);
  stripMessageSources(clone);
  resolveShareSpeakerIdentity(clone, options?.startSpeakerBlock ?? true);
  revealPendingImages(clone);
  expandCollapsedMessages(clone);
  stripCloneAnchors(clone);
  if ((clone.textContent ?? '').trim().length > 0) return clone;
  const hasNonLayoutElement = Array.from(clone.querySelectorAll('*')).some(
    (el) => !SHARE_LAYOUT_ONLY_TAGS.has(el.tagName),
  );
  return hasNonLayoutElement ? clone : null;
}

const REDACTION_SCOPE_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DIV',
  'DL',
  'FIELDSET',
  'FIGURE',
  'FOOTER',
  'FORM',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'TABLE',
  'TD',
  'TH',
  'TR',
  'UL',
]);

interface TextNodeRange {
  node: Text;
  start: number;
  end: number;
}

function redactionScopeFor(node: Text, root: HTMLElement): Element {
  let current = node.parentElement;
  while (current && current !== root) {
    if (REDACTION_SCOPE_TAGS.has(current.tagName)) return current;
    current = current.parentElement;
  }
  return root;
}

function textNodeRanges(nodes: readonly Text[]): TextNodeRange[] {
  let offset = 0;
  return nodes.map((node) => {
    const text = node.nodeValue ?? '';
    const range = { node, start: offset, end: offset + text.length };
    offset = range.end;
    return range;
  });
}

function textNodeIndexAtOffset(ranges: readonly TextNodeRange[], offset: number): number {
  for (let index = 0; index < ranges.length; index += 1) {
    const range = ranges[index];
    if (offset < range.end || (offset === range.end && index === ranges.length - 1)) {
      return index;
    }
  }
  return Math.max(0, ranges.length - 1);
}

function projectRedactedText(nodes: readonly Text[], redactedText: string): void {
  const ranges = textNodeRanges(nodes);
  const projected = nodes.map(() => '');
  const originalText = ranges.map((range) => range.node.nodeValue ?? '').join('');
  let originalOffset = 0;

  for (const change of diffChars(originalText, redactedText)) {
    if (change.added) {
      const index = textNodeIndexAtOffset(ranges, originalOffset);
      projected[index] += change.value;
      continue;
    }

    if (change.removed) {
      originalOffset += change.value.length;
      continue;
    }

    let valueOffset = 0;
    while (valueOffset < change.value.length) {
      const index = textNodeIndexAtOffset(ranges, originalOffset + valueOffset);
      const range = ranges[index];
      const available = range.end - (originalOffset + valueOffset);
      const chunkLength = Math.min(available, change.value.length - valueOffset);
      projected[index] += change.value.slice(valueOffset, valueOffset + chunkLength);
      valueOffset += chunkLength;
    }
    originalOffset += change.value.length;
  }

  nodes.forEach((node, index) => {
    node.nodeValue = projected[index];
  });
}

/**
 * 按逻辑连续文本段脱敏,再把结果投影回原有 text node。只改 nodeValue,不动结构 ——
 * 已渲染的 markdown(代码高亮的 span 切分、KaTeX 的字形节点)必须原样保留。
 * 不能逐 node 调用:JSON 高亮会把 key、分隔符、value 拆到多个 span,逐段脱敏会
 * 看不到完整的 assignment,从而把 opaque secret 原样带进图片。
 */
export function redactTextNodes(root: HTMLElement): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const runs = new Map<Element, Text[]>();
  let node = walker.nextNode();
  while (node) {
    const textNode = node as Text;
    if (textNode.nodeValue) {
      const scope = redactionScopeFor(textNode, root);
      const run = runs.get(scope);
      if (run) run.push(textNode);
      else runs.set(scope, [textNode]);
    }
    node = walker.nextNode();
  }

  for (const run of runs.values()) {
    const originalText = run.map((textNode) => textNode.nodeValue ?? '').join('');
    const redactedText = redactSensitiveText(originalText);
    if (redactedText !== originalText) projectRedactedText(run, redactedText);
  }
}

/**
 * 把克隆体里的图片换成 data URL。自定义协议图不转就会 taint canvas(见文件头)。
 * 字节不可达的图直接移除:留着会在产物里渲染成 broken 图标,比缺图更难看。
 */
function removeOrFallbackImage(img: HTMLImageElement): void {
  const fallback = img.getAttribute(SHARE_AVATAR_FALLBACK_ATTR)?.trim();
  if (fallback) {
    const span = document.createElement('span');
    span.className = 'font-medium text-[var(--text-primary)]';
    span.textContent = fallback;
    img.replaceWith(span);
    return;
  }
  img.remove();
}

export async function inlineCloneImages(root: HTMLElement): Promise<void> {
  const images = Array.from(root.querySelectorAll('img'));
  await Promise.all(
    images.map(async (img) => {
      const src = img.getAttribute('src');
      if (!src) {
        removeOrFallbackImage(img);
        return;
      }
      // Vite emits relative URLs in dev, but new URL(..., import.meta.url)
      // produces file: URLs for assets in the packaged renderer. Read both
      // like the footer artwork, without admitting arbitrary local files.
      const bundledAsset = isBundledShareImage(src);
      if (!bundledAsset && !isImageBytesReachable(src)) {
        log.warn('share image: unreachable image source, dropping', {
          scheme: src.slice(0, 16),
        });
        removeOrFallbackImage(img);
        return;
      }
      try {
        if (bundledAsset) img.setAttribute('src', await sameOriginToDataUrl(src));
        else {
          const { base64, mimeType } = await loadImageSourceBase64(src);
          img.setAttribute('src', `data:${mimeType};base64,${base64}`);
        }
        img.setAttribute('loading', 'eager');
        img.removeAttribute('srcset');
        img.removeAttribute(SHARE_AVATAR_FALLBACK_ATTR);
      } catch (err) {
        log.warn('share image: failed to inline image, dropping', {
          error: err instanceof Error ? err.message : String(err),
        });
        removeOrFallbackImage(img);
      }
    }),
  );
}

function isBundledShareImage(src: string): boolean {
  if (!/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(src)) return true;
  if (window.location.protocol !== 'file:') return false;
  try {
    const asset = new URL(src);
    const directory = new URL('./assets/', window.location.href);
    return asset.protocol === 'file:' && asset.host === directory.host
      && asset.pathname.startsWith(directory.pathname);
  } catch {
    return false;
  }
}

/**
 * 分享图至少保留 1x CSS 像素密度。聊天记录使用更长的单边上限，但输出像素总量
 * 仍受共享 4096² 预算约束；任一限制要求缩到 1x 以下时，宁可明确拒绝不可读缩略图。
 */
export function assertShareImageReadableSize(root: HTMLElement): void {
  if (
    computeExportScale(
      root.scrollWidth,
      root.scrollHeight,
      2,
      SHARE_IMAGE_MAX_EDGE_PX,
      EXPORT_MAX_OUTPUT_PIXELS,
    ) < 1
  ) {
    throw new ShareImageTooLargeError();
  }
}

function isScrollOverflow(value: string): boolean {
  return value === 'auto' || value === 'scroll' || value === 'overlay';
}

/**
 * 去掉产物里的所有滚动容器,并让溢出的块完整展开。
 *
 * 流内的宽表格、长代码行是 `overflow-x:auto` —— 用户能滚动看全。图片里没法滚动,
 * 溢出内容会被**静默裁掉**,所以溢出的容器按内容宽高展开(图会变宽但信息完整;
 * html-to-image 的画布宽取 `scrollWidth`,底色铺满整张画布,溢出区不会透明)。
 *
 * 没溢出的滚动容器也要改成 visible:html-to-image 会把 `overflow:auto` 连同固定
 * 像素宽高一起内联进 SVG,却带不走应用的 `::-webkit-scrollbar` 样式。光栅化时只要
 * 差出亚像素,就会画出系统默认滚动条(Windows 上尤其明显),表格最常见。
 *
 * 先读后写:边改样式边读 scrollWidth 会逐个元素强制重排。
 * 必须在克隆体挂进 document **之后**调用 —— getComputedStyle 对游离节点无效。
 */
export function expandScrollableBlocks(root: HTMLElement): void {
  // A horizontally offscreen attachment may first decode in the export clone.
  // React's onLoad does not run there, so resolve its real width and crop before measuring.
  for (const tile of root.querySelectorAll<HTMLElement>('[data-user-image-tile]')) {
    const img = tile.querySelector('img');
    if (!img?.naturalWidth || !img.naturalHeight) continue;
    const geometry = resolveUserImageTileGeometry(
      { width: img.naturalWidth, height: img.naturalHeight }, Number.parseFloat(tile.style.height),
    );
    tile.style.transition = 'none';
    tile.style.width = `${geometry.width}px`;
    tile.style.minWidth = `min(100%, ${userImageTileMinWidth(geometry.width, geometry.height)}px)`;
    img.style.objectFit = geometry.fit === 'natural' ? 'scale-down' : 'cover';
    img.style.objectPosition = geometry.anchor;
  }
  const scrollers: { el: HTMLElement; widen: boolean; lengthen: boolean }[] = [];
  for (const el of Array.from(root.querySelectorAll<HTMLElement>('*'))) {
    const style = window.getComputedStyle(el);
    const scrollsX = isScrollOverflow(style.overflowX);
    const scrollsY = isScrollOverflow(style.overflowY);
    if (!scrollsX && !scrollsY) continue;
    scrollers.push({
      el,
      widen: scrollsX && el.scrollWidth > el.clientWidth,
      lengthen: scrollsY && el.scrollHeight > el.clientHeight,
    });
  }

  for (const { el, widen, lengthen } of scrollers) {
    // 两轴必须一起改:只要另一轴仍是 auto,visible 会被重新计算成 auto。
    el.style.overflowX = 'visible';
    el.style.overflowY = 'visible';
    if (widen) {
      // 只解除 overflow 不够:容器仍被父级宽度约束,内容照旧在边界处截断。
      // Right-aligned image strips would otherwise expand past the canvas's left edge.
      if (el.hasAttribute('data-user-image-strip')) el.style.alignSelf = 'flex-start';
      el.style.width = 'max-content';
      el.style.maxWidth = 'none';
    }
    if (lengthen) {
      // 固定高度的容器解除裁剪后,内容会压到下方兄弟节点上。
      el.style.height = 'auto';
      el.style.maxHeight = 'none';
    }
  }
}

/**
 * 把克隆体里的消息恢复到完整可读状态。用户消息可能由 line-clamp-3/10 收起,
 * 克隆时正文其实已经在 DOM 中,但 clamp 会让图片只包含前几行;展开按钮也没有可用
 * 的交互,所以两者都必须在光栅化前移除。
 */
export function expandCollapsedMessages(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>('[class]').forEach((element) => {
    for (const className of Array.from(element.classList)) {
      if (/^line-clamp-\d+$/.test(className)) element.classList.remove(className);
    }
  });
  root.querySelectorAll('button[aria-expanded]').forEach((element) => element.remove());
}

/**
 * 按选中顺序把清洗后的消息放进 stage,返回实际放入的条数。
 *
 * 跳选断点按「选中序列」判定(orderInAll 为当前已渲染可选序列的位置);清洗后为空的
 * 消息(本身是选中项)不放进图里,但它之前出现的断点要延续到下一条实际放进图里的
 * 消息,不能被吞掉。图首不放断点标记:前面没有内容可与之区隔。
 */
export function appendShareMessages(
  stage: HTMLElement,
  sourceNodes: readonly HTMLElement[],
  orderedSelectedIds: readonly string[],
  orderInAll: ReadonlyMap<string, number>,
): number {
  let prevIndex: number | null = null;
  let prevSpeakerKey: string | null = null;
  let messageContainer = stage;
  let appendedCount = 0;
  let gapPending = false;
  for (const [i, node] of sourceNodes.entries()) {
    const currentIndex = orderInAll.get(orderedSelectedIds[i]) ?? null;
    if (prevIndex !== null && currentIndex !== null && currentIndex - prevIndex > 1) {
      gapPending = true;
    }
    prevIndex = currentIndex;
    const speakerKey = node.getAttribute(SHARE_SPEAKER_ATTR);
    const startSpeakerBlock =
      !node.hasAttribute(SHARE_CONTINUED_ATTR) || !speakerKey || gapPending || speakerKey !== prevSpeakerKey;
    const clone = prepareShareMessageClone(node, { startSpeakerBlock });
    if (!clone) continue;
    if (gapPending && appendedCount > 0) stage.appendChild(buildShareImageGapMarker());
    gapPending = false;
    if (startSpeakerBlock) {
      messageContainer = stage;
      if (speakerKey) {
        // Match the timeline's spacing within a run. The stage spaces separate runs and omissions.
        messageContainer = document.createElement('div');
        messageContainer.className = 'flex flex-col gap-0.5';
        stage.appendChild(messageContainer);
      }
    }
    messageContainer.appendChild(clone);
    prevSpeakerKey = speakerKey;
    appendedCount += 1;
  }
  return appendedCount;
}

/**
 * 跳选断点处的省略标记。
 *
 * 选了第 1、第 5 条时,两条在图里直接相邻 —— 接收方看不出中间还有对话被跳过,
 * 读起来像一段连续的完整记录。这是诚实性问题,所以断点必须可见。
 */
export function buildShareImageGapMarker(): HTMLElement {
  const marker = document.createElement('div');
  marker.textContent = '⋯';
  marker.style.textAlign = 'center';
  marker.style.fontSize = '14px';
  marker.style.lineHeight = '1';
  marker.style.letterSpacing = '2px';
  marker.style.color = 'var(--text-tertiary)';
  marker.setAttribute('data-share-gap', '');
  return marker;
}

/**
 * 冻结 stage 内的入场动画。克隆体挂进 document 时,图片淡入、消息浮入等动画会
 * 从头重播,html-to-image 按动画中途的 computed style 内联。2026-10-14 实测:聊天
 * 图片带 ChatLoadingImage 的 `animate-fade-in` 时,产物里整块留白、图片不见;
 * 冻结后正常。样式表挂在 host 上、不在 stage 内,不会被序列化进产物。
 */
export function buildShareStageMotionFreeze(): HTMLStyleElement {
  const style = document.createElement('style');
  style.textContent =
    '[data-share-export],[data-share-export] *,[data-share-export] *::before,' +
    '[data-share-export] *::after{animation:none!important;transition:none!important}';
  return style;
}

/**
 * 同源资源 → data URL。页脚 logo 是打包 asset,html-to-image 本可自行内联,
 * 但预先转掉能把「产物里 logo 空白」这类不确定性彻底消掉。
 */
async function sameOriginToDataUrl(url: string): Promise<string> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`share image asset fetch failed (${response.status})`);
  }
  const blob = await response.blob();
  if (!blob.type.startsWith('image/')) throw new Error('share image asset is not an image');
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** Cindy 角色图标的边长(px)。 */
const FOOTER_CHARACTER_PX = 40;
/** 品牌 wordmark 高度(px)。 */
const FOOTER_LOGO_HEIGHT_PX = 24;

export interface ShareImageFooterAssets {
  /** 品牌 wordmark(按主题深浅选好的那一版)。 */
  logoSrc: string;
  /** Cindy 角色主视觉;缺省时页脚只有 logo。 */
  characterSrc?: string;
}

/**
 * 品牌页脚:角色图标与 logo 横向锁定、整体居中。
 * 角色图标直接保留源素材颜色,不额外调色。
 */
export function buildShareImageFooter({
  logoSrc,
  characterSrc,
}: ShareImageFooterAssets): HTMLElement {
  const footer = document.createElement('div');
  footer.className = 'flex flex-col items-center';
  footer.style.paddingTop = 'var(--space-12)';

  const lockup = document.createElement('div');
  lockup.className = 'flex items-center justify-center';
  lockup.style.gap = 'var(--space-2)';

  if (characterSrc) {
    const character = document.createElement('img');
    character.src = characterSrc;
    character.alt = '';
    character.style.height = `${FOOTER_CHARACTER_PX}px`;
    character.style.width = `${FOOTER_CHARACTER_PX}px`;
    character.style.borderRadius = 'var(--radius)';
    character.style.objectFit = 'cover';
    character.style.flexShrink = '0';
    character.setAttribute('loading', 'eager');
    lockup.appendChild(character);
  }

  const logo = document.createElement('img');
  logo.src = logoSrc;
  logo.alt = '';
  logo.style.height = `${FOOTER_LOGO_HEIGHT_PX}px`;
  logo.style.width = 'auto';
  logo.setAttribute('loading', 'eager');
  lockup.appendChild(logo);
  footer.appendChild(lockup);
  return footer;
}

/**
 * 生成分享图片。产物为 PNG Blob;出口(剪贴板 / 另存为)由调用方决定。
 */
export async function buildShareImageBlob({
  sessionId,
  orderedSelectedIds,
  contentWidth,
  logoSrc,
  characterSrc,
}: BuildShareImageOptions): Promise<Blob> {
  const sourceNodes: HTMLElement[] = [];
  for (const clientId of orderedSelectedIds) {
    const selector = `[${SHARE_SESSION_ATTR}="${cssAttrValue(sessionId)}"][${SHARE_MESSAGE_ATTR}="${cssAttrValue(clientId)}"]`;
    const node = document.querySelector<HTMLElement>(selector);
    if (node) sourceNodes.push(node);
  }
  // 选中的消息里有克隆不到 DOM 的(被删除、或极端情况下已卸载):宁可整次失败,
  // 也不出一张静默缺内容的图 —— 用户不会知道少了哪一条。
  if (sourceNodes.length !== orderedSelectedIds.length) {
    log.warn('share image: selected message nodes are not mounted', {
      missingCount: orderedSelectedIds.length - sourceNodes.length,
    });
    throw new ShareImageSelectionNotMountedError();
  }
  if (sourceNodes.length === 0) throw new ShareImageNoContentError();

  // 实底色取自真实聊天流(天然跟随当前主题)。起点用消息的**父容器**而不是消息自身:
  // 跳转定位中的消息带临时底色(CHAT_MESSAGE_LOCATE_HIGHLIGHT_CLASS),从它起找会让整张图变成高亮色。
  const background = resolveExportBackground(sourceNodes[0].parentElement ?? sourceNodes[0]);

  // 离屏定位必须挂在**外层 host** 上,不能放到被光栅化的 stage 自己身上:
  // html-to-image 会把目标节点的 computed style 内联进产物 SVG,`position:fixed`
  // + `left:-99999px` 一起被复制过去,内容就被推出画布,产物只剩一片背景色
  // (2026-08-06 实测:图片全白就是这么来的)。host 负责藏,stage 保持静态定位。
  const host = document.createElement('div');
  host.setAttribute('data-share-export-host', '');
  host.style.position = 'fixed';
  host.style.left = '-99999px';
  host.style.top = '0';
  host.style.zIndex = '-1';
  host.style.pointerEvents = 'none';
  host.appendChild(buildShareStageMotionFreeze());

  const stage = document.createElement('div');
  stage.setAttribute('data-share-export', '');
  // 显式静态定位 —— 见上:任何偏移类样式都会被内联进产物。
  stage.style.position = 'static';
  // content-box 是刻意的:全局 preflight 把 box-sizing 设成 border-box,那样
  // width 会连 padding 一起算,内容宽比聊天流窄 2×padding —— 换行位置就和用户
  // 在流里看到的不一样了。
  stage.style.boxSizing = 'content-box';
  stage.style.width = `${Math.max(320, Math.round(contentWidth))}px`;
  stage.style.backgroundColor = background;
  // 图片四周留一圈呼吸空间(产物是独立的一张图,不是页面局部截取)。
  stage.style.padding = 'var(--space-10)';
  // 条间距刻意比流内的 14px 宽:流内紧凑是为了信息密度,而独立的一张图要留白
  // 才读得开(§5「留白即品牌」)。
  stage.className = 'flex flex-col gap-6';
  host.appendChild(stage);

  // 跳选判据:选中项在「当前已渲染的可选序列」里是否相邻。以 DOM 序为准,
  // 与 queryShareableMessageIds / 全选同一个事实源。
  const allIds = queryShareableMessageIds(sessionId);
  const orderInAll = new Map(allIds.map((id, index) => [id, index]));

  try {
    const appendedCount = appendShareMessages(stage, sourceNodes, orderedSelectedIds, orderInAll);
    if (appendedCount === 0) throw new ShareImageNoContentError();
    redactTextNodes(stage);

    // 品牌素材是同源打包资源,html-to-image 本可自行内联;预先转掉是为了把
    // 「产物里 logo / 形象空白」这类不确定性彻底消掉。任一失败都只降级该张图,
    // 不连带整次导出。
    const [footerLogo, footerCharacter] = await Promise.all([
      sameOriginToDataUrl(logoSrc).catch((err) => {
        log.warn('share image: logo inline failed, falling back to raw src', {
          error: err instanceof Error ? err.message : String(err),
        });
        return logoSrc;
      }),
      characterSrc
        ? sameOriginToDataUrl(characterSrc).catch((err) => {
            log.warn('share image: character inline failed, dropping character', {
              error: err instanceof Error ? err.message : String(err),
            });
            return undefined;
          })
        : Promise.resolve(undefined),
    ]);
    stage.appendChild(
      buildShareImageFooter({
        logoSrc: footerLogo,
        ...(footerCharacter ? { characterSrc: footerCharacter } : {}),
      }),
    );

    document.body.appendChild(host);
    await inlineCloneImages(stage);
    // data URL 换上后等一次 decode,避免 html-to-image 序列化到尚未解码的图。
    await Promise.all(
      Array.from(stage.querySelectorAll('img')).map((img) => img.decode().catch(() => undefined)),
    );
    expandScrollableBlocks(stage);
    assertShareImageReadableSize(stage);

    return await domToPngBlob(stage, {
      background,
      maxEdge: SHARE_IMAGE_MAX_EDGE_PX,
      maxOutputPixels: EXPORT_MAX_OUTPUT_PIXELS,
    });
  } finally {
    host.remove();
  }
}

/**
 * 属性选择器里的值要转义。clientId 是内部生成的 id,理论上不含引号/反斜杠,
 * 但选择器拼接一律走转义 —— 不给未来的 id 格式变更留注入面。
 */
function cssAttrValue(value: string): string {
  return value.replace(/[\0-\x1f\x7f"\\]/g, (character) => {
    if (character === '\0') return '\uFFFD';
    if (character === '"' || character === '\\') return `\\${character}`;
    return `\\${character.codePointAt(0)?.toString(16) ?? ''} `;
  });
}
