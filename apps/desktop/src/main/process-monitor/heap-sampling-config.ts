import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_HEAP_CHECK_MS = 15_000;

export function readMainHeapSamplingConfig(logDir: string): { checkIntervalMs: number } | null {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(logDir, 'log-config.json'), 'utf-8'));
    if (config?.mainHeapSampling !== true) return null;
    const ms = config.mainHeapCheckIntervalMs;
    return {
      checkIntervalMs: Number.isInteger(ms) && ms >= 5_000 && ms <= 60_000 ? ms : DEFAULT_HEAP_CHECK_MS,
    };
  } catch {
    return null;
  }
}
