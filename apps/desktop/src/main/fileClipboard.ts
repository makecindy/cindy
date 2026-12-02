import { clipboard } from 'electron';
import { execFile } from 'node:child_process';
import path from 'node:path';

/** Native file-list clipboard formats allow paste into both chat apps and folders. */
function run(file: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024 }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

export function copyFileToClipboardWindows(absPath: string): Promise<void> {
  // A single-quoted PowerShell literal only interprets doubled apostrophes.
  return run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `$ErrorActionPreference = 'Stop'; Set-Clipboard -LiteralPath '${absPath.replace(/'/g, "''")}'`]);
}

export function copyFileToClipboardMacOS(absPath: string): Promise<void> {
  // Keep the path in argv, never in AppleScript source.
  return run('osascript', ['-e', 'on run argv', '-e',
    'set the clipboard to (POSIX file (item 1 of argv))', '-e', 'end run', absPath]);
}

/** Format an absolute POSIX path as an RFC 2483 `text/uri-list` payload. */
export function formatLinuxFileUriList(absPath: string): Buffer {
  if (!absPath || !path.posix.isAbsolute(absPath) || absPath.includes('\0')) {
    throw new Error('Invalid Linux file path for clipboard');
  }
  const encoded = absPath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return Buffer.from(`file://${encoded}\r\n`, 'utf8');
}

/** Publish a file URI via Electron's native X11/Wayland clipboard without xclip/wl-copy. */
export async function copyFileToClipboardLinux(absPath: string): Promise<void> {
  clipboard.writeBuffer('text/uri-list', formatLinuxFileUriList(absPath));
}
