import { beforeEach, describe, expect, it, vi } from 'vitest';
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('../../logger.js', () => ({ createLogger: () => log }));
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

  it('returns nothing off Windows, without nvidia-smi, when cancelled or when it disappears', async () => {
    const exec = vi.fn(async () => ({ stdout: `${N1X_NAME}, 64000` }));
    await expect(probeNvidiaGpuMemory(undefined, { ...deps(exec), platform: 'darwin' })).resolves.toBeNull();
    await expect(
      probeNvidiaGpuMemory(undefined, { ...deps(exec), fileExists: async () => false }),
    ).resolves.toBeNull();
    expect(exec).not.toHaveBeenCalled();
    const controller = new AbortController();
    await expect(
      probeNvidiaGpuMemory(controller.signal, deps(async () => {
        controller.abort();
        throw Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
      })),
    ).resolves.toBeNull();
    await expect(
      probeNvidiaGpuMemory(undefined, deps(async () => {
        throw Object.assign(new Error('spawn nvidia-smi ENOENT'), { code: 'ENOENT' });
      })),
    ).resolves.toBeNull();
  });

  it('surfaces unexpected nvidia-smi failures to the caller', async () => {
    const failure = Object.assign(new Error('Command failed'), { code: 'ETIMEDOUT', killed: true, signal: 'SIGTERM' });
    await expect(probeNvidiaGpuMemory(undefined, deps(async () => { throw failure; }))).rejects.toBe(failure);
  });
});

describe('local host GPU detection', () => {
  const gpu = { name: N1X_NAME, dedicatedBytes: 64000 * MIB };
  beforeEach(() => {
    log.warn.mockClear();
  });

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

  it('falls back quietly when no GPU is found', async () => {
    await expect(
      detectLocalGpuMemory({ platform: 'win32', arch: () => 'arm64', probe: async () => null }),
    ).resolves.toBeUndefined();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it.each<[string, unknown, Record<string, unknown>]>([
    ['a timeout', Object.assign(new Error('C:\\Users\\someone\\nvidia-smi.exe timed out'), {
      code: 'ETIMEDOUT', killed: true, signal: 'SIGTERM',
    }), { code: 'ETIMEDOUT', killed: true, signal: 'SIGTERM' }],
    ['a non-zero exit', Object.assign(new Error('NVIDIA-SMI has failed'), { code: 9 }), { code: 'EXIT_9' }],
    ['an unknown error', new Error('stdout maxBuffer length exceeded at C:\\Users\\someone'), { code: 'UNKNOWN' }],
  ])('falls back and logs one sanitized summary for %s', async (_label, failure, summary) => {
    await expect(
      detectLocalGpuMemory({ platform: 'win32', arch: () => 'arm64', probe: async () => { throw failure; } }),
    ).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith('gpu memory probe failed', summary);
    expect(JSON.stringify(log.warn.mock.calls)).not.toMatch(/someone|Users|nvidia-smi\.exe/);
  });
});
