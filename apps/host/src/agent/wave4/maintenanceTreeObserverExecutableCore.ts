import {
  DARWIN_TREE_OBSERVER_C_SOURCE,
  LINUX_TREE_OBSERVER_C_SOURCE,
} from './maintenanceTreeObserverSource.ts';

export const PACKAGED_TREE_OBSERVER_REL_PATH = 'resources/native/cindy-tree-observer';

export type TreeObserverArch = 'arm64' | 'x64';
export type TreeObserverPlatform = 'darwin' | 'linux';

export interface TreeObserverTarget {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
}

export type TreeObserverExecutableVerdict =
  | {
      readonly ok: true;
      readonly format: 'mach-o' | 'elf';
      readonly platform: TreeObserverPlatform;
      readonly arch: TreeObserverArch;
    }
  | {
      readonly ok: false;
      readonly code: 'TARGET_UNSUPPORTED' | 'FORMAT_INVALID' | 'ARCH_MISMATCH';
      readonly reason: string;
    };

const MACH_O_64_MAGIC_LE = 0xfeedfacf;
const MACH_O_EXECUTE = 2;
const MACH_O_CPU: Record<TreeObserverArch, number> = { arm64: 0x0100000c, x64: 0x01000007 };
const ELF_EXEC = 2;
const ELF_DYN = 3;
const ELF_MACHINE: Record<TreeObserverArch, number> = { arm64: 0xb7, x64: 0x3e };

function supportedArch(arch: string): arch is TreeObserverArch {
  return arch === 'arm64' || arch === 'x64';
}

function supportedPlatform(platform: NodeJS.Platform): platform is TreeObserverPlatform {
  return platform === 'darwin' || platform === 'linux';
}

export function treeObserverTargetSupported(target: TreeObserverTarget): boolean {
  return supportedPlatform(target.platform) && supportedArch(target.arch);
}

export function treeObserverSourceFor(platform: NodeJS.Platform): string | null {
  if (platform === 'darwin') return DARWIN_TREE_OBSERVER_C_SOURCE;
  if (platform === 'linux') return LINUX_TREE_OBSERVER_C_SOURCE;
  return null;
}

function archName(table: Record<TreeObserverArch, number>, value: number): string {
  for (const [name, code] of Object.entries(table)) if (code === value) return name;
  return `0x${value.toString(16)}`;
}

export function inspectTreeObserverExecutable(
  bytes: Uint8Array,
  target: TreeObserverTarget,
): TreeObserverExecutableVerdict {
  const { platform, arch } = target;
  if (!supportedPlatform(platform) || !supportedArch(arch)) {
    return {
      ok: false,
      code: 'TARGET_UNSUPPORTED',
      reason: `No packaged tree observer for ${platform}-${arch}`,
    };
  }
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (platform === 'darwin') {
    if (view.length < 32 || view.readUInt32LE(0) !== MACH_O_64_MAGIC_LE) {
      return {
        ok: false,
        code: 'FORMAT_INVALID',
        reason: 'Tree observer must be a thin 64-bit Mach-O executable',
      };
    }
    if (view.readUInt32LE(12) !== MACH_O_EXECUTE) {
      return { ok: false, code: 'FORMAT_INVALID', reason: 'Tree observer Mach-O is not an executable' };
    }
    const cpu = view.readUInt32LE(4);
    if (cpu !== MACH_O_CPU[arch]) {
      return {
        ok: false,
        code: 'ARCH_MISMATCH',
        reason: `Tree observer targets ${archName(MACH_O_CPU, cpu)}, expected ${arch}`,
      };
    }
    return { ok: true, format: 'mach-o', platform, arch };
  }
  if (
    view.length < 64 ||
    view.readUInt32BE(0) !== 0x7f454c46 ||
    view[4] !== 2 ||
    view[5] !== 1
  ) {
    return {
      ok: false,
      code: 'FORMAT_INVALID',
      reason: 'Tree observer must be a 64-bit little-endian ELF executable',
    };
  }
  const type = view.readUInt16LE(16);
  if (type !== ELF_EXEC && type !== ELF_DYN) {
    return { ok: false, code: 'FORMAT_INVALID', reason: 'Tree observer ELF is not an executable' };
  }
  const machine = view.readUInt16LE(18);
  if (machine !== ELF_MACHINE[arch]) {
    return {
      ok: false,
      code: 'ARCH_MISMATCH',
      reason: `Tree observer targets ${archName(ELF_MACHINE, machine)}, expected ${arch}`,
    };
  }
  return { ok: true, format: 'elf', platform, arch };
}
