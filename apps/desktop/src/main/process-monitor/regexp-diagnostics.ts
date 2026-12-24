import fs from 'node:fs';
import { Session } from 'node:inspector';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import v8 from 'node:v8';
import { readV8CodeSpace } from './v8-code-space.js';

export interface RegexpDiagnosticsLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface RegexpDiagnosticsLimits {
  maxGroups: number;
  maxSummaryChars: number;
  maxOutputBytes: number;
}

export const DEFAULT_REGEXP_DIAGNOSTICS_LIMITS: Readonly<RegexpDiagnosticsLimits> = {
  maxGroups: 20,
  maxSummaryChars: 64,
  maxOutputBytes: 8 * 1024,
};

export interface RegexpObjectSample {
  source: string;
  flags?: string;
  selfSize: number;
}

export interface RegexpDiagnosticsGroup {
  hash: string;
  flags?: string;
  count: number;
  summary: string;
  totalBytes?: number;
}

export interface RegexpDiagnosticsReport {
  groups: RegexpDiagnosticsGroup[];
  totalObjects: number;
  totalBytes: number;
  totalGroups: number;
  groupsTruncated: boolean;
}

export interface RegexpHeapSnapshotLike {
  snapshot?: { meta?: { node_fields?: unknown; node_types?: unknown } };
  nodes?: unknown;
  strings?: unknown;
}

export interface RegexpSnapshotRecord {
  source: string;
  selfSize: number;
}

export function readMainRegexpDiagnosticsFlag(logDir: string): boolean {
  try {
    const raw = fs.readFileSync(path.join(logDir, 'log-config.json'), 'utf-8');
    return (JSON.parse(raw) as { mainRegexpDiagnostics?: unknown }).mainRegexpDiagnostics === true;
  } catch {
    return false;
  }
}

export function stableHash(input: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= BigInt(input.charCodeAt(index));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

export function regexpGroupHash(source: string, flags = ''): string {
  return stableHash(`${source}\u0000${flags}`);
}

function isSummaryWordCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122) || code === 95 || code >= 0x80;
}

export function summarizeRegexpSource(source: string, maxChars = DEFAULT_REGEXP_DIAGNOSTICS_LIMITS.maxSummaryChars): string {
  const limit = Math.max(0, Math.floor(maxChars));
  const take = Math.min(limit, Math.max(0, source.length - 1));
  const prefix = source.slice(0, take);
  const masked = new Uint8Array(prefix.length);
  for (let start = 0; start < source.length;) {
    if (!isSummaryWordCode(source.charCodeAt(start))) {
      start += 1;
      continue;
    }
    let end = start + 1;
    while (end < source.length && isSummaryWordCode(source.charCodeAt(end))) end += 1;
    if (end - start >= 2) {
      for (let index = start; index < Math.min(end, prefix.length); index += 1) masked[index] = 1;
    }
    start = end;
  }
  let summary = '';
  for (let index = 0; index < prefix.length; index += 1) {
    if (masked[index]) {
      summary += '*';
      continue;
    }
    const code = prefix.charCodeAt(index);
    const ch = prefix[index]!;
    if (ch === '\\') summary += '\\\\';
    else if (ch === '\n') summary += '\\n';
    else if (ch === '\r') summary += '\\r';
    else if (ch === '\t') summary += '\\t';
    else if (code < 0x20 || code === 0x7f) summary += `\\x${code.toString(16).padStart(2, '0')}`;
    else summary += ch;
  }
  return take < source.length ? `${summary}…` : summary;
}

export function extractRegexpNodesFromHeapSnapshot(snapshot: RegexpHeapSnapshotLike | null | undefined): RegexpSnapshotRecord[] {
  const meta = snapshot?.snapshot?.meta;
  const nodeFields = meta?.node_fields;
  const nodeTypes = meta?.node_types;
  const nodes = snapshot?.nodes;
  const strings = snapshot?.strings;
  if (!Array.isArray(nodeFields) || !Array.isArray(nodeTypes) || !Array.isArray(nodeTypes[0])
    || !Array.isArray(nodes) || !Array.isArray(strings)) return [];
  const typeIndex = nodeFields.indexOf('type');
  const nameIndex = nodeFields.indexOf('name');
  const selfSizeIndex = nodeFields.indexOf('self_size');
  const regexpType = nodeTypes[0].indexOf('regexp');
  if (typeIndex < 0 || nameIndex < 0 || selfSizeIndex < 0 || regexpType < 0) return [];
  const fieldCount = nodeFields.length;
  const records: RegexpSnapshotRecord[] = [];
  for (let offset = 0; offset + fieldCount <= nodes.length; offset += fieldCount) {
    if (nodes[offset + typeIndex] !== regexpType) continue;
    const source = strings[nodes[offset + nameIndex]];
    const selfSize = nodes[offset + selfSizeIndex];
    if (typeof source !== 'string' || typeof selfSize !== 'number' || !Number.isFinite(selfSize) || selfSize < 0) continue;
    records.push({ source, selfSize });
  }
  return records;
}

export function groupRegexpObjects(
  samples: readonly RegexpObjectSample[],
  limits: Pick<RegexpDiagnosticsLimits, 'maxGroups' | 'maxSummaryChars'> = DEFAULT_REGEXP_DIAGNOSTICS_LIMITS,
): RegexpDiagnosticsReport {
  const maxGroups = Math.max(0, Math.floor(limits.maxGroups));
  const grouped = new Map<string, RegexpDiagnosticsGroup>();
  let totalBytes = 0;
  for (const sample of samples) {
    if (!Number.isFinite(sample.selfSize) || sample.selfSize < 0) continue;
    totalBytes += sample.selfSize;
    const flags = sample.flags;
    const hash = regexpGroupHash(sample.source, flags ?? '');
    const existing = grouped.get(hash);
    if (existing) {
      existing.count += 1;
      existing.totalBytes = (existing.totalBytes ?? 0) + sample.selfSize;
    } else {
      grouped.set(hash, {
        hash,
        ...(flags !== undefined ? { flags } : {}),
        count: 1,
        summary: summarizeRegexpSource(sample.source, limits.maxSummaryChars),
        totalBytes: sample.selfSize,
      });
    }
  }
  const sorted = [...grouped.values()].sort((a, b) =>
    b.count - a.count
    || (b.totalBytes ?? 0) - (a.totalBytes ?? 0)
    || a.hash.localeCompare(b.hash));
  return {
    groups: sorted.slice(0, maxGroups),
    totalObjects: samples.length,
    totalBytes,
    totalGroups: sorted.length,
    groupsTruncated: sorted.length > maxGroups,
  };
}

export function buildRegexpDiagnosticsPayload(
  report: RegexpDiagnosticsReport,
  stats: {
    codeSpaceUsedBytes?: number;
    codeSpaceCommittedBytes?: number;
    heapUsedBytes?: number;
    heapTotalBytes?: number;
    heapSizeLimitBytes?: number;
    mcpBridgeSessions?: number;
  },
  limits: RegexpDiagnosticsLimits = DEFAULT_REGEXP_DIAGNOSTICS_LIMITS,
): Record<string, unknown> {
  const maxOutputBytes = Math.max(64, Math.floor(limits.maxOutputBytes));
  const groups = report.groups.slice(0, Math.max(0, Math.floor(limits.maxGroups))).map(group => ({
    hash: group.hash.slice(0, 12),
    ...(group.flags !== undefined ? { flags: group.flags } : {}),
    count: group.count,
    summary: group.summary.slice(0, Math.max(1, Math.floor(limits.maxSummaryChars)) * 4 + 1),
    ...(group.totalBytes !== undefined ? { totalBytes: group.totalBytes } : {}),
  }));
  const base: Record<string, unknown> = {
    regexpTotalObjects: report.totalObjects,
    regexpTotalGroups: report.totalGroups,
    ...(report.totalBytes > 0 ? { regexpTotalBytes: report.totalBytes } : {}),
    ...(stats.codeSpaceUsedBytes !== undefined ? { codeSpaceUsedBytes: stats.codeSpaceUsedBytes } : {}),
    ...(stats.codeSpaceCommittedBytes !== undefined ? { codeSpaceCommittedBytes: stats.codeSpaceCommittedBytes } : {}),
    ...(stats.heapUsedBytes !== undefined ? { heapUsedBytes: stats.heapUsedBytes } : {}),
    ...(stats.heapTotalBytes !== undefined ? { heapTotalBytes: stats.heapTotalBytes } : {}),
    ...(stats.heapSizeLimitBytes !== undefined ? { heapSizeLimitBytes: stats.heapSizeLimitBytes } : {}),
    ...(stats.mcpBridgeSessions !== undefined ? { mcpBridgeSessions: stats.mcpBridgeSessions } : {}),
  };
  const withGroups = (items: typeof groups, truncated: boolean): Record<string, unknown> => ({
    ...base,
    ...(truncated ? { regexpGroupsTruncated: true } : {}),
    regexpGroups: items,
  });
  let kept = groups;
  let payload = withGroups(kept, report.groupsTruncated || kept.length < report.groups.length);
  while (Buffer.byteLength(JSON.stringify(payload), 'utf8') > maxOutputBytes && kept.length > 0) {
    kept = kept.slice(0, -1);
    payload = withGroups(kept, true);
  }
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > maxOutputBytes) {
    return { regexpGroupsTruncated: true, regexpOutputTruncated: true };
  }
  return payload;
}

type JsonToken =
  | { kind: 'string'; value: string }
  | { kind: 'number'; raw: string }
  | { kind: 'punct'; value: string }
  | { kind: 'literal'; raw: string };

class JsonTokenizer {
  private mode: 'default' | 'string' | 'number' | 'literal' = 'default';
  private raw = '';
  private escaped = false;

  constructor(private readonly onToken: (token: JsonToken) => void) {}

  push(text: string): void {
    for (let index = 0; index < text.length; index += 1) {
      const ch = text[index]!;
      if (this.mode === 'string') {
        this.raw += ch;
        if (this.escaped) {
          this.escaped = false;
        } else if (ch === '\\') {
          this.escaped = true;
        } else if (ch === '"') {
          this.onToken({ kind: 'string', value: JSON.parse(this.raw) as string });
          this.raw = '';
          this.mode = 'default';
        }
        continue;
      }
      if (this.mode === 'number') {
        if (/[0-9eE+\-.]/.test(ch)) {
          this.raw += ch;
          continue;
        }
        this.onToken({ kind: 'number', raw: this.raw });
        this.raw = '';
        this.mode = 'default';
      }
      if (this.mode === 'literal') {
        if (/[a-zA-Z]/.test(ch)) {
          this.raw += ch;
          continue;
        }
        this.onToken({ kind: 'literal', raw: this.raw });
        this.raw = '';
        this.mode = 'default';
      }
      if (ch === '"') {
        this.mode = 'string';
        this.raw = '"';
        this.escaped = false;
      } else if (ch === '-' || (ch >= '0' && ch <= '9')) {
        this.mode = 'number';
        this.raw = ch;
      } else if (ch === 't' || ch === 'f' || ch === 'n') {
        this.mode = 'literal';
        this.raw = ch;
      } else if ('{}[]:,'.includes(ch)) {
        this.onToken({ kind: 'punct', value: ch });
      }
    }
  }

  finish(): void {
    if (this.mode === 'string') throw new Error('unterminated heap snapshot string');
    if (this.mode === 'number' || this.mode === 'literal') {
      this.onToken(this.mode === 'number'
        ? { kind: 'number', raw: this.raw }
        : { kind: 'literal', raw: this.raw });
      this.raw = '';
      this.mode = 'default';
    }
  }
}

function tokenText(token: JsonToken): string {
  if (token.kind === 'string') return JSON.stringify(token.value);
  if (token.kind === 'punct') return token.value;
  if (token.kind === 'number') return token.raw;
  return token.raw;
}

class RegexpSnapshotStreamParser {
  private readonly tokenizer: JsonTokenizer;
  private depth = 0;
  private expectKey = false;
  private pendingKey: string | null = null;
  private mode: 'none' | 'skip' | 'snapshot' | 'nodes' | 'strings' = 'none';
  private snapshotParts: string[] = [];
  private nodeFieldsCount = 0;
  private typeIndex = -1;
  private nameIndex = -1;
  private selfSizeIndex = -1;
  private regexpTypeIndex = -1;
  private nodeGroup: number[] = [];
  private regexpNodes: Array<{ nameIndex: number; selfSize: number }> = [];
  private wantedNameIndices = new Set<number>();
  private resolvedNames = new Map<number, string>();
  private stringIndex = 0;
  private sawMeta = false;

  constructor() {
    this.tokenizer = new JsonTokenizer(token => this.handleToken(token));
  }

  push(text: string): void {
    this.tokenizer.push(text);
  }

  finish(): RegexpSnapshotRecord[] {
    this.tokenizer.finish();
    if (!this.sawMeta) return [];
    const records: RegexpSnapshotRecord[] = [];
    for (const node of this.regexpNodes) {
      const source = this.resolvedNames.get(node.nameIndex);
      if (source === undefined) continue;
      records.push({ source, selfSize: node.selfSize });
    }
    return records;
  }

  private applyMeta(raw: string): void {
    const parsed = JSON.parse(raw) as { meta?: { node_fields?: unknown; node_types?: unknown } };
    const nodeFields = parsed.meta?.node_fields;
    const nodeTypes = parsed.meta?.node_types;
    if (!Array.isArray(nodeFields) || !Array.isArray(nodeTypes) || !Array.isArray(nodeTypes[0])) {
      throw new Error('heap snapshot metadata is missing');
    }
    this.nodeFieldsCount = nodeFields.length;
    this.typeIndex = nodeFields.indexOf('type');
    this.nameIndex = nodeFields.indexOf('name');
    this.selfSizeIndex = nodeFields.indexOf('self_size');
    this.regexpTypeIndex = nodeTypes[0].indexOf('regexp');
    this.sawMeta = true;
  }

  private handleToken(token: JsonToken): void {
    const punct = token.kind === 'punct' ? token.value : null;
    if (this.mode === 'snapshot') {
      this.snapshotParts.push(tokenText(token));
      if (punct === '{' || punct === '[') this.depth += 1;
      else if (punct === '}' || punct === ']') {
        this.depth -= 1;
        if (this.depth === 1) {
          const raw = this.snapshotParts.join('');
          this.snapshotParts = [];
          this.mode = 'none';
          this.pendingKey = null;
          this.expectKey = true;
          this.applyMeta(raw);
        }
      }
      return;
    }
    if (this.mode === 'skip') {
      if (punct === '{' || punct === '[') this.depth += 1;
      else if (punct === '}' || punct === ']') {
        this.depth -= 1;
        if (this.depth === 1) {
          this.mode = 'none';
          this.pendingKey = null;
          this.expectKey = true;
        }
      }
      return;
    }
    if (this.mode === 'nodes') {
      if (punct === ']') {
        this.depth -= 1;
        this.mode = 'none';
        this.pendingKey = null;
        this.expectKey = true;
        if (this.nodeGroup.length !== 0) throw new Error('heap snapshot nodes array is misaligned');
        this.wantedNameIndices = new Set(this.regexpNodes.map(node => node.nameIndex));
        return;
      }
      if (token.kind !== 'number') return;
      this.nodeGroup.push(Number(token.raw));
      if (this.nodeGroup.length === this.nodeFieldsCount) {
        if (this.nodeGroup[this.typeIndex] === this.regexpTypeIndex) {
          const nameIndex = this.nodeGroup[this.nameIndex]!;
          const selfSize = this.nodeGroup[this.selfSizeIndex]!;
          if (Number.isFinite(nameIndex) && Number.isFinite(selfSize) && selfSize >= 0) {
            this.regexpNodes.push({ nameIndex, selfSize });
          }
        }
        this.nodeGroup = [];
      }
      return;
    }
    if (this.mode === 'strings') {
      if (punct === ']') {
        this.depth -= 1;
        this.mode = 'none';
        this.pendingKey = null;
        this.expectKey = true;
        return;
      }
      if (token.kind !== 'string') return;
      if (this.wantedNameIndices.has(this.stringIndex)) {
        this.resolvedNames.set(this.stringIndex, token.value);
      }
      this.stringIndex += 1;
      return;
    }
    if (this.depth === 0) {
      if (punct === '{') {
        this.depth = 1;
        this.expectKey = true;
      }
      return;
    }
    if (this.depth === 1) {
      if (punct === '}') {
        this.depth = 0;
        return;
      }
      if (this.expectKey) {
        if (token.kind === 'string') {
          this.pendingKey = token.value;
          this.expectKey = false;
        }
        return;
      }
      if (punct === ':') return;
      if (punct === ',' || punct === ']') return;
      if (punct === '{' || punct === '[') {
        this.depth = 2;
        if (this.pendingKey === 'snapshot' && punct === '{') {
          this.mode = 'snapshot';
          this.snapshotParts = ['{'];
        } else if (this.pendingKey === 'nodes' && punct === '[') {
          this.mode = 'nodes';
          this.nodeGroup = [];
        } else if (this.pendingKey === 'strings' && punct === '[') {
          this.mode = 'strings';
          this.stringIndex = 0;
        } else {
          this.mode = 'skip';
        }
        this.pendingKey = null;
        return;
      }
      this.pendingKey = null;
      this.expectKey = true;
    }
  }
}

export async function parseHeapSnapshotStream(
  stream: AsyncIterable<Buffer | string>,
  shouldStop?: () => boolean,
): Promise<RegexpSnapshotRecord[] | null> {
  const parser = new RegexpSnapshotStreamParser();
  const decoder = new StringDecoder('utf8');
  let chunks = 0;
  for await (const chunk of stream) {
    if (shouldStop?.()) return null;
    parser.push(typeof chunk === 'string' ? chunk : decoder.write(chunk));
    chunks += 1;
    if (chunks % 16 === 0) await new Promise<void>(resolve => setImmediate(resolve));
  }
  if (shouldStop?.()) return null;
  const tail = decoder.end();
  if (tail) parser.push(tail);
  return parser.finish();
}

async function postInspector<T>(session: Session, method: string, params: object = {}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    session.post(method, params, (error, value) => error ? reject(error) : resolve(value as T));
  });
}

export interface InspectorGroup {
  hash: string;
  flags: string;
  count: number;
  summary: string;
  sourceHash: string;
}

async function collectInspectorGroups(
  limits: RegexpDiagnosticsLimits,
  shouldStop: () => boolean,
): Promise<InspectorGroup[] | null> {
  const session = new Session();
  session.connect();
  let prototypeObjectId: string | undefined;
  let objectsObjectId: string | undefined;
  try {
    await postInspector(session, 'Runtime.enable');
    const prototype = await postInspector<{ result?: { objectId?: string } }>(session, 'Runtime.evaluate', {
      expression: 'RegExp.prototype',
    });
    prototypeObjectId = prototype.result?.objectId;
    if (!prototypeObjectId) throw new Error('RegExp prototype is unavailable');
    const objects = await postInspector<{ objects?: { objectId?: string; description?: string } }>(
      session,
      'Runtime.queryObjects',
      { prototypeObjectId },
    );
    objectsObjectId = objects.objects?.objectId;
    if (!objectsObjectId) throw new Error('RegExp objects are unavailable');
    const chunkSize = 200;
    const groups = new Map<string, InspectorGroup>();
    const functionDeclaration = `function(start, end) {
      function hash(input) {
        let value = 0xcbf29ce484222325n;
        for (let index = 0; index < input.length; index += 1) {
          value ^= BigInt(input.charCodeAt(index));
          value = (value * 0x100000001b3n) & 0xffffffffffffffffn;
        }
        return value.toString(16).padStart(16, '0');
      }
      function isWordCode(code) {
        return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code >= 128;
      }
      function summarize(source) {
        const limit = ${Math.max(0, Math.floor(limits.maxSummaryChars))};
        const take = Math.min(limit, Math.max(0, source.length - 1));
        const prefix = source.slice(0, take);
        const masked = new Array(prefix.length).fill(false);
        for (let start = 0; start < source.length;) {
          if (!isWordCode(source.charCodeAt(start))) {
            start += 1;
            continue;
          }
          let end = start + 1;
          while (end < source.length && isWordCode(source.charCodeAt(end))) end += 1;
          if (end - start >= 2) {
            for (let index = start; index < Math.min(end, prefix.length); index += 1) masked[index] = true;
          }
          start = end;
        }
        let out = '';
        for (let index = 0; index < prefix.length; index += 1) {
          if (masked[index]) {
            out += '*';
            continue;
          }
          const code = prefix.charCodeAt(index);
          const ch = prefix[index];
          if (ch === '\\\\') out += '\\\\\\\\';
          else if (ch === '\\n') out += '\\\\n';
          else if (ch === '\\r') out += '\\\\r';
          else if (ch === '\\t') out += '\\\\t';
          else if (code < 0x20 || code === 0x7f) out += '\\\\x' + code.toString(16).padStart(2, '0');
          else out += ch;
        }
        return take < source.length ? out + '…' : out;
      }
      const total = Math.min(end, this.length);
      const grouped = new Map();
      for (let index = start; index < total; index += 1) {
        const regexp = this[index];
        let source;
        let flags;
        try {
          source = regexp.source;
          flags = regexp.flags;
        } catch {
          continue;
        }
        if (typeof source !== 'string' || typeof flags !== 'string') continue;
        const key = hash(source + '\\u0000' + flags);
        const existing = grouped.get(key);
        if (existing) {
          existing.count += 1;
        } else {
          grouped.set(key, {
            hash: key,
            flags,
            count: 1,
            summary: summarize(source),
            sourceHash: hash(source),
          });
        }
      }
      return Array.from(grouped.values());
    }`;
    for (let start = 0; ; start += chunkSize) {
      if (shouldStop()) return null;
      const response = await postInspector<{ result?: { value?: unknown } }>(session, 'Runtime.callFunctionOn', {
        objectId: objectsObjectId,
        functionDeclaration,
        arguments: [{ value: start }, { value: start + chunkSize }],
        returnByValue: true,
      });
      const chunk = response.result?.value;
      if (!Array.isArray(chunk)) throw new Error('RegExp inspector chunk is invalid');
      for (const item of chunk as Array<Record<string, unknown>>) {
        const hash = item.hash;
        const flags = item.flags;
        const count = item.count;
        const summary = item.summary;
        const sourceHash = item.sourceHash;
        if (typeof hash !== 'string' || typeof flags !== 'string' || typeof count !== 'number'
          || typeof summary !== 'string' || typeof sourceHash !== 'string') continue;
        const existing = groups.get(hash);
        if (existing) existing.count += count;
        else groups.set(hash, { hash, flags, count, summary, sourceHash });
      }
      if (chunk.length === 0) break;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    return [...groups.values()];
  } finally {
    if (objectsObjectId) {
      await postInspector(session, 'Runtime.releaseObject', { objectId: objectsObjectId }).catch(() => undefined);
    }
    if (prototypeObjectId) {
      await postInspector(session, 'Runtime.releaseObject', { objectId: prototypeObjectId }).catch(() => undefined);
    }
    session.disconnect();
  }
}

function recordsFromInspectorAndSnapshot(
  inspectorGroups: InspectorGroup[] | null,
  snapshotRecords: RegexpSnapshotRecord[] | null,
  limits: RegexpDiagnosticsLimits,
): RegexpDiagnosticsReport | null {
  if (inspectorGroups === null && snapshotRecords === null) return null;
  if (inspectorGroups !== null) {
    const sizeBySource = new Map<string, number>();
    const snapshotCountBySource = new Map<string, number>();
    for (const record of snapshotRecords ?? []) {
      const sourceHash = stableHash(record.source);
      sizeBySource.set(sourceHash, (sizeBySource.get(sourceHash) ?? 0) + record.selfSize);
      snapshotCountBySource.set(sourceHash, (snapshotCountBySource.get(sourceHash) ?? 0) + 1);
    }
    const countBySource = new Map<string, number>();
    for (const group of inspectorGroups) {
      countBySource.set(group.sourceHash, (countBySource.get(group.sourceHash) ?? 0) + group.count);
    }
    const grouped = new Map<string, RegexpDiagnosticsGroup>();
    let totalObjects = 0;
    let totalBytes = 0;
    for (const group of inspectorGroups) {
      totalObjects += group.count;
      const sourceTotal = sizeBySource.get(group.sourceHash);
      const sourceCount = countBySource.get(group.sourceHash) ?? 1;
      let totalBytesForGroup: number | undefined;
      if (sourceTotal !== undefined && sourceCount > 0) {
        totalBytesForGroup = Math.round(sourceTotal * group.count / sourceCount);
        totalBytes += totalBytesForGroup;
      }
      const existing = grouped.get(group.hash);
      if (existing) {
        existing.count += group.count;
        if (existing.totalBytes !== undefined && totalBytesForGroup !== undefined) existing.totalBytes += totalBytesForGroup;
        else delete existing.totalBytes;
      } else {
        grouped.set(group.hash, {
          hash: group.hash,
          flags: group.flags,
          count: group.count,
          summary: group.summary,
          ...(totalBytesForGroup !== undefined ? { totalBytes: totalBytesForGroup } : {}),
        });
      }
    }
    const sorted = [...grouped.values()].sort((a, b) =>
      b.count - a.count || (b.totalBytes ?? 0) - (a.totalBytes ?? 0) || a.hash.localeCompare(b.hash));
    return {
      groups: sorted.slice(0, Math.max(0, Math.floor(limits.maxGroups))),
      totalObjects,
      totalBytes,
      totalGroups: sorted.length,
      groupsTruncated: sorted.length > limits.maxGroups,
    };
  }
  const bySource = new Map<string, RegexpSnapshotRecord[]>();
  for (const record of snapshotRecords ?? []) {
    const hash = stableHash(record.source);
    const list = bySource.get(hash);
    if (list) list.push(record);
    else bySource.set(hash, [record]);
  }
  const groups: RegexpDiagnosticsGroup[] = [...bySource.entries()].map(([sourceHash, records]) => ({
    hash: sourceHash,
    count: records.length,
    summary: summarizeRegexpSource(records[0]!.source, limits.maxSummaryChars),
    totalBytes: records.reduce((sum, record) => sum + record.selfSize, 0),
  }));
  groups.sort((a, b) => b.count - a.count || (b.totalBytes ?? 0) - (a.totalBytes ?? 0) || a.hash.localeCompare(b.hash));
  return {
    groups: groups.slice(0, Math.max(0, Math.floor(limits.maxGroups))),
    totalObjects: groups.reduce((sum, group) => sum + group.count, 0),
    totalBytes: groups.reduce((sum, group) => sum + (group.totalBytes ?? 0), 0),
    totalGroups: groups.length,
    groupsTruncated: groups.length > limits.maxGroups,
  };
}

export interface MainRegexpDiagnosticsOptions {
  intervalMs: number;
  log: RegexpDiagnosticsLogger;
  limits?: Partial<RegexpDiagnosticsLimits>;
  countBridgeMcpSessions?: () => number;
  readCodeSpace?: () => { usedBytes: number; committedBytes: number };
  readHeapStatistics?: () => Partial<Pick<ReturnType<typeof v8.getHeapStatistics>,
    'used_heap_size' | 'total_heap_size' | 'heap_size_limit'>>;
  readHeapSnapshot?: () => NodeJS.ReadableStream;
  collectInspector?: () => Promise<InspectorGroup[] | null>;
}

function safeDiagnosticsErrorName(err: unknown): string {
  return err instanceof Error && err.name ? err.name : 'Error';
}

export async function runRegexpDiagnosticsSample(
  options: MainRegexpDiagnosticsOptions,
  shouldStop: () => boolean = () => false,
): Promise<void> {
  const limits: RegexpDiagnosticsLimits = {
    ...DEFAULT_REGEXP_DIAGNOSTICS_LIMITS,
    ...options.limits,
  };
  let inspectorGroups: InspectorGroup[] | null = null;
  try {
    inspectorGroups = options.collectInspector
      ? await options.collectInspector()
      : await collectInspectorGroups(limits, shouldStop);
  } catch (err) {
    options.log.warn('regexp diagnostics inspector collection failed', {
      error: safeDiagnosticsErrorName(err),
    });
  }
  if (shouldStop()) return;
  let snapshotRecords: RegexpSnapshotRecord[] | null = null;
  try {
    const stream = options.readHeapSnapshot
      ? options.readHeapSnapshot()
      : v8.getHeapSnapshot();
    snapshotRecords = await parseHeapSnapshotStream(stream, shouldStop);
  } catch (err) {
    options.log.warn('regexp diagnostics heap snapshot parsing failed', {
      error: safeDiagnosticsErrorName(err),
    });
  }
  if (shouldStop()) return;
  const report = recordsFromInspectorAndSnapshot(inspectorGroups, snapshotRecords, limits);
  if (!report) return;
  const stats: Parameters<typeof buildRegexpDiagnosticsPayload>[1] = {};
  try {
    const codeSpace = (options.readCodeSpace ?? readV8CodeSpace)();
    if (Number.isFinite(codeSpace.usedBytes) && codeSpace.usedBytes >= 0) stats.codeSpaceUsedBytes = codeSpace.usedBytes;
    if (Number.isFinite(codeSpace.committedBytes) && codeSpace.committedBytes >= 0) stats.codeSpaceCommittedBytes = codeSpace.committedBytes;
  } catch (err) {
    options.log.warn('regexp diagnostics code space read failed', {
      error: safeDiagnosticsErrorName(err),
    });
  }
  try {
    const heap = (options.readHeapStatistics ?? v8.getHeapStatistics)();
    if (typeof heap.used_heap_size === 'number' && Number.isFinite(heap.used_heap_size) && heap.used_heap_size >= 0) stats.heapUsedBytes = heap.used_heap_size;
    if (typeof heap.total_heap_size === 'number' && Number.isFinite(heap.total_heap_size) && heap.total_heap_size >= 0) stats.heapTotalBytes = heap.total_heap_size;
    if (typeof heap.heap_size_limit === 'number' && Number.isFinite(heap.heap_size_limit) && heap.heap_size_limit > 0) stats.heapSizeLimitBytes = heap.heap_size_limit;
  } catch (err) {
    options.log.warn('regexp diagnostics heap statistics read failed', {
      error: safeDiagnosticsErrorName(err),
    });
  }
  if (options.countBridgeMcpSessions) {
    try {
      const count = options.countBridgeMcpSessions();
      if (Number.isFinite(count) && count >= 0) stats.mcpBridgeSessions = count;
    } catch (err) {
      options.log.warn('regexp diagnostics bridge session count failed', {
        error: safeDiagnosticsErrorName(err),
      });
    }
  }
  if (shouldStop()) return;
  options.log.info('regexp diagnostics', buildRegexpDiagnosticsPayload(report, stats, limits));
}

export function startMainRegexpDiagnostics(options: MainRegexpDiagnosticsOptions): () => void {
  let stopped = false;
  let sampling = false;
  const sample = async (): Promise<void> => {
    if (stopped || sampling) return;
    sampling = true;
    try {
      await runRegexpDiagnosticsSample(options, () => stopped);
    } finally {
      sampling = false;
    }
  };
  const timer = setInterval(() => void sample(), options.intervalMs);
  timer.unref?.();
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };
}
