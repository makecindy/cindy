import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { CudaVersion, LlamaCppAcceleration } from './llamaCppAssetsCore.js';

const execFileAsync = promisify(execFile);
const PROBE_TIMEOUT_MS = 3_000;
const PROBE_MAX_BUFFER = 65_536;
const DISPLAY_ADAPTER_CLASS_KEY =
  'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}';
const KHRONOS_VULKAN_DRIVERS_KEY = 'HKLM\\SOFTWARE\\Khronos\\Vulkan\\Drivers';

export interface WindowsGpuProbeDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  fileExists?: (filePath: string) => Promise<boolean>;
  exec?: (
    file: string,
    args: readonly string[],
    options: { signal?: AbortSignal; timeout: number; maxBuffer: number; windowsHide: true },
  ) => Promise<{ stdout: string }>;
  timeoutMs?: number;
}

function windowsSystemRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.SystemRoot || env.windir || 'C:\\Windows';
}

export function windowsNvidiaSmiCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const candidates = [path.win32.join(windowsSystemRoot(env), 'System32', 'nvidia-smi.exe')];
  const programFiles = env.ProgramFiles || 'C:\\Program Files';
  candidates.push(path.win32.join(programFiles, 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe'));
  return [...new Set(candidates)];
}

export function windowsVulkanLoaderPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.win32.join(windowsSystemRoot(env), 'System32', 'vulkan-1.dll');
}

export function windowsRegBin(env: NodeJS.ProcessEnv = process.env): string {
  return path.win32.join(windowsSystemRoot(env), 'System32', 'reg.exe');
}

export function parseNvidiaSmiCudaVersion(stdout: string): CudaVersion | null {
  if (!stdout || /no devices were found|nvidia-smi has failed|failed to initialize/i.test(stdout)) {
    return null;
  }
  const match = /CUDA(?:\s+UMD)?\s+Version:\s*(\d+)\.(\d+)/i.exec(stdout);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isInteger(major) || major < 11 || major >= 100) return null;
  if (!Number.isInteger(minor) || minor < 0 || minor >= 100) return null;
  return { major, minor };
}

export function isSoftwareVulkanIcd(manifestPath: string): boolean {
  const base = path.win32.basename(manifestPath).toLowerCase();
  return base.includes('lvp_icd') || base.includes('swiftshader');
}

export function parseDisplayClassVulkanDrivers(stdout: string): string[] {
  const drivers: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*VulkanDriverName\s+REG_(?:MULTI_)?SZ\s+(.+)$/i.exec(line);
    if (!match) continue;
    for (const rawEntry of match[1]!.split('\\0')) {
      const entry = rawEntry.trim();
      if (!entry || !entry.toLowerCase().endsWith('.json') || isSoftwareVulkanIcd(entry)) continue;
      drivers.push(entry);
    }
  }
  return [...new Set(drivers)];
}

export function parseKhronosVulkanDrivers(stdout: string): string[] {
  const drivers: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(.+\.json)\s+REG_DWORD\s+0x0+\s*$/i.exec(line);
    if (!match) continue;
    const entry = match[1]!.trim();
    if (!entry || isSoftwareVulkanIcd(entry)) continue;
    drivers.push(entry);
  }
  return [...new Set(drivers)];
}

async function defaultFileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function defaultExec(
  file: string,
  args: readonly string[],
  options: { signal?: AbortSignal; timeout: number; maxBuffer: number; windowsHide: true },
): Promise<{ stdout: string }> {
  const result = await execFileAsync(file, [...args], {
    ...options,
    encoding: 'utf8',
  });
  return { stdout: result.stdout };
}

async function anyFileExists(
  paths: readonly string[],
  fileExists: (filePath: string) => Promise<boolean>,
): Promise<boolean> {
  for (const candidate of paths) {
    if (await fileExists(candidate)) return true;
  }
  return false;
}

export async function probeWindowsAcceleration(
  signal?: AbortSignal,
  deps: WindowsGpuProbeDeps = {},
): Promise<LlamaCppAcceleration> {
  if ((deps.platform ?? process.platform) !== 'win32' || signal?.aborted) {
    return { cuda: null, vulkan: false };
  }
  const env = deps.env ?? process.env;
  const fileExists = deps.fileExists ?? defaultFileExists;
  const exec = deps.exec ?? defaultExec;
  const timeout = deps.timeoutMs ?? PROBE_TIMEOUT_MS;
  const execOptions = { signal, timeout, maxBuffer: PROBE_MAX_BUFFER, windowsHide: true as const };

  const probeCuda = async (): Promise<CudaVersion | null> => {
    for (const binary of windowsNvidiaSmiCandidates(env)) {
      if (!(await fileExists(binary))) continue;
      try {
        const { stdout } = await exec(binary, [], execOptions);
        return parseNvidiaSmiCudaVersion(stdout);
      } catch {
        return null;
      }
    }
    return null;
  };

  const probeVulkan = async (): Promise<{ loaderPresent: boolean; icdPresent: boolean }> => {
    if (!(await fileExists(windowsVulkanLoaderPath(env)))) {
      return { loaderPresent: false, icdPresent: false };
    }
    const reg = windowsRegBin(env);
    try {
      const { stdout } = await exec(
        reg,
        ['query', DISPLAY_ADAPTER_CLASS_KEY, '/s', '/v', 'VulkanDriverName'],
        execOptions,
      );
      if (await anyFileExists(parseDisplayClassVulkanDrivers(stdout), fileExists)) {
        return { loaderPresent: true, icdPresent: true };
      }
    } catch {
    }
    try {
      const { stdout } = await exec(reg, ['query', KHRONOS_VULKAN_DRIVERS_KEY], execOptions);
      if (await anyFileExists(parseKhronosVulkanDrivers(stdout), fileExists)) {
        return { loaderPresent: true, icdPresent: true };
      }
    } catch {
    }
    return { loaderPresent: true, icdPresent: false };
  };

  const [cuda, vulkanProbe] = await Promise.all([probeCuda(), probeVulkan()]);
  return {
    cuda,
    vulkan: vulkanProbe.icdPresent || (vulkanProbe.loaderPresent && cuda !== null),
  };
}

const MIB = 1024 * 1024;
export const NVIDIA_SMI_MEMORY_QUERY = [
  '--query-gpu=name,memory.total',
  '--format=csv,noheader,nounits',
] as const;

export interface NvidiaGpuMemory {
  name?: string;
  dedicatedBytes: number;
}

export function parseNvidiaGpuMemoryCsv(stdout: string): NvidiaGpuMemory | null {
  let best: NvidiaGpuMemory | null = null;
  for (const line of (stdout ?? '').split(/\r?\n/)) {
    const comma = line.lastIndexOf(',');
    if (comma < 0) continue;
    const name = line.slice(0, comma).trim();
    const value = line.slice(comma + 1).trim();
    if (!/^\d+(?:\.\d+)?$/.test(value)) continue;
    const dedicatedBytes = Math.round(Number(value) * MIB);
    if (!Number.isFinite(dedicatedBytes) || dedicatedBytes <= 0) continue;
    if (!best || dedicatedBytes > best.dedicatedBytes) {
      best = { ...(name ? { name } : {}), dedicatedBytes };
    }
  }
  return best;
}

export async function probeNvidiaGpuMemory(
  signal?: AbortSignal,
  deps: WindowsGpuProbeDeps = {},
): Promise<NvidiaGpuMemory | null> {
  if ((deps.platform ?? process.platform) !== 'win32' || signal?.aborted) return null;
  const env = deps.env ?? process.env;
  const fileExists = deps.fileExists ?? defaultFileExists;
  const exec = deps.exec ?? defaultExec;
  const execOptions = {
    signal,
    timeout: deps.timeoutMs ?? PROBE_TIMEOUT_MS,
    maxBuffer: PROBE_MAX_BUFFER,
    windowsHide: true as const,
  };
  for (const binary of windowsNvidiaSmiCandidates(env)) {
    if (!(await fileExists(binary))) continue;
    try {
      const { stdout } = await exec(binary, NVIDIA_SMI_MEMORY_QUERY, execOptions);
      return parseNvidiaGpuMemoryCsv(stdout);
    } catch (error) {
      if (signal?.aborted || (error as Error | undefined)?.name === 'AbortError') return null;
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return null;
      throw error;
    }
  }
  return null;
}
