import { getFontEmbedCSS, toBlob as domNodeToBlob } from 'html-to-image';

import { inlineFlowchartColors, PREVIEW_BACKGROUND_ATTR } from '@/lib/mermaidDiagram';
import { createLogger } from '@/lib/logger';
import { contrastRatio, isDarkBackground, parseCssColor } from '../../shared/theme-import/color';

const log = createLogger('RasterizeToImage');

export const EXPORT_PNG_SCALE = 3;

export const EXPORT_MAX_EDGE_PX = 4096;

export const EXPORT_MAX_OUTPUT_PIXELS = EXPORT_MAX_EDGE_PX * EXPORT_MAX_EDGE_PX;

export function computeExportScale(
  width: number,
  height: number,
  desiredScale: number = EXPORT_PNG_SCALE,
  maxEdge: number = EXPORT_MAX_EDGE_PX,
  maxOutputPixels: number = EXPORT_MAX_OUTPUT_PIXELS,
): number {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return 1;
  }
  const edgeScale = maxEdge / Math.max(width, height);
  const pixelScale = Math.sqrt(maxOutputPixels / (width * height));
  return Math.min(desiredScale, edgeScale, pixelScale);
}

export function parseSvgIntrinsicSize(svgText: string): { width: number; height: number } | null {
  const container = document.createElement('div');
  container.innerHTML = svgText;
  const el = container.querySelector('svg');
  if (!el) return null;
  const vb = el.getAttribute('viewBox');
  if (vb) {
    const parts = vb
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
      return { width: parts[2], height: parts[3] };
    }
  }
  const w = Number.parseFloat(el.getAttribute('width') ?? '');
  const h = Number.parseFloat(el.getAttribute('height') ?? '');
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
    return { width: w, height: h };
  }
  return null;
}

function flattenOverSurface(bg: string): string {
  if (bg.startsWith('rgb(')) return bg;
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const surface = window.getComputedStyle(document.documentElement).getPropertyValue('--surface').trim();
  if (!ctx || !surface) return bg;
  ctx.fillStyle = surface;
  ctx.fillRect(0, 0, 1, 1);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return `rgb(${r}, ${g}, ${b})`;
}

function hasVisibleBackground(bg: string): boolean {
  return !!bg && bg !== 'transparent' && !/^rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*0\s*\)$/.test(bg);
}

export function resolveExportBackground(from?: Element | null): string {
  let el: Element | null = from ?? null;
  while (el) {
    const bg = window.getComputedStyle(el).backgroundColor;
    if (hasVisibleBackground(bg)) {
      return flattenOverSurface(bg);
    }
    el = el.parentElement;
  }
  const triplet = window
    .getComputedStyle(document.documentElement)
    .getPropertyValue('--background')
    .trim();
  return triplet ? `hsl(${triplet})` : '#ffffff';
}

function prepareSvgForExport(svgText: string): SVGSVGElement {
  const template = document.createElement('template');
  template.innerHTML = svgText;
  const svg = template.content.querySelector('svg');
  if (!svg) throw new Error('svg missing');
  inlineFlowchartColors(svg);
  return svg;
}

function addSequenceBackdrop(svg: SVGSVGElement, preview: Element | null): boolean {
  if (!preview || svg.getAttribute('aria-roledescription') !== 'sequence') return false;
  const rendered = preview.querySelector('svg');
  if (!rendered || svg.style.backgroundColor || svg.style.backgroundImage) return false;
  const style = getComputedStyle(rendered);
  if (hasVisibleBackground(style.backgroundColor) || (style.backgroundImage && style.backgroundImage !== 'none')) return false;
  const message = rendered.querySelector('.messageText');
  const ink = message && parseCssColor(getComputedStyle(message).fill);
  if (!ink || isDarkBackground(ink)) return false;
  const background = resolveExportBackground(preview);
  const surface = parseCssColor(background);
  if (!surface || !isDarkBackground(surface) || contrastRatio(ink, surface) < 4.5) return false;

  const { x, y, width, height } = svg.viewBox.baseVal;
  if (width <= 0 || height <= 0) return false;
  svg.style.color = style.color;
  const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
  rect.setAttribute('x', String(x));
  rect.setAttribute('y', String(y));
  rect.setAttribute('width', String(width));
  rect.setAttribute('height', String(height));
  rect.setAttribute('fill', background);
  svg.prepend(rect);
  return true;
}

export function svgToBlob(svgText: string, preview: Element | null): Blob {
  const svg = prepareSvgForExport(svgText);
  const usePreviewBackground = svg.hasAttribute(PREVIEW_BACKGROUND_ATTR);
  if (usePreviewBackground) {
    svg.removeAttribute(PREVIEW_BACKGROUND_ATTR);
    if (!svg.style.backgroundColor && !svg.style.backgroundImage) {
      svg.style.backgroundColor = resolveExportBackground(preview);
    }
  }
  const hasBackdrop = usePreviewBackground || addSequenceBackdrop(svg, preview);
  const content = hasBackdrop || svg.classList.contains('flowchart')
    ? new XMLSerializer().serializeToString(svg)
    : svgText;
  return new Blob([content], { type: 'image/svg+xml' });
}

export async function svgToPngBlob(
  svgText: string,
  opts?: { scale?: number; background?: string; fontFamily?: string },
): Promise<Blob> {
  const size = parseSvgIntrinsicSize(svgText);
  if (!size) throw new Error('svg has no usable size');
  const scale = computeExportScale(size.width, size.height, opts?.scale);
  const outW = Math.max(1, Math.round(size.width * scale));
  const outH = Math.max(1, Math.round(size.height * scale));

  const svg = prepareSvgForExport(svgText);
  svg.setAttribute('width', String(size.width));
  svg.setAttribute('height', String(size.height));
  svg.style.fontFamily = opts?.fontFamily ?? window.getComputedStyle(document.body).fontFamily;
  const imageSvg = new XMLSerializer().serializeToString(svg);
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(imageSvg)}`;
  await image.decode();

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas unavailable');
  ctx.fillStyle = opts?.background ?? resolveExportBackground();
  ctx.fillRect(0, 0, outW, outH);
  ctx.drawImage(image, 0, 0, outW, outH);

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('png encode failed');
  return blob;
}

export const FONT_EMBED_CSS_IDLE_TTL_MS = 2 * 60_000;

let fontEmbedCssPromise: Promise<string> | null = null;
let fontEmbedCssEvictTimer: ReturnType<typeof setTimeout> | null = null;

function clearFontEmbedCssEvictTimer(): void {
  if (fontEmbedCssEvictTimer !== null) {
    clearTimeout(fontEmbedCssEvictTimer);
    fontEmbedCssEvictTimer = null;
  }
}

function scheduleFontEmbedCssEviction(expectedPromise: Promise<string>): void {
  clearFontEmbedCssEvictTimer();
  fontEmbedCssEvictTimer = setTimeout(() => {
    fontEmbedCssEvictTimer = null;
    if (fontEmbedCssPromise === expectedPromise) {
      fontEmbedCssPromise = null;
    }
  }, FONT_EMBED_CSS_IDLE_TTL_MS);
  if (typeof fontEmbedCssEvictTimer === 'object' && 'unref' in fontEmbedCssEvictTimer) {
    fontEmbedCssEvictTimer.unref?.();
  }
}

export function clearCachedFontEmbedCssForTest(): void {
  clearFontEmbedCssEvictTimer();
  fontEmbedCssPromise = null;
}

function getCachedFontEmbedCss(node: HTMLElement): Promise<string> {
  if (!fontEmbedCssPromise) {
    const pending = getFontEmbedCSS(node).catch((err) => {
      log.warn('font embed css collection failed, falling back to system fonts', {
        error: err instanceof Error ? err.message : String(err),
      });
      if (fontEmbedCssPromise === pending) {
        clearFontEmbedCssEvictTimer();
        fontEmbedCssPromise = null;
      }
      return '';
    });
    fontEmbedCssPromise = pending;
  }
  scheduleFontEmbedCssEviction(fontEmbedCssPromise);
  return fontEmbedCssPromise;
}

export async function domToPngBlob(
  node: HTMLElement,
  opts?: {
    scale?: number;
    background?: string;
    maxEdge?: number;
    maxOutputPixels?: number;
  },
): Promise<Blob> {
  const width = node.scrollWidth;
  const height = node.scrollHeight;
  if (width <= 0 || height <= 0) throw new Error('node has no size');
  const scale = computeExportScale(
    width,
    height,
    opts?.scale ?? 2,
    opts?.maxEdge,
    opts?.maxOutputPixels,
  );

  await document.fonts.ready;
  const fontEmbedCSS = await getCachedFontEmbedCss(node);

  const blob = await domNodeToBlob(node, {
    width,
    height,
    pixelRatio: scale,
    backgroundColor: opts?.background ?? resolveExportBackground(node),
    fontEmbedCSS,
  });
  if (!blob) throw new Error('png encode failed');
  return blob;
}

export async function copyPngBlobToClipboard(blob: Blob, plainText?: string): Promise<void> {
  await window.electronAPI.copyPngToClipboard({ png: await blob.arrayBuffer(), plainText });
}
