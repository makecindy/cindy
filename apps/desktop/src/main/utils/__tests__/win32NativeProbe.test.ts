import { describe, expect, it, vi } from 'vitest';

import { createWindowsDriveRootLister } from '../../fsBrowse/windowsDrives.js';
import {
  createWin32NativeProbe,
  decodeWin32LogicalDriveMask,
  extractUnicodeStringFromBuffer,
  FILETIME_TO_DOTNET_TICKS_OFFSET,
  fileTimeToDotNetTicks,
  formatWin32ProcessTableForAgentScan,
  getWin32StructLayouts,
  listWin32LogicalDriveRoots,
  listWin32ProcessesNative,
  readUtf16ZeroTerminated,
  readWin32ProcessIdentityNative,
} from '../win32NativeProbe.js';

describe('win32NativeProbe pure helpers', () => {
  it('decodes logical drive bitmasks in A-Z order', () => {
    expect(decodeWin32LogicalDriveMask(0)).toEqual([]);
    expect(decodeWin32LogicalDriveMask((1 << 2) | (1 << 3) | (1 << 25))).toEqual([
      'C:\\',
      'D:\\',
      'Z:\\',
    ]);
  });

  it('converts Win32 FILETIME to .NET ticks and rejects non-positive timestamps', () => {
    expect(fileTimeToDotNetTicks(0n)).toBeNull();
    expect(fileTimeToDotNetTicks(-1n)).toBeNull();
    expect(fileTimeToDotNetTicks(123n)).toBe((FILETIME_TO_DOTNET_TICKS_OFFSET + 123n).toString());
  });

  it('reads NUL-terminated UTF-16LE strings bounded by maxBytes', () => {
    const buf = Buffer.alloc(32);
    buf.write('node.exe\0ignored', 4, 'utf16le');
    expect(readUtf16ZeroTerminated(buf, 4, 24)).toBe('node.exe');
    expect(readUtf16ZeroTerminated(buf, 4, 8)).toBe('node');
  });

  it('extracts UNICODE_STRING payload with both inline and pointer-offset layouts', () => {
    const layout = getWin32StructLayouts(8).unicodeString;
    const text = 'C:\\Program Files\\nodejs\\node.exe --version';
    const textBytes = Buffer.from(text, 'utf16le');
    const buf = Buffer.alloc(layout.size + 16 + textBytes.length + 2);
    const baseAddr = 0x1000_0000n;
    const strOffset = layout.size + 16;
    buf.writeUInt16LE(textBytes.length, layout.lengthOffset);
    buf.writeUInt16LE(textBytes.length + 2, layout.maximumLengthOffset);
    buf.writeBigUInt64LE(baseAddr + BigInt(strOffset), layout.bufferPointerOffset);
    textBytes.copy(buf, strOffset);

    expect(extractUnicodeStringFromBuffer(buf, 8, baseAddr)).toBe(text);
  });

  it('formats process rows for agent-scan and strips line breaks', () => {
    const formatted = formatWin32ProcessTableForAgentScan([
      {
        pid: 100,
        ppid: 1,
        executableName: 'node.exe',
        executablePath: 'C:\\node.exe',
        commandLine: 'node.exe --flag\r\nnext',
        creationTimeTicks: '639000000000000000',
        workingSetBytes: 4096,
        cpuTime100ns: 500,
      },
      {
        pid: 200,
        ppid: 100,
        executableName: 'worker.exe',
        executablePath: null,
        commandLine: null,
        creationTimeTicks: null,
        workingSetBytes: 0,
        cpuTime100ns: null,
      },
    ]);

    expect(formatted).toBe(
      '100|1|4096|500|639000000000000000|node.exe --flag  next\n200|100|0|||worker.exe',
    );
  });

  it('returns null gracefully on non-win32 platforms or when koffi load throws', () => {
    const nonWin = createWin32NativeProbe({ platform: 'linux' });
    expect(nonWin.listLogicalDriveRoots()).toBeNull();
    expect(nonWin.listProcesses()).toBeNull();

    const brokenKoffi = createWin32NativeProbe({
      platform: 'win32',
      loadKoffi: () => {
        throw new Error('koffi unavailable');
      },
    });
    expect(brokenKoffi.listLogicalDriveRoots()).toBeNull();
    expect(brokenKoffi.listProcesses()).toBeNull();
    expect(brokenKoffi.readProcessIdentity(1234)).toEqual({ status: 'fallback' });
    expect(nonWin.readProcessIdentity(1234)).toEqual({ status: 'fallback' });
    expect(nonWin.readProcessIdentity(0)).toEqual({ status: 'missing' });
    expect(nonWin.readProcessIdentity(-5)).toEqual({ status: 'missing' });
  });

  it('tracks Windows Job Object activity and closes the handle after recovery', () => {
    let activeProcesses = 1;
    const probe = createWin32NativeProbe({
      platform: 'win32',
      loadKoffi: () => ({
        sizeof: () => 8,
        load: () => ({
          func: (signature) => {
            if (signature.includes('OpenProcess')) return () => 42n;
            if (signature.includes('CreateJobObject')) return () => 99n;
            if (signature.includes('QueryInformationJobObject')) {
              return (_job, _class, buffer) => {
                (buffer as Buffer).writeUInt32LE(activeProcesses, 40);
                return 1;
              };
            }
            return () => 1;
          },
        }),
      }),
    });

    const job = probe.createProcessJob(4321);
    expect(job).not.toBeNull();
    expect(job!.isEmpty()).toBe(false);
    activeProcesses = 0;
    expect(job!.isEmpty()).toBe(true);
    job!.close();
    expect(job!.isEmpty()).toBe(true);
  });

  it('reads single-PID Win32 process identity natively and distinguishes missing from ok', () => {
    let lastError = 0;
    let exited = false;
    const creationTicks = 123_456n;
    const imagePath = 'C:\\Program Files\\nodejs\\node.exe';
    const commandLine = '"C:\\Program Files\\nodejs\\node.exe" script.js';
    const probe = createWin32NativeProbe({
      platform: 'win32',
      loadKoffi: () => ({
        sizeof: () => 8,
        load: (lib) => ({
          func: (sig) => {
            if (sig.includes('SetLastError')) return (code) => { lastError = Number(code); return 0; };
            if (sig.includes('GetLastError')) return () => lastError;
            if (sig.includes('OpenProcess')) return (_access, _inherit, pid) => {
              if (pid === 9999) { lastError = 87; return 0n; }
              return 42n;
            };
            if (sig.includes('GetProcessTimes')) return (_h, creation, exit) => {
              (creation as Buffer).writeBigUInt64LE(creationTicks, 0);
              (exit as Buffer).writeBigUInt64LE(exited ? 1n : 0n, 0);
              return 1;
            };
            if (sig.includes('QueryFullProcessImageNameW')) return (_h, _flags, buf, sizeBuf) => {
              (buf as Buffer).write(imagePath, 0, 'utf16le');
              (sizeBuf as Buffer).writeUInt32LE(imagePath.length, 0);
              return 1;
            };
            if (lib === 'ntdll.dll') return (_h, _cls, buf) => {
              const layout = getWin32StructLayouts(8).unicodeString;
              const bytes = Buffer.from(commandLine, 'utf16le');
              (buf as Buffer).writeUInt16LE(bytes.length, layout.lengthOffset);
              (buf as Buffer).writeUInt16LE(bytes.length + 2, layout.maximumLengthOffset);
              (buf as Buffer).writeBigUInt64LE(0n, layout.bufferPointerOffset);
              bytes.copy(buf as Buffer, layout.size);
              return 0;
            };
            return () => 1;
          },
        }),
      }),
    });

    expect(probe.readProcessIdentity(9999)).toEqual({ status: 'missing' });
    expect(probe.readProcessIdentity(4321)).toEqual({
      status: 'ok',
      creationTimeTicks: (FILETIME_TO_DOTNET_TICKS_OFFSET + creationTicks).toString(),
      executablePath: imagePath,
      commandLine,
    });
    exited = true;
    expect(probe.readProcessIdentity(4321)).toEqual({ status: 'missing' });
  });
});

describe('createWindowsDriveRootLister native-first behavior', () => {
  it('uses native logical drives without spawning PowerShell when available', async () => {
    const run = vi.fn();
    const listDrives = createWindowsDriveRootLister({
      listNativeDrives: () => ['C:\\', 'D:\\'],
      run,
    });

    await expect(listDrives()).resolves.toEqual(['C:\\', 'D:\\']);
    expect(run).not.toHaveBeenCalled();
  });

  it('falls back to PowerShell when native drive listing returns null or throws', async () => {
    const run = vi.fn(async () => ({ stdout: 'C:\\\r\nE:\\\r\n', stderr: '' }));
    const listFromNull = createWindowsDriveRootLister({
      listNativeDrives: () => null,
      run,
    });
    await expect(listFromNull()).resolves.toEqual(['C:\\', 'E:\\']);
    expect(run).toHaveBeenCalledTimes(1);

    const listFromThrow = createWindowsDriveRootLister({
      listNativeDrives: () => {
        throw new Error('boom');
      },
      run,
    });
    await expect(listFromThrow()).resolves.toEqual(['C:\\', 'E:\\']);
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe.runIf(process.platform === 'win32')('win32NativeProbe live Windows verification', () => {
  it('enumerates logical drives and current Node process via native koffi Win32 APIs', () => {
    const drives = listWin32LogicalDriveRoots();
    expect(drives).not.toBeNull();
    expect(drives!.length).toBeGreaterThan(0);

    const rows = listWin32ProcessesNative({
      includeMemory: true,
      includeCommandLine: true,
      includeExecutablePath: true,
    });
    expect(rows).not.toBeNull();
    const self = rows!.find((row) => row.pid === process.pid);
    expect(self).toBeDefined();
    expect(self!.ppid).toBe(process.ppid);
    expect(self!.executableName.toLowerCase()).toContain('node');
    expect(self!.executablePath).toBeTruthy();
    expect(self!.commandLine).toBeTruthy();
    expect(self!.creationTimeTicks).toMatch(/^\d+$/);
    expect(self!.workingSetBytes).toBeGreaterThan(0);
    expect(self!.cpuTime100ns).not.toBeNull();

    const identity = readWin32ProcessIdentityNative(process.pid);
    expect(identity.status).toBe('ok');
    if (identity.status === 'ok') {
      expect(identity.creationTimeTicks).toBe(self!.creationTimeTicks);
      expect(identity.executablePath.toLowerCase()).toContain('node');
      expect(identity.commandLine.length).toBeGreaterThan(0);
    }
  });
});
