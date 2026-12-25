import { Transform, type TransformCallback } from 'node:stream';

const MINTED_TOOL_USE_ID_RE = /^[A-Za-z][A-Za-z0-9_-]*_(\d+)$/;

const SSE_DATA_PREFIX = 'data: ';
const CONTENT_BLOCK_START_SCAN_WINDOW = 512;
const MAX_PENDING_LINE_BYTES = 4 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMintedToolUseId(id: string, isKimiRequest: boolean): boolean {
  const match = MINTED_TOOL_USE_ID_RE.exec(id);
  if (!match) return false;
  const name = id.slice(0, id.length - match[1].length - 1);
  return isKimiRequest || name !== 'call';
}

export function collectToolUseIdsForResponseRewrite(
  body: unknown,
  options: { isKimiRequest?: boolean } = {},
): Set<string> | null {
  if (!isRecord(body) || !Array.isArray(body.messages)) return null;
  const isKimiRequest = options.isKimiRequest === true;
  let ids: Set<string> | null = null;
  let hasMintedShape = false;
  for (const msg of body.messages) {
    if (!isRecord(msg) || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (!isRecord(block) || block.type !== 'tool_use') continue;
      if (typeof block.id !== 'string' || block.id.length === 0) continue;
      (ids ??= new Set()).add(block.id);
      if (isMintedToolUseId(block.id, isKimiRequest)) hasMintedShape = true;
    }
  }
  return hasMintedShape ? ids : null;
}

export class ToolUseIdDedupeRewriter {
  private readonly usedIds: Set<string>;
  renameCount = 0;

  constructor(
    historyIds: ReadonlySet<string>,
    private readonly onRename?: (from: string, to: string) => void,
    private readonly onObserved?: (id: string) => void,
    private readonly sharedSeen?: (id: string) => boolean,
  ) {
    this.usedIds = new Set(historyIds);
  }

  resolve(id: string): string {
    if (!this.usedIds.has(id) && !(this.sharedSeen ? this.sharedSeen(id) : false)) {
      this.usedIds.add(id);
      this.onObserved?.(id);
      return id;
    }
    let k = 2;
    let candidate = `${id}_dup${k}`;
    while (this.usedIds.has(candidate) || (this.sharedSeen ? this.sharedSeen(candidate) : false)) {
      k += 1;
      candidate = `${id}_dup${k}`;
    }
    this.usedIds.add(candidate);
    this.renameCount += 1;
    this.onRename?.(id, candidate);
    this.onObserved?.(candidate);
    return candidate;
  }

  rewriteSseLine(line: Buffer): Buffer {
    let end = line.length;
    let newline = '';
    if (line[end - 1] === 0x0a ) {
      end -= 1;
      newline = '\n';
      if (line[end - 1] === 0x0d ) {
        end -= 1;
        newline = '\r\n';
      }
    }
    if (
      end <= SSE_DATA_PREFIX.length ||
      line[0] !== 0x64 ||
      line[1] !== 0x61 ||
      line[2] !== 0x74 ||
      line[3] !== 0x61 ||
      line[4] !== 0x3a
    ) {
      return line;
    }
    let jsonStart = 5;
    while (jsonStart < end && (line[jsonStart] === 0x20 || line[jsonStart] === 0x09)) jsonStart += 1;
    if (
      jsonStart + 2 < end &&
      line[jsonStart] === 0xef &&
      line[jsonStart + 1] === 0xbb &&
      line[jsonStart + 2] === 0xbf
    ) {
      jsonStart += 3;
    }
    if (jsonStart >= end || line[jsonStart] !== 0x7b ) return line;
    const markerAt = line
      .subarray(jsonStart, Math.min(end, jsonStart + CONTENT_BLOCK_START_SCAN_WINDOW))
      .indexOf('"content_block_start"');
    if (markerAt === -1) return line;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line.toString('utf8', jsonStart, end));
    } catch {
      return line;
    }
    if (!isRecord(parsed)) return line;
    const block = parsed.content_block;
    if (!isRecord(block) || block.type !== 'tool_use' || typeof block.id !== 'string') return line;
    const next = this.resolve(block.id);
    if (next === block.id) return line;
    block.id = next;
    return Buffer.from(`${SSE_DATA_PREFIX}${JSON.stringify(parsed)}${newline}`, 'utf8');
  }
}

export class ToolUseIdRewriteTransform extends Transform {
  private pending: Buffer = Buffer.alloc(0);

  constructor(private readonly rewriter: ToolUseIdDedupeRewriter) {
    super();
  }

  override _transform(chunk: Buffer, _encoding: string, callback: TransformCallback): void {
    try {
      const buf = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
      let start = 0;
      let nl = buf.indexOf(0x0a, start);
      while (nl !== -1) {
        this.push(this.rewriter.rewriteSseLine(buf.subarray(start, nl + 1)));
        start = nl + 1;
        nl = buf.indexOf(0x0a, start);
      }
      const rest = buf.subarray(start);
      if (rest.length > MAX_PENDING_LINE_BYTES) {
        this.push(rest);
        this.pending = Buffer.alloc(0);
      } else {
        this.pending = rest;
      }
      callback();
    } catch (err) {
      callback(err as Error);
    }
  }

  override _flush(callback: TransformCallback): void {
    try {
      if (this.pending.length > 0) {
        this.push(this.rewriter.rewriteSseLine(this.pending));
        this.pending = Buffer.alloc(0);
      }
      callback();
    } catch (err) {
      callback(err as Error);
    }
  }
}
