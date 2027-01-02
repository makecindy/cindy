import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';

import { isRecord } from './fork-jsonl-repair.js';
import { isUnparsedToolInput } from './translator.js';
import {
  BufferedHandleWriter,
  forEachHandleLine,
  replaceFileFromTemp,
  scanHandleForPattern,
} from './jsonl-file-stream.js';
import { ensureResumeJsonlBackupFromHandle } from './resume-jsonl-backup.js';

type JsonObject = Record<string, unknown>;

const UNPARSED_MARKER_RE = /__unparsedToolInput/;
const UNPARSED_VALIDATION_RE = /InputValidationError:[\s\S]*could not be parsed as JSON/;
const UNPARSED_TOOL_RESULT_RE = /InputValidationError:[\s\S]*(?:JSON parse failed|could not be parsed as JSON)/;

interface ToolUseCall {
  id: string;
  lineIndex: number;
  assistantUuid?: string;
  parentToolUseId?: string;
  unparsed: boolean;
  resultSignatures?: Set<string>;
}

interface FutureNonValidationEntry {
  lineIndex: number;
  sig: string;
}

interface PassOneIndex {
  unparsedIds: Set<string>;
  callsById: Map<string, ToolUseCall[]>;
  resultLinesByScopeId: Map<string, number[]>;
  nonValidationByScopeId: Map<string, FutureNonValidationEntry[]>;
  nonValidationByAssistantId: Map<string, FutureNonValidationEntry[]>;
  seenResultReplays: Map<string, number>;
}

interface CleanupPlan {
  removeLines: Set<number>;
  removeBlockIndexes: Map<number, Set<number>>;
  removeToolUseResult: Set<number>;
  removedUuidToParent: Map<string, string | undefined>;
  consumedCalls: Set<ToolUseCall>;
  resolvedUserResults: Map<string, Array<ToolUseCall | undefined>>;
  consumedResultCountByScopeId: Map<string, number>;
  removedToolUseCount: number;
  removedToolResultCount: number;
  removedBlobCount: number;
}

export interface CleanupClaudeJsonlUnparsedToolBlocksResult {
  text: string;
  changed: boolean;
  lineCount: number;
  skipped: boolean;
  removedToolUseCount: number;
  removedToolResultCount: number;
  removedBlobCount: number;
  keptMalformedTailLine: boolean;
}

export interface CleanupClaudeSessionJsonlUnparsedToolBlocksResult
  extends Omit<CleanupClaudeJsonlUnparsedToolBlocksResult, 'text'> {
  filePath: string;
  backupPath?: string;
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

function toolResultBlockText(block: JsonObject): string {
  const content = block.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n');
}

function isUnparsedToolUseBlock(block: unknown): boolean {
  return isToolUseBlock(block) && isUnparsedToolInput(block.input);
}

function isUnparsedValidationResultBlock(block: unknown, unparsedIds: ReadonlySet<string>): boolean {
  if (!isToolResultBlock(block) || !unparsedIds.has(block.tool_use_id)) return false;
  return block.is_error === true && UNPARSED_VALIDATION_RE.test(toolResultBlockText(block));
}

function isValidationErrorToolResult(block: JsonObject & { tool_use_id: string }): boolean {
  return block.is_error === true && UNPARSED_VALIDATION_RE.test(toolResultBlockText(block));
}

function createPassOneIndex(): PassOneIndex {
  return {
    unparsedIds: new Set(),
    callsById: new Map(),
    resultLinesByScopeId: new Map(),
    nonValidationByScopeId: new Map(),
    nonValidationByAssistantId: new Map(),
    seenResultReplays: new Map(),
  };
}

function userResultReplayKey(
  userUuid: string | undefined,
  sourceAssistantUuid: string | undefined,
  parentUuid: string | undefined,
  scopeKey: string,
  toolUseId: string,
): string | undefined {
  if (userUuid === undefined) return undefined;
  return `${userUuid}\0${sourceAssistantUuid ?? ''}\0${parentUuid ?? ''}\0${scopeKey}\0${toolUseId}`;
}

function collectToolUseCalls(
  entry: JsonObject,
  lineIndex: number,
  index: PassOneIndex,
): void {
  if (entry.type === 'api-request-blob') return;
  const blocks = messageContentBlocks(entry);
  if (!blocks) return;
  const role = messageRole(entry) ?? entry.type;
  if (role === 'assistant') {
    const assistantUuid = nonEmptyString(entry.uuid);
    const parentToolUseId = nonEmptyString(entry.parent_tool_use_id);
    for (const block of blocks) {
      if (!isToolUseBlock(block)) continue;
      const unparsed = isUnparsedToolInput(block.input);
      const id = block.id;
      if (unparsed) index.unparsedIds.add(id);
      const calls = index.callsById.get(id) ?? [];
      calls.push({ id, lineIndex, assistantUuid, parentToolUseId, unparsed });
      index.callsById.set(id, calls);
    }
    return;
  }
  if (role === 'user') {
    const userUuid = nonEmptyString(entry.uuid);
    const sourceAssistantUuid = nonEmptyString(entry.sourceToolAssistantUUID);
    const parentUuid = nonEmptyString(entry.parentUuid);
    const scopeKey = nonEmptyString(entry.parent_tool_use_id) ?? '';
    const countById = new Map<string, number>();
    const nonValidationSigsById = new Map<string, string[]>();
    for (const block of blocks) {
      if (isToolResultBlock(block)) {
        countById.set(block.tool_use_id, (countById.get(block.tool_use_id) ?? 0) + 1);
        if (index.unparsedIds.has(block.tool_use_id) && !isValidationErrorToolResult(block)) {
          const list = nonValidationSigsById.get(block.tool_use_id) ?? [];
          list.push(toolResultSignature(block));
          nonValidationSigsById.set(block.tool_use_id, list);
        }
      }
    }
    for (const [toolUseId, count] of countById) {
      const replayKey = userResultReplayKey(userUuid, sourceAssistantUuid, parentUuid, scopeKey, toolUseId);
      if (replayKey !== undefined) {
        const recordedCount = index.seenResultReplays.get(replayKey);
        if (recordedCount === count) continue;
        if (recordedCount === undefined) index.seenResultReplays.set(replayKey, count);
      }
      const scopeIdKey = `${scopeKey}\0${toolUseId}`;
      const lines = index.resultLinesByScopeId.get(scopeIdKey) ?? [];
      for (let i = 0; i < count; i += 1) lines.push(lineIndex);
      index.resultLinesByScopeId.set(scopeIdKey, lines);
      const nonValidationSigs = nonValidationSigsById.get(toolUseId);
      if (nonValidationSigs && nonValidationSigs.length > 0) {
        const calls = index.callsById.get(toolUseId);
        const directAssistantUuid = sourceAssistantUuid
          ?? (parentUuid !== undefined && calls?.some((call) => call.assistantUuid === parentUuid)
            ? parentUuid
            : undefined);
        if (directAssistantUuid !== undefined) {
          const assistantIdKey = `${directAssistantUuid}\0${toolUseId}`;
          const assistantEntries = index.nonValidationByAssistantId.get(assistantIdKey) ?? [];
          for (const sig of nonValidationSigs) assistantEntries.push({ lineIndex, sig });
          index.nonValidationByAssistantId.set(assistantIdKey, assistantEntries);
        }
        if (
          sourceAssistantUuid === undefined
          || calls?.some(
            (call) => call.assistantUuid === sourceAssistantUuid
              && (call.parentToolUseId ?? '') === scopeKey,
          )
        ) {
          const scopeEntries = index.nonValidationByScopeId.get(scopeIdKey) ?? [];
          for (const sig of nonValidationSigs) scopeEntries.push({ lineIndex, sig });
          index.nonValidationByScopeId.set(scopeIdKey, scopeEntries);
        }
      }
    }
  }
}

interface LineResultEntry {
  blockIndex: number;
  isValidationError: boolean;
  resultSig: string;
}

function toolResultSignature(block: JsonObject): string {
  const hash = createHash('sha256');
  hash.update(block.is_error === true ? '1\0' : '0\0');
  const content = block.content;
  if (typeof content === 'string') {
    hash.update('s\0');
    hash.update(content);
  } else {
    hash.update('j\0');
    hash.update(JSON.stringify(content ?? null));
  }
  return hash.digest('hex');
}

function countDistinctFutureNonValidation(
  futureEntries: readonly FutureNonValidationEntry[] | undefined,
  afterLineIndex: number,
  beforeLineIndex: number,
  remainingInLineSigs: readonly string[],
  group: readonly ToolUseCall[],
  consumedCalls: ReadonlySet<ToolUseCall>,
): number {
  const consumedSigs = new Set<string>();
  for (const call of group) {
    if (!consumedCalls.has(call) || !call.resultSignatures) continue;
    for (const sig of call.resultSignatures) consumedSigs.add(sig);
  }
  const distinct = new Set<string>();
  for (const sig of remainingInLineSigs) {
    if (!consumedSigs.has(sig)) distinct.add(sig);
  }
  if (futureEntries) {
    for (const item of futureEntries) {
      if (item.lineIndex > afterLineIndex && item.lineIndex < beforeLineIndex && !consumedSigs.has(item.sig)) {
        distinct.add(item.sig);
      }
    }
  }
  return distinct.size;
}

function nextScopedCallLine(
  calls: readonly ToolUseCall[] | undefined,
  parentToolUseId: string | undefined,
  lineIndex: number,
): number {
  if (!calls) return Number.POSITIVE_INFINITY;
  for (const call of calls) {
    if (call.parentToolUseId === parentToolUseId && call.lineIndex > lineIndex) {
      return call.lineIndex;
    }
  }
  return Number.POSITIVE_INFINITY;
}

function matchCompleteBatch(
  group: readonly ToolUseCall[],
  entries: readonly LineResultEntry[],
): Array<{ call: ToolUseCall | undefined; recordSignature: boolean }> {
  const assigned: Array<{ call: ToolUseCall | undefined; recordSignature: boolean } | undefined> =
    new Array(entries.length);
  const used = new Set<ToolUseCall>();
  const sigCountInBatch = new Map<string, number>();
  for (const item of entries) {
    sigCountInBatch.set(item.resultSig, (sigCountInBatch.get(item.resultSig) ?? 0) + 1);
  }

  for (let i = 0; i < entries.length; i += 1) {
    const item = entries[i]!;
    const sigMatches = group.filter((call) => call.resultSignatures?.has(item.resultSig));
    if (sigMatches.length !== 1) continue;
    const target = sigMatches[0]!;
    if (used.has(target)) continue;
    if ((sigCountInBatch.get(item.resultSig) ?? 0) === 1 || group[i] === target) {
      assigned[i] = { call: target, recordSignature: true };
      used.add(target);
    }
  }

  for (let i = 0; i < entries.length; i += 1) {
    if (assigned[i] || entries[i]!.isValidationError) continue;
    const own = group[i]!;
    if (!own.unparsed && !used.has(own)) {
      assigned[i] = { call: own, recordSignature: true };
      used.add(own);
    }
  }

  let outOfOrder = false;
  for (let i = 0; i < entries.length; i += 1) {
    if (assigned[i] || entries[i]!.isValidationError) continue;
    const valid = group.find((call) => !call.unparsed && !used.has(call))
      ?? group.find((call) => !used.has(call));
    if (valid) {
      assigned[i] = { call: valid, recordSignature: true };
      used.add(valid);
      outOfOrder = true;
    }
  }

  const remainingCalls = group.filter((call) => !used.has(call));
  const remainingHasUnparsed = remainingCalls.some((call) => call.unparsed);
  const remainingHasValid = remainingCalls.some((call) => !call.unparsed);

  if (outOfOrder && remainingHasUnparsed && remainingHasValid) {
    const conservativeValid = remainingCalls.find((call) => !call.unparsed);
    for (let i = 0; i < entries.length; i += 1) {
      if (!assigned[i]) {
        assigned[i] = { call: conservativeValid, recordSignature: false };
      }
    }
    return assigned as Array<{ call: ToolUseCall | undefined; recordSignature: boolean }>;
  }

  for (let i = 0; i < entries.length; i += 1) {
    if (assigned[i]) continue;
    const own = group[i]!;
    if (!outOfOrder && !used.has(own)) {
      assigned[i] = { call: own, recordSignature: true };
      used.add(own);
      continue;
    }
    const next = group.find((call) => !used.has(call));
    assigned[i] = { call: next, recordSignature: next !== undefined };
    if (next) used.add(next);
  }
  return assigned as Array<{ call: ToolUseCall | undefined; recordSignature: boolean }>;
}

function pickFromExhaustedGroup(
  group: readonly ToolUseCall[],
  isValidationError: boolean,
  resultSig: string,
): ToolUseCall | undefined {
  const sigMatches = group.filter((call) => call.resultSignatures?.has(resultSig));
  if (sigMatches.length === 1) return sigMatches[0];
  if (!isValidationError) {
    const valid = group.find((call) => !call.unparsed);
    if (valid) return valid;
  }
  return group.find((call) => !call.unparsed) ?? group[group.length - 1];
}

function pickFromUnconsumedPool(
  group: readonly ToolUseCall[],
  pool: readonly ToolUseCall[],
  consumedCalls: ReadonlySet<ToolUseCall>,
  futureNonValidationCount: number,
  isValidationError: boolean,
  resultSig: string,
): ToolUseCall | undefined {
  if (!isValidationError) {
    const valid = pool.find((call) => !call.unparsed);
    if (valid) return valid;
  } else if (futureNonValidationCount > 0) {
    const poolValidCount = pool.reduce((count, call) => count + (call.unparsed ? 0 : 1), 0);
    if (poolValidCount <= futureNonValidationCount) {
      const unparsed = pool.find((call) => call.unparsed);
      if (unparsed) return unparsed;
      const consumedSigMatches = group.filter(
        (call) => consumedCalls.has(call) && call.resultSignatures?.has(resultSig),
      );
      if (consumedSigMatches.length === 1) return consumedSigMatches[0];
    }
  }
  return pool[0];
}

function findDirectAssistantGroup(
  calls: readonly ToolUseCall[] | undefined,
  sourceAssistantUuid: string | undefined,
  parentUuid: string | undefined,
  lineIndex: number,
): { assistantUuid: string; group: ToolUseCall[] } | undefined {
  if (!calls || calls.length === 0) return undefined;
  if (sourceAssistantUuid !== undefined) {
    return {
      assistantUuid: sourceAssistantUuid,
      group: calls.filter((call) => call.assistantUuid === sourceAssistantUuid),
    };
  }
  if (parentUuid !== undefined) {
    const directParent = calls.filter(
      (call) => call.lineIndex < lineIndex && call.assistantUuid === parentUuid,
    );
    if (directParent.length > 0) {
      return { assistantUuid: parentUuid, group: directParent };
    }
  }
  return undefined;
}

function resolveToolUseCall(
  calls: ToolUseCall[] | undefined,
  directGroup: { assistantUuid: string; group: ToolUseCall[] } | undefined,
  parentToolUseId: string | undefined,
  lineIndex: number,
  consumedCalls: ReadonlySet<ToolUseCall>,
  remainingResultsBeforeNextCall: number,
  futureNonValidationCount: number,
  isValidationError: boolean,
  resultSig: string,
): ToolUseCall | undefined {
  if (!calls || calls.length === 0) return undefined;
  if (directGroup !== undefined) {
    const { group } = directGroup;
    if (group.length === 0) return undefined;
    const unconsumed = group.filter((call) => !consumedCalls.has(call));
    if (unconsumed.length === 0) {
      return pickFromExhaustedGroup(group, isValidationError, resultSig);
    }
    return pickFromUnconsumedPool(
      group,
      unconsumed,
      consumedCalls,
      futureNonValidationCount,
      isValidationError,
      resultSig,
    );
  }
  const scoped = calls.filter(
    (call) => call.lineIndex < lineIndex && call.parentToolUseId === parentToolUseId,
  );
  if (scoped.length === 0) return undefined;
  const unconsumed = scoped.filter((call) => !consumedCalls.has(call));
  if (unconsumed.length === 0) {
    return pickFromExhaustedGroup(scoped, isValidationError, resultSig);
  }
  const orphanCount = Math.max(0, unconsumed.length - Math.max(1, remainingResultsBeforeNextCall));
  const window = unconsumed.slice(orphanCount);
  return pickFromUnconsumedPool(
    scoped,
    window,
    consumedCalls,
    futureNonValidationCount,
    isValidationError,
    resultSig,
  );
}

function countRemainingResultsBeforeNextCall(
  calls: ToolUseCall[] | undefined,
  parentToolUseId: string | undefined,
  lineIndex: number,
  resultLines: readonly number[] | undefined,
  consumedOffset: number,
): number {
  if (!resultLines || consumedOffset >= resultLines.length) return 1;
  let nextCallLine = Number.POSITIVE_INFINITY;
  if (calls) {
    for (const call of calls) {
      if (call.parentToolUseId === parentToolUseId && call.lineIndex > lineIndex) {
        nextCallLine = call.lineIndex;
        break;
      }
    }
  }
  let count = 0;
  for (let i = consumedOffset; i < resultLines.length && resultLines[i] < nextCallLine; i += 1) {
    count += 1;
  }
  return Math.max(1, count);
}

function recordRemovedUuid(plan: CleanupPlan, entry: JsonObject): void {
  const uuid = nonEmptyString(entry.uuid);
  if (!uuid) return;
  plan.removedUuidToParent.set(uuid, nonEmptyString(entry.parentUuid));
}

function createCleanupPlan(): CleanupPlan {
  return {
    removeLines: new Set(),
    removeBlockIndexes: new Map(),
    removeToolUseResult: new Set(),
    removedUuidToParent: new Map(),
    consumedCalls: new Set(),
    resolvedUserResults: new Map(),
    consumedResultCountByScopeId: new Map(),
    removedToolUseCount: 0,
    removedToolResultCount: 0,
    removedBlobCount: 0,
  };
}

function planEntryCleanup(
  entry: JsonObject,
  lineIndex: number,
  index: PassOneIndex,
  plan: CleanupPlan,
): void {
  const { unparsedIds, callsById, resultLinesByScopeId } = index;
  if (entry.type === 'api-request-blob') {
    const blocks = messageContentBlocks(entry);
    if (
      blocks?.some((block) => isUnparsedToolUseBlock(block) || isUnparsedValidationResultBlock(block, unparsedIds))
    ) {
      plan.removeLines.add(lineIndex);
      plan.removedBlobCount += 1;
    }
    return;
  }
  const blocks = messageContentBlocks(entry);
  if (!blocks) return;
  const role = messageRole(entry) ?? entry.type;
  if (role === 'assistant') {
    const remove = new Set<number>();
    blocks.forEach((block, blockIndex) => {
      if (isUnparsedToolUseBlock(block)) remove.add(blockIndex);
    });
    if (remove.size === 0) return;
    plan.removedToolUseCount += remove.size;
    if (remove.size === blocks.length) {
      plan.removeLines.add(lineIndex);
      recordRemovedUuid(plan, entry);
    } else {
      plan.removeBlockIndexes.set(lineIndex, remove);
    }
    return;
  }
  if (role === 'user') {
    const remove = new Set<number>();
    const userUuid = nonEmptyString(entry.uuid);
    const sourceAssistantUuid = nonEmptyString(entry.sourceToolAssistantUUID);
    const parentUuid = nonEmptyString(entry.parentUuid);
    const parentToolUseId = nonEmptyString(entry.parent_tool_use_id);
    const scopeKey = parentToolUseId ?? '';
    const entriesById = new Map<string, LineResultEntry[]>();
    blocks.forEach((block, blockIndex) => {
      if (!isToolResultBlock(block) || !unparsedIds.has(block.tool_use_id)) return;
      const list = entriesById.get(block.tool_use_id) ?? [];
      list.push({
        blockIndex,
        isValidationError: isUnparsedValidationResultBlock(block, unparsedIds),
        resultSig: toolResultSignature(block),
      });
      entriesById.set(block.tool_use_id, list);
    });
    for (const [toolUseId, items] of entriesById) {
      const countInLine = items.length;
      const replayKey = userResultReplayKey(userUuid, sourceAssistantUuid, parentUuid, scopeKey, toolUseId);
      const replayed = replayKey !== undefined ? plan.resolvedUserResults.get(replayKey) : undefined;
      if (replayed && replayed.length === countInLine) {
        items.forEach((item, ordinal) => {
          if (item.isValidationError && replayed[ordinal]?.unparsed) {
            remove.add(item.blockIndex);
          }
        });
        continue;
      }
      const scopeIdKey = `${scopeKey}\0${toolUseId}`;
      const calls = callsById.get(toolUseId);
      const directGroup = findDirectAssistantGroup(calls, sourceAssistantUuid, parentUuid, lineIndex);
      const recorded: Array<ToolUseCall | undefined> = [];
      if (directGroup && directGroup.group.length === countInLine && countInLine > 1) {
        const consumedOffset = plan.consumedResultCountByScopeId.get(scopeIdKey) ?? 0;
        plan.consumedResultCountByScopeId.set(scopeIdKey, consumedOffset + countInLine);
        const batchMatches = matchCompleteBatch(directGroup.group, items);
        items.forEach((item, ordinal) => {
          const match = batchMatches[ordinal]!;
          recorded.push(match.call);
          if (match.call && match.recordSignature) {
            plan.consumedCalls.add(match.call);
            if (!match.call.resultSignatures) match.call.resultSignatures = new Set();
            match.call.resultSignatures.add(item.resultSig);
          }
          if (item.isValidationError && match.call?.unparsed) {
            remove.add(item.blockIndex);
          }
        });
      } else {
        const futureEntries = directGroup
          ? index.nonValidationByAssistantId.get(`${directGroup.assistantUuid}\0${toolUseId}`)
          : index.nonValidationByScopeId.get(scopeIdKey);
        const futureBeforeLine = directGroup
          ? Number.POSITIVE_INFINITY
          : nextScopedCallLine(calls, parentToolUseId, lineIndex);
        const targetCalls = directGroup
          ? directGroup.group
          : (calls ?? []).filter(
            (call) => call.lineIndex < lineIndex && call.parentToolUseId === parentToolUseId,
          );
        for (let idx = 0; idx < items.length; idx += 1) {
          const item = items[idx]!;
          const remainingInLineSigs: string[] = [];
          for (let j = idx + 1; j < items.length; j += 1) {
            if (!items[j]!.isValidationError) remainingInLineSigs.push(items[j]!.resultSig);
          }
          const futureNonValidationCount = item.isValidationError
            ? countDistinctFutureNonValidation(
              futureEntries,
              lineIndex,
              futureBeforeLine,
              remainingInLineSigs,
              targetCalls,
              plan.consumedCalls,
            )
            : 0;
          const consumedOffset = plan.consumedResultCountByScopeId.get(scopeIdKey) ?? 0;
          const remainingResultsBeforeNextCall = countRemainingResultsBeforeNextCall(
            calls,
            parentToolUseId,
            lineIndex,
            resultLinesByScopeId.get(scopeIdKey),
            consumedOffset,
          );
          plan.consumedResultCountByScopeId.set(scopeIdKey, consumedOffset + 1);
          const matched = resolveToolUseCall(
            calls,
            directGroup,
            parentToolUseId,
            lineIndex,
            plan.consumedCalls,
            remainingResultsBeforeNextCall,
            futureNonValidationCount,
            item.isValidationError,
            item.resultSig,
          );
          if (matched) {
            plan.consumedCalls.add(matched);
            if (!matched.resultSignatures) matched.resultSignatures = new Set();
            matched.resultSignatures.add(item.resultSig);
          }
          recorded.push(matched);
          if (item.isValidationError && matched?.unparsed) {
            remove.add(item.blockIndex);
          }
        }
      }
      if (replayKey !== undefined) {
        plan.resolvedUserResults.set(replayKey, recorded);
      }
    }
    if (remove.size === 0) return;
    plan.removedToolResultCount += remove.size;
    if (remove.size === blocks.length) {
      plan.removeLines.add(lineIndex);
      recordRemovedUuid(plan, entry);
    } else {
      plan.removeBlockIndexes.set(lineIndex, remove);
      const toolUseResult = entry.toolUseResult ?? entry.tool_use_result;
      if (typeof toolUseResult === 'string' && UNPARSED_TOOL_RESULT_RE.test(toolUseResult)) {
        plan.removeToolUseResult.add(lineIndex);
      }
    }
  }
}

function resolveParentUuid(
  parentUuid: string | undefined,
  removedUuidToParent: ReadonlyMap<string, string | undefined>,
): string | undefined {
  let current = parentUuid;
  const seen = new Set<string>();
  while (current !== undefined && removedUuidToParent.has(current) && !seen.has(current)) {
    seen.add(current);
    current = removedUuidToParent.get(current);
  }
  return current;
}

function applyPlanToEntry(entry: JsonObject, lineIndex: number, plan: CleanupPlan): void {
  const remove = plan.removeBlockIndexes.get(lineIndex);
  if (remove) {
    const blocks = messageContentBlocks(entry);
    if (blocks && isRecord(entry.message)) {
      entry.message = {
        ...entry.message,
        content: blocks.filter((_, blockIndex) => !remove.has(blockIndex)),
      };
    }
  }
  if (plan.removeToolUseResult.has(lineIndex)) {
    delete entry.toolUseResult;
    delete entry.tool_use_result;
  }
  const parentUuid = nonEmptyString(entry.parentUuid);
  if (parentUuid !== undefined && plan.removedUuidToParent.has(parentUuid)) {
    const resolved = resolveParentUuid(parentUuid, plan.removedUuidToParent);
    if (resolved !== undefined) entry.parentUuid = resolved;
    else delete entry.parentUuid;
  }
}

function planHasChanges(plan: CleanupPlan): boolean {
  return plan.removeLines.size > 0
    || plan.removeBlockIndexes.size > 0
    || plan.removeToolUseResult.size > 0;
}

function planNeedsLineRewrite(plan: CleanupPlan, lineIndex: number, entry: JsonObject): boolean {
  if (plan.removeBlockIndexes.has(lineIndex) || plan.removeToolUseResult.has(lineIndex)) return true;
  const parentUuid = nonEmptyString(entry.parentUuid);
  return parentUuid !== undefined && plan.removedUuidToParent.has(parentUuid);
}

export function cleanupClaudeJsonlUnparsedToolBlocksText(text: string): CleanupClaudeJsonlUnparsedToolBlocksResult {
  const hadTrailingNewline = text.endsWith('\n');
  const rawLines = text.split('\n');
  if (hadTrailingNewline) rawLines.pop();
  const lineCount = rawLines.length;
  if (!UNPARSED_MARKER_RE.test(text)) {
    return {
      text,
      changed: false,
      lineCount,
      skipped: true,
      removedToolUseCount: 0,
      removedToolResultCount: 0,
      removedBlobCount: 0,
      keptMalformedTailLine: false,
    };
  }

  const passOne = createPassOneIndex();
  const parsedEntries: Array<JsonObject | null> = [];
  let keptMalformedTailLine = false;
  for (let index = 0; index < rawLines.length; index += 1) {
    const line = rawLines[index];
    try {
      const entry = JSON.parse(line) as JsonObject;
      parsedEntries.push(entry);
      collectToolUseCalls(entry, index, passOne);
    } catch (err) {
      if (index === rawLines.length - 1) {
        parsedEntries.push(null);
        keptMalformedTailLine = true;
        continue;
      }
      throw new Error(
        `unparsed tool cleanup: JSONL parse error at line ${index + 1} (length ${line.length})`,
        { cause: err },
      );
    }
  }

  const plan = createCleanupPlan();
  for (let index = 0; index < parsedEntries.length; index += 1) {
    const entry = parsedEntries[index];
    if (entry) planEntryCleanup(entry, index, passOne, plan);
  }
  const changed = planHasChanges(plan);
  if (!changed) {
    return {
      text,
      changed: false,
      lineCount,
      skipped: false,
      removedToolUseCount: 0,
      removedToolResultCount: 0,
      removedBlobCount: 0,
      keptMalformedTailLine,
    };
  }

  const outLines: string[] = [];
  for (let index = 0; index < parsedEntries.length; index += 1) {
    if (plan.removeLines.has(index)) continue;
    const entry = parsedEntries[index];
    const rawLine = rawLines[index];
    if (!entry || !planNeedsLineRewrite(plan, index, entry)) {
      outLines.push(rawLine);
      continue;
    }
    applyPlanToEntry(entry, index, plan);
    outLines.push(JSON.stringify(entry));
  }
  const nextText = `${outLines.join('\n')}${hadTrailingNewline ? '\n' : ''}`;
  return {
    text: nextText,
    changed: true,
    lineCount,
    skipped: false,
    removedToolUseCount: plan.removedToolUseCount,
    removedToolResultCount: plan.removedToolResultCount,
    removedBlobCount: plan.removedBlobCount,
    keptMalformedTailLine,
  };
}

export async function cleanupClaudeSessionJsonlUnparsedToolBlocks(
  filePath: string,
): Promise<CleanupClaudeSessionJsonlUnparsedToolBlocksResult> {
  let sourceHandle: FileHandle | undefined = await fs.open(filePath, 'r');
  let backupPath: string | undefined;
  let recoveredFromBackup = false;
  let tmpPath: string | undefined;

  try {
    const scan = await scanHandleForPattern(sourceHandle, UNPARSED_MARKER_RE);
    if (!scan.patternMatched) {
      return {
        filePath,
        changed: false,
        lineCount: scan.lineCount,
        skipped: true,
        removedToolUseCount: 0,
        removedToolResultCount: 0,
        removedBlobCount: 0,
        keptMalformedTailLine: false,
      };
    }

    const passOne = createPassOneIndex();
    let keptMalformedTailLine = false;
    await forEachHandleLine(sourceHandle, (rawLine, index, isLast) => {
      const lineText = rawLine.toString('utf8');
      try {
        const entry = JSON.parse(lineText) as JsonObject;
        collectToolUseCalls(entry, index, passOne);
      } catch (err) {
        if (isLast) {
          keptMalformedTailLine = true;
          return;
        }
        throw new Error(
          `unparsed tool cleanup: JSONL parse error at line ${index + 1} (length ${lineText.length})`,
          { cause: err },
        );
      }
    });

    const plan = createCleanupPlan();
    await forEachHandleLine(sourceHandle, (rawLine, index, isLast) => {
      const lineText = rawLine.toString('utf8');
      try {
        const entry = JSON.parse(lineText) as JsonObject;
        planEntryCleanup(entry, index, passOne, plan);
      } catch (err) {
        if (isLast && keptMalformedTailLine) return;
        throw err;
      }
    });

    const hasChanges = planHasChanges(plan);
    if (hasChanges) {
      const originalMode = (await sourceHandle.stat()).mode & 0o777;
      backupPath = await ensureResumeJsonlBackupFromHandle(
        filePath,
        sourceHandle,
        { digest: scan.digest, size: scan.size },
        originalMode,
      );
      tmpPath = `${filePath}.unparsed-${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`;
      const tmpHandle = await fs.open(tmpPath, 'w', originalMode);
      try {
        const writer = new BufferedHandleWriter(tmpHandle);
        let wroteAny = false;
        const passSummary = await forEachHandleLine(sourceHandle, async (rawLine, index, isLast) => {
          if (plan.removeLines.has(index)) return;
          let output = rawLine;
          const lineText = rawLine.toString('utf8');
          let entry: JsonObject | null = null;
          try {
            entry = JSON.parse(lineText) as JsonObject;
          } catch (err) {
            if (!(isLast && keptMalformedTailLine)) throw err;
          }
          if (entry && planNeedsLineRewrite(plan, index, entry)) {
            applyPlanToEntry(entry, index, plan);
            output = Buffer.from(JSON.stringify(entry), 'utf8');
          }
          if (wroteAny) await writer.write('\n');
          await writer.write(output);
          wroteAny = true;
        });
        if (passSummary.hadTrailingNewline && wroteAny) {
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
      lineCount: scan.lineCount,
      skipped: false,
      removedToolUseCount: plan.removedToolUseCount,
      removedToolResultCount: plan.removedToolResultCount,
      removedBlobCount: plan.removedBlobCount,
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
