import { createReadStream, createWriteStream, promises as fsp } from 'node:fs';
import { createZstdDecompress } from 'node:zlib';
import { Readable } from 'node:stream';

import { readZstdFrames } from './zstdFrames.js';
import { pipeline } from 'node:stream/promises';

export function isZstdPath(file: string): boolean {
  return file.endsWith('.zst') || file.endsWith('.zstd');
}

export interface LineReadOptions {
  signal?: AbortSignal;
  concatenatedZstd?: boolean;
  onBytes?: (bytes: number) => void;
  maxBytes?: number;
}

function openText(file: string, opts: LineReadOptions): { stream: Readable; close: () => void } {
  if (isZstdPath(file) && opts.concatenatedZstd) {
    const closing = new AbortController();
    const signal = opts.signal ? AbortSignal.any([opts.signal, closing.signal]) : closing.signal;
    const stream = Readable.from(readZstdFrames(file, opts.onBytes, signal));
    stream.setEncoding('utf-8');
    return { stream, close: () => { closing.abort(); stream.destroy(); } };
  }
  const raw = createReadStream(file, isZstdPath(file) || opts.maxBytes === undefined ? {} : { end: opts.maxBytes - 1 });
  if (opts.onBytes) raw.on('data', (chunk: Buffer | string) => opts.onBytes?.(chunk.length));
  if (!isZstdPath(file)) {
    raw.setEncoding('utf-8');
    return { stream: raw, close: () => raw.destroy() };
  }
  const zstd = createZstdDecompress();
  raw.on('error', (err) => zstd.destroy(err));
  raw.pipe(zstd);
  zstd.setEncoding('utf-8');
  return {
    stream: zstd,
    close: () => {
      raw.destroy();
      zstd.destroy();
    },
  };
}

async function* splitLines(stream: Readable): AsyncGenerator<string> {
  let pending = '';
  for await (const chunk of stream as AsyncIterable<string>) {
    let start = 0;
    for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', start)) {
      const line = pending + chunk.slice(start, end);
      pending = '';
      start = end + 1;
      yield line.endsWith('\r') ? line.slice(0, -1) : line;
    }
    pending += chunk.slice(start);
  }
  if (pending) yield pending.endsWith('\r') ? pending.slice(0, -1) : pending;
}

export async function* readLines(file: string, opts: LineReadOptions = {}): AsyncGenerator<string> {
  const { stream, close } = openText(file, opts);
  let seen = 0;
  try {
    for await (const line of splitLines(stream)) {
      if (opts.signal?.aborted) return;
      seen += Buffer.byteLength(line) + 1;
      yield line;
      if (opts.maxBytes !== undefined && isZstdPath(file) && seen >= opts.maxBytes) return;
    }
  } finally {
    close();
  }
}

export async function readFirstLine(file: string, maxBytes = 2 * 1024 * 1024, opts: Pick<LineReadOptions, 'concatenatedZstd'> = {}): Promise<string | null> {
  for await (const line of readLines(file, { maxBytes, ...opts })) {
    if (line.trim()) return line;
  }
  return null;
}

export function parseJsonLine(line: string): Record<string, unknown> | null {
  if (!line.trim()) return null;
  try {
    const parsed = JSON.parse(line) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function decompressZstdFile(source: string, target: string): Promise<void> {
  await pipeline(createReadStream(source), createZstdDecompress(), createWriteStream(target, { flags: 'wx', mode: 0o600 }));
}

export async function statSize(file: string): Promise<number> {
  const stat = await fsp.stat(file).catch(() => null);
  return stat?.size ?? 0;
}
