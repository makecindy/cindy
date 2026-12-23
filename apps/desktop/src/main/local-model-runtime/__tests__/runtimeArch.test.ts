import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  IMAGE_FILE_MACHINE_AMD64,
  IMAGE_FILE_MACHINE_ARM64,
  machineArch,
  parsePeMachine,
  readPeMachine,
  resolveLocalRuntimeArch,
} from '../runtimeArch.js';
import type { Win32NativeMachineFailure } from '../../utils/win32NativeProbe.js';

function peHeader(machine: number, peOffset = 0x80): Buffer {
  const header = Buffer.alloc(peOffset + 24);
  header.writeUInt16LE(0x5a4d, 0);
  header.writeUInt32LE(peOffset, 0x3c);
  header.writeUInt32LE(0x00004550, peOffset);
  header.writeUInt16LE(machine, peOffset + 4);
  return header;
}

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('local model runtime architecture', () => {
  it('uses the ARM64 host machine for an x64 Windows process running under emulation', () => {
    const readNativeMachine = vi.fn(() => IMAGE_FILE_MACHINE_ARM64);
    const warn = vi.fn();
    expect(resolveLocalRuntimeArch({ platform: 'win32', arch: 'x64', readNativeMachine, warn })).toBe(
      'arm64',
    );
    expect(readNativeMachine).toHaveBeenCalledOnce();
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns about an unexpected native probe failure before keeping the process architecture', () => {
    const warn = vi.fn();
    const readNativeMachine = vi.fn((report: (failure: Win32NativeMachineFailure) => void) => {
      report({ call: 'GetMachineTypeAttributes', code: 'ERR_FFI_CALL' });
      return IMAGE_FILE_MACHINE_AMD64;
    });
    expect(resolveLocalRuntimeArch({ platform: 'win32', arch: 'x64', readNativeMachine, warn })).toBe('x64');
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith('native machine probe call failed', {
      call: 'GetMachineTypeAttributes',
      code: 'ERR_FFI_CALL',
    });
  });

  it.each([
    ['x64 host', () => IMAGE_FILE_MACHINE_AMD64],
    ['failed probe', () => null],
    ['unknown machine', () => 0x14c],
  ])('keeps the process architecture on Windows for %s', (_label, readNativeMachine) => {
    expect(
      resolveLocalRuntimeArch({ platform: 'win32', arch: 'x64', readNativeMachine, warn: vi.fn() }),
    ).toBe('x64');
  });

  it.each([
    ['darwin', 'arm64'],
    ['darwin', 'x64'],
    ['linux', 'x64'],
    ['linux', 'arm64'],
    ['win32', 'arm64'],
  ] as const)('never probes on %s %s', (platform, arch) => {
    const readNativeMachine = vi.fn(() => IMAGE_FILE_MACHINE_ARM64);
    expect(resolveLocalRuntimeArch({ platform, arch, readNativeMachine, warn: vi.fn() })).toBe(arch);
    expect(readNativeMachine).not.toHaveBeenCalled();
  });

  it('maps PE machine values and rejects non-PE headers', () => {
    expect(machineArch(IMAGE_FILE_MACHINE_ARM64)).toBe('arm64');
    expect(machineArch(IMAGE_FILE_MACHINE_AMD64)).toBe('x64');
    expect(machineArch(0x14c)).toBeNull();
    expect(machineArch(null)).toBeNull();
    expect(parsePeMachine(peHeader(IMAGE_FILE_MACHINE_ARM64))).toBe(IMAGE_FILE_MACHINE_ARM64);
    expect(parsePeMachine(Buffer.from('#!/bin/sh\n'))).toBeNull();
    const truncated = peHeader(IMAGE_FILE_MACHINE_AMD64).subarray(0, 0x84);
    expect(parsePeMachine(truncated)).toBeNull();
    const badSignature = peHeader(IMAGE_FILE_MACHINE_AMD64);
    badSignature.writeUInt32LE(0, 0x80);
    expect(parsePeMachine(badSignature)).toBeNull();
  });

  it('reads the machine of an installed llama-server.exe from its PE header', async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-runtime-arch-'));
    const x64 = path.join(dir, 'x64.exe');
    const arm64 = path.join(dir, 'arm64.exe');
    await writeFile(x64, Buffer.concat([peHeader(IMAGE_FILE_MACHINE_AMD64), Buffer.alloc(8192)]));
    await writeFile(arm64, peHeader(IMAGE_FILE_MACHINE_ARM64, 0x200));
    expect(await readPeMachine(x64)).toBe(IMAGE_FILE_MACHINE_AMD64);
    expect(await readPeMachine(arm64)).toBe(IMAGE_FILE_MACHINE_ARM64);
    await expect(readPeMachine(path.join(dir, 'missing.exe'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
