import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createImagePreviewCache } from '../device-link/chatThumbnail.js';
import { collectStreamWithLimit } from '../lightboxMediaActions.js';
import { createLogger } from '../logger.js';
import { describeErrorChain } from '../utils/errorChain.js';
import { buildRangedMediaResponse } from './rangeResponse.js';

const log = createLogger('svgPreview');

const MAX_ACTIVE = 2;
const MAX_DOWNLOAD_BYTES = 16 * 1024 * 1024;
const MAX_FAILURES = 64;
const RETRY_FAILED_AFTER_MS = 10 * 60_000;
const REPORT_INTERVAL_MS = 60_000;

type RenderPreview = (absPath: string) => Promise<Buffer | null>;

export interface SvgPreviewResponder {
  fromFile(absPath: string, version: string): Promise<Response>;
  fromDownload(download: () => Promise<Response>, signal: AbortSignal): Promise<Response>;
}

function unavailable(): Response {
  return new Response(null, { status: 422 });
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

function takeTurns(max: number): <T>(work: () => Promise<T>) => Promise<T> {
  const waiting: Array<() => void> = [];
  let active = 0;
  return async (work) => {
    if (active < max) active++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

export function createSvgPreviewResponder(render: RenderPreview): SvgPreviewResponder {
  const previews = createImagePreviewCache();
  const failures = new Map<string, number>();
  const rendering = new Map<string, Promise<Buffer | null>>();
  const inRenderTurn = takeTurns(MAX_ACTIVE);
  const inDownloadTurn = takeTurns(MAX_ACTIVE);
  let reportedAt = -Infinity;

  function report(stage: 'download' | 'render', error: unknown): void {
    if (error instanceof Error && error.name === 'AbortError') return;
    if (Date.now() - reportedAt < REPORT_INTERVAL_MS) return;
    reportedAt = Date.now();
    log.warn('SVG preview unavailable', { stage, error: describeErrorChain(error).replaceAll(tmpdir(), '<tmp>') });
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

  async function renderInTurn(key: string, work: () => Promise<Buffer | null>): Promise<Buffer | null> {
    try {
      const preview = await inRenderTurn(work);
      remember(key, preview);
      return preview;
    } catch (error) {
      report('render', error);
      return null;
    } finally {
      rendering.delete(key);
    }
  }

  async function respond(key: string, work: () => Promise<Buffer | null>): Promise<Response> {
    let preview = previews.get(key) ?? null;
    if (!preview && !failedRecently(key)) {
      const running = rendering.get(key) ?? renderInTurn(key, work);
      rendering.set(key, running);
      preview = await running;
    }
    if (!preview) return unavailable();
    return buildRangedMediaResponse({ buffer: preview, mimeType: 'image/png', rangeHeader: null, cacheControl: 'no-cache' });
  }

  async function respondToDownload(download: () => Promise<Response>): Promise<Response> {
    const original = await download();
    if (!original.ok || !original.body) return original;
    const reader = original.body.getReader();
    let svg: Buffer;
    try {
      svg = await collectStreamWithLimit(reader, MAX_DOWNLOAD_BYTES);
    } catch (error) {
      await reader.cancel().catch(() => {});
      report('download', error);
      return unavailable();
    }
    return respond(createHash('sha256').update(svg).digest('hex'), () => withTemporaryFile(svg, render));
  }

  return {
    fromFile: (absPath, version) => respond(`${absPath}\0${version}`, () => render(absPath)),
    fromDownload: (download, signal) =>
      inDownloadTurn(async () => (signal.aborted ? unavailable() : respondToDownload(download))),
  };
}
