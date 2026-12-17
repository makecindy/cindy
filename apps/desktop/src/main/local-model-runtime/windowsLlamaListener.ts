import { execFile } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';

export interface WindowsListenerIdentity {
  pid: number;
  created: string;
}

const helper = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class CindyLlamaListener {
    [DllImport("iphlpapi.dll")]
    static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool order, int family, int kind, uint reserved);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern SafeProcessHandle OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetProcessTimes(SafeProcessHandle process, out long created, out long exited, out long kernel, out long user);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool TerminateProcess(SafeProcessHandle process, uint code);
    [DllImport("kernel32.dll")]
    static extern uint WaitForSingleObject(SafeProcessHandle process, uint ms);

    static int LoopbackListener(int port) {
        int size = 0;
        if (GetExtendedTcpTable(IntPtr.Zero, ref size, false, 2, 3, 0) != 122 || size < 4)
            throw new InvalidOperationException();
        IntPtr table = Marshal.AllocHGlobal(size);
        try {
            if (GetExtendedTcpTable(table, ref size, false, 2, 3, 0) != 0)
                throw new InvalidOperationException();
            int count = Marshal.ReadInt32(table);
            if (count < 0 || count > (size - 4) / 24) throw new InvalidOperationException();
            int found = 0;
            for (int i = 0; i < count; i++) {
                int row = 4 + i * 24;
                int localPort = Marshal.ReadByte(table, row+8) * 256 + Marshal.ReadByte(table, row+9);
                if (localPort != port) continue;
                int address = Marshal.ReadInt32(table, row+4);
                if (address == 0) throw new InvalidOperationException();
                if (address != 0x0100007f) continue;
                if (found != 0) throw new InvalidOperationException();
                found = Marshal.ReadInt32(table, row+20);
            }
            return found;
        } finally { Marshal.FreeHGlobal(table); }
    }

    public static void Check(int port, int pid, bool recover) {
        if (pid <= 0 || LoopbackListener(port) != pid) throw new InvalidOperationException();
        using (SafeProcessHandle handle = OpenProcess(recover ? 0x101001u : 0x101000u, false, pid)) {
            long created, exited, kernel, user;
            if (handle.IsInvalid || !GetProcessTimes(handle, out created, out exited, out kernel, out user) || WaitForSingleObject(handle, 0) != 258)
                throw new InvalidOperationException();
            string proof = pid + " " + created;
            Console.WriteLine(proof);
            Console.Out.Flush();
            if (!recover) return;
            if (Console.ReadLine() != proof || LoopbackListener(port) != pid)
                throw new InvalidOperationException();
            if (!TerminateProcess(handle, 0) || WaitForSingleObject(handle, 4000) != 0)
                throw new InvalidOperationException();
        }
    }
}
'@
[CindyLlamaListener]::Check([int]$env:CINDY_LLAMA_PORT, [int]$env:CINDY_LLAMA_PID, ($env:CINDY_LLAMA_RECOVER -eq '1'))
`;

export type VisitWindowsListener = (port: number, pid: number, signal: AbortSignal,
  authorize?: (actual: WindowsListenerIdentity) => void | Promise<void>) => Promise<WindowsListenerIdentity>;

export const visitWindowsListener: VisitWindowsListener = (port, pid, signal, authorize) => new Promise((resolve, reject) => {
  const bin = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  let result: WindowsListenerIdentity | undefined;
  const helperProcess = execFile(bin, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(helper, 'utf16le').toString('base64')], {
    windowsHide: true, timeout: 12_000, maxBuffer: 8192, signal,
    env: { ...process.env, CINDY_LLAMA_PORT: String(port), CINDY_LLAMA_PID: String(pid), CINDY_LLAMA_RECOVER: authorize ? '1' : '0' },
  }, error => {
    if (error || !result) reject(new Error('PORT_CONFLICT'));
    else resolve(result);
  });
  helperProcess.stdin?.on('error', () => reject(new Error('PORT_CONFLICT')));
  createInterface({ input: helperProcess.stdout! }).once('line', async line => {
    try {
      const match = /^(\d+) ([1-9]\d{0,18})$/.exec(line);
      if (!match || Number(match[1]) !== pid) throw new Error('PORT_CONFLICT');
      result = { pid, created: match[2]! };
      if (authorize) {
        signal.throwIfAborted();
        await authorize(result);
        signal.throwIfAborted();
        helperProcess.stdin!.end(line + '\n');
      }
    } catch (error) {
      helperProcess.stdin?.end();
      reject(error);
    }
  });
});
