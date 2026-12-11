import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';

export class WindowsMachineIdUnavailable extends Error {
  constructor() {
    super('Cindy could not read the Windows device identifier. Check read access to MachineGuid and restart Cindy.');
  }
}

export function windowsMachineIdBinary(resourcesDir: string): string {
  return path.join(resourcesDir, 'tools', 'windows-machine-id', 'cindy-windows-machine-id.exe');
}

export function readWindowsMachineId(
  binary: string,
  read = (file: string) => execFileSync(file, [], {
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 3_000,
    maxBuffer: 1_024,
  }),
): string {
  try {
    const canonical = read(binary).replace(/\s+/g, '').toLowerCase();
    if (!canonical || canonical.includes('\0')) {
      throw new WindowsMachineIdUnavailable();
    }
    return createHash('sha256').update(canonical).digest('hex');
  } catch {
    throw new WindowsMachineIdUnavailable();
  }
}
