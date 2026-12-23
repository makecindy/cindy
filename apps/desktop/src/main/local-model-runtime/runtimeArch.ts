import { open } from 'node:fs/promises';
import { createLogger } from '../logger.js';
import { readWin32NativeMachine, type Win32NativeMachineFailure } from '../utils/win32NativeProbe.js';

export const IMAGE_FILE_MACHINE_AMD64 = 0x8664;
export const IMAGE_FILE_MACHINE_ARM64 = 0xaa64;

const PE_HEADER_PROBE_BYTES = 4096;
const log = createLogger('local-runtime-arch');

export function machineArch(machine: number | null | undefined): 'arm64' | 'x64' | null {
  if (machine === IMAGE_FILE_MACHINE_ARM64) return 'arm64';
  if (machine === IMAGE_FILE_MACHINE_AMD64) return 'x64';
  return null;
}

export interface LocalRuntimeArchHost {
  platform: NodeJS.Platform;
  arch: NodeJS.Architecture;
  readNativeMachine: (onFailure: (failure: Win32NativeMachineFailure) => void) => number | null;
  warn: (message: string, fields: Win32NativeMachineFailure) => void;
}

export function resolveLocalRuntimeArch(host: LocalRuntimeArchHost): NodeJS.Architecture {
  if (host.platform !== 'win32' || host.arch !== 'x64') return host.arch;
  const machine = host.readNativeMachine((failure) => host.warn('native machine probe call failed', failure));
  return machineArch(machine) === 'arm64' ? 'arm64' : host.arch;
}

let cachedArch: NodeJS.Architecture | undefined;

export function localRuntimeArch(): NodeJS.Architecture {
  if (cachedArch) return cachedArch;
  const arch = resolveLocalRuntimeArch({
    platform: process.platform,
    arch: process.arch,
    readNativeMachine: (onFailure) => readWin32NativeMachine(onFailure),
    warn: (message, fields) => log.warn(message, { ...fields }),
  });
  if (arch !== process.arch) {
    log.info('local model runtimes use the native machine architecture', {
      processArch: process.arch,
      runtimeArch: arch,
    });
  }
  cachedArch = arch;
  return arch;
}

export function parsePeMachine(header: Buffer): number | null {
  if (header.length < 0x40 || header.readUInt16LE(0) !== 0x5a4d) return null;
  const peOffset = header.readUInt32LE(0x3c);
  if (peOffset + 6 > header.length || header.readUInt32LE(peOffset) !== 0x00004550) return null;
  return header.readUInt16LE(peOffset + 4);
}

export async function readPeMachine(filePath: string): Promise<number | null> {
  const handle = await open(filePath, 'r');
  try {
    const header = Buffer.alloc(PE_HEADER_PROBE_BYTES);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    return parsePeMachine(header.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}
