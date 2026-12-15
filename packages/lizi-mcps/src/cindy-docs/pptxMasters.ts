import type pptxgen from 'pptxgenjs';

import type { DocsTheme } from './themes.js';

export const SLIDE_W = 13.333;
export const SLIDE_H = 7.5;

export const COVER_PANEL_W = 4.4;

export const SECTION_BAND_H = 0.62;

export const PPTX_LAYOUT_NAMES = [
  'cover',
  'section',
  'content',
  'comparison',
  'metrics',
  'image',
] as const;
export type PptxLayoutName = (typeof PPTX_LAYOUT_NAMES)[number];
export const DEFAULT_PPTX_LAYOUT: PptxLayoutName = 'content';

export const PPTX_LAYOUT_IDS = {
  cover: 'CINDY_COVER',
  section: 'CINDY_SECTION',
  content: 'CINDY_CONTENT',
  comparison: 'CINDY_COMPARISON',
  metrics: 'CINDY_METRICS',
  image: 'CINDY_IMAGE',
} as const;

export interface PptxBox {
  x: number;
  y: number;
  w: number;
  h: number;
  fontSize: number;
}

export interface PptxLayoutSlots {
  title: PptxBox;
  subtitle?: PptxBox;
  body: PptxBox;
  image?: Omit<PptxBox, 'fontSize'>;
  accentLine?: Omit<PptxBox, 'fontSize'>;
}

export interface DefineCindyPptxMastersOptions {
  theme: DocsTheme;
  footer: boolean;
  footerLabel?: string;
}

function footerLabelText(label: string | undefined): string {
  const trimmed = (label ?? '').trim();
  if (trimmed.length === 0) return '';
  return trimmed.length > 42 ? `${trimmed.slice(0, 41)}…` : trimmed;
}

export function defineCindyPptxMasters(
  pptx: pptxgen,
  options: DefineCindyPptxMastersOptions,
): void {
  const { theme, footer } = options;
  const label = footer ? footerLabelText(options.footerLabel) : '';
  const pageNumber = footer
    ? { x: 12.15, y: 7.12, w: 0.55, h: 0.28, fontSize: 10, color: theme.muted, align: 'right' as const }
    : undefined;

  const footerChrome = footer
    ? [
        {
          rect: {
            x: 0.7,
            y: 7.02,
            w: 11.93,
            h: 0.012,
            fill: { color: theme.line },
          },
        },
        ...(label.length > 0
          ? [
              {
                text: {
                  text: label,
                  options: {
                    x: 0.7,
                    y: 7.12,
                    w: 11.2,
                    h: 0.28,
                    fontSize: 10,
                    color: theme.muted,
                    margin: 0,
                  },
                },
              },
            ]
          : []),
      ]
    : [];

  pptx.defineSlideMaster({
    title: PPTX_LAYOUT_IDS.cover,
    background: { color: theme.background },
    objects: [
      { rect: { x: 0, y: 0, w: COVER_PANEL_W, h: SLIDE_H, fill: { color: theme.accent } } },
      {
        rect: {
          x: COVER_PANEL_W,
          y: 0,
          w: 0.06,
          h: SLIDE_H,
          fill: { color: theme.surface },
        },
      },
    ],
  });

  pptx.defineSlideMaster({
    title: PPTX_LAYOUT_IDS.section,
    background: { color: theme.background },
    ...(pageNumber ? { slideNumber: pageNumber } : {}),
    objects: [
      { rect: { x: 0, y: 0, w: SLIDE_W, h: SECTION_BAND_H, fill: { color: theme.accent } } },
      ...footerChrome,
    ],
  });

  const contentChrome = [
    {
      rect: { x: 0, y: 0, w: SLIDE_W, h: 0.075, fill: { color: theme.accent } },
    },
    ...footerChrome,
  ];
  for (const layout of ['content', 'comparison', 'metrics', 'image'] as const) {
    pptx.defineSlideMaster({
      title: PPTX_LAYOUT_IDS[layout],
      background: { color: theme.background },
      ...(pageNumber ? { slideNumber: pageNumber } : {}),
      objects: contentChrome,
    });
  }
}

export function layoutSlots(
  layout: PptxLayoutName,
  opts: { hasImage: boolean; hasSubtitle: boolean },
): PptxLayoutSlots {
  const { hasImage, hasSubtitle } = opts;

  if (layout === 'cover') {
    const x = COVER_PANEL_W + 0.85;
    const w = SLIDE_W - x - 0.9;
    return {
      title: { x, y: hasSubtitle ? 2.35 : 2.75, w, h: 1.9, fontSize: 44 },
      ...(hasSubtitle ? { subtitle: { x, y: 4.45, w, h: 0.75, fontSize: 18 } } : {}),
      body: { x, y: hasSubtitle ? 5.3 : 4.75, w, h: 1.5, fontSize: 15 },
      accentLine: { x, y: hasSubtitle ? 4.06 : 4.46, w: 1.9, h: 0.07 },
    };
  }

  if (layout === 'section') {
    return {
      title: { x: 0.95, y: hasSubtitle ? 2.75 : 3.05, w: 11.5, h: 1.25, fontSize: 34 },
      ...(hasSubtitle ? { subtitle: { x: 0.95, y: 4.5, w: 11.5, h: 0.55, fontSize: 16 } } : {}),
      body: { x: 0.95, y: hasSubtitle ? 5.15 : 4.55, w: 11.5, h: 1.7, fontSize: 16 },
      accentLine: { x: 0.95, y: hasSubtitle ? 4.14 : 4.44, w: 1.6, h: 0.06 },
    };
  }

  if (layout === 'image') {
    const titleY = 0.52;
    const titleH = hasSubtitle ? 0.6 : 0.78;
    const accentY = titleY + titleH + (hasSubtitle ? 0.44 : 0.1);
    const imageY = accentY + 0.3;
    return {
      title: { x: 0.7, y: titleY, w: 11.93, h: titleH, fontSize: 28 },
      ...(hasSubtitle
        ? {
            subtitle: {
              x: 0.7,
              y: titleY + titleH + 0.08,
              w: 11.93,
              h: 0.38,
              fontSize: 15,
            },
          }
        : {}),
      accentLine: { x: 0.7, y: accentY, w: 2.2, h: 0.06 },
      body: { x: 0.7, y: 6.35, w: 11.93, h: 0.38, fontSize: 12 },
      image: { x: 0.7, y: imageY, w: 11.93, h: 6.15 - imageY },
    };
  }

  const textW = layout === 'content' && hasImage ? SLIDE_W / 2 - 0.7 : 11.93;
  const titleH = hasSubtitle ? 0.6 : 0.78;
  const titleY = 0.52;
  const accentY = titleY + titleH + (hasSubtitle ? 0.44 : 0.1);
  const bodyY = accentY + 0.3;
  return {
    title: { x: 0.7, y: titleY, w: 11.93, h: titleH, fontSize: 28 },
    ...(hasSubtitle
      ? { subtitle: { x: 0.7, y: titleY + titleH + 0.08, w: textW, h: 0.38, fontSize: 15 } }
      : {}),
    accentLine: { x: 0.7, y: accentY, w: 2.2, h: 0.06 },
    body: {
      x: 0.7,
      y: bodyY,
      w: textW,
      h: SLIDE_H - bodyY - 0.75,
      fontSize: 18,
    },
    ...(layout === 'content' && hasImage
      ? {
          image: {
            x: SLIDE_W / 2 + 0.15,
            y: bodyY,
            w: SLIDE_W / 2 - 0.85,
            h: SLIDE_H - bodyY - 0.85,
          },
        }
      : {}),
  };
}

export function bodyFontSize(base: number, lineCount: number): number {
  if (lineCount <= 0) return base;
  if (lineCount <= 3) return base + 4;
  if (lineCount <= 5) return base + 2;
  return base;
}
