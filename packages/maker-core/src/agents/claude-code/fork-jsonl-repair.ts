import { promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';

import { findClaudeSessionJsonl, resolveClaudeProjectsRoot } from './claude-projects-fs.js';
import {
  BufferedHandleWriter,
  copyHandleToHandle,
  forEachHandleLine,
  replaceFileFromTemp,
} from './jsonl-file-stream.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type JsonObject = Record<string, unknown>;

export interface RepairForkedClaudeJsonlOptions {
  sessionId: string;
  workingDir?: string;
  projectsRoot?: string;
}

export interface RepairForkedClaudeJsonlResult {
  filePath: string;
  changed: boolean;
  backupPath?: string;
  uuidMap: Map<string, string>;
  lineCount: number;
  initialContextTokens: number;
  compactBoundaryCount: number;
  remappedCompactRefCount: number;
  unresolvedCompactRefCount: number;
  invalidPreservedSegmentRefCount: number;
  clearedInvalidPreservedSegmentRefCount: number;
  compactMetadataRepairs: CompactMetadataRepair[];
}

export interface CompactMetadataRepair {
  boundaryUuid?: string;
  invalidRefs: Array<{ field: string; ref: string }>;
  removedPreservedSegment: boolean;
  removedPreservedMessages: boolean;
}

interface CompactBoundarySummary {
  lineIndex: number;
  uuid?: string;
  compactMetadata?: JsonObject;
}

interface ForkCompactRepairPlan {
  changed: boolean;
  repairedMetadataByLine: Map<number, JsonObject>;
  compactBoundaryCount: number;
  remappedCompactRefCount: number;
  unresolvedCompactRefCount: number;
  invalidPreservedSegmentRefCount: number;
  clearedInvalidPreservedSegmentRefCount: number;
  compactMetadataRepairs: CompactMetadataRepair[];
}

export function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function remapUuidStrings(
  value: unknown,
  uuidMap: Map<string, string>,
): { value: unknown; changed: boolean; remapped: number; unresolved: number } {
  if (typeof value === 'string') {
    const mapped = uuidMap.get(value);
    if (mapped) return { value: mapped, changed: true, remapped: 1, unresolved: 0 };
    return {
      value,
      changed: false,
      remapped: 0,
      unresolved: UUID_RE.test(value) ? 1 : 0,
    };
  }

  if (Array.isArray(value)) {
    let changed = false;
    let remapped = 0;
    let unresolved = 0;
    const next = value.map((item) => {
      const result = remapUuidStrings(item, uuidMap);
      changed ||= result.changed;
      remapped += result.remapped;
      unresolved += result.unresolved;
      return result.value;
    });
    return { value: changed ? next : value, changed, remapped, unresolved };
  }

  if (isRecord(value)) {
    let changed = false;
    let remapped = 0;
    let unresolved = 0;
    const next: JsonObject = {};
    for (const [key, item] of Object.entries(value)) {
      const result = remapUuidStrings(item, uuidMap);
      changed ||= result.changed;
      remapped += result.remapped;
      unresolved += result.unresolved;
      next[key] = result.value;
    }
    return { value: changed ? next : value, changed, remapped, unresolved };
  }

  return { value, changed: false, remapped: 0, unresolved: 0 };
}

function invalidPreservedSegmentRefsFromMetadata(
  metadata: JsonObject | undefined,
  newUuids: Set<string>,
): Array<{ field: string; ref: string }> {
  if (!metadata) return [];
  const segment = metadata.preservedSegment;
  if (!isRecord(segment)) return [];

  const invalidRefs: Array<{ field: string; ref: string }> = [];
  for (const field of ['headUuid', 'anchorUuid', 'tailUuid']) {
    const ref = segment[field];
    if (typeof ref === 'string' && !newUuids.has(ref)) {
      invalidRefs.push({ field, ref });
    }
  }
  return invalidRefs;
}

function clearInvalidCompactBoundaryMetadata(
  boundaryUuid: string | undefined,
  metadata: JsonObject | undefined,
  newUuids: Set<string>,
): { metadata?: JsonObject; repair?: CompactMetadataRepair } {
  if (!metadata) return { metadata };

  const invalidRefs = invalidPreservedSegmentRefsFromMetadata(metadata, newUuids);
  if (invalidRefs.length === 0) return { metadata };

  const removedPreservedSegment = Object.prototype.hasOwnProperty.call(metadata, 'preservedSegment');
  const removedPreservedMessages = Object.prototype.hasOwnProperty.call(metadata, 'preservedMessages');
  const nextMetadata: JsonObject = { ...metadata };
  delete nextMetadata.preservedSegment;
  delete nextMetadata.preservedMessages;

  return {
    metadata: nextMetadata,
    repair: {
      boundaryUuid,
      invalidRefs,
      removedPreservedSegment,
      removedPreservedMessages,
    },
  };
}

function finitePositiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function compactPostTokens(entry: JsonObject): number | undefined {
  if (entry.type !== 'system' || entry.subtype !== 'compact_boundary') return undefined;
  const metadata = isRecord(entry.compactMetadata)
    ? entry.compactMetadata
    : isRecord(entry.compact_metadata)
      ? entry.compact_metadata
      : undefined;
  if (!metadata) return undefined;
  return finitePositiveNumber(metadata.postTokens) ?? finitePositiveNumber(metadata.post_tokens);
}

function isCompactBoundary(entry: JsonObject): boolean {
  return entry.type === 'system' && entry.subtype === 'compact_boundary';
}

function usageContextTokens(entry: JsonObject): number | undefined {
  const message = isRecord(entry.message) ? entry.message : undefined;
  const usage = isRecord(message?.usage)
    ? message.usage
    : isRecord(entry.usage)
      ? entry.usage
      : undefined;
  if (!usage) return undefined;

  const input = finitePositiveNumber(usage.input_tokens) ?? finitePositiveNumber(usage.inputTokens) ?? 0;
  const cacheRead =
    finitePositiveNumber(usage.cache_read_input_tokens) ??
    finitePositiveNumber(usage.cacheReadInputTokens) ??
    0;
  const cacheCreate =
    finitePositiveNumber(usage.cache_creation_input_tokens) ??
    finitePositiveNumber(usage.cacheCreationInputTokens) ??
    0;
  const total = input + cacheRead + cacheCreate;
  return total > 0 ? total : undefined;
}

function parseJsonlLine(line: string, index: number): JsonObject {
  try {
    return JSON.parse(line) as JsonObject;
  } catch {
    const preview = line.slice(0, 120);
    throw new Error(`Fork JSONL parse error at line ${index + 1}: ${preview}`);
  }
}

interface ForkMetadataAccumulator {
  uuidMap: Map<string, string>;
  newUuids: Set<string>;
  compactBoundaries: CompactBoundarySummary[];
  nonBoundaryCompactMetadata: JsonObject[];
  initialContextTokens: number;
}

function createForkMetadataAccumulator(): ForkMetadataAccumulator {
  return {
    uuidMap: new Map<string, string>(),
    newUuids: new Set<string>(),
    compactBoundaries: [],
    nonBoundaryCompactMetadata: [],
    initialContextTokens: 0,
  };
}

function accumulateForkEntry(
  acc: ForkMetadataAccumulator,
  entry: JsonObject,
  lineIndex: number,
): void {
  const uuid = entry.uuid;
  if (typeof uuid === 'string') {
    acc.newUuids.add(uuid);
    const forkedFrom = entry.forkedFrom;
    const oldUuid = isRecord(forkedFrom) ? forkedFrom.messageUuid : undefined;
    if (typeof oldUuid === 'string') {
      acc.uuidMap.set(oldUuid, uuid);
    }
  }

  if (isCompactBoundary(entry)) {
    acc.initialContextTokens = compactPostTokens(entry) ?? 0;
    acc.compactBoundaries.push({
      lineIndex,
      uuid: typeof uuid === 'string' ? uuid : undefined,
      compactMetadata: isRecord(entry.compactMetadata) ? entry.compactMetadata : undefined,
    });
    return;
  }

  const usageTokens = usageContextTokens(entry);
  if (usageTokens !== undefined) {
    acc.initialContextTokens = usageTokens;
  }
  if (isRecord(entry.compactMetadata) && isRecord(entry.compactMetadata.preservedSegment)) {
    acc.nonBoundaryCompactMetadata.push({
      preservedSegment: {
        headUuid: entry.compactMetadata.preservedSegment.headUuid,
        anchorUuid: entry.compactMetadata.preservedSegment.anchorUuid,
        tailUuid: entry.compactMetadata.preservedSegment.tailUuid,
      },
    });
  }
}

function planForkCompactRepair(acc: ForkMetadataAccumulator): ForkCompactRepairPlan {
  let changed = false;
  let compactBoundaryCount = 0;
  let remappedCompactRefCount = 0;
  let unresolvedCompactRefCount = 0;
  let clearedInvalidPreservedSegmentRefCount = 0;
  const compactMetadataRepairs: CompactMetadataRepair[] = [];
  const repairedMetadataByLine = new Map<number, JsonObject>();
  let invalidPreservedSegmentRefCount = 0;

  for (const boundary of acc.compactBoundaries) {
    compactBoundaryCount += 1;
    let nextMetadata = boundary.compactMetadata;
    let lineChanged = false;
    if (nextMetadata) {
      const result = remapUuidStrings(nextMetadata, acc.uuidMap);
      remappedCompactRefCount += result.remapped;
      unresolvedCompactRefCount += result.unresolved;
      if (result.changed && isRecord(result.value)) {
        changed = true;
        lineChanged = true;
        nextMetadata = result.value;
      }
    }

    const cleaned = clearInvalidCompactBoundaryMetadata(boundary.uuid, nextMetadata, acc.newUuids);
    if (cleaned.repair) {
      changed = true;
      lineChanged = true;
      clearedInvalidPreservedSegmentRefCount += cleaned.repair.invalidRefs.length;
      compactMetadataRepairs.push(cleaned.repair);
      nextMetadata = cleaned.metadata;
    }

    if (lineChanged && nextMetadata) {
      repairedMetadataByLine.set(boundary.lineIndex, nextMetadata);
    }
    invalidPreservedSegmentRefCount += invalidPreservedSegmentRefsFromMetadata(nextMetadata, acc.newUuids).length;
  }

  for (const metadata of acc.nonBoundaryCompactMetadata) {
    invalidPreservedSegmentRefCount += invalidPreservedSegmentRefsFromMetadata(metadata, acc.newUuids).length;
  }

  return {
    changed,
    repairedMetadataByLine,
    compactBoundaryCount,
    remappedCompactRefCount,
    unresolvedCompactRefCount,
    invalidPreservedSegmentRefCount,
    clearedInvalidPreservedSegmentRefCount,
    compactMetadataRepairs,
  };
}

export function repairForkedClaudeJsonlText(text: string): Omit<RepairForkedClaudeJsonlResult, 'filePath'> & {
  text: string;
} {
  const hadTrailingNewline = text.endsWith('\n');
  const rawLines = text.split('\n');
  if (hadTrailingNewline) rawLines.pop();

  const acc = createForkMetadataAccumulator();
  for (let index = 0; index < rawLines.length; index += 1) {
    const rawLine = rawLines[index];
    let entry: JsonObject;
    try {
      entry = parseJsonlLine(rawLine, index);
    } catch (error) {
      if (index === rawLines.length - 1 && !hadTrailingNewline && rawLine.length > 0) continue;
      throw error;
    }
    accumulateForkEntry(acc, entry, index);
  }

  const plan = planForkCompactRepair(acc);
  const nextText = plan.changed
    ? `${rawLines
      .map((rawLine, index) => {
        const nextMetadata = plan.repairedMetadataByLine.get(index);
        if (!nextMetadata) return rawLine;
        const entry = parseJsonlLine(rawLine, index);
        return JSON.stringify({ ...entry, compactMetadata: nextMetadata });
      })
      .join('\n')}${hadTrailingNewline ? '\n' : ''}`
    : text;

  return {
    text: nextText,
    changed: plan.changed,
    uuidMap: acc.uuidMap,
    lineCount: rawLines.length,
    initialContextTokens: acc.initialContextTokens,
    compactBoundaryCount: plan.compactBoundaryCount,
    remappedCompactRefCount: plan.remappedCompactRefCount,
    unresolvedCompactRefCount: plan.unresolvedCompactRefCount,
    invalidPreservedSegmentRefCount: plan.invalidPreservedSegmentRefCount,
    clearedInvalidPreservedSegmentRefCount: plan.clearedInvalidPreservedSegmentRefCount,
    compactMetadataRepairs: plan.compactMetadataRepairs,
  };
}

function backupTimestamp(): string {
  return new Date().toISOString().replace(/[-:.]/g, '').replace('T', '-').replace('Z', '');
}

export async function createClaudeJsonlBackup(
  filePath: string,
  original: string,
  mode?: number,
): Promise<string> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const suffix = `${backupTimestamp()}${attempt === 0 ? '' : `-${attempt}`}`;
    const backupPath = `${filePath}.bak.${suffix}`;
    try {
      await fs.writeFile(backupPath, original, {
        encoding: 'utf8',
        flag: 'wx',
        ...(mode !== undefined ? { mode } : {}),
      });
      if (mode !== undefined) await fs.chmod(backupPath, mode).catch(() => undefined);
      return backupPath;
    } catch (error) {
      if (isRecord(error) && error.code === 'EEXIST') continue;
      throw error;
    }
  }
  throw new Error(`Unable to create unique Claude JSONL backup for ${filePath}`);
}

async function createClaudeJsonlBackupFromHandle(
  filePath: string,
  sourceHandle: FileHandle,
  mode?: number,
): Promise<string> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const suffix = `${backupTimestamp()}${attempt === 0 ? '' : `-${attempt}`}`;
    const backupPath = `${filePath}.bak.${suffix}`;
    let writer: FileHandle | undefined;
    try {
      writer = await fs.open(backupPath, 'wx', mode);
    } catch (error) {
      if (isRecord(error) && error.code === 'EEXIST') continue;
      throw error;
    }
    try {
      await copyHandleToHandle(sourceHandle, writer);
      if (mode !== undefined) await writer.chmod(mode).catch(() => undefined);
      await writer.close();
      writer = undefined;
      return backupPath;
    } catch (error) {
      if (writer) await writer.close().catch(() => undefined);
      await fs.rm(backupPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }
  throw new Error(`Unable to create unique Claude JSONL backup for ${filePath}`);
}

export async function repairForkedClaudeSessionJsonl(
  options: RepairForkedClaudeJsonlOptions,
): Promise<RepairForkedClaudeJsonlResult> {
  const projectsRoot = options.projectsRoot ?? resolveClaudeProjectsRoot();
  const filePath = await findClaudeSessionJsonl(options.sessionId, options.workingDir, projectsRoot);
  if (!filePath) {
    throw new Error(`Claude session JSONL ${options.sessionId} not found under ${projectsRoot}`);
  }

  let sourceHandle: FileHandle | undefined = await fs.open(filePath, 'r');
  let backupPath: string | undefined;
  let tmpPath: string | undefined;

  try {
    const acc = createForkMetadataAccumulator();
    let malformedTailError: unknown;
    const passSummary = await forEachHandleLine(sourceHandle, (rawLine, index, isLast) => {
      let entry: JsonObject;
      try {
        entry = parseJsonlLine(rawLine.toString('utf8'), index);
      } catch (error) {
        if (isLast && rawLine.length > 0) {
          malformedTailError = error;
          return;
        }
        throw error;
      }
      accumulateForkEntry(acc, entry, index);
    });
    if (malformedTailError !== undefined && passSummary.hadTrailingNewline) {
      throw malformedTailError;
    }

    const plan = planForkCompactRepair(acc);

    if (plan.changed) {
      const originalMode = (await sourceHandle.stat()).mode & 0o777;
      backupPath = await createClaudeJsonlBackupFromHandle(filePath, sourceHandle, originalMode);
      tmpPath = `${filePath}.repair-${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`;
      const tmpHandle = await fs.open(tmpPath, 'w', originalMode);
      try {
        const writer = new BufferedHandleWriter(tmpHandle);
        await forEachHandleLine(sourceHandle, async (rawLine, index) => {
          if (index > 0) await writer.write('\n');
          const nextMetadata = plan.repairedMetadataByLine.get(index);
          if (!nextMetadata) {
            await writer.write(rawLine);
            return;
          }
          const entry = parseJsonlLine(rawLine.toString('utf8'), index);
          await writer.write(JSON.stringify({ ...entry, compactMetadata: nextMetadata }));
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
      const { recoveredFromBackup } = await replaceFileFromTemp(
        replacementPath,
        filePath,
        originalMode,
        backupPath,
      );
      if (recoveredFromBackup) {
        throw new Error('Failed to write repaired Claude session JSONL. Restored original from backup.');
      }
    }

    return {
      filePath,
      changed: plan.changed,
      ...(backupPath ? { backupPath } : {}),
      uuidMap: acc.uuidMap,
      lineCount: passSummary.lineCount,
      initialContextTokens: acc.initialContextTokens,
      compactBoundaryCount: plan.compactBoundaryCount,
      remappedCompactRefCount: plan.remappedCompactRefCount,
      unresolvedCompactRefCount: plan.unresolvedCompactRefCount,
      invalidPreservedSegmentRefCount: plan.invalidPreservedSegmentRefCount,
      clearedInvalidPreservedSegmentRefCount: plan.clearedInvalidPreservedSegmentRefCount,
      compactMetadataRepairs: plan.compactMetadataRepairs,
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
