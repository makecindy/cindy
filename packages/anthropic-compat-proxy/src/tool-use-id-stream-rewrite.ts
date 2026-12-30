import { Transform, type TransformCallback } from 'node:stream';

const MINTED_TOOL_USE_ID_RE = /^[A-Za-z][A-Za-z0-9_-]*_(\d+)$/;

const SSE_DATA_PREFIX = 'data: ';
const CONTENT_BLOCK_START_SCAN_WINDOW = 512;
const MAX_PENDING_EVENT_BYTES = 4 * 1024 * 1024;
const MAX_PENDING_LINES = 4096;
const DATA_FIELD = Buffer.from('data');

function isDataLine(line: Buffer): boolean {
  if (!line.subarray(0, 4).equals(DATA_FIELD)) return false;
  return line[4] === 0x3a || line[4] === 0x0a || line[4] === 0x0d || line.length === 4;
}

function joinDataLines(data: Buffer[]): Buffer {
  if (data.length === 1) return data[0];
  const values = data.map(line => line.subarray(line[4] === 0x3a ? 5 : 4));
  return Buffer.concat([Buffer.from(SSE_DATA_PREFIX), ...values]);
}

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
    if (line[end - 1] === 0x0a) end -= 1;
    if (line[end - 1] === 0x0d) end -= 1;
    if (end <= SSE_DATA_PREFIX.length || !isDataLine(line)) return line;
    let jsonStart = 5;
    while (jsonStart < end && [0x20, 0x09, 0x0a, 0x0d].includes(line[jsonStart])) jsonStart += 1;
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
    const newline = line.toString('ascii', end);
    return Buffer.from(`${SSE_DATA_PREFIX}${JSON.stringify(parsed)}${newline}`, 'utf8');
  }
}

export class ToolUseIdRewriteTransform extends Transform {
  private pending: Buffer = Buffer.alloc(0);
  private event: Buffer[] = [];
  private eventBytes = 0;
  private passthrough = false;
  private forwardingLine = false;

  constructor(private readonly rewriter: ToolUseIdDedupeRewriter) {
    super();
  }

  private emitEvent(): void {
    if (!this.event.length) return;
    const lines = this.event;
    this.event = [];
    this.eventBytes = 0;
    if (lines.length === 1) {
      this.push(this.rewriter.rewriteSseLine(lines[0]));
      return;
    }
    const data = lines.filter(isDataLine);
    const input = joinDataLines(data);
    const rewritten = this.rewriter.rewriteSseLine(input);
    for (const line of lines) {
      if (rewritten === input || !isDataLine(line)) this.push(line);
      else if (line === data[data.length - 1]) this.push(rewritten);
    }
  }

  private passThroughEvent(): void {
    for (const line of this.event) this.push(line);
    this.event = [];
    this.eventBytes = 0;
    this.passthrough = true;
  }

  private processLine(line: Buffer): void {
    if (this.forwardingLine) {
      this.push(line);
      this.forwardingLine = false;
    } else if (line[0] === 0x0a || line[0] === 0x0d) {
      this.emitEvent();
      this.passthrough = false;
      this.push(line);
    } else if (this.passthrough || (!this.event.length && !isDataLine(line))) {
      this.push(line);
    } else if (this.eventBytes + line.length > MAX_PENDING_EVENT_BYTES || this.event.length >= MAX_PENDING_LINES) {
      this.passThroughEvent();
      this.push(line);
    } else {
      this.event.push(line);
      this.eventBytes += line.length;
    }
  }

  override _transform(chunk: Buffer, _encoding: string, callback: TransformCallback): void {
    try {
      const buf = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
      let start = 0;
      for (let i = Math.max(0, this.pending.length - 1); i < buf.length; i++) {
        if (buf[i] === 0x0d) {
          if (i + 1 === buf.length && (i > start || this.forwardingLine)) break;
          if (buf[i + 1] === 0x0a) i += 1;
        } else if (buf[i] !== 0x0a) {
          continue;
        }
        this.processLine(buf.subarray(start, i + 1));
        start = i + 1;
      }
      const rest = buf.subarray(start);
      if (this.forwardingLine || this.eventBytes + rest.length > MAX_PENDING_EVENT_BYTES) {
        if (!this.forwardingLine && (this.event.length || isDataLine(rest))) this.passThroughEvent();
        const end = rest.at(-1) === 0x0d ? rest.length - 1 : rest.length;
        this.push(rest.subarray(0, end));
        this.forwardingLine = true;
        this.pending = Buffer.from(rest.subarray(end));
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
        this.processLine(this.pending);
        this.pending = Buffer.alloc(0);
      }
      this.emitEvent();
      callback();
    } catch (err) {
      callback(err as Error);
    }
  }
}
