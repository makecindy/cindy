import { describe, expect, it, vi } from 'vitest';
import { detectLocalGpuMemory } from '../localHostGpu.js';
import {
  NVIDIA_SMI_MEMORY_QUERY,
  parseNvidiaGpuMemoryCsv,
  probeNvidiaGpuMemory,
  type WindowsGpuProbeDeps,
} from '../windowsGpuProbe.js';

const MIB = 1024 ** 2;
const N1X_NAME = 'NVIDIA RTX Spark N1X (6144-core Blackwell RTX GPU)';

describe('nvidia-smi memory query', () => {
  it.each(['[N/A]', '[Not Supported]', 'N/A', 'Not Supported'])(
    'reads the N1X row and skips an NPU reporting %s',
    (npuMemory) => {
      expect(parseNvidiaGpuMemoryCsv(`${N1X_NAME}, 64000\r\nNVIDIA NPU, ${npuMemory}\r\n`)).toEqual({
        name: N1X_NAME,
        dedicatedBytes: 64000 * MIB,
      });
    },
  );

  it('keeps commas inside names and picks the largest GPU', () => {
    expect(
      parseNvidiaGpuMemoryCsv('GPU, small, 8192\nGPU, large, 24576\n'),
    ).toEqual({ name: 'GPU, large', dedicatedBytes: 24576 * MIB });
  });

  it.each(['', 'NVIDIA NPU, [N/A]', 'No devices were found', 'NVIDIA GPU, 0'])(
    'returns no usable GPU for %j',
    (stdout) => {
      expect(parseNvidiaGpuMemoryCsv(stdout)).toBeNull();
    },
  );

  it('keeps memory when the name column is empty', () => {
    expect(parseNvidiaGpuMemoryCsv(', 4096')).toEqual({ dedicatedBytes: 4096 * MIB });
  });

  function deps(exec: WindowsGpuProbeDeps['exec']): WindowsGpuProbeDeps {
    return {
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows' },
      fileExists: async (file) => file === 'C:\\Windows\\System32\\nvidia-smi.exe',
      exec,
    };
  }

  it('asks nvidia-smi for names and total memory as CSV', async () => {
    const exec = vi.fn(async () => ({ stdout: `${N1X_NAME}, 64000\r\nNVIDIA NPU, [N/A]\r\n` }));
    await expect(probeNvidiaGpuMemory(undefined, deps(exec))).resolves.toEqual({
      name: N1X_NAME,
      dedicatedBytes: 64000 * MIB,
    });
    expect(exec).toHaveBeenCalledWith(
      'C:\\Windows\\System32\\nvidia-smi.exe',
      NVIDIA_SMI_MEMORY_QUERY,
      expect.objectContaining({ windowsHide: true }),
    );
    expect(NVIDIA_SMI_MEMORY_QUERY).toEqual([
      '--query-gpu=name,memory.total',
      '--format=csv,noheader,nounits',
    ]);
  });

  it('returns nothing off Windows, without nvidia-smi or when it fails', async () => {
    const exec = vi.fn(async () => ({ stdout: `${N1X_NAME}, 64000` }));
    await expect(probeNvidiaGpuMemory(undefined, { ...deps(exec), platform: 'darwin' })).resolves.toBeNull();
    await expect(
      probeNvidiaGpuMemory(undefined, { ...deps(exec), fileExists: async () => false }),
    ).resolves.toBeNull();
    expect(exec).not.toHaveBeenCalled();
    await expect(
      probeNvidiaGpuMemory(undefined, deps(async () => { throw new Error('timeout'); })),
    ).resolves.toBeNull();
  });
});

describe('local host GPU detection', () => {
  const gpu = { name: N1X_NAME, dedicatedBytes: 64000 * MIB };

  it('reports NVIDIA unified memory on ARM64 Windows', async () => {
    const probe = vi.fn(async () => gpu);
    await expect(detectLocalGpuMemory({ platform: 'win32', arch: () => 'arm64', probe })).resolves.toEqual({
      kind: 'nvidia-unified',
      name: N1X_NAME,
      dedicatedBytes: 64000 * MIB,
    });
  });

  it.each<[NodeJS.Platform, string]>([
    ['win32', 'x64'],
    ['darwin', 'arm64'],
    ['linux', 'arm64'],
  ])('does not run nvidia-smi on %s %s', async (platform, arch) => {
    const probe = vi.fn(async () => gpu);
    await expect(detectLocalGpuMemory({ platform, arch: () => arch, probe })).resolves.toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
  });

  it('falls back when no GPU is found or the probe throws', async () => {
    await expect(
      detectLocalGpuMemory({ platform: 'win32', arch: () => 'arm64', probe: async () => null }),
    ).resolves.toBeUndefined();
    await expect(
      detectLocalGpuMemory({
        platform: 'win32',
        arch: () => 'arm64',
        probe: async () => { throw Object.assign(new Error('spawn'), { code: 'ENOENT' }); },
      }),
    ).resolves.toBeUndefined();
  });
});
