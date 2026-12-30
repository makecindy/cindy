import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import JSZip from 'jszip';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createCindyDocsMcpServer } from '../cindy_docsMcpServer.js';
import {
  buildPptxImageOptions,
  readPptxImageDimensions,
} from '../cindy-docs/make_pptx.js';
import { layoutSlots } from '../cindy-docs/pptxMasters.js';
import type { DocsMcpSessionCtx, WriteDocsOutputFn } from '../cindy-docs/types.js';

const EMU_PER_INCH = 914_400;

interface ParsedPicGeometry {
  x: number;
  y: number;
  cx: number;
  cy: number;
  srcRect: { l: number; r: number; t: number; b: number };
}

let workdir: string;
const created: string[] = [];

beforeEach(async () => {
  workdir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pptx-image-sizing-'));
  created.push(workdir);
});

afterEach(async () => {
  while (created.length > 0) {
    const dir = created.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

const testWriter: WriteDocsOutputFn = async ({ path: outputPath, data, overwrite }) => {
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.writeFile(outputPath, data, { flag: overwrite ? 'w' : 'wx' });
};

async function connect(): Promise<Client> {
  const ctx: DocsMcpSessionCtx = {
    agentKind: 'claude-code',
    workingDir: workdir,
    sessionId: 'sess-pptx-image-sizing',
  };
  const server = createCindyDocsMcpServer({ writeDocsOutput: testWriter }, ctx);
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'pptx-sizing-test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
  return client;
}

async function callMakePptx(client: Client, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await client.callTool({ name: 'make_pptx', arguments: args });
  const content = (result as { content: Array<{ text: string }> }).content;
  return JSON.parse(content[0]!.text) as Record<string, unknown>;
}

async function readSlideXml(pptxPath: string, slideNumber: number): Promise<string> {
  const zip = await JSZip.loadAsync(await fs.readFile(pptxPath));
  const entry = `ppt/slides/slide${slideNumber}.xml`;
  const file = zip.file(entry);
  if (!file) throw new Error(`missing ${entry}`);
  return file.async('string');
}

function parsePicGeometry(slideXml: string): ParsedPicGeometry {
  const picMatch = /<p:pic\b[\s\S]*?<\/p:pic>/.exec(slideXml);
  if (!picMatch) throw new Error('missing <p:pic> in slide XML');
  const pic = picMatch[0];

  const offMatch = /<a:off\s+x="(-?\d+)"\s+y="(-?\d+)"\/>/.exec(pic);
  const extMatch = /<a:ext\s+cx="(-?\d+)"\s+cy="(-?\d+)"\/>/.exec(pic);
  if (!offMatch || !extMatch) throw new Error(`missing xfrm in pic: ${pic}`);

  const srcRectTag = /<a:srcRect([^>]*)\/>/.exec(pic)?.[1] ?? '';
  const readAttr = (name: string): number => {
    const match = new RegExp(`\\b${name}="(-?\\d+)"`).exec(srcRectTag);
    return match ? Number(match[1]) : 0;
  };

  return {
    x: Number(offMatch[1]),
    y: Number(offMatch[2]),
    cx: Number(extMatch[1]),
    cy: Number(extMatch[2]),
    srcRect: {
      l: readAttr('l'),
      r: readAttr('r'),
      t: readAttr('t'),
      b: readAttr('b'),
    },
  };
}

async function writeSolidImage(
  filename: string,
  width: number,
  height: number,
  format: 'png' | 'jpeg' | 'gif',
): Promise<string> {
  const pipeline = sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 32, g: 96, b: 192, alpha: 1 },
    },
  });
  const buffer =
    format === 'jpeg'
      ? await pipeline.jpeg().toBuffer()
      : format === 'gif'
        ? await pipeline.gif().toBuffer()
        : await pipeline.png().toBuffer();
  await fs.writeFile(path.join(workdir, filename), buffer);
  return filename;
}

describe('make_pptx 图片比例与裁切', () => {
  it('image 版式（cover）按真实原图比例裁切铺满图片框，不变形', async () => {
    const cases = [
      { file: 'wide.png', width: 1600, height: 400, format: 'png' as const, cropAxis: 'horizontal' as const },
      { file: 'hd.jpg', width: 1600, height: 900, format: 'jpeg' as const, cropAxis: 'vertical' as const },
      { file: 'tall.gif', width: 600, height: 1200, format: 'gif' as const, cropAxis: 'vertical' as const },
      { file: 'matched.png', width: 1193, height: 445, format: 'png' as const, cropAxis: 'none' as const },
    ];
    for (const item of cases) {
      await writeSolidImage(item.file, item.width, item.height, item.format);
    }

    const client = await connect();
    const result = await callMakePptx(client, {
      slides: cases.map((item, idx) => ({
        title: `大图 ${idx + 1}`,
        layout: 'image',
        imagePath: item.file,
      })),
      outPath: 'cover-sizing.pptx',
    });
    expect(result.ok).toBe(true);

    const slot = layoutSlots('image', { hasImage: true, hasSubtitle: false }).image!;
    const boxX = Math.round(slot.x * EMU_PER_INCH);
    const boxY = Math.round(slot.y * EMU_PER_INCH);
    const boxW = Math.round(slot.w * EMU_PER_INCH);
    const boxH = Math.round(slot.h * EMU_PER_INCH);

    for (const [idx, item] of cases.entries()) {
      const pic = parsePicGeometry(await readSlideXml(result.path as string, idx + 1));

      expect(Math.abs(pic.x - boxX)).toBeLessThanOrEqual(2);
      expect(Math.abs(pic.y - boxY)).toBeLessThanOrEqual(2);
      expect(Math.abs(pic.cx - boxW)).toBeLessThanOrEqual(2);
      expect(Math.abs(pic.cy - boxH)).toBeLessThanOrEqual(2);

      expect(pic.srcRect.l).toBe(pic.srcRect.r);
      expect(pic.srcRect.t).toBe(pic.srcRect.b);
      expect(pic.srcRect.l).toBeGreaterThanOrEqual(0);
      expect(pic.srcRect.t).toBeGreaterThanOrEqual(0);

      if (item.cropAxis === 'horizontal') {
        expect(pic.srcRect.l).toBeGreaterThan(0);
        expect(pic.srcRect.t).toBe(0);
      } else if (item.cropAxis === 'vertical') {
        expect(pic.srcRect.l).toBe(0);
        expect(pic.srcRect.t).toBeGreaterThan(0);
      } else {
        expect(pic.srcRect).toEqual({ l: 0, r: 0, t: 0, b: 0 });
      }

      const visibleSrcW = item.width * (1 - (pic.srcRect.l + pic.srcRect.r) / 100_000);
      const visibleSrcH = item.height * (1 - (pic.srcRect.t + pic.srcRect.b) / 100_000);
      const visibleAspect = visibleSrcW / visibleSrcH;
      const displayedAspect = pic.cx / pic.cy;
      expect(displayedAspect / visibleAspect).toBeCloseTo(1, 3);
    }
  });

  it('content 版式（contain）按真实原图比例完整显示并在图片框内居中，不变形', async () => {
    const slot = layoutSlots('content', { hasImage: true, hasSubtitle: false }).image!;
    const boxX = Math.round(slot.x * EMU_PER_INCH);
    const boxY = Math.round(slot.y * EMU_PER_INCH);
    const boxW = Math.round(slot.w * EMU_PER_INCH);
    const boxH = Math.round(slot.h * EMU_PER_INCH);
    const matchedWidth = Math.round(slot.w * 200);
    const matchedHeight = Math.round(slot.h * 200);

    const cases = [
      { file: 'wide.png', width: 1600, height: 400, format: 'png' as const, matched: false },
      { file: 'hd.jpg', width: 1600, height: 900, format: 'jpeg' as const, matched: false },
      { file: 'tall.gif', width: 600, height: 1200, format: 'gif' as const, matched: false },
      { file: 'matched.png', width: matchedWidth, height: matchedHeight, format: 'png' as const, matched: true },
    ];
    for (const item of cases) {
      await writeSolidImage(item.file, item.width, item.height, item.format);
    }

    const client = await connect();
    const result = await callMakePptx(client, {
      slides: cases.map((item, idx) => ({
        title: `内容 ${idx + 1}`,
        layout: 'content',
        bullets: ['要点一'],
        imagePath: item.file,
      })),
      outPath: 'contain-sizing.pptx',
    });
    expect(result.ok).toBe(true);

    for (const [idx, item] of cases.entries()) {
      const pic = parsePicGeometry(await readSlideXml(result.path as string, idx + 1));

      expect(pic.srcRect).toEqual({ l: 0, r: 0, t: 0, b: 0 });
      expect(pic.cx).toBeLessThanOrEqual(boxW + 2);
      expect(pic.cy).toBeLessThanOrEqual(boxH + 2);
      expect(pic.x).toBeGreaterThanOrEqual(boxX - 2);
      expect(pic.y).toBeGreaterThanOrEqual(boxY - 2);
      expect(pic.x + pic.cx).toBeLessThanOrEqual(boxX + boxW + 2);
      expect(pic.y + pic.cy).toBeLessThanOrEqual(boxY + boxH + 2);

      const touchesWidth = Math.abs(pic.cx - boxW) <= 2;
      const touchesHeight = Math.abs(pic.cy - boxH) <= 2;
      expect(touchesWidth || touchesHeight).toBe(true);

      const leftGap = pic.x - boxX;
      const rightGap = boxX + boxW - (pic.x + pic.cx);
      const topGap = pic.y - boxY;
      const bottomGap = boxY + boxH - (pic.y + pic.cy);
      expect(Math.abs(leftGap - rightGap)).toBeLessThanOrEqual(2);
      expect(Math.abs(topGap - bottomGap)).toBeLessThanOrEqual(2);

      const displayedAspect = pic.cx / pic.cy;
      const sourceAspect = item.width / item.height;
      expect(displayedAspect / sourceAspect).toBeCloseTo(1, 3);

      if (item.matched) {
        expect(Math.abs(pic.cx - boxW)).toBeLessThanOrEqual(2000);
        expect(Math.abs(pic.cy - boxH)).toBeLessThanOrEqual(2000);
      }
    }
  });

  it('从 PNG / JPEG / GIF / WebP 头部读出真实宽高，读不出时退回原行为且不报错', async () => {
    const baseImage = sharp({
      create: {
        width: 321,
        height: 123,
        channels: 4,
        background: { r: 20, g: 140, b: 80, alpha: 0.5 },
      },
    });

    const png = await baseImage.clone().png().toBuffer();
    const jpeg = await baseImage
      .clone()
      .jpeg({ progressive: true })
      .withMetadata({ exif: { IFD0: { ImageDescription: 'pptx-jpeg-test' } } })
      .toBuffer();
    const gif = await baseImage.clone().gif().toBuffer();
    const webpLossy = await baseImage.clone().removeAlpha().webp({ lossless: false }).toBuffer();
    const webpLossless = await baseImage.clone().webp({ lossless: true }).toBuffer();
    const webpExtended = await baseImage
      .clone()
      .webp({ lossless: false })
      .withMetadata({ exif: { IFD0: { ImageDescription: 'pptx-test' } } })
      .toBuffer();

    expect(webpLossy.subarray(12, 16).toString('ascii')).toBe('VP8 ');
    expect(webpLossless.subarray(12, 16).toString('ascii')).toBe('VP8L');
    expect(webpExtended.subarray(12, 16).toString('ascii')).toBe('VP8X');

    expect(readPptxImageDimensions(png)).toEqual({ width: 321, height: 123 });
    expect(readPptxImageDimensions(jpeg)).toEqual({ width: 321, height: 123 });
    expect(readPptxImageDimensions(gif)).toEqual({ width: 321, height: 123 });
    expect(readPptxImageDimensions(webpLossy)).toEqual({ width: 321, height: 123 });
    expect(readPptxImageDimensions(webpLossless)).toEqual({ width: 321, height: 123 });
    expect(readPptxImageDimensions(webpExtended)).toEqual({ width: 321, height: 123 });

    expect(readPptxImageDimensions(Buffer.from('not-an-image'))).toBeNull();
    expect(readPptxImageDimensions(png.subarray(0, 16))).toBeNull();

    const box = { x: 1, y: 2, w: 6, h: 4 };
    expect(buildPptxImageOptions('data:image/png;base64,AA==', box, 'cover', null)).toEqual({
      data: 'data:image/png;base64,AA==',
      x: 1,
      y: 2,
      w: 6,
      h: 4,
      sizing: { type: 'cover', w: 6, h: 4 },
    });
    expect(buildPptxImageOptions('data:image/png;base64,AA==', box, 'contain', null)).toEqual({
      data: 'data:image/png;base64,AA==',
      x: 1,
      y: 2,
      w: 6,
      h: 4,
      sizing: { type: 'contain', w: 6, h: 4 },
    });
  });
});
