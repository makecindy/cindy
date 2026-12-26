import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';

import { isRecord } from './fork-jsonl-repair.js';
import {
  BufferedHandleWriter,
  forEachHandleLine,
  replaceFileFromTemp,
  scanHandleForPattern,
} from './jsonl-file-stream.js';
import { ensureResumeJsonlBackupFromHandle } from './resume-jsonl-backup.js';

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

interface ToolBlockDescriptor {
  blockIndex: number;
  kind: 'tool_use' | 'tool_result';
  id: string;
  resultSignature?: string;
}

interface ToolBlockLineSummary {
  lineIndex: number;
  role: unknown;
  uuid?: string;
  sourceToolAssistantUuid?: string;
  parentKey?: string;
  blocks: ToolBlockDescriptor[];
}

interface ResolvedToolIdTarget {
  finalId: string;
  deduped: boolean;
}

interface OpenToolCall extends ResolvedToolIdTarget {
  originalId: string;
  batch: number;
  parentKey?: string;
  assistantUuid?: string;
}

interface AssistantCallRecord extends ResolvedToolIdTarget {
  batch: number;
  resultSignatures?: Set<string>;
}

interface RecordedUserResultGroup {
  batch: number;
  entries: ResolvedToolIdTarget[];
}

interface RefLineSummary {
  lineIndex: number;
  childKey?: string;
  parentToolUseId?: string;
  toolUseId?: string;
  precedingToolUseIds?: Array<string | undefined>;
  eventContentBlockId?: string;
}

interface LineNormalizationEdit {
  blockEdits?: Array<{ blockIndex: number; field: 'id' | 'tool_use_id'; value: string }>;
  parentToolUseId?: string;
  toolUseId?: string;
  precedingToolUseIds?: Array<{ index: number; value: string }>;
  eventContentBlockId?: string;
}

interface ToolIdNormalizationPlan {
  editsByLine: Map<number, LineNormalizationEdit>;
  dedupedBlockCount: number;
  offsetBlockCount: number;
  duplicateIdCount: number;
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

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function toolResultSignature(block: JsonObject): string {
  const content = block.content;
  const encoded = typeof content === 'string' ? content : JSON.stringify(content ?? null);
  const hash = createHash('sha256');
  hash.update(block.is_error === true ? '1\0' : '0\0');
  hash.update(encoded);
  return hash.digest('hex');
}

function parentKeyOf(entry: JsonObject): string | undefined {
  return nonEmptyString(entry.parent_tool_use_id) ?? nonEmptyString(entry.parentUuid);
}

function childKeyOf(entry: JsonObject): string | undefined {
  if (typeof entry.task_id === 'string' && entry.task_id) return `task:${entry.task_id}`;
  if (typeof entry.uuid === 'string' && entry.uuid) return `uuid:${entry.uuid}`;
  return undefined;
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
  if (name === 'call') return null;
  let xCount = 1;
  let candidate = `${name}_${'x'.repeat(xCount)}${digits}`;
  while (used.has(candidate)) {
    xCount += 1;
    candidate = `${name}_${'x'.repeat(xCount)}${digits}`;
  }
  return candidate;
}

function collectLineMetadata(
  entry: JsonObject,
  lineIndex: number,
  usedIds: Set<string>,
  toolBlockLines: ToolBlockLineSummary[],
  refLines: RefLineSummary[],
): void {
  const blocks = messageContentBlocks(entry);
  if (blocks) {
    const extractedBlocks: ToolBlockDescriptor[] = [];
    for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
      const block = blocks[blockIndex];
      if (isToolUseBlock(block)) {
        usedIds.add(block.id);
        extractedBlocks.push({ blockIndex, kind: 'tool_use', id: block.id });
      } else if (isToolResultBlock(block)) {
        usedIds.add(block.tool_use_id);
        extractedBlocks.push({
          blockIndex,
          kind: 'tool_result',
          id: block.tool_use_id,
          resultSignature: toolResultSignature(block),
        });
      }
    }
    if (extractedBlocks.length > 0) {
      toolBlockLines.push({
        lineIndex,
        role: messageRole(entry),
        uuid: nonEmptyString(entry.uuid),
        sourceToolAssistantUuid: nonEmptyString(entry.sourceToolAssistantUUID),
        parentKey: parentKeyOf(entry),
        blocks: extractedBlocks,
      });
    }
  }

  const parentToolUseId = typeof entry.parent_tool_use_id === 'string' ? entry.parent_tool_use_id : undefined;
  const toolUseId = typeof entry.tool_use_id === 'string' ? entry.tool_use_id : undefined;
  const rawPreceding = entry.preceding_tool_use_ids;
  const precedingToolUseIds = Array.isArray(rawPreceding) && rawPreceding.length > 0
    ? rawPreceding.map((item) => (typeof item === 'string' ? item : undefined))
    : undefined;
  let eventContentBlockId: string | undefined;
  const evt = entry.event;
  if (isRecord(evt) && evt.type === 'content_block_start') {
    const cb = evt.content_block;
    if (isRecord(cb) && cb.type === 'tool_use' && typeof cb.id === 'string' && cb.id.length > 0) {
      eventContentBlockId = cb.id;
    }
  }
  if (
    parentToolUseId !== undefined ||
    toolUseId !== undefined ||
    precedingToolUseIds !== undefined ||
    eventContentBlockId !== undefined
  ) {
    refLines.push({
      lineIndex,
      childKey: childKeyOf(entry),
      parentToolUseId,
      toolUseId,
      precedingToolUseIds,
      eventContentBlockId,
    });
  }
}

function getOrCreateLineEdit(
  editsByLine: Map<number, LineNormalizationEdit>,
  lineIndex: number,
): LineNormalizationEdit {
  let edit = editsByLine.get(lineIndex);
  if (!edit) {
    edit = {};
    editsByLine.set(lineIndex, edit);
  }
  return edit;
}

function planToolIdNormalization(
  usedIds: Set<string>,
  toolBlockLines: ToolBlockLineSummary[],
  refLines: RefLineSummary[],
): ToolIdNormalizationPlan {
  const editsByLine = new Map<number, LineNormalizationEdit>();
  let dedupedBlockCount = 0;
  let offsetBlockCount = 0;
  let duplicateIdCount = 0;
  const callSeen = new Map<string, number>();
  const openCalls = new Map<string, OpenToolCall[]>();
  const callsByAssistantUuid = new Map<string, Map<string, AssistantCallRecord[]>>();
  const resolvedUserResults = new Map<string, RecordedUserResultGroup>();
  let lastAssistantBatch = -1;
  const firstFinalByOriginal = new Map<string, string>();
  const occurrenceByOriginal = new Map<string, Array<{ line: number; finalId: string }>>();

  for (const line of toolBlockLines) {
    const index = line.lineIndex;
    const role = line.role;
    const blockEdits: Array<{ blockIndex: number; field: 'id' | 'tool_use_id'; value: string }> = [];
    let resultCountByOriginal: Map<string, number> | undefined;
    let resultOrdinalByOriginal: Map<string, number> | undefined;
    let lineRecordedByOriginal: Map<string, ResolvedToolIdTarget[]> | undefined;
    if (role === 'user' && line.sourceToolAssistantUuid !== undefined) {
      resultCountByOriginal = new Map();
      resultOrdinalByOriginal = new Map();
      for (const block of line.blocks) {
        if (block.kind === 'tool_result') {
          resultCountByOriginal.set(block.id, (resultCountByOriginal.get(block.id) ?? 0) + 1);
        }
      }
    }
    for (const block of line.blocks) {
      if (role === 'assistant' && block.kind === 'tool_use') {
        lastAssistantBatch = index;
        const originalId = block.id;
        const n = (callSeen.get(originalId) ?? 0) + 1;
        callSeen.set(originalId, n);
        if (n === 2) duplicateIdCount += 1;
        let finalId = originalId;
        let blockChanged = false;
        let isDeduped = false;
        if (n >= 2) {
          finalId = freeDupSuffix(originalId, usedIds);
          usedIds.add(finalId);
          dedupedBlockCount += 1;
          blockChanged = true;
          isDeduped = true;
        }
        const offset = offsetMintedId(finalId, usedIds);
        if (offset !== null) {
          usedIds.add(offset);
          finalId = offset;
          offsetBlockCount += 1;
          blockChanged = true;
        }
        if (blockChanged) {
          blockEdits.push({ blockIndex: block.blockIndex, field: 'id', value: finalId });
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
        stack.push({
          originalId,
          finalId,
          deduped: isDeduped,
          batch: index,
          parentKey: line.parentKey,
          assistantUuid: line.uuid,
        });
        if (line.uuid !== undefined) {
          let byOriginal = callsByAssistantUuid.get(line.uuid);
          if (!byOriginal) {
            byOriginal = new Map();
            callsByAssistantUuid.set(line.uuid, byOriginal);
          }
          let records = byOriginal.get(originalId);
          if (!records || (records.length > 0 && records[0].batch !== index)) {
            records = [];
            byOriginal.set(originalId, records);
          }
          records.push({ finalId, deduped: isDeduped, batch: index });
        }
      } else if (role === 'user' && block.kind === 'tool_result') {
        const originalId = block.id;
        const sourceAssistantUuid = line.sourceToolAssistantUuid;
        const sourceCalls = sourceAssistantUuid !== undefined
          ? callsByAssistantUuid.get(sourceAssistantUuid)?.get(originalId)
          : undefined;
        let resolved: ResolvedToolIdTarget | undefined;
        if (sourceAssistantUuid !== undefined && sourceCalls && sourceCalls.length > 0) {
          const sourceBatch = sourceCalls[0].batch;
          const ordinal = resultOrdinalByOriginal?.get(originalId) ?? 0;
          resultOrdinalByOriginal?.set(originalId, ordinal + 1);
          const countInLine = resultCountByOriginal?.get(originalId) ?? 1;
          const replayKey = line.uuid !== undefined
            ? `${line.uuid}\0${sourceAssistantUuid}\0${originalId}`
            : undefined;
          const replayed = replayKey !== undefined ? resolvedUserResults.get(replayKey) : undefined;
          const usedReplay = Boolean(
            replayed && replayed.batch === sourceBatch && replayed.entries.length === countInLine,
          );
          const signature = block.resultSignature;
          let record: AssistantCallRecord | undefined;
          if (usedReplay && replayed) {
            resolved = replayed.entries[ordinal];
            record = sourceCalls.find((c) => c.finalId === resolved?.finalId);
          } else {
            const stack = openCalls.get(originalId);
            let matched: OpenToolCall | undefined;
            if (countInLine === sourceCalls.length) {
              record = sourceCalls[ordinal];
              matched = stack?.find(
                (c) => c.assistantUuid === sourceAssistantUuid
                  && c.batch === sourceBatch
                  && c.finalId === record?.finalId,
              );
            } else {
              matched = stack?.find(
                (c) => c.assistantUuid === sourceAssistantUuid && c.batch === sourceBatch,
              );
              if (matched) {
                const matchedId = matched.finalId;
                record = sourceCalls.find((c) => c.finalId === matchedId);
              } else if (signature !== undefined) {
                record = sourceCalls.find((c) => c.resultSignatures?.has(signature));
              }
            }
            if (matched && stack) {
              stack.splice(stack.indexOf(matched), 1);
            }
            if (!record) {
              record = sourceCalls[0];
            }
            resolved = { finalId: record.finalId, deduped: record.deduped };
            if (replayKey !== undefined) {
              if (!lineRecordedByOriginal) lineRecordedByOriginal = new Map();
              let recorded = lineRecordedByOriginal.get(originalId);
              if (!recorded) {
                recorded = [];
                lineRecordedByOriginal.set(originalId, recorded);
              }
              recorded.push({ finalId: resolved.finalId, deduped: resolved.deduped });
            }
          }
          if (signature !== undefined && record) {
            if (!record.resultSignatures) record.resultSignatures = new Set();
            record.resultSignatures.add(signature);
          }
        } else {
          const stack = openCalls.get(originalId);
          let matched: OpenToolCall | undefined;
          if (stack && stack.length > 0) {
            const resultParent = line.parentKey;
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
            if (matched) {
              stack.splice(stack.indexOf(matched), 1);
            }
          }
          if (matched) {
            resolved = { finalId: matched.finalId, deduped: matched.deduped };
          } else {
            const firstFinal = firstFinalByOriginal.get(originalId);
            if (firstFinal !== undefined) {
              resolved = { finalId: firstFinal, deduped: false };
            }
          }
        }
        if (resolved !== undefined) {
          if (resolved.finalId !== originalId) {
            blockEdits.push({ blockIndex: block.blockIndex, field: 'tool_use_id', value: resolved.finalId });
            if (resolved.deduped) {
              dedupedBlockCount += 1;
            } else {
              offsetBlockCount += 1;
            }
          }
        } else {
          const offset = offsetMintedId(originalId, usedIds);
          if (offset !== null) {
            usedIds.add(offset);
            blockEdits.push({ blockIndex: block.blockIndex, field: 'tool_use_id', value: offset });
            offsetBlockCount += 1;
          }
        }
      }
    }
    if (lineRecordedByOriginal && line.uuid !== undefined && line.sourceToolAssistantUuid !== undefined) {
      for (const [originalId, entries] of lineRecordedByOriginal) {
        const sourceCalls = callsByAssistantUuid.get(line.sourceToolAssistantUuid)?.get(originalId);
        if (sourceCalls && sourceCalls.length > 0) {
          resolvedUserResults.set(`${line.uuid}\0${line.sourceToolAssistantUuid}\0${originalId}`, {
            batch: sourceCalls[0].batch,
            entries,
          });
        }
      }
    }
    if (blockEdits.length > 0) {
      getOrCreateLineEdit(editsByLine, index).blockEdits = blockEdits;
    }
  }

  if (occurrenceByOriginal.size > 0) {
    const occPtr = new Map<string, number>();
    const childRef = new Map<string, Map<string, string>>();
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
    const resolveForEntry = (childKey: string | undefined, val: string, index: number): string | undefined => {
      if (childKey !== undefined) {
        let m = childRef.get(childKey);
        if (m) {
          const cached = m.get(val);
          if (cached !== undefined) return cached;
        }
        const mapped = resolveOccurrence(val, index) ?? resolveAhead(val, index);
        if (mapped !== undefined) {
          if (!m) {
            m = new Map();
            childRef.set(childKey, m);
          }
          m.set(val, mapped);
        }
        return mapped;
      }
      return resolveOccurrence(val, index) ?? resolveAhead(val, index);
    };
    const resolveSummaryItems = (
      arr: Array<string | undefined>,
      index: number,
    ): Array<string | undefined> => {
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

    for (const ref of refLines) {
      const index = ref.lineIndex;
      const entryRef = new Map<string, string>();
      const resolveField = (val: string): string | undefined => {
        const cached = entryRef.get(val);
        if (cached !== undefined) return cached;
        const mapped = resolveForEntry(ref.childKey, val, index);
        if (mapped !== undefined) entryRef.set(val, mapped);
        return mapped;
      };
      let nextParentToolUseId: string | undefined;
      if (ref.parentToolUseId !== undefined) {
        const mapped = resolveField(ref.parentToolUseId);
        if (mapped !== undefined && mapped !== ref.parentToolUseId) {
          nextParentToolUseId = mapped;
        }
      }
      let nextToolUseId: string | undefined;
      if (ref.toolUseId !== undefined) {
        const mapped = resolveField(ref.toolUseId);
        if (mapped !== undefined && mapped !== ref.toolUseId) {
          nextToolUseId = mapped;
        }
      }
      let precedingEdits: Array<{ index: number; value: string }> | undefined;
      if (ref.precedingToolUseIds) {
        const mappedItems = resolveSummaryItems(ref.precedingToolUseIds, index);
        for (let i = 0; i < ref.precedingToolUseIds.length; i += 1) {
          const mapped = mappedItems[i];
          const item = ref.precedingToolUseIds[i];
          if (typeof item !== 'string' || mapped === undefined || mapped === item) continue;
          if (!precedingEdits) precedingEdits = [];
          precedingEdits.push({ index: i, value: mapped });
        }
      }
      let nextEventContentBlockId: string | undefined;
      if (ref.eventContentBlockId !== undefined) {
        const effectiveParent = nextParentToolUseId ?? ref.parentToolUseId;
        const mapped = typeof effectiveParent === 'string' && effectiveParent
          ? resolveLastFuture(ref.eventContentBlockId, index)
          : resolveAhead(ref.eventContentBlockId, index);
        if (mapped !== undefined && mapped !== ref.eventContentBlockId) {
          nextEventContentBlockId = mapped;
        }
      }
      if (
        nextParentToolUseId !== undefined ||
        nextToolUseId !== undefined ||
        precedingEdits !== undefined ||
        nextEventContentBlockId !== undefined
      ) {
        const edit = getOrCreateLineEdit(editsByLine, index);
        if (nextParentToolUseId !== undefined) edit.parentToolUseId = nextParentToolUseId;
        if (nextToolUseId !== undefined) edit.toolUseId = nextToolUseId;
        if (precedingEdits !== undefined) edit.precedingToolUseIds = precedingEdits;
        if (nextEventContentBlockId !== undefined) edit.eventContentBlockId = nextEventContentBlockId;
      }
    }
  }

  return {
    editsByLine,
    dedupedBlockCount,
    offsetBlockCount,
    duplicateIdCount,
  };
}

function applyLineNormalizationEdit(entry: JsonObject, edit: LineNormalizationEdit): void {
  if (edit.blockEdits) {
    const blocks = messageContentBlocks(entry);
    if (blocks) {
      for (const blockEdit of edit.blockEdits) {
        const block = blocks[blockEdit.blockIndex];
        if (block) {
          block[blockEdit.field] = blockEdit.value;
        }
      }
    }
  }
  if (edit.parentToolUseId !== undefined) {
    entry.parent_tool_use_id = edit.parentToolUseId;
  }
  if (edit.toolUseId !== undefined) {
    entry.tool_use_id = edit.toolUseId;
  }
  if (edit.precedingToolUseIds && Array.isArray(entry.preceding_tool_use_ids)) {
    for (const item of edit.precedingToolUseIds) {
      entry.preceding_tool_use_ids[item.index] = item.value;
    }
  }
  if (edit.eventContentBlockId !== undefined && isRecord(entry.event) && isRecord(entry.event.content_block)) {
    entry.event.content_block.id = edit.eventContentBlockId;
  }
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

  const usedIds = new Set<string>();
  const toolBlockLines: ToolBlockLineSummary[] = [];
  const refLines: RefLineSummary[] = [];
  let keptMalformedTailLine = false;
  for (let index = 0; index < rawLines.length; index += 1) {
    const line = rawLines[index];
    try {
      const entry = JSON.parse(line) as JsonObject;
      collectLineMetadata(entry, index, usedIds, toolBlockLines, refLines);
    } catch (err) {
      if (index === rawLines.length - 1) {
        keptMalformedTailLine = true;
        continue;
      }
      throw new Error(
        `tool id normalize: JSONL parse error at line ${index + 1} (length ${line.length})`,
        { cause: err },
      );
    }
  }

  const plan = planToolIdNormalization(usedIds, toolBlockLines, refLines);
  const changed = plan.editsByLine.size > 0;
  const nextText = changed
    ? `${rawLines
      .map((rawLine, index) => {
        const edit = plan.editsByLine.get(index);
        if (!edit) return rawLine;
        const entry = JSON.parse(rawLine) as JsonObject;
        applyLineNormalizationEdit(entry, edit);
        return JSON.stringify(entry);
      })
      .join('\n')}${hadTrailingNewline ? '\n' : ''}`
    : text;

  return {
    text: nextText,
    changed,
    lineCount,
    skipped: false,
    dedupedBlockCount: plan.dedupedBlockCount,
    offsetBlockCount: plan.offsetBlockCount,
    duplicateIdCount: plan.duplicateIdCount,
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
  let sourceHandle: FileHandle | undefined = await fs.open(filePath, 'r');
  let backupPath: string | undefined;
  let recoveredFromBackup = false;
  let tmpPath: string | undefined;

  try {
    const scan = await scanHandleForPattern(sourceHandle, SUSPECT_ID_RE);
    if (!scan.patternMatched) {
      return {
        filePath,
        changed: false,
        lineCount: scan.lineCount,
        skipped: true,
        dedupedBlockCount: 0,
        offsetBlockCount: 0,
        duplicateIdCount: 0,
        keptMalformedTailLine: false,
      };
    }

    const usedIds = new Set<string>();
    const toolBlockLines: ToolBlockLineSummary[] = [];
    const refLines: RefLineSummary[] = [];
    let keptMalformedTailLine = false;

    const passSummary = await forEachHandleLine(sourceHandle, (rawLine, index, isLast) => {
      const lineText = rawLine.toString('utf8');
      try {
        const entry = JSON.parse(lineText) as JsonObject;
        collectLineMetadata(entry, index, usedIds, toolBlockLines, refLines);
      } catch (err) {
        if (isLast) {
          keptMalformedTailLine = true;
          return;
        }
        throw new Error(
          `tool id normalize: JSONL parse error at line ${index + 1} (length ${lineText.length})`,
          { cause: err },
        );
      }
    });

    const plan = planToolIdNormalization(usedIds, toolBlockLines, refLines);
    const hasChanges = plan.editsByLine.size > 0;

    if (hasChanges) {
      const originalMode = (await sourceHandle.stat()).mode & 0o777;
      backupPath = await ensureResumeJsonlBackupFromHandle(
        filePath,
        sourceHandle,
        { digest: scan.digest, size: scan.size },
        originalMode,
      );
      tmpPath = `${filePath}.normalize-${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`;
      const tmpHandle = await fs.open(tmpPath, 'w', originalMode);
      try {
        const writer = new BufferedHandleWriter(tmpHandle);
        await forEachHandleLine(sourceHandle, async (rawLine, index) => {
          if (index > 0) await writer.write('\n');
          const edit = plan.editsByLine.get(index);
          if (!edit) {
            await writer.write(rawLine);
            return;
          }
          const entry = JSON.parse(rawLine.toString('utf8')) as JsonObject;
          applyLineNormalizationEdit(entry, edit);
          await writer.write(JSON.stringify(entry));
        });
        if (passSummary.hadTrailingNewline) {
          await writer.write('\n');
        }
        await writer.flush();
        await tmpHandle.chmod(originalMode).catch(() => undefined);
      } finally {
        await tmpHandle.close();
      }

      await sourceHandle.close();
      sourceHandle = undefined;

      const replacementPath = tmpPath;
      tmpPath = undefined;
      ({ recoveredFromBackup } = await replaceFileFromTemp(
        replacementPath,
        filePath,
        originalMode,
        backupPath,
      ));
    }

    return {
      filePath,
      changed: hasChanges && !recoveredFromBackup,
      lineCount: passSummary.lineCount,
      skipped: false,
      dedupedBlockCount: plan.dedupedBlockCount,
      offsetBlockCount: plan.offsetBlockCount,
      duplicateIdCount: plan.duplicateIdCount,
      keptMalformedTailLine,
      ...(backupPath ? { backupPath } : {}),
    };
  } finally {
    if (sourceHandle) {
      await sourceHandle.close().catch(() => undefined);
    }
    if (tmpPath) {
      await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    }
  }
}
