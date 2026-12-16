import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile';

function invalid(): never {
  throw new Error('Incomplete native team fork checkpoint');
}

export async function nativePrefixFile(file: string) {
  if ((await fs.realpath(file)) !== file) invalid();
  const bytes = await readBoundedFileNoFollow(file, 64 * 1024 * 1024, {
    rejectHardLinks: true,
    nonBlocking: true,
  });
  if (!bytes) invalid();
  return bytes.toString('utf8').split('\n').filter(Boolean);
}

export async function materializeCodexForkHistory(
  lines: string[],
  thread: string,
  cwd: string,
  readParent: (thread: string) => Promise<string[]>,
) {
  const layers: string[][] = [];
  const seen = new Set<string>();
  let current = lines;
  let id = thread;
  let total = 0;
  while (true) {
    if (seen.has(id) || seen.size >= 16) invalid();
    seen.add(id);
    const header = JSON.parse(current[0] ?? 'null');
    if (
      header?.type !== 'session_meta' ||
      header.payload?.id !== id ||
      header.payload.cwd !== cwd ||
      header.payload.parent_thread_id ||
      header.payload.source?.subagent
    )
      invalid();
    total += current.reduce((n, line) => n + Buffer.byteLength(line) + 1, 0);
    if (total > 64 * 1024 * 1024) invalid();
    layers.push(current);
    const base = header.payload.history_base;
    if (!base) break;
    if (
      !/^[a-f0-9-]{36}$/.test(base.thread_id) ||
      header.payload.forked_from_id !== base.thread_id ||
      !Number.isSafeInteger(base.end_byte_offset) ||
      base.end_byte_offset <= 0 ||
      !Number.isSafeInteger(base.end_ordinal_exclusive) ||
      header.ordinal !== base.end_ordinal_exclusive
    )
      invalid();
    id = base.thread_id;
    const parent = await readParent(id);
    let bytes = 0,
      count = 0;
    while (count < parent.length && bytes < base.end_byte_offset)
      bytes += Buffer.byteLength(parent[count++]!) + 1;
    if (
      bytes !== base.end_byte_offset ||
      JSON.parse(parent[count - 1]!).ordinal + 1 !== base.end_ordinal_exclusive
    )
      invalid();
    current = parent.slice(0, count);
  }
  if (layers.length === 1) return lines;
  const childHeader = JSON.parse(lines[0]!);
  delete childHeader.payload.history_base;
  delete childHeader.payload.forked_from_id;
  childHeader.ordinal = 0;
  const merged = [JSON.stringify(childHeader)];
  for (const layer of layers.reverse()) {
    const first = JSON.parse(layer[0]!).ordinal;
    for (let i = 1; i < layer.length; i++) {
      const row = JSON.parse(layer[i]!);
      if (!Number.isSafeInteger(first) || row.ordinal !== first + i || row.type === 'session_meta') invalid();
      merged.push(JSON.stringify({ ...row, ordinal: merged.length }));
    }
  }
  return merged;
}

export function codexForkPrefix(lines: string[], thread: string, turn: string, cwd: string) {
  const nativeId = randomUUID();
  const out: string[] = [];
  let active: string | undefined;
  for (const line of lines) {
    const row = JSON.parse(line);
    const p = row.payload;
    if (!p || (row.ordinal !== undefined && row.ordinal !== out.length)) invalid();
    if (!out.length) {
      if (
        row.type !== 'session_meta' ||
        p.id !== thread ||
        p.cwd !== cwd ||
        p.history_base ||
        p.parent_thread_id ||
        p.source?.subagent ||
        (p.session_id && p.session_id !== thread)
      )
        invalid();
      const meta = { ...p, id: nativeId, ...(p.session_id ? { session_id: nativeId } : {}) };
      delete meta.forked_from_id;
      out.push(JSON.stringify({ ...row, payload: meta }));
      continue;
    }
    if (row.type === 'session_meta' || (row.type === 'event_msg' && p.type === 'thread_rolled_back'))
      invalid();
    if (row.type === 'event_msg' && (p.type === 'task_started' || p.type === 'turn_started'))
      active = p.turn_id;
    if (row.type === 'turn_context' && p.turn_id) active = p.turn_id;
    out.push(line);
    if (
      row.type === 'event_msg' &&
      ['task_complete', 'turn_complete'].includes(p.type) &&
      p.turn_id === turn &&
      active === turn
    ) {
      return { nativeId, bytes: out.join('\n') + '\n', uuidMap: [] as Array<[string, string]> };
    }
  }
  return invalid();
}

export function piForkPrefix(
  lines: string[],
  anchor: { uuid?: string | null; piTimestamp?: number | null },
  cwd: string,
  directory: string,
) {
  const header = JSON.parse(lines[0] ?? 'null');
  if (header?.type !== 'session' || header.version !== 3 || header.cwd !== cwd || !header.id) invalid();
  const entries = new Map<string, { line: string; parent: string | null }>();
  const matches: string[] = [];
  for (const line of lines.slice(1)) {
    const entry = JSON.parse(line);
    if (!entry.id || entries.has(entry.id) || !(entry.parentId === null || entries.has(entry.parentId)))
      invalid();
    entries.set(entry.id, { line, parent: entry.parentId });
    if (
      entry.type === 'message' &&
      entry.message?.role === 'assistant' &&
      entry.message.stopReason === 'stop' &&
      (Number.isSafeInteger(anchor.piTimestamp)
        ? entry.message.timestamp === anchor.piTimestamp
        : Boolean(anchor.uuid) && entry.id === anchor.uuid)
    )
      matches.push(entry.id);
  }
  if (matches.length !== 1) invalid();
  const chain: string[] = [];
  let id: string | null = matches[0]!;
  while (id) {
    const entry: { line: string; parent: string | null } = entries.get(id)!;
    chain.push(entry.line);
    id = entry.parent;
  }
  const child = randomUUID();
  const nativeId = path.join(directory, child + '.jsonl');
  const { parentSession: _parent, ...metadata } = header;
  return {
    nativeId,
    bytes: [JSON.stringify({ ...metadata, id: child }), ...chain.reverse()].join('\n') + '\n',
    uuidMap: [] as Array<[string, string]>,
  };
}
