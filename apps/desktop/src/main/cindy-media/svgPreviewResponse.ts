import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createImagePreviewCache } from '../device-link/chatThumbnail.js';
import { buildRangedMediaResponse } from './rangeResponse.js';

const MAX_ACTIVE = 2;
const MAX_FAILURES = 64;
const RETRY_FAILED_AFTER_MS = 10 * 60_000;

type RenderPreview = (absPath: string) => Promise<Buffer | null>;

export interface SvgPreviewResponder {
  fromFile(absPath: string, version: string): Promise<Response>;
  fromBytes(svg: Uint8Array): Promise<Response>;
}

async function withTemporaryFile(svg: Uint8Array, render: RenderPreview): Promise<Buffer | null> {
  const directory = await mkdtemp(path.join(tmpdir(), 'cindy-svg-preview-'));
  try {
    const absPath = path.join(directory, 'source.svg');
    await writeFile(absPath, svg);
    return await render(absPath);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export function createSvgPreviewResponder(render: RenderPreview): SvgPreviewResponder {
  const previews = createImagePreviewCache();
  const failures = new Map<string, number>();
  const rendering = new Map<string, Promise<Buffer | null>>();
  const waiting: Array<() => void> = [];
  let active = 0;

  async function inTurn(work: () => Promise<Buffer | null>): Promise<Buffer | null> {
    if (active < MAX_ACTIVE) active++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  }

  function failedRecently(key: string): boolean {
    const failedAt = failures.get(key);
    return failedAt !== undefined && Date.now() - failedAt < RETRY_FAILED_AFTER_MS;
  }

  function remember(key: string, preview: Buffer | null): void {
    failures.delete(key);
    if (preview) {
      previews.set(key, preview);
      return;
    }
    failures.set(key, Date.now());
    if (failures.size > MAX_FAILURES) failures.delete(failures.keys().next().value!);
  }

  async function renderOnce(key: string, work: () => Promise<Buffer | null>): Promise<Buffer | null> {
    let running = rendering.get(key);
    if (!running) {
      running = inTurn(work).catch(() => null);
      rendering.set(key, running);
      remember(key, await running);
      rendering.delete(key);
    }
    return running;
  }

  async function respond(key: string, work: () => Promise<Buffer | null>): Promise<Response> {
    const preview = previews.get(key) ?? (failedRecently(key) ? null : await renderOnce(key, work));
    if (!preview) return new Response(null, { status: 422 });
    return buildRangedMediaResponse({ buffer: preview, mimeType: 'image/png', rangeHeader: null, cacheControl: 'no-cache' });
  }

  return {
    fromFile: (absPath, version) => respond(`${absPath}\0${version}`, () => render(absPath)),
    fromBytes: (svg) => respond(createHash('sha256').update(svg).digest('hex'), () => withTemporaryFile(svg, render)),
  };
}
