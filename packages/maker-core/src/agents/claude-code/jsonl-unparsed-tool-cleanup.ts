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
  lineIndex: number;
  assistantUuid?: string;
  parentToolUseId?: string;
  unparsed: boolean;
}

interface CleanupPlan {
  removeLines: Set<number>;
  removeBlockIndexes: Map<number, Set<number>>;
  removeToolUseResult: Set<number>;
  removedUuidToParent: Map<string, string | undefined>;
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

function collectToolUseCalls(
  entry: JsonObject,
  lineIndex: number,
  unparsedIds: Set<string>,
  callsById: Map<string, ToolUseCall[]>,
): void {
  if (entry.type === 'api-request-blob') return;
  if (entry.type !== 'assistant' && messageRole(entry) !== 'assistant') return;
  const blocks = messageContentBlocks(entry);
  if (!blocks) return;
  const assistantUuid = nonEmptyString(entry.uuid);
  const parentToolUseId = nonEmptyString(entry.parent_tool_use_id);
  for (const block of blocks) {
    if (!isToolUseBlock(block)) continue;
    const unparsed = isUnparsedToolInput(block.input);
    const id = block.id;
    if (unparsed) unparsedIds.add(id);
    const calls = callsById.get(id) ?? [];
    calls.push({ lineIndex, assistantUuid, parentToolUseId, unparsed });
    callsById.set(id, calls);
  }
}

function pruneUnrelatedCalls(
  callsById: Map<string, ToolUseCall[]>,
  unparsedIds: ReadonlySet<string>,
): void {
  for (const id of callsById.keys()) {
    if (!unparsedIds.has(id)) callsById.delete(id);
  }
}

interface EntryNodeInfo {
  role: unknown;
  parentUuid: string | undefined;
  parentToolUseId: string | undefined;
  isToolResultUser: boolean;
}

function recordEntryNode(entry: JsonObject, entryByUuid: Map<string, EntryNodeInfo>): void {
  const uuid = nonEmptyString(entry.uuid);
  if (!uuid || entry.type === 'api-request-blob') return;
  const role = messageRole(entry) ?? entry.type;
  const blocks = messageContentBlocks(entry);
  entryByUuid.set(uuid, {
    role,
    parentUuid: nonEmptyString(entry.parentUuid),
    parentToolUseId: nonEmptyString(entry.parent_tool_use_id),
    isToolResultUser: role === 'user' && (blocks?.some((block) => isToolResultBlock(block)) ?? false),
  });
}

function resolveOwnerAssistantUuids(
  parentUuid: string | undefined,
  parentToolUseId: string | undefined,
  entryByUuid: ReadonlyMap<string, EntryNodeInfo>,
): ReadonlySet<string> | undefined {
  let current = parentUuid;
  const seen = new Set<string>();
  while (current !== undefined && !seen.has(current)) {
    seen.add(current);
    const node = entryByUuid.get(current);
    if (!node || node.parentToolUseId !== parentToolUseId) return undefined;
    if (node.role === 'assistant') {
      const assistants = new Set<string>([current]);
      let prev = node.parentUuid;
      while (prev !== undefined && !seen.has(prev)) {
        seen.add(prev);
        const prevNode = entryByUuid.get(prev);
        if (!prevNode || prevNode.role !== 'assistant' || prevNode.parentToolUseId !== parentToolUseId) break;
        assistants.add(prev);
        prev = prevNode.parentUuid;
      }
      return assistants;
    }
    if (!node.isToolResultUser) return undefined;
    current = node.parentUuid;
  }
  return undefined;
}

function matchesUnparsedCall(
  calls: readonly ToolUseCall[] | undefined,
  sourceAssistantUuid: string | undefined,
  parentUuid: string | undefined,
  parentToolUseId: string | undefined,
  lineIndex: number,
  entryByUuid: ReadonlyMap<string, EntryNodeInfo>,
): boolean {
  if (!calls || calls.length === 0) return false;
  if (sourceAssistantUuid !== undefined) {
    const matched = calls.filter((call) => call.assistantUuid === sourceAssistantUuid);
    return matched.length > 0 && matched.every((call) => call.unparsed);
  }
  const preceding = calls.filter((call) => call.lineIndex < lineIndex);
  if (preceding.length === 0) return false;
  const scoped = preceding.filter((call) => call.parentToolUseId === parentToolUseId);
  if (parentUuid !== undefined) {
    const ownerAssistantUuids = resolveOwnerAssistantUuids(parentUuid, parentToolUseId, entryByUuid);
    if (ownerAssistantUuids !== undefined) {
      const matched = preceding.filter(
        (call) => call.assistantUuid !== undefined && ownerAssistantUuids.has(call.assistantUuid),
      );
      return matched.length > 0 && matched.every((call) => call.unparsed);
    }
    if (scoped.some((call) => !call.unparsed)) {
      return false;
    }
  }
  if (scoped.length === 0) return false;
  const latestLine = scoped[scoped.length - 1]!.lineIndex;
  return scoped.every((call) => call.lineIndex !== latestLine || call.unparsed);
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
    removedToolUseCount: 0,
    removedToolResultCount: 0,
    removedBlobCount: 0,
  };
}

function planEntryCleanup(
  entry: JsonObject,
  lineIndex: number,
  unparsedIds: ReadonlySet<string>,
  callsById: ReadonlyMap<string, ToolUseCall[]>,
  entryByUuid: ReadonlyMap<string, EntryNodeInfo>,
  plan: CleanupPlan,
): void {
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
    const sourceAssistantUuid = nonEmptyString(entry.sourceToolAssistantUUID);
    const parentUuid = nonEmptyString(entry.parentUuid);
    const parentToolUseId = nonEmptyString(entry.parent_tool_use_id);
    blocks.forEach((block, blockIndex) => {
      if (!isUnparsedValidationResultBlock(block, unparsedIds)) return;
      const toolUseId = (block as JsonObject & { tool_use_id: string }).tool_use_id;
      if (!matchesUnparsedCall(callsById.get(toolUseId), sourceAssistantUuid, parentUuid, parentToolUseId, lineIndex, entryByUuid)) return;
      remove.add(blockIndex);
    });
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

  const unparsedIds = new Set<string>();
  const callsById = new Map<string, ToolUseCall[]>();
  const entryByUuid = new Map<string, EntryNodeInfo>();
  const parsedEntries: Array<JsonObject | null> = [];
  let keptMalformedTailLine = false;
  for (let index = 0; index < rawLines.length; index += 1) {
    const line = rawLines[index];
    try {
      const entry = JSON.parse(line) as JsonObject;
      parsedEntries.push(entry);
      recordEntryNode(entry, entryByUuid);
      collectToolUseCalls(entry, index, unparsedIds, callsById);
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
  pruneUnrelatedCalls(callsById, unparsedIds);

  const plan = createCleanupPlan();
  for (let index = 0; index < parsedEntries.length; index += 1) {
    const entry = parsedEntries[index];
    if (entry) planEntryCleanup(entry, index, unparsedIds, callsById, entryByUuid, plan);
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

    const unparsedIds = new Set<string>();
    const callsById = new Map<string, ToolUseCall[]>();
    const entryByUuid = new Map<string, EntryNodeInfo>();
    let keptMalformedTailLine = false;
    await forEachHandleLine(sourceHandle, (rawLine, index, isLast) => {
      const lineText = rawLine.toString('utf8');
      try {
        const entry = JSON.parse(lineText) as JsonObject;
        recordEntryNode(entry, entryByUuid);
        collectToolUseCalls(entry, index, unparsedIds, callsById);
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
    pruneUnrelatedCalls(callsById, unparsedIds);

    const plan = createCleanupPlan();
    await forEachHandleLine(sourceHandle, (rawLine, index, isLast) => {
      const lineText = rawLine.toString('utf8');
      try {
        const entry = JSON.parse(lineText) as JsonObject;
        planEntryCleanup(entry, index, unparsedIds, callsById, entryByUuid, plan);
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
