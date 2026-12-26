import { getHeapCodeStatistics, getHeapSpaceStatistics } from 'node:v8';

const CODE_SPACE_NAMES = new Set(['code_space', 'code_large_object_space']);

export const V8_CODE_RANGE_LIMIT_BYTES: number | undefined = process.arch === 'arm64'
  ? 256 * 1024 * 1024
  : undefined;

export interface V8HeapCodeStatistics {
  codeAndMetadataBytes?: number;
  bytecodeAndMetadataBytes?: number;
  externalScriptSourceBytes?: number;
  cpuProfilerMetadataBytes?: number;
}

function readByteCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function readV8HeapCodeStatistics(): V8HeapCodeStatistics {
  const raw: unknown = getHeapCodeStatistics();
  if (!raw || typeof raw !== 'object') return {};
  const stats = raw as Partial<Record<string, unknown>>;
  const codeAndMetadataBytes = readByteCount(stats.code_and_metadata_size);
  const bytecodeAndMetadataBytes = readByteCount(stats.bytecode_and_metadata_size);
  const externalScriptSourceBytes = readByteCount(stats.external_script_source_size);
  const cpuProfilerMetadataBytes = readByteCount(stats.cpu_profiler_metadata_size);
  return {
    ...(codeAndMetadataBytes !== undefined ? { codeAndMetadataBytes } : {}),
    ...(bytecodeAndMetadataBytes !== undefined ? { bytecodeAndMetadataBytes } : {}),
    ...(externalScriptSourceBytes !== undefined ? { externalScriptSourceBytes } : {}),
    ...(cpuProfilerMetadataBytes !== undefined ? { cpuProfilerMetadataBytes } : {}),
  };
}

export function readV8CodeSpace(): { usedBytes: number; committedBytes: number } {
  let usedBytes = 0;
  let committedBytes = 0;
  for (const space of getHeapSpaceStatistics()) {
    if (!CODE_SPACE_NAMES.has(space.space_name)) continue;
    usedBytes += space.space_used_size;
    committedBytes += space.space_size;
  }
  return { usedBytes, committedBytes };
}
