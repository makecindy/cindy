import { mobileDebugLog } from '@/debug/mobileDebugLog';

type MemoryPressureReleaser = () => void;

const memoryPressureReleasers = new Map<string, MemoryPressureReleaser>();

export function registerMemoryPressureReleaser(
  id: string,
  release: MemoryPressureReleaser,
): () => void {
  memoryPressureReleasers.set(id, release);
  return () => {
    if (memoryPressureReleasers.get(id) === release) memoryPressureReleasers.delete(id);
  };
}

export function runMemoryPressureReleasers(): void {
  for (const [id, release] of [...memoryPressureReleasers]) {
    try {
      release();
    } catch (error) {
      mobileDebugLog('warn', 'recovery', 'memory pressure releaser failed', {
        code: 'MEMORY_PRESSURE_RELEASER_FAILED',
        releaserId: id,
        reason: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
}
