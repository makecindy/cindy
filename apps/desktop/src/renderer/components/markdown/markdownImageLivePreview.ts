import {
  Facet,
  RangeSetBuilder,
  StateField,
  type Text as CodeMirrorText,
} from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  WidgetType,
} from '@codemirror/view';
import i18n from 'i18next';
import { isCarouselFenceLanguage, splitCarouselSlides } from '@cindy/maker-shared/markdown-carousel';

import { isLightboxImagePath } from '@/features/cc-agent/workdir-browse/lib/imageExt';
import {
  isFileUrlHostHref,
  normalizeResolvedPathSegments,
  resolveLocalPath,
  toDisplayedFileUrl,
  toLocalFileUrl,
  unrequestedSharePath,
  withWorkingShareKey,
} from '@/lib/localPathResolver';
import { localMediaUrlOptions, localMediaUrlPaths } from '../../../shared/localMediaUrl';
import {
  isSshRewritableMediaUrl,
  rewriteToRemoteMediaOrigin,
  type RemoteMediaOrigin,
} from '../../../shared/remoteMediaUrl';

export const imageBaseDirFacet = Facet.define<string, string>({
  combine: (values) => values[0] ?? '',
});

export const imageRemoteOriginFacet = Facet.define<RemoteMediaOrigin | null, RemoteMediaOrigin | null>({
  combine: (values) => values[0] ?? null,
});

export const imageLocaleFacet = Facet.define<string, string>({
  combine: (values) => values[0] ?? 'default',
});

function remoteOriginsEqual(a: RemoteMediaOrigin | null, b: RemoteMediaOrigin | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'device' && b.kind === 'device') return a.deviceId === b.deviceId;
  if (a.kind === 'ssh' && b.kind === 'ssh') {
    return a.remoteHostId === b.remoteHostId && a.workdir === b.workdir;
  }
  return false;
}

const MD_IMAGE_LINE_RE =
  /^ {0,3}!\[([^\]]*)\]\(\s*(<[^<>]*>|[^)\s]+)(?:\s+("[^"]*"|'[^']*'))?\s*\)\s*$/;

const WIKI_IMAGE_LINE_RE =
  /^ {0,3}!\[\[([^\]|]+)(?:\|(\d+)(?:x(\d+))?)?\]\]\s*$/;

const HTML_BARE_IMG_LINE_RE = /^ {0,3}<img\b([^>]*?)\/?\s*>\s*$/i;
const HTML_P_WRAPPED_LINE_RE =
  /^ {0,3}<p\b([^>]*)>\s*<img\b([^>]*?)\/?\s*>\s*<\/p>\s*$/i;
const HTML_P_OPEN_LINE_RE = /^ {0,3}<p\b([^>]*)>\s*$/i;
const HTML_IMG_ONLY_LINE_RE = /^\s*<img\b([^>]*?)\/?\s*>\s*$/i;
const HTML_P_CLOSE_LINE_RE = /^\s*<\/p>\s*$/i;

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function buildFenceCloseRe(opener: string): RegExp {
  const ch = opener[0] === '`' ? '`' : '~';
  return new RegExp(`^ {0,3}${ch}{${opener.length},}\\s*$`);
}

export interface ImageSpec {
  src: string;
  alt: string;
  title: string;
  width: number | null;
  height: number | null;
}

export interface ImageTarget {
  from: number;
  to: number;
  align: 'center' | null;
  carousel?: boolean;
  images: ImageSpec[];
}

function readAttr(attrText: string, name: string): string | null {
  const m = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`,
    'i',
  ).exec(attrText);
  if (!m) return null;
  return m[1] ?? m[2] ?? m[3] ?? '';
}

function readDimensionAttr(attrText: string, name: string): number | null {
  const raw = readAttr(attrText, name);
  if (raw === null) return null;
  const m = /^(\d+)(?:px)?$/.exec(raw.trim());
  return m ? Number(m[1]) : null;
}

function parseImgAttrs(attrText: string): ImageSpec | null {
  const src = readAttr(attrText, 'src');
  if (!src) return null;
  return {
    src,
    alt: readAttr(attrText, 'alt') ?? '',
    title: readAttr(attrText, 'title') ?? '',
    width: readDimensionAttr(attrText, 'width'),
    height: readDimensionAttr(attrText, 'height'),
  };
}

function parseAlign(pAttrText: string): 'center' | null {
  return readAttr(pAttrText, 'align')?.toLowerCase() === 'center' ? 'center' : null;
}

function parseImageOnlyCarousel(body: string): ImageSpec[] | null {
  const slides = splitCarouselSlides(body);
  if (slides.length === 0) return null;
  const images: ImageSpec[] = [];
  for (const slide of slides) {
    const slideLines = slide.split('\n').filter((line) => line.trim() !== '');
    if (slideLines.length === 0) return null;
    if (slideLines.length === 1) {
      const matched = matchSingleLineImage(slideLines[0]);
      if (!matched) return null;
      images.push(matched.spec);
      continue;
    }
    if (
      HTML_P_OPEN_LINE_RE.test(slideLines[0]) &&
      HTML_P_CLOSE_LINE_RE.test(slideLines[slideLines.length - 1])
    ) {
      const inner = slideLines.slice(1, -1);
      if (inner.length === 0) return null;
      for (const innerLine of inner) {
        const m = HTML_IMG_ONLY_LINE_RE.exec(innerLine);
        if (!m) return null;
        const spec = parseImgAttrs(m[1]);
        if (!spec) return null;
        images.push(spec);
      }
      continue;
    }
    return null;
  }
  return images.length > 0 ? images : null;
}

export function findImageTargets(doc: CodeMirrorText): ImageTarget[] {
  const targets: ImageTarget[] = [];
  let lineNum = 1;
  while (lineNum <= doc.lines) {
    const line = doc.line(lineNum);

    const fence = FENCE_OPEN_RE.exec(line.text);
    if (fence) {
      const closeRe = buildFenceCloseRe(fence[1]);
      let closeLine = -1;
      for (let j = lineNum + 1; j <= doc.lines; j++) {
        if (closeRe.test(doc.line(j).text)) {
          closeLine = j;
          break;
        }
      }
      if (closeLine === -1) break;
      if (isCarouselFenceLanguage(fence[2])) {
        const bodyLines: string[] = [];
        for (let j = lineNum + 1; j < closeLine; j++) {
          bodyLines.push(doc.line(j).text);
        }
        const carouselImages = parseImageOnlyCarousel(bodyLines.join('\n'));
        if (carouselImages) {
          targets.push({
            from: line.from,
            to: doc.line(closeLine).to,
            align: 'center',
            carousel: true,
            images: carouselImages,
          });
        }
      }
      lineNum = closeLine + 1;
      continue;
    }

    const pOpen = HTML_P_OPEN_LINE_RE.exec(line.text);
    if (pOpen) {
      const images: ImageSpec[] = [];
      let j = lineNum + 1;
      while (j <= doc.lines) {
        const m = HTML_IMG_ONLY_LINE_RE.exec(doc.line(j).text);
        if (!m) break;
        const spec = parseImgAttrs(m[1]);
        if (!spec) break;
        images.push(spec);
        j++;
      }
      if (images.length > 0 && j <= doc.lines && HTML_P_CLOSE_LINE_RE.test(doc.line(j).text)) {
        targets.push({
          from: line.from,
          to: doc.line(j).to,
          align: parseAlign(pOpen[1]),
          images,
        });
        lineNum = j + 1;
        continue;
      }
      lineNum = j;
      continue;
    }

    const singleLineTarget = matchSingleLineImage(line.text);
    if (singleLineTarget) {
      targets.push({
        from: line.from,
        to: line.to,
        align: singleLineTarget.align,
        images: [singleLineTarget.spec],
      });
    }
    lineNum++;
  }
  return targets;
}

function matchSingleLineImage(
  text: string,
): { spec: ImageSpec; align: 'center' | null } | null {
  const md = MD_IMAGE_LINE_RE.exec(text);
  if (md) {
    const rawSrc = md[2].startsWith('<') ? md[2].slice(1, -1).trim() : md[2];
    if (!rawSrc) return null;
    return {
      spec: {
        src: rawSrc,
        alt: md[1],
        title: md[3] ? md[3].slice(1, -1) : '',
        width: null,
        height: null,
      },
      align: null,
    };
  }
  const wiki = WIKI_IMAGE_LINE_RE.exec(text);
  if (wiki) {
    const rawSrc = wiki[1].trim();
    if (!rawSrc || !isLightboxImagePath(rawSrc)) return null;
    return {
      spec: {
        src: rawSrc,
        alt: '',
        title: '',
        width: wiki[2] ? Number(wiki[2]) : null,
        height: wiki[3] ? Number(wiki[3]) : null,
      },
      align: null,
    };
  }
  const wrapped = HTML_P_WRAPPED_LINE_RE.exec(text);
  if (wrapped) {
    const spec = parseImgAttrs(wrapped[2]);
    return spec ? { spec, align: parseAlign(wrapped[1]) } : null;
  }
  const bare = HTML_BARE_IMG_LINE_RE.exec(text);
  if (bare) {
    const spec = parseImgAttrs(bare[1]);
    return spec ? { spec, align: null } : null;
  }
  return null;
}

function safeDecodePath(value: string): string {
  if (!value.includes('%')) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

const WIN_ABS_RE = /^[A-Za-z]:[\\/]/;

function applyRemoteOriginToLocalMediaUrl(
  url: string,
  remoteOrigin: RemoteMediaOrigin | null,
): string | null {
  if (!remoteOrigin) return url;
  if (remoteOrigin.kind === 'device') {
    return rewriteToRemoteMediaOrigin(url, remoteOrigin);
  }
  return isSshRewritableMediaUrl(url, remoteOrigin.workdir)
    ? rewriteToRemoteMediaOrigin(url, remoteOrigin)
    : null;
}

function unloadedSharePath(
  src: string,
  baseDir: string,
  remoteOrigin: RemoteMediaOrigin | null,
): string | null {
  const find = (value: string) => unrequestedSharePath(value, baseDir || '/', remoteOrigin ?? undefined);
  const decodedPath = find(safeDecodePath(src));
  if (!/^[a-z][a-z0-9+.-]+:/i.test(src)) return decodedPath ?? find(src);
  return find(src) ?? (decodedPath && (localMediaUrlPaths(src)[0] ?? decodedPath));
}

function resolveUnloadedImage(
  src: string,
  baseDir: string,
  remoteOrigin: RemoteMediaOrigin | null,
): UnloadedImage | null {
  if (remoteOrigin && isFileUrlHostHref(src, baseDir || '/')) return null;
  const path = unloadedSharePath(src, baseDir, remoteOrigin);
  const url = path && applyRemoteOriginToLocalMediaUrl(`${toLocalFileUrl(path)}${localMediaUrlOptions(src)}`, remoteOrigin);
  return path && url ? { path, url } : null;
}

export function resolveImageSrcToUrl(
  src: string,
  baseDir: string,
  remoteOrigin: RemoteMediaOrigin | null = null,
): string | null {
  if (!src) return null;
  if (unloadedSharePath(src, baseDir, remoteOrigin) !== null) return null;
  if (
    src.startsWith('data:') ||
    src.startsWith('http://') ||
    src.startsWith('https://') ||
    src.startsWith('cindy-remote-media://')
  ) {
    return src;
  }
  if (
    src.startsWith('xdt-image://') ||
    src.startsWith('cindy-media://') ||
    src.startsWith('xdt-file://')
  ) {
    return applyRemoteOriginToLocalMediaUrl(withWorkingShareKey(src, baseDir), remoteOrigin);
  }
  if (src.startsWith('file://')) {
    if (remoteOrigin && isFileUrlHostHref(src, baseDir || '/')) return null;
    const absPath = normalizeResolvedPathSegments(resolveLocalPath(src, baseDir || '/'));
    return applyRemoteOriginToLocalMediaUrl(toDisplayedFileUrl(absPath, baseDir), remoteOrigin);
  }
  const decoded = safeDecodePath(src);
  if (decoded.startsWith('/') || WIN_ABS_RE.test(decoded)) {
    const absPath = normalizeResolvedPathSegments(decoded);
    return applyRemoteOriginToLocalMediaUrl(toDisplayedFileUrl(absPath, baseDir), remoteOrigin);
  }
  if (!baseDir) return null;
  const absPath = normalizeResolvedPathSegments(resolveLocalPath(decoded, baseDir));
  return applyRemoteOriginToLocalMediaUrl(toDisplayedFileUrl(absPath, baseDir), remoteOrigin);
}

export const MD_IMAGE_LIGHTBOX_EVENT = 'xdt-open-md-image-lightbox';

export interface MdImageLightboxGalleryEntry {
  src: string;
  galleryId: string;
}

export interface MdImageLightboxOpenDetail {
  src: string;
  gallery?: readonly MdImageLightboxGalleryEntry[];
  galleryId?: string;
}

interface UnloadedImage {
  path: string;
  url: string;
}

interface ResolvedImageItem extends ImageSpec {
  url: string | null;
  unloaded: UnloadedImage | null;
  galleryId: string | null;
}

function onActivate(element: HTMLElement, open: (ev: Event) => void): void {
  element.addEventListener('click', open);
  element.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') open(ev);
  });
}

function openImageLightbox(ev: Event, detail: MdImageLightboxOpenDetail): void {
  ev.preventDefault();
  ev.stopPropagation();
  window.dispatchEvent(new CustomEvent<MdImageLightboxOpenDetail>(MD_IMAGE_LIGHTBOX_EVENT, { detail }));
}

class MarkdownImageWidget extends WidgetType {
  constructor(
    private readonly items: ResolvedImageItem[],
    private readonly align: 'center' | null,
    private readonly locale: string,
    private readonly carousel: boolean,
    private readonly docGallery: readonly MdImageLightboxGalleryEntry[],
    private readonly docGalleryKey: string,
  ) {
    super();
  }

  eq(other: MarkdownImageWidget): boolean {
    if (
      other.align !== this.align ||
      other.locale !== this.locale ||
      other.carousel !== this.carousel ||
      other.docGalleryKey !== this.docGalleryKey
    ) {
      return false;
    }
    if (other.items.length !== this.items.length) return false;
    return this.items.every((a, i) => {
      const b = other.items[i];
      return (
        a.url === b.url &&
        a.unloaded?.url === b.unloaded?.url &&
        a.galleryId === b.galleryId &&
        a.src === b.src &&
        a.alt === b.alt &&
        a.title === b.title &&
        a.width === b.width &&
        a.height === b.height
      );
    });
  }

  toDOM(): HTMLElement {
    const root = document.createElement('div');
    root.className = 'cm-md-image-widget';
    if (this.align === 'center') root.classList.add('cm-md-image-center');
    root.setAttribute('contenteditable', 'false');

    if (this.carousel) {
      root.appendChild(this.buildCarousel());
      return root;
    }

    for (const item of this.items) {
      root.appendChild(this.buildItem(item));
    }
    return root;
  }

  private buildCarousel(): HTMLElement {
    const card = document.createElement('div');
    card.className = 'cm-md-carousel-card';
    card.setAttribute('data-cm-md-carousel', '');

    const stage = document.createElement('div');
    stage.className = 'cm-md-carousel-stage';
    card.appendChild(stage);

    let activeIndex = 0;
    const total = this.items.length;

    const caption = document.createElement('div');
    caption.className = 'cm-md-carousel-caption';

    const counter = document.createElement('span');
    counter.className = 'cm-md-carousel-counter';

    const dotButtons: HTMLButtonElement[] = [];

    const renderActive = () => {
      const current = this.items[activeIndex];
      stage.replaceChildren(this.buildItem(current));
      if (current.alt) {
        caption.textContent = current.alt;
        caption.style.display = '';
      } else {
        caption.textContent = '';
        caption.style.display = 'none';
      }
      counter.textContent = `${activeIndex + 1} / ${total}`;
      dotButtons.forEach((btn, idx) => {
        const selected = idx === activeIndex;
        btn.classList.toggle('cm-md-carousel-dot-active', selected);
        btn.setAttribute('aria-selected', selected ? 'true' : 'false');
      });
    };

    const step = (delta: number) => {
      if (total <= 1) return;
      activeIndex = (activeIndex + delta + total) % total;
      renderActive();
    };

    card.appendChild(caption);

    if (total > 1) {
      const bar = document.createElement('div');
      bar.className = 'cm-md-carousel-bar';

      const prevBtn = document.createElement('button');
      prevBtn.type = 'button';
      prevBtn.className = 'cm-md-carousel-btn';
      prevBtn.textContent = '‹';
      prevBtn.setAttribute('aria-label', i18n.t('chat.media.prevImage'));
      prevBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        step(-1);
      });

      const center = document.createElement('div');
      center.className = 'cm-md-carousel-meta';

      if (total <= 12) {
        const dots = document.createElement('div');
        dots.className = 'cm-md-carousel-dots';
        dots.setAttribute('role', 'tablist');
        for (let i = 0; i < total; i++) {
          const dot = document.createElement('button');
          dot.type = 'button';
          dot.className = 'cm-md-carousel-dot';
          dot.setAttribute('role', 'tab');
          dot.setAttribute('aria-label', `${i + 1} / ${total}`);
          dot.addEventListener('click', (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            activeIndex = i;
            renderActive();
          });
          dotButtons.push(dot);
          dots.appendChild(dot);
        }
        center.appendChild(dots);
      }
      center.appendChild(counter);

      const nextBtn = document.createElement('button');
      nextBtn.type = 'button';
      nextBtn.className = 'cm-md-carousel-btn';
      nextBtn.textContent = '›';
      nextBtn.setAttribute('aria-label', i18n.t('chat.media.nextImage'));
      nextBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        step(1);
      });

      bar.append(prevBtn, center, nextBtn);
      card.appendChild(bar);

      card.addEventListener('keydown', (ev) => {
        if (ev.key === 'ArrowLeft') {
          ev.preventDefault();
          ev.stopPropagation();
          step(-1);
        } else if (ev.key === 'ArrowRight') {
          ev.preventDefault();
          ev.stopPropagation();
          step(1);
        }
      });
    }

    renderActive();
    return card;
  }

  private buildItem(item: ResolvedImageItem): HTMLElement {
    const holder = document.createElement('div');
    holder.className = 'cm-md-image-item';

    if (item.url === null) {
      holder.appendChild(item.unloaded ? this.buildUnloadedPath(item.unloaded) : this.buildErrorCard(item.src));
      return holder;
    }
    const url = item.url;
    const galleryId = item.galleryId ?? undefined;

    const img = document.createElement('img');
    img.src = url;
    img.alt = item.alt;
    if (item.title) img.title = item.title;
    if (item.width !== null) img.style.width = `${item.width}px`;
    if (item.height !== null) img.style.height = `${item.height}px`;
    img.draggable = false;
    img.loading = 'lazy';

    let loaded = false;
    img.addEventListener('load', () => {
      loaded = true;
      holder.classList.add('cm-md-image-clickable');
      holder.setAttribute('role', 'button');
      holder.setAttribute('tabindex', '0');
      holder.setAttribute(
        'aria-label',
        item.alt || i18n.t('ccAgent.workdirBrowse.imagePreview.viewLarge'),
      );
    });
    img.addEventListener('error', () => {
      loaded = false;
      holder.classList.remove('cm-md-image-clickable');
      holder.removeAttribute('role');
      holder.removeAttribute('tabindex');
      holder.replaceChildren(this.buildErrorCard(item.src));
    });

    onActivate(holder, (ev) => {
      if (!loaded) return;
      openImageLightbox(ev, {
        src: url,
        ...(this.docGallery.length > 0 ? { gallery: this.docGallery, galleryId } : {}),
      });
    });

    holder.appendChild(img);
    return holder;
  }

  private buildUnloadedPath({ path, url }: UnloadedImage): HTMLElement {
    const link = document.createElement('span');
    link.className = 'cm-md-image-unloaded';
    link.setAttribute('role', 'button');
    link.setAttribute('tabindex', '0');
    link.textContent = path;
    onActivate(link, (ev) => openImageLightbox(ev, { src: url }));
    return link;
  }

  private buildErrorCard(rawSrc: string): HTMLElement {
    const card = document.createElement('div');
    card.className = 'cm-md-image-error';

    const label = document.createElement('div');
    label.className = 'cm-md-image-error-label';
    label.textContent = i18n.t('ccAgent.workdirBrowse.imagePreview.loadFailed');

    const path = document.createElement('div');
    path.className = 'cm-md-image-error-path';
    path.textContent = rawSrc;

    card.append(label, path);
    return card;
  }
}

export const markdownImageDecorationField = StateField.define<DecorationSet>({
  create(state) {
    return buildDecorations(
      state.doc,
      state.facet(imageBaseDirFacet),
      state.facet(imageLocaleFacet),
      state.facet(imageRemoteOriginFacet),
    );
  },
  update(value, tr) {
    const prevBase = tr.startState.facet(imageBaseDirFacet);
    const nextBase = tr.state.facet(imageBaseDirFacet);
    const prevLocale = tr.startState.facet(imageLocaleFacet);
    const nextLocale = tr.state.facet(imageLocaleFacet);
    const prevOrigin = tr.startState.facet(imageRemoteOriginFacet);
    const nextOrigin = tr.state.facet(imageRemoteOriginFacet);
    if (
      !tr.docChanged &&
      prevBase === nextBase &&
      prevLocale === nextLocale &&
      remoteOriginsEqual(prevOrigin, nextOrigin)
    ) {
      return value;
    }
    return buildDecorations(tr.state.doc, nextBase, nextLocale, nextOrigin);
  },
  provide: (f) => EditorView.decorations.from(f),
});

function buildDecorations(
  doc: CodeMirrorText,
  baseDir: string,
  locale: string,
  remoteOrigin: RemoteMediaOrigin | null,
): DecorationSet {
  const targets = findImageTargets(doc);
  if (targets.length === 0) return Decoration.none;

  const docGallery: MdImageLightboxGalleryEntry[] = [];
  const resolvedTargets = targets.map((t) => {
    const items: ResolvedImageItem[] = t.images.map((spec) => {
      const url = resolveImageSrcToUrl(spec.src, baseDir, remoteOrigin);
      if (url) {
        const galleryId = `md-doc-img-${docGallery.length}`;
        docGallery.push({ src: url, galleryId });
        return { ...spec, url, unloaded: null, galleryId };
      }
      return { ...spec, url: null, unloaded: resolveUnloadedImage(spec.src, baseDir, remoteOrigin), galleryId: null };
    });
    return { target: t, items };
  });

  const docGalleryKey = docGallery.map((g) => `${g.galleryId}:${g.src}`).join('\u0000');

  const builder = new RangeSetBuilder<Decoration>();
  for (const { target, items } of resolvedTargets) {
    builder.add(
      target.from,
      target.to,
      Decoration.replace({
        block: true,
        widget: new MarkdownImageWidget(
          items,
          target.align,
          locale,
          Boolean(target.carousel),
          docGallery,
          docGalleryKey,
        ),
      }),
    );
  }
  return builder.finish();
}
