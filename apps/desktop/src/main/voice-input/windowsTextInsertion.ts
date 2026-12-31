import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Rectangle } from 'electron';

import { createLogger } from '../logger.js';
import {
  executeGuardedClipboardPaste,
  type GuardedClipboardPort,
  type GuardedPasteResult,
} from './guardedClipboardPaste.js';
import { normalizeFocusedWindowFrame } from './overlayPlacement.js';

const log = createLogger('voice-input-windows-insertion');

const DEFAULT_START_TIMEOUT_MS = 12000;
const DEFAULT_CAPTURE_TIMEOUT_MS = 1200;
const DEFAULT_PASTE_TIMEOUT_MS = 2500;
const DEFAULT_RESTORE_TIMEOUT_MS = 1500;
const MAX_CONTEXT_BEFORE_CHARS = 500;
const MAX_CONTEXT_SELECTED_CHARS = 1000;
const MAX_CONTEXT_AFTER_CHARS = 500;

const INPUT_KEYBOARD = 1;
const KEYEVENTF_KEYUP = 0x0002;
const VK_CONTROL = 0x11;
const VK_V = 0x56;
const GA_ROOT = 2;
const SW_RESTORE = 9;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const ERROR_INSUFFICIENT_BUFFER = 122;
const INITIAL_IMAGE_NAME_CHARS = 1024;
const MAX_IMAGE_NAME_CHARS = 32 * 1024;
const FOCUS_RESTORE_POLL_ATTEMPTS = 8;
const FOCUS_RESTORE_POLL_DELAY_MS = 15;

export type WindowsPasteTarget = {
  processName: string;
  bundleId: string;
  pid?: number;
  hwnd?: string;
};

export type WindowsPasteContext = {
  selectionBefore: string;
  selectedText: string;
  selectionAfter: string;
  focusedRole?: string;
  contextSource?: string;
};

export type WindowsCapturedOverlayTarget = {
  target: WindowsPasteTarget;
  context: WindowsPasteContext | null;
  frame: Rectangle | null;
};

export type WindowsPasteVerificationResult = {
  ok: boolean;
  outcome: 'command_issued' | 'target_changed' | 'failed';
  reason?: string;
  commandIssued: boolean;
  currentHwnd?: string;
  currentPid?: number;
  currentProcessName?: string;
};

export type WindowsFocusRestoreResult = {
  ok: boolean;
  reason?: string;
  currentHwnd?: string;
  currentPid?: number;
};

type HelperRequestPayload =
  | { id: number; command: 'capture-target'; withFocusedFrame: boolean }
  | { id: number; command: 'capture-context' }
  | { id: number; command: 'paste-verified'; hwnd?: string; pid?: number; processName?: string }
  | { id: number; command: 'restore-focus'; hwnd?: string; pid?: number };

type HelperRawResponse = {
  id?: number;
  event?: string;
  ok?: boolean;
  reason?: string;
  outcome?: string;
  commandIssued?: boolean;
  target?: {
    processName?: string;
    pid?: number;
    hwnd?: string;
  };
  frame?: unknown;
  context?: {
    selectionBefore?: string;
    selectedText?: string;
    selectionAfter?: string;
    focusedRole?: string;
    contextSource?: string;
    isPassword?: boolean;
  } | null;
  currentHwnd?: string;
  currentPid?: number;
  currentProcessName?: string;
};

export interface WindowsHelperTransport {
  readonly isAlive: boolean;
  start(): Promise<void>;
  send(payload: HelperRequestPayload, timeoutMs: number): Promise<HelperRawResponse>;
  stop(): void;
}

const WINDOWS_HELPER_POWERSHELL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)',
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  'Add-Type -AssemblyName UIAutomationClient',
  'Add-Type -AssemblyName UIAutomationTypes',
  "$csharp = @'",
  'using System;',
  'using System.Collections.Generic;',
  'using System.Diagnostics;',
  'using System.Runtime.InteropServices;',
  'using System.Threading;',
  'using System.Windows.Automation;',
  'using System.Windows.Automation.Text;',
  '',
  'public static class XdtWinVoiceHelper {',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }',
  '',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  private struct INPUT { public uint type; public InputUnion u; }',
  '',
  '  [StructLayout(LayoutKind.Explicit)]',
  '  private struct InputUnion { [FieldOffset(0)] public KEYBDINPUT ki; [FieldOffset(0)] public MOUSEINPUT mi; }',
  '',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  private struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }',
  '',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  private struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }',
  '',
  '  private const uint INPUT_KEYBOARD = 1;',
  '  private const uint KEYEVENTF_KEYUP = 0x0002;',
  '  private const ushort VK_CONTROL = 0x11;',
  '  private const ushort VK_V = 0x56;',
  '  private const uint GA_ROOT = 2;',
  '  private const int SW_RESTORE = 9;',
  '',
  '  [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();',
  '  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);',
  '  [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);',
  '  [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hWnd);',
  '  [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hWnd);',
  '  [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
  '  [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);',
  '  [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);',
  '  [DllImport("user32.dll", SetLastError = true)] private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);',
  '',
  '  private static string TryGetProcessName(int pid) {',
  '    if (pid <= 0) return "";',
  '    try { using (var p = Process.GetProcessById(pid)) { return p.ProcessName ?? ""; } }',
  '    catch { return ""; }',
  '  }',
  '',
  '  private static IntPtr ParseHwnd(string raw) {',
  '    if (string.IsNullOrWhiteSpace(raw)) return IntPtr.Zero;',
  '    long v;',
  '    if (!long.TryParse(raw.Trim(), out v) || v == 0) return IntPtr.Zero;',
  '    return new IntPtr(v);',
  '  }',
  '',
  '  private static bool MatchesTarget(IntPtr currentHwnd, int currentPid, IntPtr targetHwnd, int targetPid) {',
  '    if (currentHwnd == IntPtr.Zero) return false;',
  '    if (targetHwnd != IntPtr.Zero) {',
  '      if (currentHwnd == targetHwnd) return true;',
  '      var curRoot = GetAncestor(currentHwnd, GA_ROOT);',
  '      var tgtRoot = GetAncestor(targetHwnd, GA_ROOT);',
  '      if (curRoot != IntPtr.Zero && curRoot == tgtRoot) return true;',
  '      return false;',
  '    }',
  '    if (targetPid > 0 && currentPid == targetPid) return true;',
  '    return false;',
  '  }',
  '',
  '  private static string ClampHead(string text, int maxChars) {',
  '    if (string.IsNullOrEmpty(text)) return "";',
  '    return text.Length <= maxChars ? text : text.Substring(0, maxChars);',
  '  }',
  '',
  '  private static string ClampTail(string text, int maxChars) {',
  '    if (string.IsNullOrEmpty(text)) return "";',
  '    return text.Length <= maxChars ? text : text.Substring(text.Length - maxChars);',
  '  }',
  '',
  '  public static Dictionary<string, object> CaptureTarget(bool withFocusedFrame) {',
  '    var result = new Dictionary<string, object>();',
  '    IntPtr hwnd = GetForegroundWindow();',
  '    if (hwnd == IntPtr.Zero) {',
  '      result["ok"] = false;',
  '      result["reason"] = "no_foreground_window";',
  '      return result;',
  '    }',
  '    uint rawPid = 0;',
  '    GetWindowThreadProcessId(hwnd, out rawPid);',
  '    int pid = unchecked((int)rawPid);',
  '    string processName = TryGetProcessName(pid);',
  '    var target = new Dictionary<string, object>();',
  '    target["processName"] = processName;',
  '    target["pid"] = pid;',
  '    target["hwnd"] = hwnd.ToInt64().ToString();',
  '    result["target"] = target;',
  '',
  '    if (withFocusedFrame) {',
  '      RECT rect;',
  '      if (GetWindowRect(hwnd, out rect)) {',
  '        int width = rect.Right - rect.Left;',
  '        int height = rect.Bottom - rect.Top;',
  '        if (width > 0 && height > 0) {',
  '          var frame = new Dictionary<string, object>();',
  '          frame["x"] = rect.Left;',
  '          frame["y"] = rect.Top;',
  '          frame["width"] = width;',
  '          frame["height"] = height;',
  '          result["frame"] = frame;',
  '        }',
  '      }',
  '    }',
  '',
  '    try {',
  '      var focused = AutomationElement.FocusedElement;',
  '      if (focused != null) {',
  '        bool isPassword = false;',
  '        try { isPassword = focused.Current.IsPassword; } catch { isPassword = false; }',
  '        string controlType = "";',
  '        try { controlType = focused.Current.ControlType != null ? focused.Current.ControlType.ProgrammaticName : ""; } catch {}',
  '        if (isPassword) {',
  '          var ctx = new Dictionary<string, object>();',
  '          ctx["isPassword"] = true;',
  '          ctx["focusedRole"] = controlType;',
  '          result["context"] = ctx;',
  '        } else {',
  '          object patternObj = null;',
  '          if (focused.TryGetCurrentPattern(TextPattern.Pattern, out patternObj) && patternObj is TextPattern) {',
  '            var tp = (TextPattern)patternObj;',
  '            var selections = tp.GetSelection();',
  '            if (selections != null && selections.Length > 0) {',
  '              var sel = selections[0];',
  '              string selectedText = ClampHead(sel.GetText(1000) ?? "", 1000);',
  '              var beforeRange = sel.Clone();',
  '              beforeRange.MoveEndpointByRange(TextPatternRangeEndpoint.End, sel, TextPatternRangeEndpoint.Start);',
  '              beforeRange.MoveEndpointByUnit(TextPatternRangeEndpoint.Start, TextUnit.Character, -500);',
  '              string selectionBefore = ClampTail(beforeRange.GetText(500) ?? "", 500);',
  '              var afterRange = sel.Clone();',
  '              afterRange.MoveEndpointByRange(TextPatternRangeEndpoint.Start, sel, TextPatternRangeEndpoint.End);',
  '              afterRange.MoveEndpointByUnit(TextPatternRangeEndpoint.End, TextUnit.Character, 500);',
  '              string selectionAfter = ClampHead(afterRange.GetText(500) ?? "", 500);',
  '              var ctx = new Dictionary<string, object>();',
  '              ctx["selectionBefore"] = selectionBefore;',
  '              ctx["selectedText"] = selectedText;',
  '              ctx["selectionAfter"] = selectionAfter;',
  '              ctx["focusedRole"] = controlType;',
  '              ctx["contextSource"] = "uia-text-pattern";',
  '              result["context"] = ctx;',
  '            }',
  '          } else if (focused.TryGetCurrentPattern(ValuePattern.Pattern, out patternObj) && patternObj is ValuePattern) {',
  '            var vp = (ValuePattern)patternObj;',
  '            bool isEditControl = controlType == "ControlType.Edit" || controlType == "ControlType.Document";',
  '            if (isEditControl && !vp.Current.IsReadOnly) {',
  '              string value = ClampTail(vp.Current.Value ?? "", 500);',
  '              var ctx = new Dictionary<string, object>();',
  '              ctx["selectionBefore"] = value;',
  '              ctx["selectedText"] = "";',
  '              ctx["selectionAfter"] = "";',
  '              ctx["focusedRole"] = controlType;',
  '              ctx["contextSource"] = "uia-value-pattern";',
  '              result["context"] = ctx;',
  '            }',
  '          }',
  '        }',
  '      }',
  '    } catch {}',
  '',
  '    result["ok"] = !string.IsNullOrEmpty(processName) || pid > 0;',
  '    return result;',
  '  }',
  '',
  '  private static bool EnsureForegroundTarget(IntPtr targetHwnd, int targetPid, out IntPtr currentHwnd, out int currentPid, out string reason) {',
  '    currentHwnd = GetForegroundWindow();',
  '    uint rawPid = 0;',
  '    if (currentHwnd != IntPtr.Zero) GetWindowThreadProcessId(currentHwnd, out rawPid);',
  '    currentPid = unchecked((int)rawPid);',
  '    if (targetHwnd != IntPtr.Zero && !IsWindow(targetHwnd)) {',
  '      reason = "target_window_closed";',
  '      return false;',
  '    }',
  '    if (MatchesTarget(currentHwnd, currentPid, targetHwnd, targetPid)) {',
  '      reason = "already_focused";',
  '      return true;',
  '    }',
  '    if (targetHwnd != IntPtr.Zero) {',
  '      if (IsIconic(targetHwnd)) ShowWindow(targetHwnd, SW_RESTORE);',
  '      SetForegroundWindow(targetHwnd);',
  '      for (int i = 0; i < 8; i++) {',
  '        Thread.Sleep(15);',
  '        currentHwnd = GetForegroundWindow();',
  '        rawPid = 0;',
  '        if (currentHwnd != IntPtr.Zero) GetWindowThreadProcessId(currentHwnd, out rawPid);',
  '        currentPid = unchecked((int)rawPid);',
  '        if (MatchesTarget(currentHwnd, currentPid, targetHwnd, targetPid)) {',
  '          reason = "focus_restored";',
  '          return true;',
  '        }',
  '      }',
  '    }',
  '    reason = "focus_not_on_target";',
  '    return false;',
  '  }',
  '',
  '  public static Dictionary<string, object> RestoreFocus(string hwndRaw, int targetPid) {',
  '    IntPtr targetHwnd = ParseHwnd(hwndRaw);',
  '    IntPtr currentHwnd;',
  '    int currentPid;',
  '    string reason;',
  '    bool ok = EnsureForegroundTarget(targetHwnd, targetPid, out currentHwnd, out currentPid, out reason);',
  '    var result = new Dictionary<string, object>();',
  '    result["ok"] = ok;',
  '    result["reason"] = reason;',
  '    result["currentHwnd"] = currentHwnd.ToInt64().ToString();',
  '    result["currentPid"] = currentPid;',
  '    return result;',
  '  }',
  '',
  '  public static Dictionary<string, object> PasteVerified(string hwndRaw, int targetPid) {',
  '    IntPtr targetHwnd = ParseHwnd(hwndRaw);',
  '    var result = new Dictionary<string, object>();',
  '    IntPtr currentHwnd;',
  '    int currentPid;',
  '    string reason;',
  '    if (targetHwnd != IntPtr.Zero || targetPid > 0) {',
  '      if (!EnsureForegroundTarget(targetHwnd, targetPid, out currentHwnd, out currentPid, out reason)) {',
  '        result["ok"] = false;',
  '        result["outcome"] = "target_changed";',
  '        result["reason"] = reason;',
  '        result["commandIssued"] = false;',
  '        result["currentHwnd"] = currentHwnd.ToInt64().ToString();',
  '        result["currentPid"] = currentPid;',
  '        result["currentProcessName"] = TryGetProcessName(currentPid);',
  '        return result;',
  '      }',
  '    } else {',
  '      currentHwnd = GetForegroundWindow();',
  '      uint rawPid = 0;',
  '      if (currentHwnd != IntPtr.Zero) GetWindowThreadProcessId(currentHwnd, out rawPid);',
  '      currentPid = unchecked((int)rawPid);',
  '    }',
  '',
  '    var inputs = new INPUT[4];',
  '    inputs[0].type = INPUT_KEYBOARD;',
  '    inputs[0].u.ki.wVk = VK_CONTROL;',
  '    inputs[1].type = INPUT_KEYBOARD;',
  '    inputs[1].u.ki.wVk = VK_V;',
  '    inputs[2].type = INPUT_KEYBOARD;',
  '    inputs[2].u.ki.wVk = VK_V;',
  '    inputs[2].u.ki.dwFlags = KEYEVENTF_KEYUP;',
  '    inputs[3].type = INPUT_KEYBOARD;',
  '    inputs[3].u.ki.wVk = VK_CONTROL;',
  '    inputs[3].u.ki.dwFlags = KEYEVENTF_KEYUP;',
  '    uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));',
  '    bool issued = sent == (uint)inputs.Length;',
  '    result["ok"] = issued;',
  '    result["outcome"] = issued ? "command_issued" : "failed";',
  '    result["reason"] = issued ? "send_input_ok" : "send_input_incomplete";',
  '    result["commandIssued"] = issued;',
  '    result["currentHwnd"] = currentHwnd.ToInt64().ToString();',
  '    result["currentPid"] = currentPid;',
  '    result["currentProcessName"] = TryGetProcessName(currentPid);',
  '    return result;',
  '  }',
  '}',
  "'@",
  'Add-Type -TypeDefinition $csharp -ReferencedAssemblies @("UIAutomationClient", "UIAutomationTypes")',
  '[Console]::Out.WriteLine((ConvertTo-Json -Compress @{ event = "ready" }))',
  '[Console]::Out.Flush()',
  'while (($line = [Console]::In.ReadLine()) -ne $null) {',
  '  if ([string]::IsNullOrWhiteSpace($line)) { continue }',
  '  $id = 0',
  '  try {',
  '    $req = ConvertFrom-Json -InputObject $line',
  '    if ($null -ne $req.id) { $id = [int]$req.id }',
  '    $cmd = [string]$req.command',
  '    if ($cmd -eq "capture-target") {',
  '      $resp = [XdtWinVoiceHelper]::CaptureTarget([bool]$req.withFocusedFrame)',
  '    } elseif ($cmd -eq "paste-verified") {',
  '      $hwnd = if ($null -ne $req.hwnd) { [string]$req.hwnd } else { "" }',
  '      $pidVal = if ($null -ne $req.pid) { [int]$req.pid } else { 0 }',
  '      $resp = [XdtWinVoiceHelper]::PasteVerified($hwnd, $pidVal)',
  '    } elseif ($cmd -eq "restore-focus") {',
  '      $hwnd = if ($null -ne $req.hwnd) { [string]$req.hwnd } else { "" }',
  '      $pidVal = if ($null -ne $req.pid) { [int]$req.pid } else { 0 }',
  '      $resp = [XdtWinVoiceHelper]::RestoreFocus($hwnd, $pidVal)',
  '    } else {',
  '      $resp = @{ ok = $false; reason = "unknown_command" }',
  '    }',
  '    $resp["id"] = $id',
  '    [Console]::Out.WriteLine((ConvertTo-Json -Compress -Depth 6 $resp))',
  '    [Console]::Out.Flush()',
  '  } catch {',
  '    $errResp = @{ id = $id; ok = $false; outcome = "failed"; reason = $_.Exception.Message }',
  '    [Console]::Out.WriteLine((ConvertTo-Json -Compress $errResp))',
  '    [Console]::Out.Flush()',
  '  }',
  '}',
].join('\n');

function clampHead(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  return value.length <= maxChars ? value : value.slice(0, maxChars);
}

function clampTail(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  return value.length <= maxChars ? value : value.slice(value.length - maxChars);
}

export function normalizeWindowsPasteContext(
  raw: HelperRawResponse['context'],
): WindowsPasteContext | null {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.isPassword === true) return null;
  const selectionBefore = clampTail(raw.selectionBefore, MAX_CONTEXT_BEFORE_CHARS);
  const selectedText = clampHead(raw.selectedText, MAX_CONTEXT_SELECTED_CHARS);
  const selectionAfter = clampHead(raw.selectionAfter, MAX_CONTEXT_AFTER_CHARS);
  if (!selectionBefore && !selectedText && !selectionAfter) return null;
  return {
    selectionBefore,
    selectedText,
    selectionAfter,
    focusedRole: typeof raw.focusedRole === 'string' && raw.focusedRole ? raw.focusedRole : undefined,
    contextSource: typeof raw.contextSource === 'string' && raw.contextSource ? raw.contextSource : 'uia',
  };
}

export function normalizeWindowsFocusedFrame(
  rawFrame: unknown,
  physicalToDip?: (rect: Rectangle) => Rectangle,
): Rectangle | null {
  const physical = normalizeFocusedWindowFrame(rawFrame);
  if (!physical) return null;
  if (!physicalToDip) return physical;
  try {
    return normalizeFocusedWindowFrame(physicalToDip(physical)) ?? physical;
  } catch {
    return physical;
  }
}

const lastStdinWarning = new Map<string, number>();

function warnHelperStdinFailure(error: unknown): void {
  const rawCode = error && typeof error === 'object'
    ? Object.getOwnPropertyDescriptor(error, 'code')?.value
    : undefined;
  const code = rawCode === 'EPIPE' || rawCode === 'ECONNRESET' || rawCode === 'ERR_STREAM_DESTROYED'
    ? rawCode
    : 'UNKNOWN';
  const now = Date.now();
  const last = lastStdinWarning.get(code);
  if (last !== undefined && now >= last && now - last < 60_000) return;
  lastStdinWarning.set(code, now);
  log.warn('windows text insertion helper stdin failed', { code });
}

class PowerShellWindowsHelperTransport implements WindowsHelperTransport {
  private child: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<void> | null = null;
  private pending = new Map<number, {
    resolve: (response: HelperRawResponse) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private stdoutBuffer = '';

  constructor(
    private readonly script: string = WINDOWS_HELPER_POWERSHELL_SCRIPT,
    private readonly startTimeoutMs: number = DEFAULT_START_TIMEOUT_MS,
  ) {}

  get isAlive(): boolean {
    return Boolean(this.child && !this.child.killed && this.child.exitCode === null);
  }

  get isReady(): boolean {
    return this.isAlive && !this.startPromise;
  }

  start(): Promise<void> {
    if (this.isAlive && !this.startPromise) return Promise.resolve();
    if (this.startPromise) return this.startPromise;
    this.startPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-STA',
            '-ExecutionPolicy',
            'Bypass',
            '-Command',
            this.script,
          ],
          {
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
          },
        );
      } catch (error) {
        this.startPromise = null;
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }

      this.child = child;
      this.stdoutBuffer = '';

      const settleStart = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        fn();
      };

      const readyTimer = setTimeout(() => {
        settleStart(() => {
          this.teardownChild('Windows text insertion helper startup timed out.', child);
          reject(new Error('Windows text insertion helper startup timed out.'));
        });
      }, this.startTimeoutMs);

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        if (this.child !== child) return;
        this.stdoutBuffer += chunk;
        const lines = this.stdoutBuffer.split(/\r?\n/);
        this.stdoutBuffer = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          let parsed: HelperRawResponse;
          try {
            parsed = JSON.parse(trimmed) as HelperRawResponse;
          } catch {
            continue;
          }
          if (parsed.event === 'ready') {
            settleStart(() => {
              this.startPromise = null;
              resolve();
            });
            continue;
          }
          if (typeof parsed.id === 'number') {
            const entry = this.pending.get(parsed.id);
            if (entry) {
              this.pending.delete(parsed.id);
              clearTimeout(entry.timer);
              entry.resolve(parsed);
            }
          }
        }
      });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        if (this.child !== child) return;
        const trimmed = chunk.trim();
        if (trimmed) {
          log.debug('windows text insertion helper stderr', { message: trimmed.slice(0, 300) });
        }
      });

      const onHelperError = (error: unknown) => {
        const err = error instanceof Error ? error : new Error(String(error));
        if (!settled) {
          settleStart(() => {
            this.teardownChild(err.message, child);
            reject(err);
          });
        } else {
          this.teardownChild(err.message, child);
        }
      };

      child.on('error', onHelperError);
      child.stdin.on('error', (error) => {
        if (this.child !== child) return;
        warnHelperStdinFailure(error);
        onHelperError(new Error('Windows text insertion helper stdin failed.'));
      });
      child.on('exit', (code, signal) => {
        const reason = `Windows text insertion helper exited (code=${String(code)}, signal=${String(signal)}).`;
        if (!settled) {
          settleStart(() => {
            this.teardownChild(reason, child);
            reject(new Error(reason));
          });
        } else {
          this.teardownChild(reason, child);
        }
      });
    });
    return this.startPromise;
  }

  async send(payload: HelperRequestPayload, timeoutMs: number): Promise<HelperRawResponse> {
    await this.start();
    const child = this.child;
    if (!child || !this.isAlive) {
      throw new Error('Windows text insertion helper is not running.');
    }
    return new Promise<HelperRawResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(payload.id);
        this.teardownChild(`Windows text insertion helper timed out after ${timeoutMs}ms.`, child);
        reject(new Error(`Windows text insertion helper timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      this.pending.set(payload.id, { resolve, reject, timer });
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8');
      } catch (error) {
        this.pending.delete(payload.id);
        clearTimeout(timer);
        const err = error instanceof Error ? error : new Error(String(error));
        this.teardownChild(err.message, child);
        reject(err);
      }
    });
  }

  stop(): void {
    this.teardownChild('Windows text insertion helper stopped.');
  }

  private teardownChild(reason: string, expectedChild?: ChildProcessWithoutNullStreams): void {
    if (expectedChild && this.child !== expectedChild) return;
    const child = this.child;
    this.child = null;
    this.startPromise = null;
    this.stdoutBuffer = '';
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    if (child) {
      try {
        child.stdin.end();
      } catch {
      }
      try {
        if (!child.killed && child.exitCode === null) child.kill();
      } catch {
      }
    }
  }
}

const WINDOWS_UIA_CONTEXT_POWERSHELL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)',
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  'Add-Type -AssemblyName UIAutomationClient',
  'Add-Type -AssemblyName UIAutomationTypes',
  'function Clamp-Head([string]$text, [int]$maxChars) {',
  '  if ([string]::IsNullOrEmpty($text)) { return "" }',
  '  if ($text.Length -le $maxChars) { return $text }',
  '  return $text.Substring(0, $maxChars)',
  '}',
  'function Clamp-Tail([string]$text, [int]$maxChars) {',
  '  if ([string]::IsNullOrEmpty($text)) { return "" }',
  '  if ($text.Length -le $maxChars) { return $text }',
  '  return $text.Substring($text.Length - $maxChars)',
  '}',
  'function Read-FocusedContext {',
  '  try {',
  '    $focused = [System.Windows.Automation.AutomationElement]::FocusedElement',
  '    if ($null -eq $focused) { return $null }',
  '    $isPassword = $false',
  '    try { $isPassword = [bool]$focused.Current.IsPassword } catch { $isPassword = $false }',
  '    $controlType = ""',
  '    try { if ($null -ne $focused.Current.ControlType) { $controlType = [string]$focused.Current.ControlType.ProgrammaticName } } catch {}',
  '    if ($isPassword) {',
  '      return @{ isPassword = $true; focusedRole = $controlType }',
  '    }',
  '    [object]$patternObj = $null',
  '    if ($focused.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$patternObj) -and ($patternObj -is [System.Windows.Automation.TextPattern])) {',
  '      $selections = $patternObj.GetSelection()',
  '      if ($null -ne $selections -and $selections.Length -gt 0) {',
  '        $sel = $selections[0]',
  '        $selectedText = Clamp-Head ([string]$sel.GetText(1000)) 1000',
  '        $beforeRange = $sel.Clone()',
  '        $beforeRange.MoveEndpointByRange([System.Windows.Automation.Text.TextPatternRangeEndpoint]::End, $sel, [System.Windows.Automation.Text.TextPatternRangeEndpoint]::Start)',
  '        [void]$beforeRange.MoveEndpointByUnit([System.Windows.Automation.Text.TextPatternRangeEndpoint]::Start, [System.Windows.Automation.Text.TextUnit]::Character, -500)',
  '        $selectionBefore = Clamp-Tail ([string]$beforeRange.GetText(500)) 500',
  '        $afterRange = $sel.Clone()',
  '        $afterRange.MoveEndpointByRange([System.Windows.Automation.Text.TextPatternRangeEndpoint]::Start, $sel, [System.Windows.Automation.Text.TextPatternRangeEndpoint]::End)',
  '        [void]$afterRange.MoveEndpointByUnit([System.Windows.Automation.Text.TextPatternRangeEndpoint]::End, [System.Windows.Automation.Text.TextUnit]::Character, 500)',
  '        $selectionAfter = Clamp-Head ([string]$afterRange.GetText(500)) 500',
  '        return @{ selectionBefore = $selectionBefore; selectedText = $selectedText; selectionAfter = $selectionAfter; focusedRole = $controlType; contextSource = "uia-text-pattern" }',
  '      }',
  '    } elseif ($focused.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$patternObj) -and ($patternObj -is [System.Windows.Automation.ValuePattern])) {',
  '      $isEdit = ($controlType -eq "ControlType.Edit") -or ($controlType -eq "ControlType.Document")',
  '      if ($isEdit -and -not $patternObj.Current.IsReadOnly) {',
  '        $val = Clamp-Tail ([string]$patternObj.Current.Value) 500',
  '        return @{ selectionBefore = $val; selectedText = ""; selectionAfter = ""; focusedRole = $controlType; contextSource = "uia-value-pattern" }',
  '      }',
  '    }',
  '  } catch {}',
  '  return $null',
  '}',
  '[Console]::Out.WriteLine((ConvertTo-Json -Compress @{ event = "ready" }))',
  '[Console]::Out.Flush()',
  'while (($line = [Console]::In.ReadLine()) -ne $null) {',
  '  if ([string]::IsNullOrWhiteSpace($line)) { continue }',
  '  $id = 0',
  '  try {',
  '    $req = ConvertFrom-Json -InputObject $line',
  '    if ($null -ne $req.id) { $id = [int]$req.id }',
  '    $ctx = Read-FocusedContext',
  '    $resp = @{ id = $id; ok = $true; context = $ctx }',
  '    [Console]::Out.WriteLine((ConvertTo-Json -Compress -Depth 6 $resp))',
  '    [Console]::Out.Flush()',
  '  } catch {',
  '    $errResp = @{ id = $id; ok = $false; reason = $_.Exception.Message }',
  '    [Console]::Out.WriteLine((ConvertTo-Json -Compress $errResp))',
  '    [Console]::Out.Flush()',
  '  }',
  '}',
].join('\n');

export type WindowsInsertionWin32Handle = number | bigint;
export type WindowsInsertionWin32Call = (...args: unknown[]) => WindowsInsertionWin32Handle;

export interface WindowsInsertionWin32Library {
  func(signature: string): WindowsInsertionWin32Call;
}

export interface WindowsInsertionKoffiBinding {
  load(name: string): WindowsInsertionWin32Library;
  sizeof(type: string): number;
}

export interface WindowsNativeInsertionBackend {
  captureTarget(withFocusedFrame: boolean): HelperRawResponse;
  restoreFocus(hwndRaw?: string, targetPid?: number): Promise<HelperRawResponse>;
  pasteVerified(hwndRaw?: string, targetPid?: number): Promise<HelperRawResponse>;
}

export interface WindowsReadyHelperTransport extends WindowsHelperTransport {
  readonly isReady: boolean;
}

function toHandleBigInt(value: WindowsInsertionWin32Handle): bigint {
  return typeof value === 'bigint' ? value : BigInt(Math.trunc(value));
}

function isInvalidProcessHandle(handle: WindowsInsertionWin32Handle): boolean {
  const value = toHandleBigInt(handle);
  return value === 0n || value === -1n || value === 0xffffffffn || value === 0xffffffffffffffffn;
}

function parseHwnd(raw?: string): bigint {
  if (typeof raw !== 'string') return 0n;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return 0n;
  try {
    return BigInt(trimmed);
  } catch {
    return 0n;
  }
}

function stripExeExtension(filePath: string): string {
  const base = path.win32.basename(filePath);
  return base.toLowerCase().endsWith('.exe') ? base.slice(0, -4) : base;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createWindowsNativeInsertionBackend(
  binding: WindowsInsertionKoffiBinding,
  options?: { sleep?: (ms: number) => Promise<void> },
): WindowsNativeInsertionBackend {
  const pointerSize = binding.sizeof('void *') === 4 ? 4 : 8;
  const inputSize = pointerSize === 4 ? 28 : 40;
  const keybdOffset = pointerSize === 4 ? 4 : 8;
  const sleep = options?.sleep ?? defaultSleep;

  const user32 = binding.load('user32.dll');
  const kernel32 = binding.load('kernel32.dll');

  const getForegroundWindow = user32.func('intptr_t GetForegroundWindow()');
  const getWindowThreadProcessId = user32.func('uint32_t GetWindowThreadProcessId(intptr_t, void *)');
  const getWindowRect = user32.func('int GetWindowRect(intptr_t, void *)');
  const isWindow = user32.func('int IsWindow(intptr_t)');
  const isIconic = user32.func('int IsIconic(intptr_t)');
  const showWindow = user32.func('int ShowWindow(intptr_t, int)');
  const setForegroundWindow = user32.func('int SetForegroundWindow(intptr_t)');
  const getAncestor = user32.func('intptr_t GetAncestor(intptr_t, uint32_t)');
  const sendInput = user32.func('uint32_t SendInput(uint32_t, void *, int)');

  const openProcess = kernel32.func('intptr_t OpenProcess(uint32_t, int, uint32_t)');
  const queryFullProcessImageNameW = kernel32.func(
    'int QueryFullProcessImageNameW(intptr_t, uint32_t, void *, void *)',
  );
  const getLastError = kernel32.func('uint32_t GetLastError()');
  const closeHandle = kernel32.func('int CloseHandle(intptr_t)');

  function readWindowPid(hwnd: bigint): number {
    if (hwnd === 0n) return 0;
    const pidBuf = Buffer.alloc(4);
    getWindowThreadProcessId(hwnd, pidBuf);
    return pidBuf.readUInt32LE(0);
  }

  function tryGetProcessName(pid: number): string {
    if (!Number.isInteger(pid) || pid <= 0) return '';
    const handle = openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if (isInvalidProcessHandle(handle)) return '';
    try {
      let chars = INITIAL_IMAGE_NAME_CHARS;
      const lenBuf = Buffer.alloc(4);
      while (chars <= MAX_IMAGE_NAME_CHARS) {
        const imageBuf = Buffer.alloc(chars * 2);
        lenBuf.writeUInt32LE(chars, 0);
        if (Number(queryFullProcessImageNameW(handle, 0, imageBuf, lenBuf)) !== 0) {
          const written = Math.min(lenBuf.readUInt32LE(0), chars);
          const fullPath = imageBuf.toString('utf16le', 0, written * 2).replace(/\0+$/, '').trim();
          return fullPath ? stripExeExtension(fullPath) : '';
        }
        if (Number(getLastError()) !== ERROR_INSUFFICIENT_BUFFER || chars >= MAX_IMAGE_NAME_CHARS) {
          break;
        }
        chars = Math.min(MAX_IMAGE_NAME_CHARS, chars * 2);
      }
      return '';
    } finally {
      closeHandle(handle);
    }
  }

  function matchesTarget(
    currentHwnd: bigint,
    currentPid: number,
    targetHwnd: bigint,
    targetPid: number,
  ): boolean {
    if (currentHwnd === 0n) return false;
    if (targetHwnd !== 0n) {
      if (currentHwnd === targetHwnd) return true;
      const curRoot = toHandleBigInt(getAncestor(currentHwnd, GA_ROOT));
      const tgtRoot = toHandleBigInt(getAncestor(targetHwnd, GA_ROOT));
      return curRoot !== 0n && curRoot === tgtRoot;
    }
    return targetPid > 0 && currentPid === targetPid;
  }

  async function ensureForegroundTarget(
    targetHwnd: bigint,
    targetPid: number,
  ): Promise<{ ok: boolean; reason: string; currentHwnd: bigint; currentPid: number }> {
    let currentHwnd = toHandleBigInt(getForegroundWindow());
    let currentPid = readWindowPid(currentHwnd);
    if (targetHwnd !== 0n && Number(isWindow(targetHwnd)) === 0) {
      return { ok: false, reason: 'target_window_closed', currentHwnd, currentPid };
    }
    if (matchesTarget(currentHwnd, currentPid, targetHwnd, targetPid)) {
      return { ok: true, reason: 'already_focused', currentHwnd, currentPid };
    }
    if (targetHwnd !== 0n) {
      if (Number(isIconic(targetHwnd)) !== 0) {
        showWindow(targetHwnd, SW_RESTORE);
      }
      setForegroundWindow(targetHwnd);
      for (let i = 0; i < FOCUS_RESTORE_POLL_ATTEMPTS; i += 1) {
        await sleep(FOCUS_RESTORE_POLL_DELAY_MS);
        currentHwnd = toHandleBigInt(getForegroundWindow());
        currentPid = readWindowPid(currentHwnd);
        if (matchesTarget(currentHwnd, currentPid, targetHwnd, targetPid)) {
          return { ok: true, reason: 'focus_restored', currentHwnd, currentPid };
        }
      }
    }
    return { ok: false, reason: 'focus_not_on_target', currentHwnd, currentPid };
  }

  function encodeCtrlVInputs(): Buffer {
    const inputs = Buffer.alloc(inputSize * 4);
    const events: ReadonlyArray<{ wVk: number; dwFlags: number }> = [
      { wVk: VK_CONTROL, dwFlags: 0 },
      { wVk: VK_V, dwFlags: 0 },
      { wVk: VK_V, dwFlags: KEYEVENTF_KEYUP },
      { wVk: VK_CONTROL, dwFlags: KEYEVENTF_KEYUP },
    ];
    for (let i = 0; i < events.length; i += 1) {
      const base = i * inputSize;
      inputs.writeUInt32LE(INPUT_KEYBOARD, base);
      inputs.writeUInt16LE(events[i]!.wVk, base + keybdOffset);
      inputs.writeUInt32LE(events[i]!.dwFlags, base + keybdOffset + 4);
    }
    return inputs;
  }

  return {
    captureTarget(withFocusedFrame: boolean): HelperRawResponse {
      const hwnd = toHandleBigInt(getForegroundWindow());
      if (hwnd === 0n) {
        return { ok: false, reason: 'no_foreground_window' };
      }
      const pid = readWindowPid(hwnd);
      const processName = tryGetProcessName(pid);
      let frame: { x: number; y: number; width: number; height: number } | undefined;
      if (withFocusedFrame) {
        const rectBuf = Buffer.alloc(16);
        if (Number(getWindowRect(hwnd, rectBuf)) !== 0) {
          const left = rectBuf.readInt32LE(0);
          const top = rectBuf.readInt32LE(4);
          const right = rectBuf.readInt32LE(8);
          const bottom = rectBuf.readInt32LE(12);
          const width = right - left;
          const height = bottom - top;
          if (width > 0 && height > 0) {
            frame = { x: left, y: top, width, height };
          }
        }
      }
      return {
        ok: processName.length > 0 || pid > 0,
        target: {
          processName,
          pid,
          hwnd: hwnd.toString(),
        },
        frame,
      };
    },
    async restoreFocus(hwndRaw?: string, targetPidRaw?: number): Promise<HelperRawResponse> {
      const targetHwnd = parseHwnd(hwndRaw);
      const targetPid =
        typeof targetPidRaw === 'number' && Number.isFinite(targetPidRaw)
          ? Math.trunc(targetPidRaw)
          : 0;
      const ensured = await ensureForegroundTarget(targetHwnd, targetPid);
      return {
        ok: ensured.ok,
        reason: ensured.reason,
        currentHwnd: ensured.currentHwnd.toString(),
        currentPid: ensured.currentPid,
      };
    },
    async pasteVerified(hwndRaw?: string, targetPidRaw?: number): Promise<HelperRawResponse> {
      const targetHwnd = parseHwnd(hwndRaw);
      const targetPid =
        typeof targetPidRaw === 'number' && Number.isFinite(targetPidRaw)
          ? Math.trunc(targetPidRaw)
          : 0;
      let currentHwnd: bigint;
      let currentPid: number;
      if (targetHwnd !== 0n || targetPid > 0) {
        const ensured = await ensureForegroundTarget(targetHwnd, targetPid);
        currentHwnd = ensured.currentHwnd;
        currentPid = ensured.currentPid;
        if (!ensured.ok) {
          return {
            ok: false,
            outcome: 'target_changed',
            reason: ensured.reason,
            commandIssued: false,
            currentHwnd: currentHwnd.toString(),
            currentPid,
            currentProcessName: tryGetProcessName(currentPid),
          };
        }
      } else {
        currentHwnd = toHandleBigInt(getForegroundWindow());
        currentPid = readWindowPid(currentHwnd);
      }

      const inputs = encodeCtrlVInputs();
      const sent = Number(sendInput(4, inputs, inputSize));
      const issued = sent === 4;
      return {
        ok: issued,
        outcome: issued ? 'command_issued' : 'failed',
        reason: issued ? 'send_input_ok' : 'send_input_incomplete',
        commandIssued: issued,
        currentHwnd: currentHwnd.toString(),
        currentPid,
        currentProcessName: tryGetProcessName(currentPid),
      };
    },
  };
}

let cachedNativeInsertionBackend: WindowsNativeInsertionBackend | null | undefined;

function getDefaultNativeInsertionBackend(): WindowsNativeInsertionBackend | null {
  if (process.platform !== 'win32') return null;
  if (cachedNativeInsertionBackend !== undefined) return cachedNativeInsertionBackend;
  try {
    const filename = typeof __filename === 'string' ? __filename : fileURLToPath(import.meta.url);
    const binding = createRequire(filename)('koffi') as WindowsInsertionKoffiBinding;
    cachedNativeInsertionBackend = createWindowsNativeInsertionBackend(binding);
  } catch (error) {
    log.debug('windows native text insertion backend unavailable; falling back to powershell', {
      error: error instanceof Error ? error.message : String(error),
    });
    cachedNativeInsertionBackend = null;
  }
  return cachedNativeInsertionBackend;
}

export class HybridWindowsHelperTransport implements WindowsHelperTransport {
  private readonly getNativeBackend: () => WindowsNativeInsertionBackend | null;
  private readonly uiaTransport: WindowsReadyHelperTransport;
  private readonly fallbackTransport: WindowsHelperTransport;

  constructor(options?: {
    nativeBackend?: WindowsNativeInsertionBackend | null;
    uiaTransport?: WindowsReadyHelperTransport;
    fallbackTransport?: WindowsHelperTransport;
  }) {
    this.getNativeBackend =
      options && 'nativeBackend' in options
        ? () => options.nativeBackend ?? null
        : getDefaultNativeInsertionBackend;
    this.uiaTransport =
      options?.uiaTransport ??
      new PowerShellWindowsHelperTransport(
        WINDOWS_UIA_CONTEXT_POWERSHELL_SCRIPT,
        DEFAULT_START_TIMEOUT_MS,
      );
    this.fallbackTransport =
      options?.fallbackTransport ??
      new PowerShellWindowsHelperTransport(
        WINDOWS_HELPER_POWERSHELL_SCRIPT,
        DEFAULT_START_TIMEOUT_MS,
      );
  }

  get isAlive(): boolean {
    if (this.getNativeBackend() !== null) return true;
    return this.fallbackTransport.isAlive;
  }

  start(): Promise<void> {
    if (this.getNativeBackend() !== null) {
      return this.uiaTransport.start();
    }
    return this.fallbackTransport.start();
  }

  async send(payload: HelperRequestPayload, timeoutMs: number): Promise<HelperRawResponse> {
    const native = this.getNativeBackend();
    if (!native) {
      return this.fallbackTransport.send(payload, timeoutMs);
    }
    if (payload.command === 'paste-verified') {
      return {
        ...(await native.pasteVerified(payload.hwnd, payload.pid)),
        id: payload.id,
      };
    }
    if (payload.command === 'restore-focus') {
      return {
        ...(await native.restoreFocus(payload.hwnd, payload.pid)),
        id: payload.id,
      };
    }
    if (payload.command === 'capture-context') {
      return this.uiaTransport.send(payload, timeoutMs);
    }
    const captured = native.captureTarget(payload.withFocusedFrame);
    if (!captured.ok) {
      return { ...captured, id: payload.id };
    }
    if (this.uiaTransport.isReady) {
      try {
        const ctxResp = await this.uiaTransport.send(
          { id: payload.id, command: 'capture-context' },
          timeoutMs,
        );
        if (ctxResp.ok && ctxResp.context) {
          return { ...captured, id: payload.id, context: ctxResp.context };
        }
      } catch (error) {
        log.debug('windows uia context capture failed; continuing with native target', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return { ...captured, id: payload.id, context: null };
    }
    void this.uiaTransport.start().catch((error) => {
      log.debug('windows uia context helper background warm failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return { ...captured, id: payload.id, context: null };
  }

  stop(): void {
    this.uiaTransport.stop();
    this.fallbackTransport.stop();
  }
}

export class WindowsTextInsertionClient {
  private nextRequestId = 1;

  constructor(private readonly transport: WindowsHelperTransport = new HybridWindowsHelperTransport()) {}

  prewarm(): void {
    void this.transport.start().catch((error) => {
      log.debug('windows text insertion helper prewarm failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  async captureTarget(options?: {
    withFocusedFrame?: boolean;
    timeoutMs?: number;
    physicalToDip?: (rect: Rectangle) => Rectangle;
  }): Promise<WindowsCapturedOverlayTarget | null> {
    const response = await this.sendWithRetry(
      {
        id: this.nextRequestId++,
        command: 'capture-target',
        withFocusedFrame: Boolean(options?.withFocusedFrame),
      },
      options?.timeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS,
    );
    if (!response.ok || !response.target) return null;
    const processName = typeof response.target.processName === 'string' ? response.target.processName.trim() : '';
    const pid = typeof response.target.pid === 'number' && Number.isFinite(response.target.pid) && response.target.pid > 0
      ? Math.trunc(response.target.pid)
      : undefined;
    const hwnd = typeof response.target.hwnd === 'string' && response.target.hwnd.trim() && response.target.hwnd.trim() !== '0'
      ? response.target.hwnd.trim()
      : undefined;
    if (!processName && !pid && !hwnd) return null;
    return {
      target: {
        processName: processName || (pid ? `pid:${pid}` : 'unknown'),
        bundleId: processName,
        pid,
        hwnd,
      },
      context: normalizeWindowsPasteContext(response.context),
      frame: normalizeWindowsFocusedFrame(response.frame, options?.physicalToDip),
    };
  }

  async pasteVerified(
    target: WindowsPasteTarget | null | undefined,
    options?: { timeoutMs?: number },
  ): Promise<WindowsPasteVerificationResult> {
    const response = await this.sendWithRetry(
      {
        id: this.nextRequestId++,
        command: 'paste-verified',
        hwnd: target?.hwnd,
        pid: target?.pid,
        processName: target?.processName,
      },
      options?.timeoutMs ?? DEFAULT_PASTE_TIMEOUT_MS,
    );
    const outcome =
      response.outcome === 'command_issued' || response.outcome === 'target_changed'
        ? response.outcome
        : response.ok
          ? 'command_issued'
          : 'failed';
    return {
      ok: Boolean(response.ok) && outcome === 'command_issued',
      outcome,
      reason: typeof response.reason === 'string' ? response.reason : undefined,
      commandIssued: response.commandIssued === true,
      currentHwnd: typeof response.currentHwnd === 'string' ? response.currentHwnd : undefined,
      currentPid: typeof response.currentPid === 'number' ? response.currentPid : undefined,
      currentProcessName: typeof response.currentProcessName === 'string' ? response.currentProcessName : undefined,
    };
  }

  async restoreFocus(
    target: WindowsPasteTarget | null | undefined,
    options?: { timeoutMs?: number },
  ): Promise<WindowsFocusRestoreResult> {
    if (!target?.hwnd && !target?.pid) {
      return { ok: false, reason: 'missing_target' };
    }
    const response = await this.sendWithRetry(
      {
        id: this.nextRequestId++,
        command: 'restore-focus',
        hwnd: target.hwnd,
        pid: target.pid,
      },
      options?.timeoutMs ?? DEFAULT_RESTORE_TIMEOUT_MS,
    );
    return {
      ok: Boolean(response.ok),
      reason: typeof response.reason === 'string' ? response.reason : undefined,
      currentHwnd: typeof response.currentHwnd === 'string' ? response.currentHwnd : undefined,
      currentPid: typeof response.currentPid === 'number' ? response.currentPid : undefined,
    };
  }

  shutdown(): void {
    this.transport.stop();
  }

  private async sendWithRetry(
    payload: HelperRequestPayload,
    timeoutMs: number,
  ): Promise<HelperRawResponse> {
    try {
      return await this.transport.send(payload, timeoutMs);
    } catch (firstError) {
      if (payload.command === 'paste-verified') throw firstError;
      if (this.transport.isAlive) throw firstError;
      const retryPayload = { ...payload, id: this.nextRequestId++ };
      return await this.transport.send(retryPayload, timeoutMs);
    }
  }
}

export type WindowsClipboardPort = GuardedClipboardPort;

export type WindowsPasteGuardResult = GuardedPasteResult;

export async function executeWindowsGuardedPaste<TSnapshot>(params: {
  text: string;
  target: WindowsPasteTarget | null;
  client: Pick<WindowsTextInsertionClient, 'pasteVerified'>;
  clipboard: WindowsClipboardPort;
  captureSnapshot: () => TSnapshot | null;
  restoreSnapshotSync: (snapshot: TSnapshot, expectedTemporaryText: string) => void;
  scheduleSnapshotRestore: (snapshot: TSnapshot | null, expectedTemporaryText: string) => void;
}): Promise<WindowsPasteGuardResult> {
  return executeGuardedClipboardPaste({
    text: params.text,
    target: params.target,
    pasteVerified: (target) => params.client.pasteVerified(target),
    clipboard: params.clipboard,
    captureSnapshot: params.captureSnapshot,
    restoreSnapshotSync: params.restoreSnapshotSync,
    scheduleSnapshotRestore: params.scheduleSnapshotRestore,
    defaultFailureDetail: 'windows_paste_failed',
  });
}

export const windowsTextInsertionClient = new WindowsTextInsertionClient();
