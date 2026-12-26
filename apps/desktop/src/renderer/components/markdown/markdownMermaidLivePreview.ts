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

import { renderMermaidDiagram } from '@/lib/mermaidDiagram';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import {
  copyPngBlobToClipboard,
  resolveExportBackground,
  svgToPngBlob,
} from '@/lib/rasterizeToImage';

const log = createLogger('MermaidLivePreview');

function isDarkMode(): boolean {
  return document.documentElement.classList.contains('dark');
}

const MAX_CACHE_ENTRIES = 64;
const renderCache = new Map<string, string>();

function setCacheEntry(key: string, svg: string): void {
  if (renderCache.has(key)) renderCache.delete(key);
  renderCache.set(key, svg);
  while (renderCache.size > MAX_CACHE_ENTRIES) {
    const oldest = renderCache.keys().next();
    if (oldest.done) break;
    renderCache.delete(oldest.value);
  }
}

function getCacheEntry(key: string): string | undefined {
  const v = renderCache.get(key);
  if (v !== undefined) {
    renderCache.delete(key);
    renderCache.set(key, v);
  }
  return v;
}

export const mermaidLocaleFacet = Facet.define<string, string>({
  combine: (values) => values[0] ?? 'default',
});

type ActiveViewGetter = () => EditorView | null;

export const mermaidActiveViewFacet = Facet.define<ActiveViewGetter, ActiveViewGetter | null>({
  combine: (values) => values[0] ?? null,
});

const FENCE_OPEN_MERMAID_BACKTICK_RE = /^ {0,3}`{3,}\s*mermaid(?:[ \t][^`]*)?$/;
const FENCE_OPEN_MERMAID_TILDE_RE = /^ {0,3}~{3,}\s*mermaid(?:[ \t].*)?$/;
const FENCE_OPEN_OTHER_BACKTICK_RE = /^ {0,3}`{3,}[^`]*$/;
const FENCE_OPEN_OTHER_TILDE_RE = /^ {0,3}~{3,}.*$/;

function buildFenceCloseRe(opener: string): RegExp {
  const ch = opener[0];
  return new RegExp(`^ {0,3}${ch === '`' ? '`' : '~'}{${opener.length},}\\s*$`);
}

export interface MermaidBlock {
  from: number;
  to: number;
  bodyFrom: number;
  bodyEnd: number;
  source: string;
}

export function findMermaidBlocks(doc: CodeMirrorText): MermaidBlock[] {
  const blocks: MermaidBlock[] = [];
  let lineNum = 1;
  while (lineNum <= doc.lines) {
    const line = doc.line(lineNum);

    let mermaidOpener: string | null = null;
    {
      const mm =
        FENCE_OPEN_MERMAID_BACKTICK_RE.exec(line.text) ??
        FENCE_OPEN_MERMAID_TILDE_RE.exec(line.text);
      if (mm) {
        const lead = mm[0].match(/^ {0,3}([`~]+)/);
        if (lead) mermaidOpener = lead[1];
      }
    }
    let otherOpener: string | null = null;
    if (!mermaidOpener) {
      const om =
        FENCE_OPEN_OTHER_BACKTICK_RE.exec(line.text) ??
        FENCE_OPEN_OTHER_TILDE_RE.exec(line.text);
      if (om) {
        const lead = om[0].match(/^ {0,3}([`~]+)/);
        if (lead) otherOpener = lead[1];
      }
    }
    if (otherOpener) {
      const otherCloseRe = buildFenceCloseRe(otherOpener);
      let otherClose = -1;
      for (let j = lineNum + 1; j <= doc.lines; j++) {
        if (otherCloseRe.test(doc.line(j).text)) {
          otherClose = j;
          break;
        }
      }
      if (otherClose === -1) break;
      lineNum = otherClose + 1;
      continue;
    }
    if (!mermaidOpener) {
      lineNum++;
      continue;
    }
    const closeRe = buildFenceCloseRe(mermaidOpener);
    let closeLine = -1;
    for (let j = lineNum + 1; j <= doc.lines; j++) {
      if (closeRe.test(doc.line(j).text)) {
        closeLine = j;
        break;
      }
    }
    if (closeLine === -1) {
      lineNum++;
      continue;
    }
    const sourceLines: string[] = [];
    for (let j = lineNum + 1; j < closeLine; j++) {
      sourceLines.push(doc.line(j).text);
    }
    blocks.push({
      from: line.from,
      to: doc.line(closeLine).to,
      bodyFrom: doc.line(closeLine).from === line.to + 1
        ? doc.line(closeLine).from
        : doc.line(lineNum + 1).from,
      bodyEnd: doc.line(closeLine).from,
      source: sourceLines.join('\n'),
    });
    lineNum = closeLine + 1;
  }
  return blocks;
}

export const MERMAID_LIGHTBOX_EVENT = 'xdt-open-mermaid-lightbox';

export interface MermaidLightboxOpenDetail {
  svg: string;
  source?: string;
}

export const MERMAID_EDIT_EVENT = 'xdt-edit-mermaid-source';

export type MermaidEditApplyResult = 'applied' | 'target-missing';

export interface MermaidEditOpenDetail {
  source: string;
  applyEdit: (newSource: string) => MermaidEditApplyResult;
}

class MermaidWidget extends WidgetType {
  constructor(
    private readonly source: string,
    private readonly bodyFrom: number,
    private readonly bodyEnd: number,
    private readonly hostEditable: boolean,
    private readonly locale: string,
  ) {
    super();
  }

  eq(other: MermaidWidget): boolean {
    return (
      other.source === this.source &&
      other.hostEditable === this.hostEditable &&
      other.locale === this.locale
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const wrapper = document.createElement('div');
    wrapper.className = 'cm-md-mermaid-widget';
    wrapper.setAttribute('contenteditable', 'false');

    const root = document.createElement('div');
    root.className = 'cm-md-mermaid-card';
    wrapper.appendChild(root);

    const placeholder = document.createElement('pre');
    placeholder.className = 'cm-md-mermaid-fallback';
    placeholder.textContent = this.source;

    const theme = isDarkMode() ? 'dark' : 'default';
    const cacheKey = `${theme}|${this.source}`;
    const cached = getCacheEntry(cacheKey);
    if (cached) {
      const svgEl = parseSvg(cached);
      if (svgEl) {
        root.appendChild(svgEl);
        this.attachToolbar(view, root, cached);
        this.attachClickToZoom(root, cached);
        return wrapper;
      }
    }

    root.classList.add('cm-md-mermaid-loading');
    root.appendChild(placeholder);
    this.attachToolbar(view, root, null);
    void this.kickRender(view, root, placeholder, cacheKey);
    return wrapper;
  }

  private async kickRender(
    view: EditorView,
    root: HTMLElement,
    placeholder: HTMLElement,
    cacheKey: string,
  ): Promise<void> {
    const trimmed = this.source.trim();
    if (!trimmed) {
      this.surfaceError(
        root,
        placeholder,
        i18n.t('ccAgent.workdirBrowse.mermaidEditor.errEmpty'),
      );
      return;
    }
    let svg: string | null;
    try {
      const id = `cm-mmd-${Math.random().toString(36).slice(2, 10)}`;
      svg = await renderMermaidDiagram(id, trimmed, isDarkMode(), () => !root.isConnected);
    } catch (err) {
      if (!root.isConnected) return;
      log.error('render failed', err);
      const msg = err instanceof Error ? err.message : String(err);
      this.surfaceError(root, placeholder, msg);
      return;
    }
    if (!root.isConnected || svg === null) return;
    setCacheEntry(cacheKey, svg);
    const svgEl = parseSvg(svg);
    if (!svgEl) {
      log.error('SVG parse failed', svg.slice(0, 200));
      this.surfaceError(
        root,
        placeholder,
        i18n.t('ccAgent.workdirBrowse.mermaidEditor.errSvgParse', {
          length: svg.length,
        }),
      );
      return;
    }
    root.classList.remove('cm-md-mermaid-loading');
    root.replaceChildren(svgEl);
    this.attachToolbar(view, root, svg);
    this.attachClickToZoom(root, svg);
  }

  private surfaceError(
    root: HTMLElement,
    placeholder: HTMLElement,
    message: string,
  ): void {
    if (!root.isConnected) return;
    root.classList.remove('cm-md-mermaid-loading');
    root.classList.add('cm-md-mermaid-error');
    const banner = document.createElement('div');
    banner.className = 'cm-md-mermaid-error-banner';
    banner.textContent = `${i18n.t(
      'ccAgent.workdirBrowse.mermaidEditor.renderFailedPrefix',
    )}${message}`;
    const existingToolbar = root.querySelector<HTMLElement>('.cm-md-mermaid-toolbar');
    const nodes: Node[] = [banner, placeholder];
    if (existingToolbar) nodes.push(existingToolbar);
    root.replaceChildren(...nodes);
  }

  private attachToolbar(view: EditorView, root: HTMLElement, svg: string | null): void {
    root.querySelector('.cm-md-mermaid-toolbar')?.remove();

    const tb = document.createElement('div');
    tb.className = 'cm-md-mermaid-toolbar';

    if (svg !== null) {
      const zoomBtn = makeToolbarButton(
        i18n.t('ccAgent.workdirBrowse.mermaidEditor.toolbarZoom'),
        SVG_EXPAND,
      );
      zoomBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        window.dispatchEvent(
          new CustomEvent<MermaidLightboxOpenDetail>(MERMAID_LIGHTBOX_EVENT, {
            detail: { svg, source: this.source },
          }),
        );
      });
      tb.appendChild(zoomBtn);

      const copyImgBtn = makeToolbarButton(
        i18n.t('ccAgent.workdirBrowse.mermaidEditor.toolbarCopy'),
        SVG_COPY,
      );
      let copyImgPending = false;
      let copyImgTimer: ReturnType<typeof setTimeout> | null = null;
      copyImgBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (copyImgPending) return;
        copyImgPending = true;
        svgToPngBlob(svg, {
          background: resolveExportBackground(root),
          fontFamily: window.getComputedStyle(root).fontFamily,
        })
          .then((blob) => copyPngBlobToClipboard(blob, this.source))
          .then(() => {
            copyImgBtn.innerHTML = SVG_CHECK;
            if (copyImgTimer) clearTimeout(copyImgTimer);
            copyImgTimer = setTimeout(() => {
              copyImgBtn.innerHTML = SVG_COPY;
              copyImgTimer = null;
            }, 1500);
          })
          .catch((err) => {
            log.warn('copy as image failed', err);
            toast.error(i18n.t('chat.media.copyFailed'));
          })
          .finally(() => {
            copyImgPending = false;
          });
      });
      tb.appendChild(copyImgBtn);
    }

    if (!this.hostEditable) {
      root.appendChild(tb);
      return;
    }
    const editBtn = makeToolbarButton(
      i18n.t('ccAgent.workdirBrowse.mermaidEditor.toolbarEdit'),
      SVG_CODE2,
    );
    editBtn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const relocateBlock = captureBlockRelocator(view, root, this.source);
      const detail: MermaidEditOpenDetail = {
        source: this.source,
        applyEdit: (newSource: string): MermaidEditApplyResult => {
          const getActiveView = view.state.facet(mermaidActiveViewFacet);
          const activeView = getActiveView ? getActiveView() : view;
          const target =
            activeView === view
              ? resolveBlockAtLivePos(view, root, this.source)
              : activeView && relocateBlock(activeView);
          if (activeView == null || target == null) {
            log.warn('applyEdit: live pos not inside any matching block, skipping');
            return 'target-missing';
          }
          const stripped = newSource.replace(/\r?\n+$/, '');
          const insert = stripped.length > 0 ? stripped + '\n' : '';
          activeView.dispatch({
            changes: { from: target.bodyFrom, to: target.bodyEnd, insert },
          });
          return 'applied';
        },
      };
      window.dispatchEvent(
        new CustomEvent<MermaidEditOpenDetail>(MERMAID_EDIT_EVENT, { detail }),
      );
    });
    tb.appendChild(editBtn);

    root.appendChild(tb);
  }

  private attachClickToZoom(root: HTMLElement, svg: string): void {
    root.classList.add('cm-md-mermaid-clickable');
    root.setAttribute('role', 'button');
    root.setAttribute('tabindex', '0');
    const open = (ev: Event) => {
      if (ev.target instanceof Element && ev.target.closest('.cm-md-mermaid-toolbar')) {
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      window.dispatchEvent(
        new CustomEvent<MermaidLightboxOpenDetail>(MERMAID_LIGHTBOX_EVENT, {
          detail: { svg, source: this.source },
        }),
      );
    };
    root.addEventListener('click', open);
    root.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') open(ev);
    });
  }
}

function makeToolbarButton(label: string, iconSvg: string): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'cm-md-mermaid-toolbar-btn';
  b.title = label;
  b.setAttribute('aria-label', label);
  b.innerHTML = iconSvg;
  return b;
}

const SVG_EXPAND =
  '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21 21-6-6m6 6v-4.8m0 4.8h-4.8"/><path d="M3 16.2V21m0 0h4.8M3 21l6-6"/><path d="M21 7.8V3m0 0h-4.8M21 3l-6 6"/><path d="M3 7.8V3m0 0h4.8M3 3l6 6"/></svg>';

const SVG_CODE2 =
  '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 16 22 12 18 8"/><polyline points="6 8 2 12 6 16"/><line x1="14.5" y1="4" x2="9.5" y2="20"/></svg>';

const SVG_COPY =
  '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';

const SVG_CHECK =
  '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>';

function parseSvg(svgString: string): SVGElement | null {
  const tmp = document.createElement('div');
  tmp.innerHTML = svgString;
  const el = tmp.firstElementChild;
  if (el instanceof SVGElement) return el;
  return null;
}

export function resolveBlockAtLivePos(
  view: EditorView,
  root: HTMLElement,
  source: string,
): MermaidBlock | null {
  let livePos: number;
  try {
    livePos = view.posAtDOM(root);
  } catch {
    return null;
  }
  const blocks = findMermaidBlocks(view.state.doc);
  for (const b of blocks) {
    if (livePos >= b.from && livePos <= b.to && b.source === source) {
      return b;
    }
  }
  return null;
}

function captureBlockRelocator(
  view: EditorView,
  root: HTMLElement,
  source: string,
): (nextView: EditorView) => MermaidBlock | null {
  const findPeers = (doc: CodeMirrorText) =>
    findMermaidBlocks(doc).filter((block) => block.source === source);
  const opened = resolveBlockAtLivePos(view, root, source);
  const peers = findPeers(view.state.doc);
  const index = peers.findIndex((block) => block.from === opened?.from);
  return (nextView) => {
    if (index === -1 || !nextView.state.facet(EditorView.editable)) return null;
    const nextPeers = findPeers(nextView.state.doc);
    return nextPeers.length === peers.length ? nextPeers[index] : null;
  };
}

export const markdownMermaidDecorationField = StateField.define<DecorationSet>({
  create(state) {
    return buildDecorations(
      state.doc,
      state.facet(EditorView.editable),
      state.facet(mermaidLocaleFacet),
    );
  },
  update(value, tr) {
    const prevEditable = tr.startState.facet(EditorView.editable);
    const nextEditable = tr.state.facet(EditorView.editable);
    const prevLocale = tr.startState.facet(mermaidLocaleFacet);
    const nextLocale = tr.state.facet(mermaidLocaleFacet);
    if (
      !tr.docChanged &&
      prevEditable === nextEditable &&
      prevLocale === nextLocale
    ) {
      return value;
    }
    return buildDecorations(tr.state.doc, nextEditable, nextLocale);
  },
  provide: (f) => EditorView.decorations.from(f),
});

function buildDecorations(
  doc: CodeMirrorText,
  editable: boolean,
  locale: string,
): DecorationSet {
  const blocks = findMermaidBlocks(doc);
  if (blocks.length === 0) return Decoration.none;
  const builder = new RangeSetBuilder<Decoration>();
  for (const b of blocks) {
    builder.add(
      b.from,
      b.to,
      Decoration.replace({
        block: true,
        widget: new MermaidWidget(
          b.source,
          b.bodyFrom,
          b.bodyEnd,
          editable,
          locale,
        ),
      }),
    );
  }
  return builder.finish();
}
