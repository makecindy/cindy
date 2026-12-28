import { execFile } from 'node:child_process';
import path from 'node:path';
import type { CheckTransfer } from './desktopFilesCore';

const mac = String.raw`ObjC.import('AppKit')
function run() {
  const raw = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
  const args = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(raw, $.NSUTF8StringEncoding)))
  const board = $.NSPasteboard.generalPasteboard
  const version = String(board.changeCount)
  if (args.clear) {
    const cleared = args.version === String(board.changeCount) ? Number(board.clearContents) : 0
    return JSON.stringify({version:String(cleared),paths:[],cleared:cleared === Number(args.version) + 1})
  }
  if (args.version && args.version !== version) throw Error('changed')
  if (args.paths) {
    const urls = args.paths.map(p => $.NSURL.fileURLWithPath(p))
    board.clearContents
    if (!board.writeObjects($(urls))) throw Error('write')
    return JSON.stringify({version:String(board.changeCount),paths:[]})
  }
  const paths = []
  if (args.read) {
    const items = board.pasteboardItems
    for (let i = 0; i < items.count; i++) {
      const url = items.objectAtIndex(i).stringForType($.NSPasteboardTypeFileURL)
      if (!url || !url.js) continue
      const file = $.NSURL.URLWithString(url)
      if (!file.isFileURL || (file.host.js && file.host.js !== 'localhost')) throw Error('url')
      paths.push(ObjC.unwrap(file.path))
    }
  }
  if (version !== String(board.changeCount)) throw Error('changed')
  return JSON.stringify({version,paths,formats:Number(board.types.count)})
}`;

const windowsFileFormat = /^(?:CF_HDROP|FileGroupDescriptorW?|FileContents|FileNameW?|FileDrop|Shell IDList Array)$/i;

const windows = String.raw`$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$data = [Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class Sequence {
  [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
  [DllImport("user32.dll")] public static extern int CountClipboardFormats();
  [DllImport("user32.dll")] static extern bool OpenClipboard(IntPtr owner);
  [DllImport("user32.dll")] static extern bool EmptyClipboard();
  [DllImport("user32.dll")] static extern bool CloseClipboard();
  [DllImport("user32.dll")] static extern IntPtr GetClipboardOwner();
  public static string Clear(string expected, IntPtr owner) {
    for (int i = 0; !OpenClipboard(owner); i++) {
      if (i == 5) return "";
      System.Threading.Thread.Sleep(20);
    }
    try {
      if (GetClipboardSequenceNumber().ToString() != expected || !EmptyClipboard()) return "";
    } finally { CloseClipboard(); }
    string cleared = GetClipboardSequenceNumber().ToString();
    return GetClipboardOwner() == owner ? cleared : "";
  }
}'
if ($data.clear) {
  $window = [Windows.Forms.Form]::new()
  $cleared = [Sequence]::Clear([string]$data.version, $window.Handle)
  $window.Dispose()
  @{version=$cleared;paths=@();cleared=($cleared -ne '')} | ConvertTo-Json -Compress
  exit
}
$seq = [string][Sequence]::GetClipboardSequenceNumber()
$paths = @()
if ($data.version -and $data.version -ne $seq) { throw 'changed' }
if ($data.paths) {
  $drop = [Collections.Specialized.StringCollection]::new()
  $drop.AddRange([string[]]$data.paths)
  [Windows.Forms.Clipboard]::SetFileDropList($drop)
  $seq = [string][Sequence]::GetClipboardSequenceNumber()
} elseif ($data.read) {
  if ([Windows.Forms.Clipboard]::ContainsFileDropList()) {
    $paths = @([Windows.Forms.Clipboard]::GetFileDropList())
    if (!$paths.Count) { throw 'empty' }
  } else {
    $item = [Windows.Forms.Clipboard]::GetDataObject()
    if ($null -eq $item -or ($item.GetFormats($false) -match '${windowsFileFormat.source}')) { throw 'unavailable' }
  }
  if ($seq -ne [string][Sequence]::GetClipboardSequenceNumber()) { throw 'changed' }
}
@{version=$seq;paths=$paths;formats=[Sequence]::CountClipboardFormats()} | ConvertTo-Json -Compress`;

const supportsFileClipboard = () => process.platform === 'darwin' || process.platform === 'win32';
export const fileClipboardSupported = supportsFileClipboard();

export interface FileClipboardSnapshot {
  version: string;
  paths: string[];
}

export type FileClipboardPort = (
  options: { read?: boolean; paths?: string[]; version?: string },
  check: CheckTransfer,
) => Promise<FileClipboardSnapshot>;

export function hasFileClipboardFormat(types: readonly string[]): boolean {
  return types.some(type => windowsFileFormat.test(type) ||
    /file-url|filenames|hdrop|filecontents|filegroupdescriptor|uri-list/i.test(type));
}

export function desktopFileClipboard(
  version: () => Promise<string>,
  formats: () => string[],
  native: FileClipboardPort = fileClipboard,
): FileClipboardPort {
  return async (options, check) => {
    check();
    const before = await version();
    check();
    if (options.version !== undefined && options.version !== before)
      throw new Error('DESKTOP_CLIPBOARD_CHANGED');
    const pinned = { ...options, version: before };
    if (!options.paths) {
      if (!options.read) return { version: before, paths: [] };
      const types = formats();
      if (types.some(type => /^text\/plain$/i.test(type)) && !hasFileClipboardFormat(types)) {
        if (before !== await version()) throw new Error('DESKTOP_CLIPBOARD_CHANGED');
        check();
        return { version: before, paths: [] };
      }
      const snapshot = await native(pinned, check);
      check();
      if (before !== snapshot.version) throw new Error('DESKTOP_CLIPBOARD_CHANGED');
      if (!snapshot.paths.length && types.some(type => windowsFileFormat.test(type)))
        throw new Error('CLIPBOARD_UNSUPPORTED');
      return snapshot;
    }
    return native(pinned, check);
  };
}

async function runClipboardScript(
  options: Parameters<FileClipboardPort>[0] & { clear?: true },
  check: CheckTransfer,
): Promise<FileClipboardSnapshot & { formats?: unknown; cleared?: unknown }> {
  if (!supportsFileClipboard()) throw new Error('CLIPBOARD_UNSUPPORTED');
  const darwin = process.platform === 'darwin';
  const binary = darwin ? '/usr/bin/osascript' :
    path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const args = darwin ? ['-l', 'JavaScript', '-e', mac] :
    ['-NoProfile', '-NonInteractive', '-STA', '-Command', windows];
  check();
  const stdout = await new Promise<string>((resolve, reject) => {
    const fail = () => reject(new Error('DESKTOP_CLIPBOARD_UNAVAILABLE'));
    const child = execFile(binary, args, {
      timeout: 8000, windowsHide: true, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8',
    }, (error, out) => error ? fail() : resolve(out));
    child.stdin?.on('error', fail);
    child.stdin?.end(JSON.stringify(options));
  });
  check();
  const value = JSON.parse(stdout);
  if (typeof value?.version !== 'string' || !Array.isArray(value.paths) ||
      value.paths.some((p: unknown) => typeof p !== 'string'))
    throw new Error('CLIPBOARD_UNSUPPORTED');
  return value;
}

export const fileClipboard: FileClipboardPort = async (options, check) => {
  const { version, paths } = await runClipboardScript(options, check);
  return { version, paths };
};

export async function clearClipboardVersion(
  version: string,
  check: CheckTransfer,
): Promise<string> {
  const result = await runClipboardScript({ version, clear: true }, check);
  if (result.cleared !== true || !/^\d{1,128}$/.test(result.version))
    throw new Error('DESKTOP_CLIPBOARD_CHANGED');
  return result.version;
}

export async function clipboardIsCleared(version: string): Promise<boolean> {
  try {
    return (await runClipboardScript({ version }, () => {})).formats === 0;
  } catch {
    return false;
  }
}
