// The caller holds the only job handle. Attach either this coordinator before it starts
// any workers, or a gated child before granting it permission to launch descendants.
// Windows closes the handle on process teardown, including forced termination.
export const WINDOWS_PROCESS_JOB_SOURCE = `
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class CindyWindowsProcessJob {
  [StructLayout(LayoutKind.Sequential)]
  struct BasicLimits {
    public long ProcessTime, JobTime;
    public uint Flags;
    public UIntPtr MinWorkingSet, MaxWorkingSet;
    public uint ActiveProcesses;
    public UIntPtr Affinity;
    public uint Priority, Scheduling;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct IoCounters {
    public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct ExtendedLimits {
    public BasicLimits Basic;
    public IoCounters Io;
    public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
  }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits limits, uint length);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")]
  static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr handle);
  // Intentionally kept open until OS process teardown, never inherited by a child.
  static IntPtr ownedJob;
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateJobObject(IntPtr job, uint exitCode);
  [StructLayout(LayoutKind.Sequential)]
  struct Accounting {
    public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
    public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
  }
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool QueryInformationJobObject(IntPtr job, int infoClass, out Accounting info, uint length, IntPtr returned);
  public static void TerminateAndWait() {
    if (!TerminateJobObject(ownedJob, 1)) throw new Win32Exception(Marshal.GetLastWin32Error());
    for (;;) {
      Accounting info;
      if (!QueryInformationJobObject(ownedJob, 1, out info, (uint)Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero))
        throw new Win32Exception(Marshal.GetLastWin32Error());
      if (info.ActiveProcesses == 0) return;
      System.Threading.Thread.Sleep(10);
    }
  }
  public static void Attach() { Attach(GetCurrentProcess()); }
  public static void Attach(IntPtr process) {
    if (ownedJob != IntPtr.Zero) return;
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
    ExtendedLimits limits = new ExtendedLimits();
    limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedLimits)))
        || !AssignProcessToJobObject(job, process)) {
      int error = Marshal.GetLastWin32Error();
      CloseHandle(job);
      throw new Win32Exception(error);
    }
    ownedJob = job;
  }
}`;
