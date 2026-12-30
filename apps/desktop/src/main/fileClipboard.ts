import { clipboard } from 'electron';
import { execFile } from 'node:child_process';
import path from 'node:path';

function run(file: string, args: string[], env?: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024, env }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

export function copyFileToClipboardWindows(absPath: string): Promise<void> {
  return run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference = 'Stop'; Set-Clipboard -LiteralPath $env:CINDY_COPY_PATH"],
  { ...process.env, CINDY_COPY_PATH: absPath });
}

export function copyFileToClipboardMacOS(absPath: string): Promise<void> {
  return run('osascript', ['-e', 'on run argv', '-e',
    'set the clipboard to (POSIX file (item 1 of argv))', '-e', 'end run', absPath]);
}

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

export async function copyFileToClipboardLinux(absPath: string): Promise<void> {
  clipboard.writeBuffer('text/uri-list', formatLinuxFileUriList(absPath));
}
