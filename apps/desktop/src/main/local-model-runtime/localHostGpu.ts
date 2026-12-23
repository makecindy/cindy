import { createLogger } from '../logger.js';
import type { LocalGpuMemory } from '../../shared/localModelRuntime.js';
import { localRuntimeArch } from './runtimeArch.js';
import { probeNvidiaGpuMemory, type NvidiaGpuMemory } from './windowsGpuProbe.js';

const log = createLogger('local-host-gpu');

export interface LocalHostGpuDeps {
  platform: NodeJS.Platform;
  arch: () => string;
  probe: () => Promise<NvidiaGpuMemory | null>;
}

function probeFailure(error: unknown): { code: string; signal?: string; killed?: true } {
  const failure = error as { code?: unknown; signal?: unknown; killed?: unknown } | undefined;
  const code = typeof failure?.code === 'string' && /^[A-Z0-9_]{1,32}$/.test(failure.code)
    ? failure.code
    : typeof failure?.code === 'number' && Number.isInteger(failure.code) ? `EXIT_${failure.code}` : 'UNKNOWN';
  const signal = typeof failure?.signal === 'string' && /^SIG[A-Z0-9]{1,12}$/.test(failure.signal)
    ? failure.signal
    : undefined;
  return { code, ...(signal ? { signal } : {}), ...(failure?.killed === true ? { killed: true as const } : {}) };
}

export async function detectLocalGpuMemory(
  deps: LocalHostGpuDeps,
): Promise<LocalGpuMemory | undefined> {
  if (deps.platform !== 'win32' || deps.arch() !== 'arm64') return undefined;
  try {
    const gpu = await deps.probe();
    if (!gpu) return undefined;
    return { kind: 'nvidia-unified', ...(gpu.name ? { name: gpu.name } : {}), dedicatedBytes: gpu.dedicatedBytes };
  } catch (error) {
    log.warn('gpu memory probe failed', probeFailure(error));
    return undefined;
  }
}

let cached: Promise<LocalGpuMemory | undefined> | undefined;

export function localGpuMemory(): Promise<LocalGpuMemory | undefined> {
  cached ??= detectLocalGpuMemory({
    platform: process.platform,
    arch: localRuntimeArch,
    probe: () => probeNvidiaGpuMemory(),
  }).then((gpu) => {
    if (gpu) {
      log.info('local models use NVIDIA dedicated memory as the recommendation budget', {
        dedicatedMiB: Math.round(gpu.dedicatedBytes / (1024 * 1024)),
      });
    }
    return gpu;
  });
  return cached;
}
