import { isUtf8 } from 'node:buffer';
import { promises as fs } from 'node:fs';

import { isRecord } from './fork-jsonl-repair.js';
import { ensureResumeJsonlBackup } from './resume-jsonl-backup.js';

type JsonObject = Record<string, unknown>;

const MINTED_ID_RE = /^[A-Za-z][A-Za-z0-9_-]*_(\d+)$/;

const SUSPECT_ID_RE = /"(?:id|tool_use_id)"\s*:\s*"[A-Za-z][A-Za-z0-9_-]*_\d+"/;

export interface NormalizeClaudeJsonlToolIdsResult {
  text: string;
  changed: boolean;
  lineCount: number;
  skipped: boolean;
  dedupedBlockCount: number;
  offsetBlockCount: number;
  duplicateIdCount: number;
  keptMalformedTailLine: boolean;
}

function isToolUseBlock(block: unknown): block is JsonObject & { id: string } {
  return (
    isRecord(block) &&
    block.type === 'tool_use' &&
    typeof block.id === 'string' &&
    block.id.length > 0
  );
}

function isToolResultBlock(block: unknown): block is JsonObject & { tool_use_id: string } {
  return (
    isRecord(block) &&
    block.type === 'tool_result' &&
    typeof block.tool_use_id === 'string' &&
    block.tool_use_id.length > 0
  );
}

function messageContentBlocks(entry: JsonObject): JsonObject[] | null {
  const message = entry.message;
  if (!isRecord(message)) return null;
  const content = message.content;
  if (!Array.isArray(content)) return null;
  return content as JsonObject[];
}

function messageRole(entry: JsonObject): unknown {
  return isRecord(entry.message) ? entry.message.role : undefined;
}

function freeDupSuffix(id: string, used: ReadonlySet<string>): string {
  let k = 2;
  let candidate = `${id}_dup${k}`;
  while (used.has(candidate)) {
    k += 1;
    candidate = `${id}_dup${k}`;
  }
  return candidate;
}

function offsetMintedId(id: string, used: ReadonlySet<string>): string | null {
  const match = MINTED_ID_RE.exec(id);
  if (!match) return null;
  const digits = match[1];
  const name = id.slice(0, id.length - digits.length - 1);
  let xCount = 1;
  let candidate = `${name}_${'x'.repeat(xCount)}${digits}`;
  while (used.has(candidate)) {
    xCount += 1;
    candidate = `${name}_${'x'.repeat(xCount)}${digits}`;
  }
  return candidate;
}

export function normalizeClaudeJsonlToolIdsText(text: string): NormalizeClaudeJsonlToolIdsResult {
  const hadTrailingNewline = text.endsWith('\n');
  const rawLines = text.split('\n');
  if (hadTrailingNewline) rawLines.pop();
  const lineCount = rawLines.length;
  if (!SUSPECT_ID_RE.test(text)) {
    return {
      text,
      changed: false,
      lineCount,
      skipped: true,
      dedupedBlockCount: 0,
      offsetBlockCount: 0,
      duplicateIdCount: 0,
      keptMalformedTailLine: false,
    };
  }
  const entries: JsonObject[] = [];
  let keptMalformedTailLine = false;
  rawLines.forEach((line, index) => {
    try {
      entries.push(JSON.parse(line) as JsonObject);
    } catch (err) {
      if (index === rawLines.length - 1) {
        keptMalformedTailLine = true;
        entries.push({ __malformedTailLine: line });
        return;
      }
      throw new Error(
        `tool id normalize: JSONL parse error at line ${index + 1} (length ${line.length})`,
        { cause: err },
      );
    }
  });

  const usedIds = new Set<string>();
  for (const entry of entries) {
    for (const block of messageContentBlocks(entry) ?? []) {
      if (isToolUseBlock(block)) usedIds.add(block.id);
      else if (isToolResultBlock(block)) usedIds.add(block.tool_use_id);
    }
  }

  const changedLineIndexes = new Set<number>();
  let dedupedBlockCount = 0;
  let offsetBlockCount = 0;
  let duplicateIdCount = 0;
  const callSeen = new Map<string, number>();
  const parentKeyOf = (entry: JsonObject): string | undefined => {
    const p = entry.parent_tool_use_id ?? entry.parentUuid;
    return typeof p === 'string' && p ? p : undefined;
  };
  const openCalls = new Map<string, Array<{ originalId: string; finalId: string; batch: number; parentKey?: string }>>();
  let lastAssistantBatch = -1;
  const firstFinalByOriginal = new Map<string, string>();
  const occurrenceByOriginal = new Map<string, Array<{ line: number; finalId: string }>>();
  entries.forEach((entry, index) => {
    const blocks = messageContentBlocks(entry);
    if (!blocks) return;
    const role = messageRole(entry);
    let lineChanged = false;
    for (const block of blocks) {
      if (role === 'assistant' && isToolUseBlock(block)) {
        lastAssistantBatch = index;
        const originalId = block.id;
        const n = (callSeen.get(originalId) ?? 0) + 1;
        callSeen.set(originalId, n);
        if (n === 2) duplicateIdCount += 1;
        let finalId = originalId;
        if (n >= 2) {
          finalId = freeDupSuffix(originalId, usedIds);
          usedIds.add(finalId);
          block.id = finalId;
          dedupedBlockCount += 1;
          lineChanged = true;
        }
        const offset = offsetMintedId(finalId, usedIds);
        if (offset !== null) {
          usedIds.add(offset);
          block.id = offset;
          finalId = offset;
          offsetBlockCount += 1;
          lineChanged = true;
        }
        if (!firstFinalByOriginal.has(originalId)) firstFinalByOriginal.set(originalId, finalId);
        let occ = occurrenceByOriginal.get(originalId);
        if (!occ) {
          occ = [];
          occurrenceByOriginal.set(originalId, occ);
        }
        occ.push({ line: index, finalId });
        let stack = openCalls.get(originalId);
        if (!stack) {
          stack = [];
          openCalls.set(originalId, stack);
        }
        stack.push({ originalId, finalId, batch: index, parentKey: parentKeyOf(entry) });
      } else if (role === 'user' && isToolResultBlock(block)) {
        const originalId = block.tool_use_id;
        const stack = openCalls.get(originalId);
        let matched: { originalId: string; finalId: string; batch: number; parentKey?: string } | undefined;
        if (stack) {
          const resultParent = parentKeyOf(entry);
          const sameParent = resultParent !== undefined
            ? stack.filter((c) => c.parentKey === resultParent)
            : stack;
          const candidates = sameParent.length > 0 ? sameParent : stack;
          if (resultParent !== undefined && sameParent.length > 0) {
            const sameBatch = sameParent.filter((c) => c.batch === lastAssistantBatch);
            matched = sameBatch.length > 0 ? sameBatch[0] : sameParent[sameParent.length - 1];
          } else {
            const batchMatch = candidates.find((c) => c.batch === lastAssistantBatch);
            matched = batchMatch ?? candidates[candidates.length - 1];
          }
          stack.splice(stack.indexOf(matched), 1);
        }
        const inherited = matched?.finalId ?? firstFinalByOriginal.get(originalId);
        if (inherited !== undefined) {
          if (inherited !== originalId) {
            block.tool_use_id = inherited;
            if (matched && matched.finalId !== matched.originalId && matched.finalId.includes('_dup')) {
              dedupedBlockCount += 1;
            } else {
              offsetBlockCount += 1;
            }
            lineChanged = true;
          }
        } else {
          const offset = offsetMintedId(originalId, usedIds);
          if (offset !== null) {
            usedIds.add(offset);
            block.tool_use_id = offset;
            offsetBlockCount += 1;
            lineChanged = true;
          }
        }
      }
    }
    if (lineChanged) changedLineIndexes.add(index);
  });

  if (occurrenceByOriginal.size > 0) {
    const occPtr = new Map<string, number>();
    const childRef = new Map<string, Map<string, string>>();
    const childKeyOf = (entry: JsonObject): string | undefined => {
      if (typeof entry.task_id === 'string' && entry.task_id) return `task:${entry.task_id}`;
      if (typeof entry.uuid === 'string' && entry.uuid) return `uuid:${entry.uuid}`;
      return undefined;
    };
    const resolveOccurrence = (val: string, index: number): string | undefined => {
      const occs = occurrenceByOriginal.get(val);
      if (!occs || occs.length === 0) return undefined;
      let ptr = occPtr.get(val) ?? -1;
      if (
        ptr >= 0 &&
        ptr + 1 < occs.length &&
        occs[ptr].line === occs[ptr + 1].line &&
        occs[ptr + 1].line < index
      ) {
        ptr += 1;
      } else {
        let next = ptr + 1;
        while (next < occs.length && occs[next].line < index) {
          ptr = next;
          while (next + 1 < occs.length && occs[next + 1].line === occs[next].line) next += 1;
          next += 1;
        }
      }
      occPtr.set(val, ptr);
      return ptr < 0 ? undefined : occs[ptr].finalId;
    };
    const aheadPtr = new Map<string, number>();
    const resolveAhead = (val: string, index: number): string | undefined => {
      const occs = occurrenceByOriginal.get(val);
      if (!occs || occs.length === 0) return undefined;
      const start = (aheadPtr.get(val) ?? -1) + 1;
      for (let i = start; i < occs.length; i += 1) {
        if (occs[i].line >= index) {
          aheadPtr.set(val, i);
          return occs[i].finalId;
        }
      }
      if (start < occs.length) {
        aheadPtr.set(val, start);
        return occs[start].finalId;
      }
      return occs[occs.length - 1].finalId;
    };
    const resolveLastFuture = (val: string, index: number): string | undefined => {
      const occs = occurrenceByOriginal.get(val);
      if (!occs || occs.length === 0) return undefined;
      let lastFuture: { line: number; finalId: string } | undefined;
      for (let i = 0; i < occs.length; i += 1) {
        if (occs[i].line >= index) lastFuture = occs[i];
      }
      if (lastFuture) return lastFuture.finalId;
      return occs[occs.length - 1].finalId;
    };
    const resolveForEntry = (entry: JsonObject, val: string, index: number): string | undefined => {
      const key = childKeyOf(entry);
      if (key !== undefined) {
        let m = childRef.get(key);
        if (m) {
          const cached = m.get(val);
          if (cached !== undefined) return cached;
        }
        const mapped = resolveOccurrence(val, index) ?? resolveAhead(val, index);
        if (mapped !== undefined) {
          if (!m) {
            m = new Map();
            childRef.set(key, m);
          }
          m.set(val, mapped);
        }
        return mapped;
      }
      return resolveOccurrence(val, index) ?? resolveAhead(val, index);
    };
    const resolveSummaryItems = (arr: unknown[], index: number): Array<string | undefined> => {
      const arrCount = new Map<string, number>();
      for (const item of arr) {
        if (typeof item !== 'string') continue;
        arrCount.set(item, (arrCount.get(item) ?? 0) + 1);
      }
      const consumed = new Map<string, number>();
      const out: Array<string | undefined> = [];
      for (const item of arr) {
        if (typeof item !== 'string') {
          out.push(undefined);
          continue;
        }
        const occs = occurrenceByOriginal.get(item);
        if (!occs || occs.length === 0) {
          out.push(undefined);
          continue;
        }
        const eligible = occs.filter((o) => o.line < index);
        if (eligible.length === 0) {
          out.push(undefined);
          continue;
        }
        const totalForId = arrCount.get(item) ?? 0;
        const k = consumed.get(item) ?? 0;
        consumed.set(item, k + 1);
        const offset = eligible.length - totalForId;
        const idx = offset + k;
        out.push(idx >= 0 && idx < eligible.length ? eligible[idx].finalId : eligible[eligible.length - 1].finalId);
      }
      return out;
    };
    entries.forEach((entry, index) => {
      let entryChanged = false;
      const entryRef = new Map<string, string>();
      const resolveField = (val: string): string | undefined => {
        const cached = entryRef.get(val);
        if (cached !== undefined) return cached;
        const mapped = resolveForEntry(entry, val, index);
        if (mapped !== undefined) entryRef.set(val, mapped);
        return mapped;
      };
      for (const field of ['parent_tool_use_id', 'tool_use_id'] as const) {
        const val = entry[field];
        if (typeof val !== 'string') continue;
        const mapped = resolveField(val);
        if (mapped !== undefined && mapped !== val) {
          entry[field] = mapped;
          entryChanged = true;
        }
      }
      const arr = entry.preceding_tool_use_ids;
      if (Array.isArray(arr) && arr.length > 0) {
        const mappedItems = resolveSummaryItems(arr, index);
        for (let i = 0; i < arr.length; i += 1) {
          const mapped = mappedItems[i];
          const item = arr[i];
          if (typeof item !== 'string' || mapped === undefined || mapped === item) continue;
          arr[i] = mapped;
          entryChanged = true;
        }
      }
      const evt = entry.event;
      if (isRecord(evt) && evt.type === 'content_block_start') {
        const cb = evt.content_block;
        if (isRecord(cb) && cb.type === 'tool_use' && typeof cb.id === 'string' && cb.id.length > 0) {
          const mapped = typeof entry.parent_tool_use_id === 'string' && entry.parent_tool_use_id
            ? resolveLastFuture(cb.id, index)
            : resolveAhead(cb.id, index);
          if (mapped !== undefined && mapped !== cb.id) {
            cb.id = mapped;
            entryChanged = true;
          }
        }
      }
      if (entryChanged) changedLineIndexes.add(index);
    });
  }

  const changed = changedLineIndexes.size > 0;
  const nextText = changed
    ? `${entries
      .map((entry, index) => (changedLineIndexes.has(index) ? JSON.stringify(entry) : rawLines[index]))
      .join('\n')}${hadTrailingNewline ? '\n' : ''}`
    : text;

  return {
    text: nextText,
    changed,
    lineCount: entries.length,
    skipped: false,
    dedupedBlockCount,
    offsetBlockCount,
    duplicateIdCount,
    keptMalformedTailLine,
  };
}

export interface NormalizeClaudeSessionJsonlToolIdsResult
  extends Omit<NormalizeClaudeJsonlToolIdsResult, 'text'> {
  filePath: string;
  backupPath?: string;
}

export async function normalizeClaudeSessionJsonlToolIds(
  filePath: string,
): Promise<NormalizeClaudeSessionJsonlToolIdsResult> {
  const original = await fs.readFile(filePath).then(bytes => isUtf8(bytes) ? bytes.toString('utf8') : bytes);
  const { text, ...normalized } = normalizeClaudeJsonlToolIdsText(original.toString());
  let backupPath: string | undefined;
  let recoveredFromBackup = false;
  if (normalized.changed) {
    const originalMode = (await fs.stat(filePath)).mode & 0o777;
    backupPath = await ensureResumeJsonlBackup(filePath, original, originalMode);
    const tmpPath = `${filePath}.normalize-${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`;
    await fs.writeFile(tmpPath, text, { encoding: 'utf8', mode: originalMode });
    await fs.chmod(tmpPath, originalMode).catch(() => undefined);
    try {
      await fs.rename(tmpPath, filePath);
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST' || code === 'EPERM' || code === 'EACCES') {
        try {
          await fs.rm(filePath, { force: true });
          await fs.rename(tmpPath, filePath);
        } catch (fallbackErr) {
          await fs.rm(tmpPath, { force: true }).catch(() => undefined);
          if (backupPath) {
            try {
              await fs.copyFile(backupPath, filePath);
              await fs.chmod(filePath, originalMode).catch(() => undefined);
              recoveredFromBackup = true;
            } catch {
            }
          }
          if (!recoveredFromBackup) {
            await fs
              .writeFile(filePath, original, { mode: originalMode })
              .catch(() => undefined);
            await fs.chmod(filePath, originalMode).catch(() => undefined);
            throw fallbackErr;
          }
        }
      } else {
        await fs.rm(tmpPath, { force: true }).catch(() => undefined);
        throw renameErr;
      }
    }
  }
  return {
    filePath,
    ...normalized,
    changed: normalized.changed && !recoveredFromBackup,
    ...(backupPath ? { backupPath } : {}),
  };
}
