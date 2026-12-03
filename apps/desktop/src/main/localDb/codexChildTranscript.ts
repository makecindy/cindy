// Read only public items attributed to this child. A forked rollout also contains
// its parent's private instructions and conversation, sometimes several metadata records.
import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import type {
  SubagentTranscriptEntry,
  SubagentTranscriptPageResponse,
} from '@cindy/maker-shared/subagent-workspace';

import { codexSubagentItem } from '@cindy/maker-shared/codex-subagent-item';
import { redactToolInputForUntrustedBoundary } from '../toolInputRedaction.js';

export type CodexChildStorage = (parent: string, id: string) => Promise<{ rolloutPath?: string } | undefined>;

const lineLimit = 2 * 1024 * 1024;
const pageReadBudget = 8 * 1024 * 1024;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
type RecordValue = Record<string, unknown>;
function record(value: unknown): RecordValue {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as RecordValue) : {};
}
function parse(line: string): RecordValue {
  try {
    return record(JSON.parse(line));
  } catch {
    return {};
  }
}
// Preserve byte offsets across partial writes, CRLF, and UTF-8 chunk boundaries.
// Skip oversized lines without retaining their contents in memory.
async function* lines(file: FileHandle, offset: number, size: number) {
  if (offset >= size) return;
  let chunks: Buffer[] = [];
  let bytes = 0;
  const stream = file.createReadStream({ start: offset, end: size - 1, autoClose: false });
  try {
    for await (const chunk of stream) {
      const buffer = chunk as Buffer;
      let from = 0;
      while (from < buffer.length) {
        const lf = buffer.indexOf(10, from);
        const end = lf < 0 ? buffer.length : lf;
        const piece = buffer.subarray(from, end);
        bytes += piece.length;
        if (bytes <= lineLimit) chunks.push(piece);
        if (lf < 0) break;
        offset += bytes + 1;
        yield { next: offset, line: bytes <= lineLimit ? Buffer.concat(chunks, bytes).toString('utf8') : '' };
        bytes = 0;
        chunks = [];
        from = lf + 1;
      }
    }
  } finally {
    stream.destroy();
  }
}

function itemEntry(row: RecordValue, childId: string, sequence: number): SubagentTranscriptEntry | undefined {
  const event = record(row.payload);
  if (
    row.type !== 'event_msg' ||
    event.thread_id !== childId ||
    (event.type !== 'item_started' && event.type !== 'item_completed')
  )
    return;
  const entry = codexSubagentItem(
    record(event.item),
    childId,
    event.type === 'item_completed',
    Date.parse(String(row.timestamp)) || 0,
  );
  if (!entry) return;
  if (entry.toolInputJson) {
    try {
      entry.toolInputJson = JSON.stringify(
        redactToolInputForUntrustedBoundary(entry.toolName ?? '', JSON.parse(entry.toolInputJson)),
      );
    } catch {
      delete entry.toolInputJson;
    }
  }
  return { ...entry, sequence };
}

async function readChild(path: string, childId: string, parent: string, start: number, limit: number) {
  let file: FileHandle;
  try {
    file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (['ENOENT', 'ELOOP', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
    throw error;
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return;
    // Use positional reads for the metadata so the cursor never gets to choose
    // which record establishes ownership, including on a tail read.
    const chunks: Buffer[] = [];
    let filled = 0;
    let newline = -1;
    while (filled < Math.min(stat.size, lineLimit)) {
      const chunk = Buffer.allocUnsafe(Math.min(65536, stat.size - filled, lineLimit - filled));
      const { bytesRead } = await file.read(chunk, 0, chunk.length, filled);
      if (!bytesRead) break;
      const part = chunk.subarray(0, bytesRead);
      const lf = part.indexOf(10);
      chunks.push(lf < 0 ? part : part.subarray(0, lf));
      if (lf >= 0) {
        newline = filled + lf;
        break;
      }
      filled += bytesRead;
    }
    if (newline < 0) return;
    const head = parse(Buffer.concat(chunks, newline).toString('utf8'));
    const meta = record(head.payload);
    const spawn = record(record(record(meta.source).subagent).thread_spawn);
    if (
      head.type !== 'session_meta' ||
      meta.id !== childId ||
      (spawn.parent_thread_id ?? meta.parent_thread_id) !== parent
    )
      return;
    const title =
      typeof meta.agent_path === 'string' ? meta.agent_path.split('/').filter(Boolean).at(-1) : undefined;
    if (limit === 0) return { entries: [], offset: newline + 1, more: false, title };
    if (start > stat.size) throw new Error('Codex transcript cursor expired');
    if (start) {
      const previous = Buffer.alloc(1);
      await file.read(previous, 0, 1, start - 1);
      if (previous[0] !== 10) throw new Error('Invalid Codex transcript cursor');
    }
    let offset = Math.max(start, newline + 1);
    const entries: SubagentTranscriptEntry[] = [];
    let more = false;
    for await (const { line, next } of lines(file, offset, stat.size)) {
      if (
        entries.length >= limit ||
        (next - start > pageReadBudget && offset > Math.max(start, newline + 1))
      ) {
        more = true;
        break;
      }
      const entry = itemEntry(parse(line), childId, offset);
      if (entry) entries.push(entry);
      offset = next;
    }
    return { entries, offset, more, title };
  } finally {
    await file.close();
  }
}

export async function describeCodexChild(locate: CodexChildStorage, parent: string, childId: string) {
  if (!uuid.test(parent) || !uuid.test(childId)) return;
  const storage = await locate(parent, childId);
  if (!storage?.rolloutPath) return;
  const head = await readChild(storage.rolloutPath, childId, parent, 0, 0);
  return head && { id: childId, title: head.title ?? childId };
}

export async function readCodexChildTranscript(
  locate: CodexChildStorage,
  parent: string,
  childIds: string[],
  cursor?: string,
  limit = 50,
): Promise<SubagentTranscriptPageResponse> {
  const positions = cursor ? record(JSON.parse(cursor)) : {};
  const entries: SubagentTranscriptEntry[] = [];
  let supported = false;
  let more = false;
  for (const id of childIds.filter((id) => uuid.test(id))) {
    if (entries.length >= limit) {
      more = true;
      break;
    }
    const start = positions[id] ?? 0;
    if (typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0)
      throw new Error('Invalid transcript cursor');
    const storage = await locate(parent, id);
    if (!storage?.rolloutPath) continue;
    const read = await readChild(storage.rolloutPath, id, parent, start, limit - entries.length);
    if (!read) continue;
    supported = true;
    positions[id] = read.offset;
    entries.push(...read.entries);
    more ||= read.more;
  }
  const next = JSON.stringify(positions);
  return {
    supported,
    entries,
    ...(more ? { nextCursor: next } : {}),
    ...(supported ? { tailCursor: next } : {}),
  };
}
