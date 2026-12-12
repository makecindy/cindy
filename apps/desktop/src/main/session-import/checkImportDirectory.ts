import { execFile } from 'node:child_process';
import path from 'node:path';

const TIMEOUT_MS = 5000;
const WINDOWS_DIRECTORY_CHECK = [
  'try {',
  '  $attrs = [IO.File]::GetAttributes($env:CINDY_IMPORT_DIRECTORY)',
  '  if ($attrs -band [IO.FileAttributes]::Directory) { exit 0 }',
  '  exit 3',
  '} catch [IO.FileNotFoundException] { exit 3 }',
  'catch [IO.DirectoryNotFoundException] { exit 3 }',
  'catch { exit 4 }',
].join('\n');

export function checkImportDirectory(cwd: string, signal: AbortSignal): Promise<boolean | null> {
  if (signal.aborted || cwd.includes('\0')) return Promise.resolve(null);
  const windows = process.platform === 'win32';
  const executable = windows
    ? path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : path.posix.join('/', 'usr', 'bin', 'stat');
  const args = windows
    ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_DIRECTORY_CHECK]
    : process.platform === 'darwin' ? ['-Lf', '%HT', '--', cwd] : ['-Lc', '%F', '--', cwd];
  return new Promise(resolve => {
    const finish = (exists: boolean | null) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      resolve(exists);
    };
    const child = execFile(executable, args, {
      windowsHide: true,
      env: windows ? { ...process.env, CINDY_IMPORT_DIRECTORY: cwd } : { LANG: 'C', LC_ALL: 'C' },
    }, (error, stdout, stderr) => {
      if (signal.aborted) return finish(null);
      if (!error) return finish(windows || stdout.trim().toLowerCase() === 'directory');
      const missing = windows
        ? error.code === 3
        : error.code === 1 && /: (No such file or directory|Not a directory)\s*$/.test(stderr);
      finish(missing ? false : null);
    });
    const stop = () => {
      child.kill('SIGKILL');
    };
    const timer = setTimeout(stop, TIMEOUT_MS);
    signal.addEventListener('abort', stop, { once: true });
  });
}
