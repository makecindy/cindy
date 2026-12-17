import { randomUUID } from 'node:crypto';
import { closeSync, createReadStream, createWriteStream, fstatSync, lstatSync, openSync, renameSync, unlinkSync, promises as fs, type BigIntStats } from 'node:fs';
import { once } from 'node:events';
import path from 'node:path';
import {
  forEachInlineBase64DataUrl,
  replaceInlineBase64DataUrls,
  type InlineBase64DataUrlOptions,
} from '@cindy/maker-shared';
import { assertProjectRootSync, captureProjectRoot } from '../shared/project-root-identity.js';
import { CodexHistoryRecoveryRequiredError } from './history-recovery.js';

export const CODEX_HISTORY_OVERSIZED_REASON = 'codex_history_oversized';

export const CODEX_LIVE_TAIL_OVERSIZED_BYTES = 8 * 1024 * 1024;

export const CODEX_PROJECTED_LIVE_TAIL_MAX_BYTES = 8 * 1024 * 1024;

export const CODEX_INLINE_IMAGE_STRIP_MIN_CHARS = 64 * 1024;

export const CODEX_ROLLOUT_SCAN_MAX_BYTES = 256 * 1024 * 1024;

export const CODEX_ROLLOUT_LINE_MAX_BYTES = 16 * 1024 * 1024;

export const CODEX_ROLLOUT_REPLACE_MAX_ATTEMPTS = 61;
export const CODEX_ROLLOUT_REPLACE_RETRY_MS = 100;

export class CodexRolloutScanLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodexRolloutScanLimitError';
  }
}

const INLINE_IMAGE_DATA_OPTIONS: InlineBase64DataUrlOptions = {
  headerPattern: /^image\/[a-zA-Z0-9.+-]+$/,
  payloadMode: 'strict-padding',
};

function omittedInlineImagePlaceholder(chars: number): string {
  return `[cindy-omitted-inline-image chars=${chars}]`;
}

function isOversizedInlineDataUri(value: string): boolean {
  return (
    value.startsWith('data:image/') &&
    value.includes(';base64,') &&
    value.length >= CODEX_INLINE_IMAGE_STRIP_MIN_CHARS
  );
}

function imageUrlFromBlock(value: Record<string, unknown>): string | null {
  if (typeof value.image_url === 'string') return value.image_url;
  if (typeof value.imageUrl === 'string') return value.imageUrl;
  if (isRecord(value.image_url) && typeof value.image_url.url === 'string') {
    return value.image_url.url;
  }
  if (isRecord(value.imageUrl) && typeof value.imageUrl.url === 'string') {
    return value.imageUrl.url;
  }
  return null;
}

const TOOL_OUTPUT_TYPES = new Set([
  'custom_tool_call_output',
  'function_call_output',
  'customToolCallOutput',
  'functionCallOutput',
]);

export interface RolloutLiveTailStats {
  tailBytes: number;
  projectedTailBytes: number;
  strippedBytes: number;
  rewrittenLines: number;
  unsafeLines: number;
  scannedBytes: number;
}

export interface RolloutSanitizeStats {
  bytesBefore: number;
  bytesAfter: number;
  strippedBytes: number;
  rewrittenLines: number;
  unsafeLines: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isReasoningPayload(payload: unknown): boolean {
  return isRecord(payload) && payload.type === 'reasoning';
}

function isImageGenerationPayloadWithoutId(payload: unknown): boolean {
  if (!isRecord(payload)) return false;
  const type = payload.type;
  if (typeof type !== 'string') return false;
  if (!type.startsWith('image_generation') && !type.startsWith('imageGeneration')) return false;
  const id = payload.id;
  return typeof id !== 'string' || id.trim().length === 0;
}

export function hasUnsafeForkRolloutPayload(line: string): boolean {
  try {
    const parsed: unknown = JSON.parse(line);
    if (!isRecord(parsed)) return false;
    const payload = parsed.payload;
    return isReasoningPayload(payload) || isImageGenerationPayloadWithoutId(payload);
  } catch {
    return false;
  }
}

export function isCompactionBoundaryLine(line: string): boolean {
  try {
    const parsed: unknown = JSON.parse(line);
    if (!isRecord(parsed)) return false;
    if (parsed.type === 'compacted') return true;
    return isRecord(parsed.payload) && parsed.type === 'event_msg' &&
      parsed.payload.type === 'context_compacted';
  } catch {
    return false;
  }
}

function isToolOutputPayload(payload: unknown): payload is Record<string, unknown> {
  return isRecord(payload) && typeof payload.type === 'string' && TOOL_OUTPUT_TYPES.has(payload.type);
}

function imageBytesInLine(line: string): number {
  if (!line.includes(';base64,')) return 0;
  let total = 0;
  forEachInlineBase64DataUrl(line, INLINE_IMAGE_DATA_OPTIONS, (start, end) => {
    const length = end - start;
    if (length >= CODEX_INLINE_IMAGE_STRIP_MIN_CHARS) {
      total += length;
    }
  });
  return total;
}

function rewriteDataUrisInText(text: string): string {
  return replaceInlineBase64DataUrls(text, INLINE_IMAGE_DATA_OPTIONS, (start, end) => {
    const length = end - start;
    if (length < CODEX_INLINE_IMAGE_STRIP_MIN_CHARS) return null;
    return omittedInlineImagePlaceholder(length);
  });
}

function isInputImageBlock(value: Record<string, unknown>): boolean {
  return value.type === 'input_image' || value.type === 'inputImage';
}

function rewriteToolOutputValue(value: unknown): unknown {
  if (typeof value === 'string') return rewriteDataUrisInText(value);
  if (Array.isArray(value)) return value.map(rewriteToolOutputValue);
  if (!isRecord(value)) return value;
  const imageUrl = imageUrlFromBlock(value);
  if (imageUrl && isOversizedInlineDataUri(imageUrl)) {
    if (isInputImageBlock(value)) {
      return { type: 'input_text', text: omittedInlineImagePlaceholder(imageUrl.length) };
    }
    const next: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      if (key === 'image_url' || key === 'imageUrl') continue;
      next[key] = rewriteToolOutputValue(child);
    }
    return next;
  }
  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    next[key] = rewriteToolOutputValue(child);
  }
  return next;
}

export function rewriteOversizedToolOutputImages(line: string): string {
  if (!line.includes(';base64,')) return line;
  try {
    const parsed: unknown = JSON.parse(line);
    if (!isRecord(parsed) || !isToolOutputPayload(parsed.payload)) return line;
    return JSON.stringify(rewriteToolOutputValue(parsed));
  } catch {
    return line;
  }
}

export function sanitizeCodexForkRollout(text: string): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (const line of lines) {
    if (!line.trim()) {
      out.push(line);
      continue;
    }
    if (hasUnsafeForkRolloutPayload(line)) continue;
    out.push(rewriteOversizedToolOutputImages(line));
  }
  return out.join('\n');
}

function addLineStats(stats: RolloutLiveTailStats, line: string): void {
  if (!line) return;
  const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
  stats.tailBytes += lineBytes;
  if (hasUnsafeForkRolloutPayload(line)) {
    stats.unsafeLines += 1;
    return;
  }
  const rewritten = rewriteOversizedToolOutputImages(line);
  const rewrittenBytes = Buffer.byteLength(rewritten, 'utf8') + 1;
  stats.projectedTailBytes += rewrittenBytes;
  const imageBytes = imageBytesInLine(line);
  if (imageBytes > 0 && rewritten !== line) stats.rewrittenLines += 1;
  stats.strippedBytes += Math.max(0, lineBytes - rewrittenBytes);
}

export function measureRolloutLiveTailStatsFromText(text: string): RolloutLiveTailStats {
  const stats: RolloutLiveTailStats = {
    tailBytes: 0,
    projectedTailBytes: 0,
    strippedBytes: 0,
    rewrittenLines: 0,
    unsafeLines: 0,
    scannedBytes: Buffer.byteLength(text, 'utf8'),
  };
  for (const line of text.split(/\r?\n/)) {
    if (isCompactionBoundaryLine(line)) {
      stats.tailBytes = 0;
      stats.projectedTailBytes = 0;
      stats.strippedBytes = 0;
      stats.rewrittenLines = 0;
      stats.unsafeLines = 0;
      continue;
    }
    addLineStats(stats, line);
  }
  return stats;
}

export function measureRolloutLiveTailBytesFromText(text: string): number {
  return measureRolloutLiveTailStatsFromText(text).tailBytes;
}

export function isOversizedLiveTailStats(stats: RolloutLiveTailStats): boolean {
  return stats.rewrittenLines > 0 &&
    stats.tailBytes > CODEX_LIVE_TAIL_OVERSIZED_BYTES &&
    stats.strippedBytes >= stats.tailBytes / 2 &&
    stats.projectedTailBytes <= CODEX_PROJECTED_LIVE_TAIL_MAX_BYTES;
}

function decodeRolloutLine(parts: Buffer[]): string {
  const line = parts.length === 1 ? parts[0] : Buffer.concat(parts);
  const end = line.length > 0 && line[line.length - 1] === 0x0d ? line.length - 1 : line.length;
  return line.subarray(0, end).toString('utf8');
}

async function* iterateRolloutLines(
  filePath: string,
  opts: { maxBytes?: number; maxLineBytes?: number } = {},
): AsyncGenerator<string> {
  const maxBytes = opts.maxBytes ?? CODEX_ROLLOUT_SCAN_MAX_BYTES;
  const maxLineBytes = opts.maxLineBytes ?? CODEX_ROLLOUT_LINE_MAX_BYTES;
  const input = createReadStream(filePath);
  let scanned = 0;
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  try {
    for await (const chunk of input) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      scanned += buf.length;
      if (scanned > maxBytes) {
        throw new CodexRolloutScanLimitError(`Codex rollout scan exceeded ${maxBytes} bytes`);
      }
      let offset = 0;
      while (offset < buf.length) {
        const nl = buf.indexOf(0x0a, offset);
        if (nl === -1) {
          const rest = buf.subarray(offset);
          if (pendingBytes + rest.length > maxLineBytes) {
            throw new CodexRolloutScanLimitError(`Codex rollout line exceeded ${maxLineBytes} bytes`);
          }
          pending.push(rest);
          pendingBytes += rest.length;
          break;
        }
        const piece = buf.subarray(offset, nl);
        if (pendingBytes + piece.length > maxLineBytes) {
          throw new CodexRolloutScanLimitError(`Codex rollout line exceeded ${maxLineBytes} bytes`);
        }
        yield decodeRolloutLine(pendingBytes === 0 ? [piece] : [...pending, piece]);
        pending = [];
        pendingBytes = 0;
        offset = nl + 1;
      }
    }
    if (pendingBytes > 0) {
      if (pendingBytes > maxLineBytes) {
        throw new CodexRolloutScanLimitError(`Codex rollout line exceeded ${maxLineBytes} bytes`);
      }
      yield decodeRolloutLine(pending);
    }
  } finally {
    if (!input.closed) {
      const closed = new Promise<void>(resolve => input.once('close', resolve));
      input.destroy();
      await closed;
    }
  }
}

export async function measureRolloutLiveTailStats(
  filePath: string,
  opts: { maxBytes?: number; maxLineBytes?: number } = {},
): Promise<RolloutLiveTailStats> {
  const stats: RolloutLiveTailStats = {
    tailBytes: 0,
    projectedTailBytes: 0,
    strippedBytes: 0,
    rewrittenLines: 0,
    unsafeLines: 0,
    scannedBytes: 0,
  };
  for await (const line of iterateRolloutLines(filePath, opts)) {
    stats.scannedBytes += Buffer.byteLength(line, 'utf8') + 1;
    if (isCompactionBoundaryLine(line)) {
      stats.tailBytes = 0;
      stats.projectedTailBytes = 0;
      stats.strippedBytes = 0;
      stats.rewrittenLines = 0;
      stats.unsafeLines = 0;
      continue;
    }
    addLineStats(stats, line);
  }
  return stats;
}

export async function measureRolloutLiveTailBytes(filePath: string): Promise<number> {
  return (await measureRolloutLiveTailStats(filePath)).tailBytes;
}

async function writeChunk(stream: ReturnType<typeof createWriteStream>, chunk: string): Promise<void> {
  if (stream.write(chunk, 'utf8')) return;
  await once(stream, 'drain');
}

export async function sanitizeCodexForkRolloutFile(
  sourcePath: string,
  copyPath: string,
): Promise<RolloutSanitizeStats> {
  return sanitizeCodexForkRolloutLines(iterateRolloutLines(sourcePath), copyPath);
}

async function sanitizeCodexForkRolloutLines(
  lines: AsyncIterable<string>,
  copyPath: string,
  fd?: number,
): Promise<RolloutSanitizeStats> {
  const output = createWriteStream(copyPath, { encoding: 'utf8', fd });
  const outputFailed = once(output, 'error').then((args) => {
    const err = Array.isArray(args) ? args[0] : args;
    throw err instanceof Error ? err : new Error(String(err));
  });
  const outputClosed = new Promise<void>(resolve => output.once('close', resolve));
  void outputFailed.catch(() => undefined);
  const stats: RolloutSanitizeStats = {
    bytesBefore: 0,
    bytesAfter: 0,
    strippedBytes: 0,
    rewrittenLines: 0,
    unsafeLines: 0,
  };
  let first = true;
  try {
    await Promise.race([
      (async () => {
        for await (const line of lines) {
          const newline = first ? '' : '\n';
          first = false;
          const originalBytes = Buffer.byteLength(line, 'utf8') + (newline ? 1 : 0);
          stats.bytesBefore += originalBytes;
          if (hasUnsafeForkRolloutPayload(line)) {
            stats.unsafeLines += 1;
            stats.strippedBytes += originalBytes;
            continue;
          }
          const rewritten = rewriteOversizedToolOutputImages(line);
          const result = `${newline}${rewritten}`;
          const resultBytes = Buffer.byteLength(result, 'utf8');
          stats.bytesAfter += resultBytes;
          stats.strippedBytes += Math.max(0, originalBytes - resultBytes);
          if (rewritten !== line) stats.rewrittenLines += 1;
          await writeChunk(output, result);
        }
        if (!first) await writeChunk(output, '\n');
        await new Promise<void>((resolve, reject) => {
          output.end((error?: Error | null) => (error ? reject(error) : resolve()));
        });
      })(),
      outputFailed,
    ]);
  } catch (error) {
    output.destroy();
    await outputClosed.catch(() => undefined);
    throw error;
  } finally {
    if (!output.closed) {
      output.destroy();
      await outputClosed.catch(() => undefined);
    }
  }
  stats.bytesAfter += first ? 0 : 1;
  return stats;
}

function identicalFile(file: string, expected: BigIntStats) {
  const actual = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return actual?.isFile() && actual.nlink === 1n && actual.ino !== 0n &&
    actual.dev === expected.dev && actual.ino === expected.ino && actual.birthtimeNs === expected.birthtimeNs;
}

export async function bindCodexForkRollout(file: string, thread: string, home: string) {
  const relative = path.relative(home, file).split(path.sep);
  if (!['sessions', 'archived_sessions'].includes(relative[0]) || !path.basename(file).endsWith(thread + '.jsonl'))
    throw new Error('Unexpected child rollout location');
  let identity = lstatSync(file, { bigint: true });
  const directory = await captureProjectRoot(path.dirname(file));
  const check = () => {
    assertProjectRootSync(directory);
    if (!identicalFile(file, identity)) throw new Error('Child rollout changed');
  };
  check();
  await readCodexRolloutModelProvider(file, thread);
  check();
  return {
    file, check,
    discard() {
      assertProjectRootSync(directory);
      if (identicalFile(file, identity)) unlinkSync(file);
    },
    publish(staging: string, staged: BigIntStats) {
      check();
      if (!identicalFile(staging, staged)) throw new Error('Staged rollout changed');
      renameSync(staging, file);
      identity = staged;
    },
    discardStaged(staging: string, staged: BigIntStats) {
      assertProjectRootSync(directory);
      if (identicalFile(staging, staged)) unlinkSync(staging);
    },
  };
}

export interface SanitizeCodexForkRolloutInPlaceOptions {
  localWrite?: { assertCurrent(): void; child: Awaited<ReturnType<typeof bindCodexForkRollout>> };
  replaceMaxAttempts?: number;
  replaceRetryMs?: number;
}

export async function assertCodexRolloutRewriteSupported(filePath: string): Promise<void> {
  for await (const line of iterateRolloutLines(filePath)) {
    if (!line.trim()) continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      throw new CodexHistoryRecoveryRequiredError();
    }
    if (isRecord(record) && (
      Object.hasOwn(record, 'ordinal') ||
      (isRecord(record.payload) && (
        Object.hasOwn(record.payload, 'history_base') ||
        (record.type === 'response_item' && record.payload.type === 'agent_message' &&
          Array.isArray(record.payload.content) && record.payload.content.some((part) =>
            isRecord(part) && part.type === 'encrypted_content'))
      ))
    )) {
      throw new CodexHistoryRecoveryRequiredError();
    }
  }
}

interface ForkSessionMeta {
  record: Record<string, unknown>;
  payload: Record<string, unknown>;
}

function parseForkSessionMeta(line: string): ForkSessionMeta | null {
  try {
    const parsed: unknown = JSON.parse(line);
    if (!isRecord(parsed) || parsed.type !== 'session_meta' || !isRecord(parsed.payload)) {
      return null;
    }
    return { record: parsed, payload: parsed.payload };
  } catch {
    return null;
  }
}

export async function readCodexRolloutModelProvider(filePath: string, threadId: string): Promise<string | undefined> {
  for await (const line of iterateRolloutLines(filePath)) {
    const meta = parseForkSessionMeta(line);
    if (!meta || meta.payload.id !== threadId) {
      throw new Error('Codex rollout metadata does not match the requested thread');
    }
    const provider = meta.payload.model_provider;
    if (provider != null && typeof provider !== 'string') {
      throw new Error('Invalid Codex rollout model provider');
    }
    return provider ?? undefined;
  }
  throw new Error('Codex rollout metadata is missing');
}

function detachForkLineage(meta: ForkSessionMeta): string {
  const payload = { ...meta.payload };
  delete payload.forked_from_id;
  delete payload.forked_from_ordinal_exclusive;
  return JSON.stringify({ ...meta.record, payload });
}

async function* iterateForkRolloutLines(filePath: string): AsyncGenerator<string> {
  const iterator = iterateRolloutLines(filePath)[Symbol.asyncIterator]();
  try {
    const first = await iterator.next();
    if (first.done) return;
    const meta = parseForkSessionMeta(first.value);
    yield meta ? detachForkLineage(meta) : first.value;
    while (true) {
      const next = await iterator.next();
      if (next.done) break;
      yield next.value;
    }
  } finally {
    await iterator.return?.(undefined);
  }
}

function isTransientRolloutReplaceError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

async function replaceRolloutWithRetry(
  stagingPath: string,
  filePath: string,
  opts: SanitizeCodexForkRolloutInPlaceOptions,
  staged?: BigIntStats,
): Promise<void> {
  const requestedAttempts = opts.replaceMaxAttempts;
  const maxAttempts = typeof requestedAttempts === 'number' &&
    Number.isFinite(requestedAttempts) && requestedAttempts > 0
    ? Math.max(1, Math.floor(requestedAttempts))
    : CODEX_ROLLOUT_REPLACE_MAX_ATTEMPTS;
  const requestedRetryMs = opts.replaceRetryMs;
  const retryMs = typeof requestedRetryMs === 'number' &&
    Number.isFinite(requestedRetryMs) && requestedRetryMs >= 0
    ? Math.floor(requestedRetryMs)
    : CODEX_ROLLOUT_REPLACE_RETRY_MS;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      if (opts.localWrite && staged) {
        opts.localWrite.assertCurrent();
        opts.localWrite.child.publish(stagingPath, staged);
      } else await fs.rename(stagingPath, filePath);
      return;
    } catch (error) {
      if (!isTransientRolloutReplaceError(error) || attempt === maxAttempts) throw error;
      if (retryMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, retryMs));
      }
    }
  }
}

export async function sanitizeCodexForkRolloutFileInPlace(
  filePath: string,
  opts: SanitizeCodexForkRolloutInPlaceOptions = {},
): Promise<RolloutSanitizeStats> {
  await assertCodexRolloutRewriteSupported(filePath);
  const stagingPath = `${filePath}.cindy-sanitize-${process.pid}-${randomUUID()}.tmp`;
  let staged: BigIntStats | undefined;
  let fd: number | undefined;
  try {
    if (opts.localWrite) {
      opts.localWrite.assertCurrent();
      opts.localWrite.child.check();
      fd = openSync(stagingPath, 'wx', 0o600);
      staged = fstatSync(fd, { bigint: true });
    }
    const writing = sanitizeCodexForkRolloutLines(iterateForkRolloutLines(filePath), stagingPath, fd);
    fd = undefined;
    const stats = await writing;
    await replaceRolloutWithRetry(stagingPath, filePath, opts, staged);
    return stats;
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    if (opts.localWrite) {
      if (staged) opts.localWrite.child.discardStaged(stagingPath, staged);
    } else await fs.rm(stagingPath, { force: true }).catch(() => undefined);
    throw error;
  }
}
