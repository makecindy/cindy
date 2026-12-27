// @vitest-environment jsdom
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import * as thumbnails from '../../../../main/device-link/chatThumbnail';
import * as store from '../../../../main/cindy-media/blobStore.desktop';
import { registerCindyMediaProtocolHandler } from '../../../../main/cindy-media/cindyMediaProtocol';
import { composerImagePreviewUrl } from '../../../../shared/composerImagePreview';
import { MarkdownRenderer } from '../MarkdownRenderer';

const h = vi.hoisted(() => ({ dir: '', handle: vi.fn(), touch: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => h.dir }, protocol: { handle: h.handle } }));
vi.mock('../../../../main/cindy-media/ledger', () => ({ touchBlob: h.touch }));
vi.mock('@/contexts/AuthContext', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/contexts/AuthContext')>(),
  useAuth: () => ({ user: { id: 'test-owner' } }),
}));

let handler: (request: Request) => Promise<Response>;

beforeEach(() => {
  h.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rich-media-preview-'));
  vi.clearAllMocks();
  registerCindyMediaProtocolHandler((input, options) => thumbnails.renderChatThumbnailSharp(input, options));
  handler = h.handle.mock.calls[0][1];
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  fs.rmSync(h.dir, { recursive: true, force: true });
});

async function writePngBlob(width: number, height: number) {
  const buffer = await sharp({
    create: { width, height, channels: 4, background: { r: 30, g: 120, b: 220, alpha: 1 } },
  }).png().toBuffer();
  const { url } = await store.writeBlob({ buffer, mimeType: 'image/png' });
  return { buffer, url };
}

function richBlock(...ops: Record<string, unknown>[]) {
  return ['```cindy-ui', ...ops.map((op) => JSON.stringify(op)), '```'].join('\n');
}

describe('cindy-ui media preview sizing through the real cindy-media protocol', () => {
  it.each([
    [1080, 3000],
    [1440, 2400],
    [1080, 8000],
    [1920, 1080],
  ])('keeps original %ix%i PNG bytes when cindy-ui sets width 100%% and maxHeight 1600', async (width, height) => {
    const { buffer, url } = await writePngBlob(width, height);
    const content = richBlock({
      version: 1,
      seq: 1,
      op: 'create',
      id: 'hero',
      kind: 'image',
      props: { src: url, alt: 'sized', style: { width: '100%', maxHeight: 1600 } },
    });
    render(<MarkdownRenderer workingDir="/fixture" renderRichAnswers content={content} />);
    const src = screen.getByAltText('sized').getAttribute('src')!;
    expect(src).toBe(url);
    const response = await handler(new Request(src));
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('image/png');
    const served = Buffer.from(await response.arrayBuffer());
    expect(served.equals(buffer)).toBe(true);
    expect(await sharp(served).metadata()).toMatchObject({ width, height });
  });

  it.each([
    { width: '100%' },
    { maxHeight: 1600 },
    { height: 1200 },
    { height: 200 },
    { minHeight: 800 },
    { width: 800 },
  ])('keeps original URL for custom cindy-ui size override %j', async (style) => {
    const { buffer, url } = await writePngBlob(1080, 3000);
    const content = richBlock({
      version: 1,
      seq: 1,
      op: 'create',
      id: 'img',
      kind: 'image',
      props: { src: url, alt: 'custom', style },
    });
    render(<MarkdownRenderer workingDir="/fixture" renderRichAnswers content={content} />);
    const src = screen.getByAltText('custom').getAttribute('src')!;
    expect(src).toBe(url);
    const response = await handler(new Request(src));
    expect(response.headers.get('Content-Type')).toBe('image/png');
    expect(Buffer.from(await response.arrayBuffer()).equals(buffer)).toBe(true);
  });

  it('respects inherited --rich-* size overrides from an ancestor container', async () => {
    const { buffer, url } = await writePngBlob(1080, 3000);
    const content = richBlock(
      { version: 1, seq: 1, op: 'create', id: 'wrap', kind: 'stack', props: { style: { width: '100%', maxHeight: 1600 } } },
      { seq: 2, op: 'create', id: 'img', parent: 'wrap', kind: 'image', props: { src: url, alt: 'inherited' } },
    );
    render(<MarkdownRenderer workingDir="/fixture" renderRichAnswers content={content} />);
    const src = screen.getByAltText('inherited').getAttribute('src')!;
    expect(src).toBe(url);
    const response = await handler(new Request(src));
    expect(response.headers.get('Content-Type')).toBe('image/png');
    expect(Buffer.from(await response.arrayBuffer()).equals(buffer)).toBe(true);
  });

  it('uses original bytes inside the expand:true dialog while keeping inline preview throttled', async () => {
    const { buffer, url } = await writePngBlob(1080, 3000);
    const content = richBlock({
      version: 1,
      seq: 1,
      op: 'create',
      id: 'shot',
      kind: 'image',
      props: { src: url, alt: 'expandable', label: 'Long shot', expand: true },
    });
    render(<MarkdownRenderer workingDir="/fixture" renderRichAnswers content={content} />);
    const inlineSrc = screen.getByAltText('expandable').getAttribute('src')!;
    expect(inlineSrc).toBe(composerImagePreviewUrl(url));
    const thumbRes = await handler(new Request(inlineSrc));
    expect(thumbRes.headers.get('Content-Type')).toBe('image/webp');
    expect(await sharp(Buffer.from(await thumbRes.arrayBuffer())).metadata()).toMatchObject({ width: 369, height: 1024 });

    fireEvent.click(screen.getByRole('button', { name: i18n.t('richAnswer.expand') }));
    const dialog = await screen.findByRole('dialog');
    const expandedSrc = dialog.querySelector('img')!.getAttribute('src')!;
    expect(expandedSrc).toBe(url);
    const origRes = await handler(new Request(expandedSrc));
    expect(origRes.headers.get('Content-Type')).toBe('image/png');
    expect(Buffer.from(await origRes.arrayBuffer()).equals(buffer)).toBe(true);
  });

  it('keeps preview throttling for plain Markdown, plain cindy-ui grids, and bounded sizes', async () => {
    const { url } = await writePngBlob(1080, 3000);
    const content = [
      `![plain-md](${url})`,
      '',
      richBlock(
        { version: 1, seq: 1, op: 'create', id: 'grid', kind: 'grid', props: { columns: 2 } },
        { seq: 2, op: 'create', id: 'plain-ui', parent: 'grid', kind: 'image', props: { src: url, alt: 'plain-ui' } },
        { seq: 3, op: 'create', id: 'w120', parent: 'grid', kind: 'image', props: { src: url, alt: 'w120', style: { width: 120 } } },
        { seq: 4, op: 'create', id: 'wh', parent: 'grid', kind: 'image', props: { src: url, alt: 'wh', style: { width: 120, height: 60 } } },
        { seq: 5, op: 'create', id: 'mw120', parent: 'grid', kind: 'image', props: { src: url, alt: 'mw120', style: { maxWidth: 120 } } },
        { seq: 6, op: 'create', id: 'big-wrap', parent: 'grid', kind: 'stack', props: { style: { width: '100%', maxHeight: 1600 } } },
        { seq: 7, op: 'create', id: 'clamped', parent: 'big-wrap', kind: 'image', props: { src: url, alt: 'clamped', style: { width: 120, maxHeight: 200 } } },
      ),
    ].join('\n');
    render(<MarkdownRenderer workingDir="/fixture" renderRichAnswers content={content} />);
    const preview = composerImagePreviewUrl(url);
    for (const alt of ['plain-md', 'plain-ui', 'w120', 'wh', 'mw120', 'clamped']) {
      expect(screen.getByAltText(alt).getAttribute('src')).toBe(preview);
    }
    const response = await handler(new Request(preview));
    expect(response.headers.get('Content-Type')).toBe('image/webp');
    expect(await sharp(Buffer.from(await response.arrayBuffer())).metadata()).toMatchObject({ width: 369, height: 1024 });
  });
});
