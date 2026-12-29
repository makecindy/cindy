import { promises as fs } from 'node:fs';
import path from 'node:path';

import type pptxgen from 'pptxgenjs';
import { z } from 'zod';

import { getSharp } from '../lazySharp.js';
import type { DocsToolRegistry } from '../cindy_docsToolRegistry.js';
import {
  assertOutputExtension,
  commitDocsOutput,
  describeOutput,
  docsReadOptions,
  DocsPathError,
  prepareInputPath,
  prepareOutputPath,
  readInputFileWithinLimit,
  resolveSessionRoot,
} from './_paths.js';
import { artifactMetadata, errorPayload, okPayload } from './_payload.js';
import {
  bodyFontSize,
  DEFAULT_PPTX_LAYOUT,
  defineCindyPptxMasters,
  layoutSlots,
  PPTX_LAYOUT_IDS,
  PPTX_LAYOUT_NAMES,
  type PptxLayoutName,
} from './pptxMasters.js';
import { DOCS_THEMES, resolveDocsTheme, type DocsThemeName } from './themes.js';
import type { DocsMcpSessionCtx, WriteDocsOutputFn } from './types.js';

export const PPTX_THEMES = DOCS_THEMES;

export {
  DEFAULT_PPTX_LAYOUT,
  PPTX_LAYOUT_IDS,
  PPTX_LAYOUT_NAMES,
} from './pptxMasters.js';

export const PPTX_SUPPORTED_IMAGE_EXT: ReadonlySet<string> = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
]);

export const PPTX_MAX_IMAGE_BYTES = 12 * 1024 * 1024;
export const PPTX_MAX_TOTAL_IMAGE_BYTES = 32 * 1024 * 1024;
export const PPTX_MAX_IMAGE_PIXELS = 12_000_000;
export const PPTX_MAX_SLIDES = 100;
export const PPTX_MAX_BULLETS_PER_SLIDE = 20;
export const PPTX_MAX_TOTAL_TEXT_BYTES = 4 * 1024 * 1024;
const PPTX_MAX_TITLE_CHARS = 1_000;
const PPTX_MAX_BODY_CHARS = 32_000;
const PPTX_MAX_NOTES_CHARS = 64_000;
const PPTX_MAX_BULLET_CHARS = 4_000;

export function isSupportedPptxImage(filePath: string): boolean {
  return PPTX_SUPPORTED_IMAGE_EXT.has(path.extname(filePath).toLowerCase());
}

export type PptxImageMime = 'image/png' | 'image/jpeg' | 'image/gif';

export function detectPptxImageMime(bytes: Buffer): PptxImageMime | null {
  if (
    bytes.length >= 45 &&
    bytes.subarray(0, 8).equals(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ) &&
    bytes.subarray(12, 16).toString('ascii') === 'IHDR'
  ) {
    let offset = 8;
    let sawHeader = false;
    let sawImageData = false;
    while (offset + 12 <= bytes.length) {
      const chunkLength = bytes.readUInt32BE(offset);
      const type = bytes.subarray(offset + 4, offset + 8).toString('ascii');
      const chunkEnd = offset + 12 + chunkLength;
      if (chunkEnd > bytes.length) break;
      if (type === 'IHDR') {
        if (
          sawHeader ||
          chunkLength !== 13 ||
          bytes.readUInt32BE(offset + 8) === 0 ||
          bytes.readUInt32BE(offset + 12) === 0
        ) return null;
        sawHeader = true;
      } else if (type === 'IDAT') {
        sawImageData = true;
      } else if (type === 'IEND') {
        return sawHeader && sawImageData && chunkLength === 0 ? 'image/png' : null;
      }
      offset = chunkEnd;
    }
    return null;
  }

  if (
    bytes.length >= 14 &&
    (bytes.subarray(0, 6).toString('ascii') === 'GIF87a' ||
      bytes.subarray(0, 6).toString('ascii') === 'GIF89a') &&
    bytes.readUInt16LE(6) > 0 &&
    bytes.readUInt16LE(8) > 0
  ) {
    let offset = 13;
    const logicalPacked = bytes[10]!;
    if ((logicalPacked & 0x80) !== 0) offset += 3 * 2 ** ((logicalPacked & 0x07) + 1);
    let sawImage = false;
    const skipSubBlocks = (): boolean => {
      while (offset < bytes.length) {
        const size = bytes[offset++]!;
        if (size === 0) return true;
        if (offset + size > bytes.length) return false;
        offset += size;
      }
      return false;
    };
    while (offset < bytes.length) {
      const block = bytes[offset++]!;
      if (block === 0x3b) return sawImage && offset === bytes.length ? 'image/gif' : null;
      if (block === 0x21) {
        if (offset >= bytes.length) return null;
        offset += 1;
        if (!skipSubBlocks()) return null;
        continue;
      }
      if (block !== 0x2c || offset + 9 > bytes.length) return null;
      const imageWidth = bytes.readUInt16LE(offset + 4);
      const imageHeight = bytes.readUInt16LE(offset + 6);
      const imagePacked = bytes[offset + 8]!;
      offset += 9;
      if (imageWidth === 0 || imageHeight === 0) return null;
      if ((imagePacked & 0x80) !== 0) offset += 3 * 2 ** ((imagePacked & 0x07) + 1);
      if (offset >= bytes.length) return null;
      offset += 1;
      if (!skipSubBlocks()) return null;
      sawImage = true;
    }
    return null;
  }

  if (
    bytes.length >= 11 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[bytes.length - 2] === 0xff &&
    bytes[bytes.length - 1] === 0xd9
  ) {
    let offset = 2;
    let sawFrame = false;
    let sawScan = false;
    while (offset + 1 < bytes.length) {
      while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
      if (offset >= bytes.length) break;
      const marker = bytes[offset]!;
      offset += 1;
      if (marker === 0xd9) return sawFrame && sawScan && offset === bytes.length ? 'image/jpeg' : null;
      if (marker === 0xda) {
        if (offset + 2 > bytes.length) return null;
        const segmentLength = bytes.readUInt16BE(offset);
        if (!sawFrame || segmentLength < 8 || offset + segmentLength > bytes.length) return null;
        const componentCount = bytes[offset + 2]!;
        if (componentCount === 0 || segmentLength !== 6 + componentCount * 2) return null;
        offset += segmentLength;

        let scanBytes = 0;
        let scanEnded = false;
        while (offset < bytes.length) {
          if (bytes[offset] !== 0xff) {
            scanBytes += 1;
            offset += 1;
            continue;
          }
          let markerOffset = offset + 1;
          while (markerOffset < bytes.length && bytes[markerOffset] === 0xff) markerOffset += 1;
          if (markerOffset >= bytes.length) return null;
          const scanMarker = bytes[markerOffset]!;
          if (scanMarker === 0x00) {
            scanBytes += 1;
            offset = markerOffset + 1;
            continue;
          }
          if (scanMarker >= 0xd0 && scanMarker <= 0xd7) {
            offset = markerOffset + 1;
            continue;
          }
          if (scanBytes === 0) return null;
          sawScan = true;
          offset = markerOffset - 1;
          scanEnded = true;
          break;
        }
        if (!scanEnded) return null;
        continue;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > bytes.length) break;
      const segmentLength = bytes.readUInt16BE(offset);
      if (segmentLength < 2 || offset + segmentLength > bytes.length) break;
      const isStartOfFrame =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isStartOfFrame) {
        if (segmentLength < 8) return null;
        const componentCount = bytes[offset + 7]!;
        if (
          componentCount === 0 ||
          segmentLength !== 8 + componentCount * 3 ||
          bytes.readUInt16BE(offset + 3) === 0 ||
          bytes.readUInt16BE(offset + 5) === 0
        ) {
          return null;
        }
        sawFrame = true;
      }
      offset += segmentLength;
    }
  }
  return null;
}

export async function validateDecodablePptxImage(bytes: Buffer): Promise<boolean> {
  try {
    const decoded = await getSharp()(bytes, { limitInputPixels: PPTX_MAX_IMAGE_PIXELS })
      .ensureAlpha()
      .png()
      .toBuffer({ resolveWithObject: true });
    return decoded.info.width > 0 && decoded.info.height > 0 && decoded.data.byteLength > 0;
  } catch {
    return false;
  }
}

export interface PptxImageDimensions {
  width: number;
  height: number;
}

export interface PptxImageBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

const PPTX_COVER_SOURCE_REFERENCE_INCHES = 50;

export function readPptxImageDimensions(bytes: Buffer): PptxImageDimensions | null {
  if (
    bytes.length >= 24 &&
    bytes.subarray(0, 8).equals(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ) &&
    bytes.subarray(12, 16).toString('ascii') === 'IHDR' &&
    bytes.readUInt32BE(8) >= 8
  ) {
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  if (
    bytes.length >= 10 &&
    (bytes.subarray(0, 6).toString('ascii') === 'GIF87a' ||
      bytes.subarray(0, 6).toString('ascii') === 'GIF89a')
  ) {
    const width = bytes.readUInt16LE(6);
    const height = bytes.readUInt16LE(8);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 1 < bytes.length) {
      if (bytes[offset] !== 0xff) break;
      while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
      if (offset >= bytes.length) break;
      const marker = bytes[offset]!;
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (offset + 2 > bytes.length) break;
      const segmentLength = bytes.readUInt16BE(offset);
      if (segmentLength < 2 || offset + segmentLength > bytes.length) break;
      const isStartOfFrame =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isStartOfFrame && segmentLength >= 7) {
        const height = bytes.readUInt16BE(offset + 3);
        const width = bytes.readUInt16BE(offset + 5);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      offset += segmentLength;
    }
    return null;
  }

  if (
    bytes.length >= 25 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    const chunk = bytes.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8X' && bytes.length >= 30 && bytes.readUInt32LE(16) >= 10) {
      const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (
      chunk === 'VP8 ' &&
      bytes.length >= 30 &&
      (bytes[20]! & 0x01) === 0 &&
      bytes[23] === 0x9d &&
      bytes[24] === 0x01 &&
      bytes[25] === 0x2a
    ) {
      const width = bytes.readUInt16LE(26) & 0x3fff;
      const height = bytes.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === 'VP8L' && bytes[20] === 0x2f) {
      const bits = bytes.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
  }

  return null;
}

export function buildPptxImageOptions(
  data: string,
  box: PptxImageBox,
  mode: 'cover' | 'contain',
  dimensions: PptxImageDimensions | null,
): pptxgen.ImageProps {
  if (
    !dimensions ||
    !Number.isFinite(dimensions.width) ||
    !Number.isFinite(dimensions.height) ||
    dimensions.width <= 0 ||
    dimensions.height <= 0
  ) {
    return {
      data,
      x: box.x,
      y: box.y,
      w: box.w,
      h: box.h,
      sizing: { type: mode, w: box.w, h: box.h },
    };
  }

  if (mode === 'cover') {
    const maxPixelSide = Math.max(dimensions.width, dimensions.height);
    return {
      data,
      x: box.x,
      y: box.y,
      w: (dimensions.width / maxPixelSide) * PPTX_COVER_SOURCE_REFERENCE_INCHES,
      h: (dimensions.height / maxPixelSide) * PPTX_COVER_SOURCE_REFERENCE_INCHES,
      sizing: { type: 'cover', w: box.w, h: box.h },
    };
  }

  const scale = Math.min(box.w / dimensions.width, box.h / dimensions.height);
  const fittedW = dimensions.width * scale;
  const fittedH = dimensions.height * scale;
  return {
    data,
    x: box.x + (box.w - fittedW) / 2,
    y: box.y + (box.h - fittedH) / 2,
    w: fittedW,
    h: fittedH,
  };
}

function pptxImageDataUri(mime: PptxImageMime, bytes: Buffer): string {
  return `data:${mime};base64,${bytes.toString('base64')}`;
}

export async function repairPptxPackage(buffer: Buffer): Promise<Buffer> {
  const { default: JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync(buffer);
  const contentTypesFile = zip.file('[Content_Types].xml');
  const presentationFile = zip.file('ppt/presentation.xml');
  if (!contentTypesFile || !presentationFile) return buffer;

  const contentTypes = await contentTypesFile.async('string');
  const fixedContentTypes = contentTypes.replace(
    /<Override\b[^>]*\bPartName="\/([^"]+)"[^>]*\/>/g,
    (override, part: string) => (zip.file(part) ? override : ''),
  );

  const presentation = await presentationFile.async('string');
  let fixedPresentation = presentation;
  const notesMasters = /<p:notesMasterIdLst>[\s\S]*?<\/p:notesMasterIdLst>/.exec(presentation)?.[0];
  const masterEnd = '</p:sldMasterIdLst>';
  if (notesMasters) {
    const withoutNotes = presentation.replace(notesMasters, '');
    const at = withoutNotes.indexOf(masterEnd);
    if (at >= 0 && presentation.indexOf(notesMasters) > presentation.indexOf('<p:sldIdLst')) {
      const insertAt = at + masterEnd.length;
      fixedPresentation = withoutNotes.slice(0, insertAt) + notesMasters + withoutNotes.slice(insertAt);
    }
  }

  if (fixedContentTypes === contentTypes && fixedPresentation === presentation) return buffer;
  zip.file('[Content_Types].xml', fixedContentTypes);
  zip.file('ppt/presentation.xml', fixedPresentation);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

type PptxGenConstructor = new () => pptxgen;

export function resolvePptxGenConstructor(moduleValue: unknown): PptxGenConstructor {
  let candidate = moduleValue;
  for (let depth = 0; depth < 4; depth += 1) {
    if (!candidate || typeof candidate !== 'object' || !('default' in candidate)) break;
    candidate = (candidate as { default: unknown }).default;
  }
  if (typeof candidate !== 'function') {
    throw new TypeError('pptxgenjs did not expose a constructor');
  }
  return candidate as PptxGenConstructor;
}

const DESCRIPTION = [
  '把结构化的幻灯片内容生成为 PowerPoint 演示文稿(.pptx)。',
  '',
  '【何时用】用户要 PPT / 演示文稿 / 汇报材料 / 「几页讲清楚」。',
  '',
  '【每页可给】title(标题,必填)、layout(cover 封面 / section 分节 / content 内容 / comparison 双栏对比 / metrics 数据强调 / image 大图,默认 content)、',
  'subtitle(封面副题或分节导语)、bullets(要点数组)、body(整段正文)、',
  'notes(演讲者备注,只在演讲者视图可见)、imagePath(content / image 版式可用,工作目录内的 png / jpg / gif)。',
  '单张图片最大 12 MB,整份演示文稿按每次使用累计最多 32 MB;超限时先压缩图片或减少重复大图。',
  '整份最多 100 页、每页最多 20 条普通要点、全部文字合计最大 4 MB;超限时请拆分演示文稿。',
  'comparison 必须给 columns(恰好两栏,每栏含 title + bullets/body);metrics 必须给 metrics(2–4 个 value + label + 可选 detail);image 必须给 imagePath,图片会自动裁切铺满主体区,body 可作题注。',
  '',
  '【主题】theme: "light"(浅色,默认,适合打印和明亮会议室)、"dark"(深色,适合投影)、',
  '"navy"(商务蓝,适合正式汇报)。三套都是克制色板,不要指望自定义配色。',
  '',
  '【版式】封面、分节和普通内容页用于叙事骨架;真正的左右比较用 comparison;关键数字用 metrics;一张图承担主体时用 image。',
  'footer 默认 true,会在分节页和除封面外的内容类页面显示页脚标签(用 title)和页码;封面始终不显示页码。',
  '',
  '【写作建议】每页只表达一个结论;标题写结论而不是名词短语。首页用 cover,章节切换用 section,不要把“左右对比”或“核心数据”硬塞成普通要点。',
  '',
  '【输出】outPath 必须在本任务的工作目录内。同名文件默认不覆盖,确要覆盖再传 overwrite: true。',
].join('\n');

const ComparisonColumnSchema = z.object({
  title: z.string().min(1).max(PPTX_MAX_TITLE_CHARS).describe('这一栏的短标题。'),
  bullets: z
    .array(z.string().min(1).max(PPTX_MAX_BULLET_CHARS))
    .max(5)
    .optional()
    .describe('这一栏的 1–5 条要点。'),
  body: z.string().max(PPTX_MAX_BODY_CHARS).optional().describe('这一栏的补充正文。'),
});

const MetricSchema = z.object({
  value: z
    .union([z.string().max(PPTX_MAX_TITLE_CHARS), z.number()])
    .describe('醒目的指标值,如 98% 或 4。'),
  label: z.string().min(1).max(PPTX_MAX_TITLE_CHARS).describe('指标名称。'),
  detail: z.string().max(PPTX_MAX_BODY_CHARS).optional().describe('一句口径或解释。'),
});

const SlideSchema = z
  .object({
    title: z.string().min(1).max(PPTX_MAX_TITLE_CHARS).describe('本页标题。'),
    layout: z
      .enum(PPTX_LAYOUT_NAMES)
      .default(DEFAULT_PPTX_LAYOUT)
      .describe(
        '版式:cover 封面 / section 分节 / content 内容 / comparison 双栏对比 / metrics 数据强调 / image 大图。默认 content。',
      ),
    subtitle: z
      .string()
      .max(PPTX_MAX_BODY_CHARS)
      .optional()
      .describe('封面副题、分节导语或内容页标题下的一行说明。'),
    bullets: z
      .array(z.string().max(PPTX_MAX_BULLET_CHARS))
      .max(PPTX_MAX_BULLETS_PER_SLIDE)
      .optional()
      .describe('要点数组,建议 3-5 条。'),
    body: z
      .string()
      .max(PPTX_MAX_BODY_CHARS)
      .optional()
      .describe('整段正文。与 bullets 可并存(正文排在要点之后)。'),
    notes: z.string().max(PPTX_MAX_NOTES_CHARS).optional().describe('演讲者备注。'),
    imagePath: z.string().optional().describe('工作目录内的图片路径(png/jpg/gif)。content 放右半区,image 放通栏主体。'),
    columns: z
      .array(ComparisonColumnSchema)
      .length(2)
      .optional()
      .describe('comparison 专用的两栏内容。固定两栏,不接收坐标。'),
    metrics: z.array(MetricSchema).min(2).max(4).optional().describe('metrics 专用的 2–4 个指标卡。'),
  })
  .superRefine((slide, ctx) => {
    if (slide.layout === 'comparison' && !slide.columns) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['columns'],
        message: 'comparison 版式需要恰好两栏 columns。',
      });
    }
    if (slide.layout === 'metrics' && !slide.metrics) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['metrics'],
        message: 'metrics 版式需要 2–4 个 metrics。',
      });
    }
    if (slide.layout === 'image' && !slide.imagePath) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['imagePath'],
        message: 'image 版式需要 imagePath。',
      });
    }
    if (slide.imagePath && slide.layout !== 'content' && slide.layout !== 'image') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['imagePath'],
        message: 'imagePath 只允许用于 content 或 image 版式。',
      });
    }

    const rejectUnused = (field: string, message: string): void => {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [field],
        message,
      });
    };
    if (slide.layout === 'content') {
      if (slide.columns) rejectUnused('columns', 'content 版式不接收 columns，请改用 comparison。');
      if (slide.metrics) rejectUnused('metrics', 'content 版式不接收 metrics，请改用 metrics。');
    } else if (slide.layout === 'comparison') {
      if (slide.bullets) rejectUnused('bullets', 'comparison 版式不接收顶层 bullets，请放进 columns。');
      if (slide.body) rejectUnused('body', 'comparison 版式不接收顶层 body，请放进 columns。');
      if (slide.metrics) rejectUnused('metrics', 'comparison 版式不接收 metrics，请改用 metrics。');
    } else if (slide.layout === 'metrics') {
      if (slide.bullets) rejectUnused('bullets', 'metrics 版式不接收 bullets，请把内容放进 metrics.detail。');
      if (slide.body) rejectUnused('body', 'metrics 版式不接收 body，请把内容放进 metrics.detail。');
      if (slide.columns) rejectUnused('columns', 'metrics 版式不接收 columns，请改用 comparison。');
    } else if (slide.layout === 'image') {
      if (slide.bullets) rejectUnused('bullets', 'image 版式不接收 bullets，请改用 content。');
      if (slide.columns) rejectUnused('columns', 'image 版式不接收 columns，请改用 comparison。');
      if (slide.metrics) rejectUnused('metrics', 'image 版式不接收 metrics，请改用 metrics。');
    } else {
      if (slide.columns) rejectUnused('columns', `${slide.layout} 版式不接收 columns，请改用 comparison。`);
      if (slide.metrics) rejectUnused('metrics', `${slide.layout} 版式不接收 metrics，请改用 metrics。`);
    }
  });

function slideTextBytes(slide: z.infer<typeof SlideSchema>): number {
  const parts: string[] = [slide.title];
  if (slide.subtitle) parts.push(slide.subtitle);
  if (slide.body) parts.push(slide.body);
  if (slide.notes) parts.push(slide.notes);
  parts.push(...(slide.bullets ?? []));
  for (const column of slide.columns ?? []) {
    parts.push(column.title, ...(column.bullets ?? []));
    if (column.body) parts.push(column.body);
  }
  for (const metric of slide.metrics ?? []) {
    parts.push(String(metric.value), metric.label);
    if (metric.detail) parts.push(metric.detail);
  }
  return parts.reduce((total, part) => total + Buffer.byteLength(part, 'utf8'), 0);
}

const SlidesSchema = z
  .array(SlideSchema)
  .min(1)
  .max(PPTX_MAX_SLIDES)
  .superRefine((slides, ctx) => {
    let totalBytes = 0;
    for (const slide of slides) {
      totalBytes += slideTextBytes(slide);
      if (totalBytes > PPTX_MAX_TOTAL_TEXT_BYTES) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: '演示文稿全部文字超过 4 MB 上限，请拆分后再生成。',
        });
        return;
      }
    }
  });

export function registerMakePptxTool(
  registry: DocsToolRegistry,
  sessionCtx: DocsMcpSessionCtx,
  writeDocsOutput: WriteDocsOutputFn,
): void {
  registry.register({
    name: 'make_pptx',
    category: 'author',
    description: DESCRIPTION,
    inputShape: {
      slides: SlidesSchema.describe('幻灯片列表,至少一页、最多 100 页。'),
      outPath: z
        .string()
        .min(1)
        .describe('输出 .pptx 路径,工作目录内的相对路径或绝对路径。'),
      title: z
        .string()
        .max(PPTX_MAX_TITLE_CHARS)
        .optional()
        .describe('可选演示文稿标题,写进文件属性,并作为页脚标签。'),
      theme: z
        .enum(['light', 'dark', 'navy'])
        .default('light')
        .describe('配色主题:light / dark / navy。'),
      footer: z
        .boolean()
        .default(true)
        .describe('分节页和除封面外的内容类页面是否显示页脚与页码。封面始终不显示页码。默认 true。'),
      overwrite: z
        .boolean()
        .default(false)
        .describe('目标文件已存在时是否覆盖。默认 false。'),
    },
    handler: async ({ slides, outPath, title, theme, footer, overwrite }) => {
      try {
        const root = resolveSessionRoot(sessionCtx);
        assertOutputExtension(outPath, '.pptx');
        const prepared = await prepareOutputPath(root, outPath, overwrite, sessionCtx, 'make_pptx');
        const abs = prepared.abs;
        const palette = resolveDocsTheme(theme as DocsThemeName);

        const imageAssetByIndex = new Map<
          number,
          { data: string; dimensions: PptxImageDimensions | null }
        >();
        const loadedImages = new Map<
          string,
          { bytes: number; data: string; dimensions: PptxImageDimensions | null }
        >();
        let totalImageBytes = 0;
        for (const [index, slide] of slides.entries()) {
          if (!slide.imagePath) continue;
          const imagePrepared = await prepareInputPath(root, slide.imagePath, sessionCtx, 'make_pptx');
          const imageAbs = imagePrepared.abs;
          if (!isSupportedPptxImage(imageAbs)) {
            return errorPayload(
              'UNSUPPORTED_IMAGE',
              `第 ${index + 1} 页的图片格式不支持。演示文稿只能内嵌 ${[...PPTX_SUPPORTED_IMAGE_EXT].join(' / ')};请先把它转成 PNG 或 JPG。`,
              { slide: index + 1, imagePath: imageAbs },
            );
          }
          let loaded = loadedImages.get(imageAbs);
          if (!loaded) {
            const bytes = await readInputFileWithinLimit(
              root,
              imageAbs,
              PPTX_MAX_IMAGE_BYTES,
              (size) =>
                new DocsPathError(
                  'FILE_TOO_LARGE',
                  `第 ${index + 1} 页的图片过大: ${size} 字节`,
                  `图片 "${slide.imagePath}" 有 ${(size / 1024 / 1024).toFixed(1)} MB,超过单张图片上限(12 MB)。请先压缩或缩小图片。`,
                ),
              docsReadOptions(imagePrepared),
            );
            const mime = detectPptxImageMime(bytes);
            if (!mime || !(await validateDecodablePptxImage(bytes))) {
              return errorPayload(
                'INVALID_IMAGE',
                `第 ${index + 1} 页的图片内容不是有效的 PNG / JPEG / GIF。请重新导出或更换图片。`,
                { slide: index + 1, imagePath: imageAbs },
              );
            }
            loaded = {
              bytes: bytes.byteLength,
              data: pptxImageDataUri(mime, bytes),
              dimensions: readPptxImageDimensions(bytes),
            };
            loadedImages.set(imageAbs, loaded);
          }
          totalImageBytes += loaded.bytes;
          if (totalImageBytes > PPTX_MAX_TOTAL_IMAGE_BYTES) {
            throw new DocsPathError(
              'FILE_TOO_LARGE',
              `演示文稿图片累计过大: ${totalImageBytes} 字节`,
              `这份演示文稿引用的图片累计 ${(totalImageBytes / 1024 / 1024).toFixed(1)} MB,超过 32 MB 上限(重复引用也累计)。请压缩图片或减少重复大图。`,
            );
          }
          imageAssetByIndex.set(index, {
            data: loaded.data,
            dimensions: loaded.dimensions,
          });
        }

        const PptxGen = resolvePptxGenConstructor(await import('pptxgenjs'));
        const pptx = new PptxGen();
        pptx.layout = 'LAYOUT_WIDE';
        if (title) pptx.title = title;
        pptx.author = 'Cindy';

        defineCindyPptxMasters(pptx, {
          theme: palette,
          footer,
          ...(title ? { footerLabel: title } : {}),
        });

        const usedLayouts: PptxLayoutName[] = [];
        for (const [index, slide] of slides.entries()) {
          const layout: PptxLayoutName = slide.layout ?? DEFAULT_PPTX_LAYOUT;
          usedLayouts.push(layout);
          const page = pptx.addSlide({ masterName: PPTX_LAYOUT_IDS[layout] });
          page.background = { color: palette.background };

          const imageAsset = imageAssetByIndex.get(index);
          const subtitle = slide.subtitle?.trim() ?? '';
          const slots = layoutSlots(layout, {
            hasImage: Boolean(imageAsset),
            hasSubtitle: subtitle.length > 0,
          });

          page.addText(slide.title, {
            x: slots.title.x,
            y: slots.title.y,
            w: slots.title.w,
            h: slots.title.h,
            fit: 'shrink',
            fontSize: slots.title.fontSize,
            bold: true,
            color: palette.title,
            valign: layout === 'cover' || layout === 'section' ? 'top' : 'middle',
            margin: 0,
          });

          if (slots.subtitle && subtitle.length > 0) {
            page.addText(subtitle, {
              x: slots.subtitle.x,
              y: slots.subtitle.y,
              w: slots.subtitle.w,
              h: slots.subtitle.h,
              fit: 'shrink',
              fontSize: slots.subtitle.fontSize,
              color: palette.muted,
              valign: 'top',
              margin: 0,
            });
          }

          if (slots.accentLine) {
            page.addShape('rect', {
              x: slots.accentLine.x,
              y: slots.accentLine.y,
              w: slots.accentLine.w,
              h: slots.accentLine.h,
              fill: { color: palette.accent },
              line: { color: palette.accent, width: 0 },
            });
          }

          if (layout === 'comparison') {
            const columns = slide.columns ?? [];
            const gap = 0.36;
            const cardW = (slots.body.w - gap) / 2;
            for (const [columnIndex, column] of columns.entries()) {
              const x = slots.body.x + columnIndex * (cardW + gap);
              page.addShape('rect', {
                x,
                y: slots.body.y,
                w: cardW,
                h: slots.body.h,
                fill: { color: palette.surface },
                line: { color: palette.line, width: 1 },
              });
              page.addShape('rect', {
                x,
                y: slots.body.y,
                w: cardW,
                h: 0.08,
                fill: { color: palette.accent },
                line: { color: palette.accent, width: 0 },
              });
              page.addText(column.title, {
                x: x + 0.34,
                y: slots.body.y + 0.34,
                w: cardW - 0.68,
                h: 0.5,
                fit: 'shrink',
                fontSize: 20,
                bold: true,
                color: palette.title,
                margin: 0,
              });
              const columnBullets = column.bullets ?? [];
              if (columnBullets.length > 0) {
                page.addText(
                  columnBullets.map((text) => ({
                    text,
                    options: { bullet: true, breakLine: true },
                  })),
                  {
                    x: x + 0.34,
                    y: slots.body.y + 1.05,
                    w: cardW - 0.68,
                    h: column.body ? slots.body.h - 2.15 : slots.body.h - 1.4,
                    fit: 'shrink',
                    fontSize: bodyFontSize(16, columnBullets.length),
                    color: palette.body,
                    lineSpacingMultiple: 1.35,
                    valign: 'top',
                    margin: 0,
                  },
                );
              }
              if (column.body?.trim()) {
                page.addText(column.body.trim(), {
                  x: x + 0.34,
                  y: slots.body.y + slots.body.h - 0.92,
                  w: cardW - 0.68,
                  h: 0.58,
                  fit: 'shrink',
                  fontSize: 13,
                  color: palette.muted,
                  margin: 0,
                  valign: 'bottom',
                });
              }
            }
          } else if (layout === 'metrics') {
            const metrics = slide.metrics ?? [];
            const columns = metrics.length <= 3 ? metrics.length : 2;
            const rows = Math.ceil(metrics.length / columns);
            const gapX = 0.3;
            const gapY = 0.28;
            const cardW = (slots.body.w - gapX * (columns - 1)) / columns;
            const cardH = (slots.body.h - gapY * (rows - 1)) / rows;
            for (const [metricIndex, metric] of metrics.entries()) {
              const column = metricIndex % columns;
              const row = Math.floor(metricIndex / columns);
              const x = slots.body.x + column * (cardW + gapX);
              const y = slots.body.y + row * (cardH + gapY);
              page.addShape('rect', {
                x,
                y,
                w: cardW,
                h: cardH,
                fill: { color: palette.surface },
                line: { color: palette.line, width: 1 },
              });
              page.addText(String(metric.value), {
                x: x + 0.3,
                y: y + 0.36,
                w: cardW - 0.6,
                h: Math.min(0.95, cardH * 0.4),
                fit: 'shrink',
                fontSize: metrics.length <= 3 ? 32 : 27,
                bold: true,
                color: palette.accent,
                margin: 0,
              });
              page.addText(metric.label, {
                x: x + 0.3,
                y: y + Math.min(1.36, cardH * 0.48),
                w: cardW - 0.6,
                h: 0.42,
                fit: 'shrink',
                fontSize: 16,
                bold: true,
                color: palette.title,
                margin: 0,
              });
              if (metric.detail?.trim()) {
                page.addText(metric.detail.trim(), {
                  x: x + 0.3,
                  y: y + Math.min(1.92, cardH * 0.7),
                  w: cardW - 0.6,
                  h: Math.max(0.36, cardH * 0.22),
                  fit: 'shrink',
                  fontSize: 12,
                  color: palette.muted,
                  margin: 0,
                  valign: 'top',
                });
              }
            }
          } else if (layout === 'image') {
            if (imageAsset && slots.image) {
              page.addShape('rect', {
                x: slots.image.x,
                y: slots.image.y,
                w: slots.image.w,
                h: slots.image.h,
                fill: { color: palette.surface },
                line: { color: palette.line, width: 1 },
              });
              page.addImage(
                buildPptxImageOptions(
                  imageAsset.data,
                  slots.image,
                  'cover',
                  imageAsset.dimensions,
                ),
              );
            }
            if (slide.body?.trim()) {
              page.addText(slide.body.trim(), {
                x: slots.body.x,
                y: slots.body.y,
                w: slots.body.w,
                h: slots.body.h,
                fit: 'shrink',
                fontSize: slots.body.fontSize,
                color: palette.muted,
                align: 'right',
                margin: 0,
              });
            }
          } else {
            const hasBullets = Boolean(slide.bullets && slide.bullets.length > 0);
            const hasBody = Boolean(slide.body && slide.body.trim().length > 0);
            if (hasBullets || hasBody) {
              const bulletBlockH = hasBullets
                ? Math.min(
                    slots.body.h * 0.72,
                    0.42 * (slide.bullets?.length ?? 0) + 0.25,
                  )
                : 0;
              if (hasBullets) {
                page.addText(
                  slide.bullets!.map((text) => ({
                    text,
                    options: { bullet: true, breakLine: true },
                  })),
                  {
                    x: slots.body.x,
                    y: slots.body.y,
                    w: slots.body.w,
                    h: hasBody ? bulletBlockH : slots.body.h,
                    fit: 'shrink',
                    fontSize: hasBody
                      ? slots.body.fontSize
                      : bodyFontSize(
                          slots.body.fontSize,
                          slide.bullets?.length ?? 0,
                        ),
                    color: palette.body,
                    lineSpacingMultiple: 1.5,
                    valign: 'top',
                    margin: 0,
                  },
                );
              }
              if (hasBody) {
                const bodyY = hasBullets
                  ? slots.body.y + bulletBlockH + 0.12
                  : slots.body.y;
                page.addText(slide.body!.trim(), {
                  x: slots.body.x,
                  y: bodyY,
                  w: slots.body.w,
                  h: Math.max(0.6, slots.body.y + slots.body.h - bodyY),
                  fit: 'shrink',
                  fontSize: Math.max(13, slots.body.fontSize - 3),
                  color: palette.muted,
                  lineSpacingMultiple: 1.35,
                  valign: 'top',
                  margin: 0,
                });
              }
            }
          }

          if (layout !== 'image' && imageAsset && slots.image) {
            page.addImage(
              buildPptxImageOptions(
                imageAsset.data,
                slots.image,
                'contain',
                imageAsset.dimensions,
              ),
            );
          }
          if (slide.notes && slide.notes.length > 0) page.addNotes(slide.notes);
        }

        const buffer = await repairPptxPackage(
          (await pptx.write({
            outputType: 'nodebuffer',
          })) as Buffer,
        );
        await commitDocsOutput(writeDocsOutput, root, prepared, buffer, overwrite);
        return okPayload({
          ...describeOutput(root, abs, buffer.byteLength),
          format: 'pptx',
          theme,
          footer,
          slides: slides.length,
          layouts: usedLayouts,
          artifact: artifactMetadata({
            format: 'pptx',
            ...(title?.trim()
              ? { title: title.trim() }
              : slides[0]?.title
                ? { title: slides[0].title }
                : {}),
            theme,
            cover: slides.some(
              (slide) => (slide.layout ?? DEFAULT_PPTX_LAYOUT) === 'cover',
            ),
            summary: { kind: 'slides', value: slides.length },
          }),
        });
      } catch (err) {
        if (err instanceof DocsPathError) {
          return errorPayload(err.code, err.hint, { message: err.message });
        }
        const message = err instanceof Error ? err.message : String(err);
        return errorPayload(
          'PPTX_BUILD_FAILED',
          `生成演示文稿失败:${message}`,
          { message },
        );
      }
    },
  });
}
