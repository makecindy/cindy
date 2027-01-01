import { describe, expect, it, vi } from 'vitest';
import {
  isSoftwareVulkanIcd,
  parseDisplayClassVulkanDrivers,
  parseKhronosVulkanDrivers,
  parseNvidiaSmiCudaVersion,
  probeWindowsAcceleration,
  windowsNvidiaSmiCandidates,
  windowsRegBin,
  windowsVulkanLoaderPath,
  type WindowsGpuProbeDeps,
} from '../windowsGpuProbe.js';

const PROART_NVIDIA_SMI = [
  '+-----------------------------------------------------------------------------------------+',
  '| NVIDIA-SMI 617.31                 KMD Version: 617.31        CUDA UMD Version: 13.4     |',
  '+-----------------------------------------+------------------------+----------------------+',
  '|   0  NVIDIA RTX Spark N1X (61...  WDDM  |   0000000F:01:00.0  On |                  N/A |',
  '+-----------------------------------------+------------------------+----------------------+',
].join('\n');

const CLASSIC_NVIDIA_SMI = [
  '+-----------------------------------------------------------------------------------------+',
  '| NVIDIA-SMI 560.94                 Driver Version: 560.94         CUDA Version: 12.6     |',
  '+-----------------------------------------+------------------------+----------------------+',
  '|   0  NVIDIA GeForce RTX 4090      WDDM  |   00000000:01:00.0  On |                  N/A |',
  '+-----------------------------------------+------------------------+----------------------+',
].join('\n');

const DISPLAY_CLASS_REG_OUTPUT = [
  'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0000',
  '    VulkanDriverName    REG_SZ    C:\\Windows\\System32\\DriverStore\\FileRepository\\nv_asdt_woa.inf_arm64_5aad16ad385717e4\\nv-vk-a64x.json',
  '',
  '搜索结束: 找到 1 匹配。',
].join('\r\n');

const KHRONOS_REG_OUTPUT = [
  'HKEY_LOCAL_MACHINE\\SOFTWARE\\Khronos\\Vulkan\\Drivers',
  '    C:\\Drivers\\qcvk.json    REG_DWORD    0x0',
  '    C:\\Drivers\\disabled.json    REG_DWORD    0x1',
  '    C:\\Drivers\\lvp_icd.aarch64.json    REG_DWORD    0x0',
].join('\r\n');

describe('windowsGpuProbe', () => {
  it('resolves trusted Windows system paths for nvidia-smi, vulkan-1.dll, and reg.exe', () => {
    const env = { SystemRoot: 'D:\\Windows', ProgramFiles: 'D:\\Program Files' };
    expect(windowsNvidiaSmiCandidates(env)).toEqual([
      'D:\\Windows\\System32\\nvidia-smi.exe',
      'D:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe',
    ]);
    expect(windowsVulkanLoaderPath(env)).toBe('D:\\Windows\\System32\\vulkan-1.dll');
    expect(windowsRegBin(env)).toBe('D:\\Windows\\System32\\reg.exe');
  });

  it('parses both Blackwell CUDA UMD and classic CUDA versions from nvidia-smi', () => {
    expect(parseNvidiaSmiCudaVersion(PROART_NVIDIA_SMI)).toEqual({ major: 13, minor: 4 });
    expect(parseNvidiaSmiCudaVersion(CLASSIC_NVIDIA_SMI)).toEqual({ major: 12, minor: 6 });
    expect(parseNvidiaSmiCudaVersion('No devices were found')).toBeNull();
    expect(parseNvidiaSmiCudaVersion('NVIDIA-SMI has failed because it could not communicate')).toBeNull();
    expect(parseNvidiaSmiCudaVersion('CUDA Version: 10.2')).toBeNull();
    expect(parseNvidiaSmiCudaVersion('')).toBeNull();
  });

  it('parses hardware Vulkan ICD paths from registry output and skips software renderers', () => {
    expect(isSoftwareVulkanIcd('C:\\Mesa\\lvp_icd.aarch64.json')).toBe(true);
    expect(isSoftwareVulkanIcd('C:\\SwiftShader\\vk_swiftshader_icd.json')).toBe(true);
    expect(isSoftwareVulkanIcd('C:\\DriverStore\\nv-vk-a64x.json')).toBe(false);
    expect(parseDisplayClassVulkanDrivers(DISPLAY_CLASS_REG_OUTPUT)).toEqual([
      'C:\\Windows\\System32\\DriverStore\\FileRepository\\nv_asdt_woa.inf_arm64_5aad16ad385717e4\\nv-vk-a64x.json',
    ]);
    expect(
      parseDisplayClassVulkanDrivers(
        '    VulkanDriverName    REG_MULTI_SZ    C:\\a\\lvp_icd.json\\0C:\\a\\qcvk.json',
      ),
    ).toEqual(['C:\\a\\qcvk.json']);
    expect(parseKhronosVulkanDrivers(KHRONOS_REG_OUTPUT)).toEqual(['C:\\Drivers\\qcvk.json']);
  });

  it('short-circuits on non-Windows platforms and aborted signals without spawning processes', async () => {
    const fileExists = vi.fn(async () => true);
    const exec = vi.fn(async () => ({ stdout: PROART_NVIDIA_SMI }));
    expect(
      await probeWindowsAcceleration(undefined, { platform: 'darwin', fileExists, exec }),
    ).toEqual({ cuda: null, vulkan: false });
    const controller = new AbortController();
    controller.abort();
    expect(
      await probeWindowsAcceleration(controller.signal, { platform: 'win32', fileExists, exec }),
    ).toEqual({ cuda: null, vulkan: false });
    expect(fileExists).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });

  it('detects NVIDIA CUDA and hardware Vulkan ICD on Windows ARM64', async () => {
    const icd =
      'C:\\Windows\\System32\\DriverStore\\FileRepository\\nv_asdt_woa.inf_arm64_5aad16ad385717e4\\nv-vk-a64x.json';
    const existing = new Set([
      'C:\\Windows\\System32\\nvidia-smi.exe',
      'C:\\Windows\\System32\\vulkan-1.dll',
      icd,
    ]);
    const exec = vi.fn<NonNullable<WindowsGpuProbeDeps['exec']>>(async (file) => {
      if (file.endsWith('nvidia-smi.exe')) return { stdout: PROART_NVIDIA_SMI };
      return { stdout: DISPLAY_CLASS_REG_OUTPUT };
    });
    const result = await probeWindowsAcceleration(undefined, {
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files' },
      fileExists: async (p) => existing.has(p),
      exec,
    });
    expect(result).toEqual({ cuda: { major: 13, minor: 4 }, vulkan: true });
    expect(exec).toHaveBeenCalledTimes(2);
    for (const [, , options] of exec.mock.calls) {
      expect(options.windowsHide).toBe(true);
    }
  });

  it('falls back to Khronos Vulkan registry for non-NVIDIA GPUs without spawning nvidia-smi', async () => {
    const existing = new Set([
      'C:\\Windows\\System32\\vulkan-1.dll',
      'C:\\Drivers\\qcvk.json',
    ]);
    const exec = vi.fn(async (_file: string, args: readonly string[]) => {
      if (args.includes('VulkanDriverName')) throw new Error('missing');
      return { stdout: KHRONOS_REG_OUTPUT };
    });
    const result = await probeWindowsAcceleration(undefined, {
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files' },
      fileExists: async (p) => existing.has(p),
      exec,
    });
    expect(result).toEqual({ cuda: null, vulkan: true });
    expect(exec.mock.calls.every(([file]) => file.endsWith('reg.exe'))).toBe(true);
  });

  it('keeps vulkan enabled when NVIDIA CUDA and vulkan-1.dll are present even if reg.exe fails', async () => {
    const existing = new Set([
      'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe',
      'C:\\Windows\\System32\\vulkan-1.dll',
    ]);
    const exec = vi.fn(async (file: string) => {
      if (file.endsWith('nvidia-smi.exe')) return { stdout: CLASSIC_NVIDIA_SMI };
      throw new Error('registry restricted');
    });
    const result = await probeWindowsAcceleration(undefined, {
      platform: 'win32',
      env: { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files' },
      fileExists: async (p) => existing.has(p),
      exec,
    });
    expect(result).toEqual({ cuda: { major: 12, minor: 6 }, vulkan: true });
  });

  it('returns CPU-only capability on GPU-less hosts and never throws when probes fail', async () => {
    const exec = vi.fn(async () => {
      throw new Error('timed out');
    });
    expect(
      await probeWindowsAcceleration(undefined, {
        platform: 'win32',
        env: { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files' },
        fileExists: async () => false,
        exec,
      }),
    ).toEqual({ cuda: null, vulkan: false });
    expect(exec).not.toHaveBeenCalled();

    const loaderOnly = new Set([
      'C:\\Windows\\System32\\nvidia-smi.exe',
      'C:\\Windows\\System32\\vulkan-1.dll',
    ]);
    expect(
      await probeWindowsAcceleration(undefined, {
        platform: 'win32',
        env: { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files' },
        fileExists: async (p) => loaderOnly.has(p),
        exec,
      }),
    ).toEqual({ cuda: null, vulkan: false });
  });
});
