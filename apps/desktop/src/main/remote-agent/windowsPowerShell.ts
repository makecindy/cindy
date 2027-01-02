import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';

export async function resolveInstalledPowerShell(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const candidates = [
    env.ProgramFiles && path.join(env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe'),
    env.SystemRoot && path.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ];
  for (const candidate of candidates) {
    if (!candidate || !path.isAbsolute(candidate)) continue;
    try {
      const executable = await realpath(candidate);
      if (!/[\\/]WindowsApps[\\/]/i.test(executable) && (await stat(executable)).isFile()) return executable;
    } catch {
      continue;
    }
  }
  return null;
}
