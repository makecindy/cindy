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

interface PassOneIndex {
  unparsedIds: Set<string>;
  callsById: Map<string, ToolUseCall[]>;
  resultLinesByScopeId: Map<string, number[]>;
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

function createPassOneIndex(): PassOneIndex {
  return {
    unparsedIds: new Set(),
    callsById: new Map(),
    resultLinesByScopeId: new Map(),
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
    for (const block of blocks) {
      if (isToolResultBlock(block)) {
        countById.set(block.tool_use_id, (countById.get(block.tool_use_id) ?? 0) + 1);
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
    }
  }
}

function toolResultSignature(block: JsonObject): string {
  const content = block.content;
  const encoded = typeof content === 'string' ? content : JSON.stringify(content ?? null);
  return `${block.is_error === true ? '1' : '0'}\0${encoded}`;
}

function pickFromExhaustedGroup(
  group: readonly ToolUseCall[],
  ordinal: number,
  countInLine: number,
  isValidationError: boolean,
  resultSig: string,
  allowOrdinal: boolean,
): ToolUseCall | undefined {
  const sigMatches = group.filter((call) => call.resultSignatures?.has(resultSig));
  if (sigMatches.length === 1) return sigMatches[0];
  if (!isValidationError) {
    const valid = group.find((call) => !call.unparsed);
    if (valid) return valid;
  }
  if (allowOrdinal && group.length === countInLine && ordinal < group.length) {
    return group[ordinal];
  }
  return group.find((call) => !call.unparsed) ?? group[group.length - 1];
}

function pickFromCallGroup(
  group: readonly ToolUseCall[],
  consumedCalls: ReadonlySet<ToolUseCall>,
  ordinal: number,
  countInLine: number,
  remainingNonValidationInLine: number,
  isValidationError: boolean,
  resultSig: string,
): ToolUseCall | undefined {
  if (group.length === 0) return undefined;
  const unconsumed = group.filter((call) => !consumedCalls.has(call));
  if (unconsumed.length === 0) {
    return pickFromExhaustedGroup(group, ordinal, countInLine, isValidationError, resultSig, true);
  }
  if (!isValidationError) {
    const valid = unconsumed.find((call) => !call.unparsed);
    if (valid) return valid;
  } else if (remainingNonValidationInLine > 0) {
    const unconsumedValidCount = unconsumed.reduce((count, call) => count + (call.unparsed ? 0 : 1), 0);
    if (unconsumedValidCount <= remainingNonValidationInLine) {
      const unparsed = unconsumed.find((call) => call.unparsed);
      if (unparsed) return unparsed;
    }
  }
  if (group.length === countInLine && ordinal < group.length && !consumedCalls.has(group[ordinal])) {
    return group[ordinal];
  }
  return unconsumed[0];
}

function resolveToolUseCall(
  calls: ToolUseCall[] | undefined,
  sourceAssistantUuid: string | undefined,
  parentUuid: string | undefined,
  parentToolUseId: string | undefined,
  lineIndex: number,
  consumedCalls: ReadonlySet<ToolUseCall>,
  remainingResultsBeforeNextCall: number,
  ordinal: number,
  countInLine: number,
  remainingNonValidationInLine: number,
  isValidationError: boolean,
  resultSig: string,
): ToolUseCall | undefined {
  if (!calls || calls.length === 0) return undefined;
  if (sourceAssistantUuid !== undefined) {
    const matched = calls.filter((call) => call.assistantUuid === sourceAssistantUuid);
    return pickFromCallGroup(
      matched,
      consumedCalls,
      ordinal,
      countInLine,
      remainingNonValidationInLine,
      isValidationError,
      resultSig,
    );
  }
  const preceding = calls.filter((call) => call.lineIndex < lineIndex);
  if (preceding.length === 0) return undefined;
  if (parentUuid !== undefined) {
    const directParent = preceding.filter((call) => call.assistantUuid === parentUuid);
    if (directParent.length > 0) {
      return pickFromCallGroup(
        directParent,
        consumedCalls,
        ordinal,
        countInLine,
        remainingNonValidationInLine,
        isValidationError,
        resultSig,
      );
    }
  }
  const scoped = preceding.filter((call) => call.parentToolUseId === parentToolUseId);
  if (scoped.length === 0) return undefined;
  const unconsumed = scoped.filter((call) => !consumedCalls.has(call));
  if (unconsumed.length === 0) {
    return pickFromExhaustedGroup(scoped, ordinal, countInLine, isValidationError, resultSig, false);
  }
  const orphanCount = Math.max(0, unconsumed.length - Math.max(1, remainingResultsBeforeNextCall));
  const window = unconsumed.slice(orphanCount);
  if (!isValidationError) {
    const validInWindow = window.find((call) => !call.unparsed);
    if (validInWindow) return validInWindow;
  } else if (remainingNonValidationInLine > 0) {
    const windowValidCount = window.reduce((count, call) => count + (call.unparsed ? 0 : 1), 0);
    if (windowValidCount <= remainingNonValidationInLine) {
      const unparsed = window.find((call) => call.unparsed);
      if (unparsed) return unparsed;
    }
  }
  return window[0];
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
    const countById = new Map<string, number>();
    const nonValidationRemainingById = new Map<string, number>();
    const ordinalById = new Map<string, number>();
    for (const block of blocks) {
      if (isToolResultBlock(block)) {
        countById.set(block.tool_use_id, (countById.get(block.tool_use_id) ?? 0) + 1);
        if (!isUnparsedValidationResultBlock(block, unparsedIds)) {
          nonValidationRemainingById.set(
            block.tool_use_id,
            (nonValidationRemainingById.get(block.tool_use_id) ?? 0) + 1,
          );
        }
      }
    }
    const lineRecorded = new Map<string, Array<ToolUseCall | undefined>>();
    blocks.forEach((block, blockIndex) => {
      if (!isToolResultBlock(block)) return;
      const toolUseId = block.tool_use_id;
      const isValidationError = isUnparsedValidationResultBlock(block, unparsedIds);
      const remainingNonValidationInLine = nonValidationRemainingById.get(toolUseId) ?? 0;
      if (!isValidationError && remainingNonValidationInLine > 0) {
        nonValidationRemainingById.set(toolUseId, remainingNonValidationInLine - 1);
      }
      const resultSig = toolResultSignature(block);
      const ordinal = ordinalById.get(toolUseId) ?? 0;
      ordinalById.set(toolUseId, ordinal + 1);
      const countInLine = countById.get(toolUseId) ?? 1;
      const replayKey = userResultReplayKey(userUuid, sourceAssistantUuid, parentUuid, scopeKey, toolUseId);
      const replayed = replayKey !== undefined ? plan.resolvedUserResults.get(replayKey) : undefined;
      let matched: ToolUseCall | undefined;
      if (replayed && replayed.length === countInLine) {
        matched = replayed[ordinal];
      } else {
        const scopeIdKey = `${scopeKey}\0${toolUseId}`;
        const consumedOffset = plan.consumedResultCountByScopeId.get(scopeIdKey) ?? 0;
        const calls = callsById.get(toolUseId);
        const remainingResultsBeforeNextCall = countRemainingResultsBeforeNextCall(
          calls,
          parentToolUseId,
          lineIndex,
          resultLinesByScopeId.get(scopeIdKey),
          consumedOffset,
        );
        plan.consumedResultCountByScopeId.set(scopeIdKey, consumedOffset + 1);
        matched = resolveToolUseCall(
          calls,
          sourceAssistantUuid,
          parentUuid,
          parentToolUseId,
          lineIndex,
          plan.consumedCalls,
          remainingResultsBeforeNextCall,
          ordinal,
          countInLine,
          remainingNonValidationInLine,
          isValidationError,
          resultSig,
        );
        if (matched) {
          plan.consumedCalls.add(matched);
          if (!matched.resultSignatures) matched.resultSignatures = new Set();
          matched.resultSignatures.add(resultSig);
        }
        if (replayKey !== undefined) {
          const recorded = lineRecorded.get(replayKey) ?? [];
          recorded.push(matched);
          lineRecorded.set(replayKey, recorded);
        }
      }
      if (!isValidationError) return;
      if (!matched?.unparsed) return;
      remove.add(blockIndex);
    });
    for (const [replayKey, recorded] of lineRecorded) {
      plan.resolvedUserResults.set(replayKey, recorded);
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
