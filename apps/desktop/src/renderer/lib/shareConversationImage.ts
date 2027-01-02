import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { resolveUserImageTileGeometry, userImageTileMinWidth } from '@cindy/maker-shared/user-image-strip';
import { diffChars } from 'diff';
import { composerImagePreviewSource } from '../../shared/composerImagePreview';

import { isImageBytesReachable, loadImageSourceBase64 } from '@/lib/annotationBurnIn';
import { createLogger } from '@/lib/logger';
import { materializeViewportCodeHighlights } from '@/components/chat/viewportCodeHighlight';
import {
  computeExportScale,
  domToPngBlob,
  EXPORT_MAX_OUTPUT_PIXELS,
  resolveExportBackground,
} from '@/lib/rasterizeToImage';

const log = createLogger('ShareConversationImage');

const SHARE_IMAGE_MAX_EDGE_PX = 16_384;

export const SHARE_SESSION_ATTR = 'data-share-session-id';
export const SHARE_MESSAGE_ATTR = 'data-share-message-id';
export const SHARE_EXCLUDE_ATTR = 'data-share-exclude';
export const SHARE_SOURCE_ATTR = 'data-share-source';
export const SHARE_PENDING_IMAGE_ATTR = 'data-share-image-pending';
export const SHARE_DEFERRED_IMAGE_SRC_ATTR = 'data-share-image-src';
export const SHARE_STRIP_CLASS_ATTR = 'data-share-strip-class';
export const SHARE_SPEAKER_ATTR = 'data-share-speaker-key';
export const SHARE_CONTINUED_ATTR = 'data-share-continued';
export const SHARE_IDENTITY_ATTR = 'data-share-identity';
export const SHARE_AVATAR_FALLBACK_ATTR = 'data-share-avatar-fallback';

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
  sessionId: string;
  orderedSelectedIds: readonly string[];
  contentWidth: number;
  logoSrc: string;
  characterSrc?: string;
}

export class ShareImageNoContentError extends Error {
  constructor() {
    super('no selected message nodes found');
    this.name = 'ShareImageNoContentError';
  }
}

export class ShareImageSelectionNotMountedError extends Error {
  constructor() {
    super('one or more selected message nodes are not mounted');
    this.name = 'ShareImageSelectionNotMountedError';
  }
}

export class ShareImageTooLargeError extends Error {
  constructor() {
    super('selected content exceeds the readable share image size');
    this.name = 'ShareImageTooLargeError';
  }
}

export function queryShareableMessageIds(sessionId: string): string[] {
  const selector = `[${SHARE_SESSION_ATTR}="${cssAttrValue(sessionId)}"][${SHARE_MESSAGE_ATTR}]`;
  return Array.from(document.querySelectorAll<HTMLElement>(selector))
    .map((el) => el.getAttribute(SHARE_MESSAGE_ATTR) ?? '')
    .filter(Boolean);
}

export function stripInteractiveElements(root: HTMLElement): void {
  root.querySelectorAll(`[${SHARE_EXCLUDE_ATTR}]`).forEach((el) => el.remove());
}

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

export function stripCloneAnchors(root: HTMLElement): void {
  for (const attr of CLONE_STRIPPED_ATTRS) {
    if (root.hasAttribute(attr)) root.removeAttribute(attr);
    root.querySelectorAll(`[${attr}]`).forEach((el) => el.removeAttribute(attr));
  }
}

const SHARE_LAYOUT_ONLY_TAGS = new Set(['DIV', 'SPAN', 'P', 'SECTION', 'BR']);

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
  materializeViewportCodeHighlights(clone);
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
          const { base64, mimeType } = await loadImageSourceBase64(composerImagePreviewSource(src) ?? src);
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

export function expandScrollableBlocks(root: HTMLElement): void {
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
    el.style.overflowX = 'visible';
    el.style.overflowY = 'visible';
    if (widen) {
      if (el.hasAttribute('data-user-image-strip')) el.style.alignSelf = 'flex-start';
      el.style.width = 'max-content';
      el.style.maxWidth = 'none';
    }
    if (lengthen) {
      el.style.height = 'auto';
      el.style.maxHeight = 'none';
    }
  }
}

const SVG_EXPORT_STYLE_PROPS = [
  'color',
  'fill',
  'fill-opacity',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-dasharray',
  'stroke-linecap',
  'stroke-linejoin',
  'stop-color',
  'stop-opacity',
  'opacity',
  'font-family',
  'font-size',
  'font-style',
  'font-weight',
  'letter-spacing',
  'text-anchor',
  'dominant-baseline',
] as const;

export function inlineSvgContentStyles(root: HTMLElement): void {
  const resolved = Array.from(root.querySelectorAll<SVGElement | HTMLElement>('svg *'))
    .filter((el) => el.localName !== 'style')
    .map((el) => {
      const computed = window.getComputedStyle(el);
      return {
        el,
        values: SVG_EXPORT_STYLE_PROPS.map((name) => [name, computed.getPropertyValue(name)] as const),
      };
    });
  for (const { el, values } of resolved) {
    for (const [name, value] of values) {
      if (value) el.style.setProperty(name, value);
    }
  }
}

export function expandCollapsedMessages(root: HTMLElement): void {
  root.querySelectorAll<HTMLElement>('[class]').forEach((element) => {
    for (const className of Array.from(element.classList)) {
      if (/^line-clamp-\d+$/.test(className)) element.classList.remove(className);
    }
  });
  root.querySelectorAll('button[aria-expanded]').forEach((element) => element.remove());
}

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

export function buildShareStageMotionFreeze(): HTMLStyleElement {
  const style = document.createElement('style');
  style.textContent =
    '[data-share-export],[data-share-export] *,[data-share-export] *::before,' +
    '[data-share-export] *::after{animation:none!important;transition:none!important}';
  return style;
}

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

const FOOTER_CHARACTER_PX = 40;
const FOOTER_LOGO_HEIGHT_PX = 24;

export interface ShareImageFooterAssets {
  logoSrc: string;
  characterSrc?: string;
}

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
  if (sourceNodes.length !== orderedSelectedIds.length) {
    log.warn('share image: selected message nodes are not mounted', {
      missingCount: orderedSelectedIds.length - sourceNodes.length,
    });
    throw new ShareImageSelectionNotMountedError();
  }
  if (sourceNodes.length === 0) throw new ShareImageNoContentError();

  const background = resolveExportBackground(sourceNodes[0].parentElement ?? sourceNodes[0]);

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
  stage.style.position = 'static';
  stage.style.boxSizing = 'content-box';
  stage.style.width = `${Math.max(320, Math.round(contentWidth))}px`;
  stage.style.backgroundColor = background;
  stage.style.padding = 'var(--space-10)';
  stage.className = 'flex flex-col gap-6';
  host.appendChild(stage);

  const allIds = queryShareableMessageIds(sessionId);
  const orderInAll = new Map(allIds.map((id, index) => [id, index]));

  try {
    const appendedCount = appendShareMessages(stage, sourceNodes, orderedSelectedIds, orderInAll);
    if (appendedCount === 0) throw new ShareImageNoContentError();
    redactTextNodes(stage);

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
    await Promise.all(
      Array.from(stage.querySelectorAll('img')).map((img) => img.decode().catch(() => undefined)),
    );
    expandScrollableBlocks(stage);
    inlineSvgContentStyles(stage);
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

function cssAttrValue(value: string): string {
  return value.replace(/[\0-\x1f\x7f"\\]/g, (character) => {
    if (character === '\0') return '\uFFFD';
    if (character === '"' || character === '\\') return `\\${character}`;
    return `\\${character.codePointAt(0)?.toString(16) ?? ''} `;
  });
}
