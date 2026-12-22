import { getHeapSpaceStatistics } from 'node:v8';

const CODE_SPACE_NAMES = new Set(['code_space', 'code_large_object_space']);

export const V8_CODE_RANGE_LIMIT_BYTES: number | undefined = process.arch === 'arm64'
  ? 256 * 1024 * 1024
  : undefined;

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
