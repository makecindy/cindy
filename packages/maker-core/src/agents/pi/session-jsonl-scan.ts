import { createReadStream } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

const ENTRY_PREFIX_CHARS = 4096;
const ENTRY_SUFFIX_CHARS = 512;
const MAX_FULL_LINE_CHARS = 64 * 1024;
const TAIL_ID_PARENT_RE =
  /,\s*"id"\s*:\s*"([^"\\]+)"\s*,\s*"parentId"\s*:\s*(null|"([^"\\]*)")\s*,\s*"timestamp"\s*:\s*"[^"\\]*"\s*\}\s*$/;

export interface PiSessionJsonlScan {
  userEntryIds: Set<string>;
  lastPlanModeEnabled: boolean | null;
  activeBranchUserEntryIds: string[] | null;
}

type EntryBranchStatus = 'parsed' | 'skip' | 'head-tail' | 'unreliable';

interface ExtractedEntryMeta {
  branchStatus: EntryBranchStatus;
  type?: string;
  version?: number;
  id?: string;
  parentId?: string | null;
  role?: string;
  customType?: string;
  planEnabled?: boolean;
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function firstQuoted(field: string, prefix: string): string | undefined {
  const match = new RegExp(`"${field}"\\s*:\\s*"([^"]*)"`).exec(prefix);
  return match?.[1];
}

function firstNullableQuoted(field: string, prefix: string): string | null | undefined {
  const match = new RegExp(`"${field}"\\s*:\\s*(null|"([^"]*)")`).exec(prefix);
  if (!match) return undefined;
  return match[1] === 'null' ? null : match[2];
}

function tailIdAndParent(suffix: string): { id?: string; parentId?: string | null } {
  const match = TAIL_ID_PARENT_RE.exec(suffix);
  if (!match) return {};
  return {
    id: match[1],
    parentId: match[2] === 'null' ? null : match[3],
  };
}

function appendRollingSuffix(current: string, chunk: string): string {
  if (chunk.length >= ENTRY_SUFFIX_CHARS) return chunk.slice(-ENTRY_SUFFIX_CHARS);
  if (chunk.length === 0) return current;
  return (current + chunk).slice(-ENTRY_SUFFIX_CHARS);
}

function stripTrailingCr(value: string): string {
  return value.endsWith('\r') ? value.slice(0, -1) : value;
}

function extractEntryMeta(line: string, truncatedSuffix?: string): ExtractedEntryMeta {
  if (truncatedSuffix === undefined) {
    try {
      const entry = recordOf(JSON.parse(line));
      if (!entry) return { branchStatus: 'skip' };
      const message = recordOf(entry.message);
      const data = recordOf(entry.data);
      return {
        branchStatus: 'parsed',
        type: typeof entry.type === 'string' ? entry.type : undefined,
        version: typeof entry.version === 'number' ? entry.version : undefined,
        id: typeof entry.id === 'string' ? entry.id : undefined,
        parentId: entry.parentId === null || typeof entry.parentId === 'string' ? entry.parentId : undefined,
        role: typeof message?.role === 'string' ? message.role : undefined,
        customType: typeof entry.customType === 'string' ? entry.customType : undefined,
        planEnabled: typeof data?.enabled === 'boolean' ? data.enabled : undefined,
      };
    } catch {
      return { branchStatus: 'skip' };
    }
  }
  const prefix = line.length > ENTRY_PREFIX_CHARS ? line.slice(0, ENTRY_PREFIX_CHARS) : line;
  if (!prefix.trimStart().startsWith('{') || !truncatedSuffix.trimEnd().endsWith('}')) {
    return { branchStatus: 'unreliable' };
  }
  const type = firstQuoted('type', prefix);
  const customType = firstQuoted('customType', prefix);
  if (type === 'custom' || type === 'custom_message') {
    const tail = tailIdAndParent(truncatedSuffix);
    return {
      branchStatus: 'head-tail',
      type,
      id: tail.id,
      parentId: tail.parentId,
      customType,
    };
  }
  return {
    branchStatus: 'head-tail',
    type,
    id: firstQuoted('id', prefix),
    parentId: firstNullableQuoted('parentId', prefix),
    role: firstQuoted('role', prefix),
    customType,
  };
}

interface ActiveBranchTracker {
  parentById: Map<string, string | null>;
  lastEntryId: string | null;
  valid: boolean;
}

function applyEntry(
  scan: PiSessionJsonlScan,
  tracker: ActiveBranchTracker,
  line: string,
  truncatedSuffix?: string,
): void {
  const trimmed = stripTrailingCr(line);
  if (truncatedSuffix === undefined && trimmed.trim().length === 0) return;
  const cleanSuffix = truncatedSuffix === undefined ? undefined : stripTrailingCr(truncatedSuffix);
  const meta = extractEntryMeta(trimmed, cleanSuffix);
  if (meta.branchStatus === 'skip') return;
  if (meta.branchStatus === 'unreliable') {
    tracker.valid = false;
    return;
  }
  if (meta.type === 'session') {
    if (meta.version === 1) tracker.valid = false;
    return;
  }
  if (meta.type === 'message' && meta.role === 'user' && meta.id) {
    scan.userEntryIds.add(meta.id);
  }
  if (meta.customType === 'plan-mode' && typeof meta.planEnabled === 'boolean') {
    scan.lastPlanModeEnabled = meta.planEnabled;
  }
  if (!meta.id || meta.parentId === undefined || (meta.type === 'message' && !meta.role)) {
    tracker.valid = false;
  } else {
    tracker.parentById.set(meta.id, meta.parentId);
    tracker.lastEntryId = meta.id;
  }
}

function resolveActiveBranchUserEntryIds(scan: PiSessionJsonlScan, tracker: ActiveBranchTracker): string[] | null {
  if (!tracker.valid) return null;
  const reversed: string[] = [];
  const seen = new Set<string>();
  let cursor = tracker.lastEntryId;
  while (cursor !== null) {
    if (seen.has(cursor)) return null;
    const parent = tracker.parentById.get(cursor);
    if (parent === undefined) return null;
    seen.add(cursor);
    if (scan.userEntryIds.has(cursor)) reversed.push(cursor);
    cursor = parent;
  }
  return reversed.reverse();
}

export async function scanPiSessionJsonl(sessionFile: string): Promise<PiSessionJsonlScan | null> {
  return new Promise((resolve) => {
    const scan: PiSessionJsonlScan = {
      userEntryIds: new Set<string>(),
      lastPlanModeEnabled: null,
      activeBranchUserEntryIds: null,
    };
    const tracker: ActiveBranchTracker = {
      parentById: new Map<string, string | null>(),
      lastEntryId: null,
      valid: true,
    };
    const stream = createReadStream(sessionFile);
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    let prefix = '';
    let suffix = '';
    let skippingRestOfLine = false;
    let settled = false;

    const finish = (result: PiSessionJsonlScan | null): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const consumePrefixLine = (): void => {
      if (prefix.length === 0) return;
      applyEntry(scan, tracker, prefix, suffix);
      prefix = '';
      suffix = '';
    };

    const emitCompleteLines = (): void => {
      while (true) {
        if (skippingRestOfLine) {
          const newlineIndex = buffer.indexOf('\n');
          if (newlineIndex === -1) {
            suffix = appendRollingSuffix(suffix, buffer);
            buffer = '';
            return;
          }
          suffix = appendRollingSuffix(suffix, buffer.slice(0, newlineIndex));
          buffer = buffer.slice(newlineIndex + 1);
          skippingRestOfLine = false;
          consumePrefixLine();
          continue;
        }
        const newlineIndex = buffer.indexOf('\n');
        if (newlineIndex === -1) {
          if (buffer.length > MAX_FULL_LINE_CHARS) {
            prefix = buffer.slice(0, ENTRY_PREFIX_CHARS);
            suffix = buffer.slice(-ENTRY_SUFFIX_CHARS);
            buffer = '';
            skippingRestOfLine = true;
          }
          return;
        }
        applyEntry(scan, tracker, buffer.slice(0, newlineIndex));
        buffer = buffer.slice(newlineIndex + 1);
      }
    };

    stream.on('data', (chunk: Buffer | string) => {
      buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      emitCompleteLines();
    });
    stream.on('error', () => finish(null));
    stream.on('end', () => {
      buffer += decoder.end();
      emitCompleteLines();
      if (!skippingRestOfLine && buffer.length > 0) applyEntry(scan, tracker, buffer);
      else consumePrefixLine();
      scan.activeBranchUserEntryIds = resolveActiveBranchUserEntryIds(scan, tracker);
      finish(scan);
    });
  });
}
