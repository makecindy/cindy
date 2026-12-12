import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

const command = `
$ErrorActionPreference = 'Stop'
try {
  [System.IO.File]::Move($env:CINDY_CODEX_MOVE_FROM, $env:CINDY_CODEX_MOVE_TO)
} catch {
  [Console]::Error.WriteLine(($_.Exception.GetBaseException().HResult -band 65535))
  exit 1
}
`;

export async function moveCodexAuthFile(source: string, destination: string): Promise<void> {
  if (
    !path.isAbsolute(source) ||
    path.dirname(source) !== path.dirname(destination) ||
    source === destination
  ) {
    throw Object.assign(new Error('Codex auth move requires distinct sibling paths'), {
      code: 'EINVAL',
    });
  }
  const before = await fs.lstat(source, { bigint: true });
  const destinationExists = await fs.lstat(destination).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw Object.assign(new Error('Codex auth destination is unavailable'), { code: error.code });
    },
  );
  if (destinationExists) {
    throw Object.assign(new Error('Codex auth move failed (EEXIST)'), { code: 'EEXIST' });
  }
  const powershell = path.win32.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  for (let attempt = 0; ; attempt++) {
    try {
      await exec(
        powershell,
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-EncodedCommand',
          Buffer.from(command, 'utf16le').toString('base64'),
        ],
        {
          windowsHide: true,
          timeout: attempt === 0 ? 15_000 : 60_000,
          maxBuffer: 4096,
          env: { ...process.env, CINDY_CODEX_MOVE_FROM: source, CINDY_CODEX_MOVE_TO: destination },
        },
      );
      return;
    } catch (error) {
      const [remaining, moved] = await Promise.all([
        fs
          .lstat(source, { bigint: true })
          .catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : undefined)),
        fs
          .lstat(destination, { bigint: true })
          .catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : undefined)),
      ]);
      if (
        remaining === null &&
        before.ino !== 0n &&
        moved?.ino === before.ino &&
        moved?.dev === before.dev
      )
        return;
      const failure = error as {
        killed?: boolean;
        signal?: string;
        code?: string | number | null;
        stderr?: string;
      };
      const timedOut =
        failure.killed === true && failure.signal === 'SIGTERM' && failure.code === null;
      if (
        attempt === 0 &&
        timedOut &&
        moved === null &&
        before.ino !== 0n &&
        remaining?.ino === before.ino &&
        remaining.dev === before.dev &&
        remaining.size === before.size &&
        remaining.mtimeNs === before.mtimeNs &&
        remaining.ctimeNs === before.ctimeNs
      )
        continue;
      const windowsCode = Number(failure.stderr?.trim());
      const code = timedOut
        ? 'ETIMEDOUT'
        : ((
            {
              2: 'ENOENT',
              3: 'ENOENT',
              5: 'EACCES',
              32: 'EBUSY',
              33: 'EBUSY',
              80: 'EEXIST',
              183: 'EEXIST',
            } as Record<number, string>
          )[windowsCode] ?? 'EIO');
      throw Object.assign(new Error(`Codex auth move failed (${code})`), { code });
    }
  }
}
