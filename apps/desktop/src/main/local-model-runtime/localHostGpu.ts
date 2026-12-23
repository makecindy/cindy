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

export async function detectLocalGpuMemory(
  deps: LocalHostGpuDeps,
): Promise<LocalGpuMemory | undefined> {
  if (deps.platform !== 'win32' || deps.arch() !== 'arm64') return undefined;
  try {
    const gpu = await deps.probe();
    if (!gpu) return undefined;
    return { kind: 'nvidia-unified', ...(gpu.name ? { name: gpu.name } : {}), dedicatedBytes: gpu.dedicatedBytes };
  } catch (error) {
    log.warn('gpu memory probe failed', {
      code: (error as NodeJS.ErrnoException | undefined)?.code ?? 'UNKNOWN',
    });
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
