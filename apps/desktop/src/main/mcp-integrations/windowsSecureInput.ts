import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

const refusalReasons = ['focus-unconfirmed', 'password-property-unsupported', 'control-type-unsupported'] as const;
export type WindowsInputRefusalReason = typeof refusalReasons[number] | 'unavailable';

const focusProbe = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class InputTarget {
  [StructLayout(LayoutKind.Sequential)]
  struct GuiThreadInfo {
    public int size, flags;
    public IntPtr active, focus, capture, menuOwner, moveSize, caret;
    public int left, top, right, bottom;
  }
  delegate bool Visit(IntPtr window, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, Visit visit, IntPtr data);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GuiThreadInfo info);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr window, System.Text.StringBuilder name, int size);
  [DllImport("user32.dll")] static extern int GetWindowLongW(IntPtr window, int index);
  [DllImport("user32.dll")] static extern IntPtr SendMessageTimeoutW(IntPtr window, uint message, IntPtr wParam,
    IntPtr lParam, uint flags, uint timeout, out IntPtr result);

  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();

  public static string NativeEdit(IntPtr window) {
    const int GWL_STYLE = -16, ES_PASSWORD = 0x20;
    const uint EM_GETPASSWORDCHAR = 0x00d2, SMTO_ABORTIFHUNG = 2;
    var name = new System.Text.StringBuilder(256);
    if (GetClassNameW(window, name, name.Capacity) == 0) return "unavailable";
    var kind = name.ToString();
    if (!kind.Equals("Edit", StringComparison.OrdinalIgnoreCase) &&
        !kind.StartsWith("WindowsForms10.EDIT.", StringComparison.OrdinalIgnoreCase)) return "other";
    int style = GetWindowLongW(window, GWL_STYLE);
    if (style == 0) return "unavailable";
    if ((style & ES_PASSWORD) != 0) return "password";
    IntPtr mask;
    if (SendMessageTimeoutW(window, EM_GETPASSWORDCHAR, IntPtr.Zero, IntPtr.Zero,
        SMTO_ABORTIFHUNG, 200, out mask) == IntPtr.Zero) return "unavailable";
    return mask != IntPtr.Zero ? "password" : "ordinary";
  }

  public static IntPtr Resolve(uint pid, IntPtr window) {
    uint owner;
    uint thread = GetWindowThreadProcessId(window, out owner);
    if (thread == 0 || owner != pid || GetAncestor(window, 2) != window) return IntPtr.Zero;
    var threads = new HashSet<uint> { thread };
    EnumChildWindows(window, (child, _) => {
      uint childPid;
      threads.Add(GetWindowThreadProcessId(child, out childPid));
      return true;
    }, IntPtr.Zero);
    IntPtr target = IntPtr.Zero;
    foreach (var id in threads) {
      var info = new GuiThreadInfo { size = Marshal.SizeOf(typeof(GuiThreadInfo)) };
      if (id == 0 || !GetGUIThreadInfo(id, ref info)) return IntPtr.Zero;
      if (info.focus == IntPtr.Zero || GetAncestor(info.focus, 2) != window) continue;
      if (GetWindowThreadProcessId(info.focus, out owner) == 0 || owner != pid) return IntPtr.Zero;
      if (target != IntPtr.Zero && target != info.focus) return IntPtr.Zero;
      target = info.focus;
    }
    return target;
  }
}
'@
function Read-FocusProperty($node, $property) {
  $value = $node.GetCurrentPropertyValue($property, $true)
  if ([object]::ReferenceEquals($value, [Windows.Automation.AutomationElement]::NotSupported)) { exit 1 }
  return $value
}

function Read-VirtualFocus($node) {
  $parent = [Windows.Automation.TreeWalker]::RawViewWalker.GetParent($node)
  if (![Windows.Automation.Automation]::Compare($parent, $element)) { exit 1 }
  $uia = [Windows.Automation.AutomationElement]
  return @{
    pid = Read-FocusProperty $node ($uia::ProcessIdProperty)
    parentPid = Read-FocusProperty $parent ($uia::ProcessIdProperty)
    parentHandle = Read-FocusProperty $parent ($uia::NativeWindowHandleProperty)
    handle = Read-FocusProperty $node ($uia::NativeWindowHandleProperty)
    edit = (Read-FocusProperty $node ($uia::ControlTypeProperty)) -eq [Windows.Automation.ControlType]::Edit
    enabled = Read-FocusProperty $node ($uia::IsEnabledProperty)
    focused = Read-FocusProperty $node ($uia::HasKeyboardFocusProperty)
    password = Read-FocusProperty $node ($uia::IsPasswordProperty)
    readOnly = Read-FocusProperty $node ([Windows.Automation.ValuePattern]::IsReadOnlyProperty)
    id = $node.GetRuntimeId()
  }
}
$focus = [InputTarget]::Resolve($targetPid, $window)
if ($focus -eq [IntPtr]::Zero) { 'focus-unconfirmed'; exit 1 }
$native = [InputTarget]::NativeEdit($focus)
if ($native -eq 'password') { 'password'; exit }
if ($native -eq 'unavailable') { exit 1 }
$element = [Windows.Automation.AutomationElement]::FromHandle($focus)
if ($element.Current.ProcessId -ne $targetPid -or $element.Current.NativeWindowHandle -ne $focus.ToInt64()) { exit 1 }
$password = $element.GetCurrentPropertyValue([Windows.Automation.AutomationElement]::IsPasswordProperty, $true)
if ($password -is [bool] -and $password) { 'password'; exit }
if ($native -ne 'ordinary') {
  if ($password -isnot [bool]) { 'password-property-unsupported'; exit 1 }
  if ($focus -eq $window -and $element.Current.ControlType -eq [Windows.Automation.ControlType]::Window) {
    if ([InputTarget]::GetForegroundWindow() -ne $window) { 'focus-unconfirmed'; exit 1 }
    $first = [Windows.Automation.AutomationElement]::FocusedElement
    $before = Read-VirtualFocus $first
    $last = [Windows.Automation.AutomationElement]::FocusedElement
    if (![Windows.Automation.Automation]::Compare($first, $last)) { 'focus-unconfirmed'; exit 1 }
    $after = Read-VirtualFocus $last
    if ([InputTarget]::Resolve($targetPid, $window) -ne $focus -or [InputTarget]::GetForegroundWindow() -ne $window) { 'focus-unconfirmed'; exit 1 }
    if (![Windows.Automation.Automation]::Compare($last, [Windows.Automation.AutomationElement]::FocusedElement)) { 'focus-unconfirmed'; exit 1 }
    ConvertTo-Json -InputObject @($before, $after) -Compress -Depth 6
    exit
  }
  if (!$element.Current.HasKeyboardFocus) { 'focus-unconfirmed'; exit 1 }
  $type = $element.Current.ControlType
  if ($type -ne [Windows.Automation.ControlType]::Edit -and $type -ne [Windows.Automation.ControlType]::Document) { 'control-type-unsupported'; exit 1 }
}
if ([InputTarget]::Resolve($targetPid, $window) -ne $focus) { 'focus-unconfirmed'; exit 1 }
'ordinary'
`;

function virtualFocusVerdict(result: string, pid: number, windowId: number) {
  const samples: unknown = JSON.parse(result);
  if (!Array.isArray(samples) || samples.length !== 2) return 'unavailable';
  if (samples.some(sample => sample?.password === true)) return 'password';
  if (!samples.every(sample =>
    sample?.pid === pid && sample.parentPid === pid && sample.parentHandle === windowId &&
    sample.handle === 0 && sample.edit === true && sample.enabled === true && sample.focused === true &&
    sample.password === false && sample.readOnly === false &&
    Array.isArray(sample.id) && sample.id.length > 0 && sample.id.every(Number.isSafeInteger)
  )) return 'unavailable';
  return JSON.stringify(samples[0].id) === JSON.stringify(samples[1].id) ? 'ordinary' : 'unavailable';
}

export async function probeWindowsInputTarget(
  pid: number,
  windowId: number,
  signal?: AbortSignal,
): Promise<'password' | 'ordinary' | WindowsInputRefusalReason> {
  if (![pid, windowId].every(id => Number.isSafeInteger(id) && id > 0 && id <= 0xffff_ffff)) return 'unavailable';
  const powershell = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = `$targetPid = ${pid}\n$window = [IntPtr]${windowId}\n${focusProbe}`;
  try {
    const { stdout } = await exec(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeout: 3000, maxBuffer: 4096, windowsHide: true, signal,
    });
    const result = stdout.trim();
    if (result === 'password' || result === 'ordinary') return result;
    if (result.startsWith('[')) return virtualFocusVerdict(result, pid, windowId);
  } catch (error) {
    signal?.throwIfAborted();
    const failure = error as { code?: unknown; killed?: unknown; stdout?: unknown } | null;
    if (failure?.code === 1 && failure.killed !== true && typeof failure.stdout === 'string') {
      const output = failure.stdout.trim();
      return refusalReasons.find(reason => reason === output) ?? 'unavailable';
    }
  }
  return 'unavailable';
}
