import { createReadStream } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

const ENTRY_PREFIX_CHARS = 4096;

export interface PiSessionJsonlScan {
  userEntryIds: Set<string>;
  lastPlanModeEnabled: boolean | null;
  activeBranchUserEntryIds: string[] | null;
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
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

function extractEntryMeta(line: string): {
  type?: string;
  version?: number;
  id?: string;
  parentId?: string | null;
  role?: string;
  customType?: string;
  planEnabled?: boolean;
} {
  const prefix = line.length > ENTRY_PREFIX_CHARS ? line.slice(0, ENTRY_PREFIX_CHARS) : line;
  if (line.length <= 64 * 1024) {
    try {
      const entry = recordOf(JSON.parse(line));
      if (!entry) return {};
      const message = recordOf(entry.message);
      const data = recordOf(entry.data);
      return {
        type: typeof entry.type === 'string' ? entry.type : undefined,
        version: typeof entry.version === 'number' ? entry.version : undefined,
        id: typeof entry.id === 'string' ? entry.id : undefined,
        parentId: entry.parentId === null || typeof entry.parentId === 'string' ? entry.parentId : undefined,
        role: typeof message?.role === 'string' ? message.role : undefined,
        customType: typeof entry.customType === 'string' ? entry.customType : undefined,
        planEnabled: typeof data?.enabled === 'boolean' ? data.enabled : undefined,
      };
    } catch {
    }
  }
  return {
    type: firstQuoted('type', prefix),
    id: firstQuoted('id', prefix),
    parentId: firstNullableQuoted('parentId', prefix),
    role: firstQuoted('role', prefix),
    customType: firstQuoted('customType', prefix),
  };
}

interface ActiveBranchTracker {
  parentById: Map<string, string | null>;
  lastEntryId: string | null;
  valid: boolean;
}

function applyEntry(scan: PiSessionJsonlScan, tracker: ActiveBranchTracker, line: string): void {
  const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line;
  if (trimmed.length === 0) return;
  const meta = extractEntryMeta(trimmed);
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
  while (cursor && !seen.has(cursor)) {
    const parent = tracker.parentById.get(cursor);
    if (parent === undefined) break;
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
    let skippingRestOfLine = false;
    let settled = false;

    const finish = (result: PiSessionJsonlScan | null): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const consumePrefixLine = (): void => {
      if (prefix.length === 0) return;
      applyEntry(scan, tracker, prefix);
      prefix = '';
    };

    const emitCompleteLines = (): void => {
      while (true) {
        if (skippingRestOfLine) {
          const newlineIndex = buffer.indexOf('\n');
          if (newlineIndex === -1) {
            buffer = '';
            return;
          }
          buffer = buffer.slice(newlineIndex + 1);
          skippingRestOfLine = false;
          consumePrefixLine();
          continue;
        }
        const newlineIndex = buffer.indexOf('\n');
        if (newlineIndex === -1) {
          if (buffer.length > ENTRY_PREFIX_CHARS) {
            prefix = buffer.slice(0, ENTRY_PREFIX_CHARS);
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
