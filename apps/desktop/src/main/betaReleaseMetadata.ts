import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const linuxReader = [
  'if [ -x /usr/bin/dpkg-deb ]; then',
  '  /usr/bin/dpkg-deb --fsys-tarfile "$1" | /usr/bin/tar -xOf - "$2"',
  'else',
  '  /usr/bin/bsdtar -xOf "$1" "data.tar*" | /usr/bin/bsdtar -xOf - "$2"',
  'fi',
].join('\n');

function metadataCommand(file: string, platform: NodeJS.Platform): [string, string[]] {
  switch (platform) {
    case 'win32':
      return [
        path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'),
        ['-xOf', file, 'resources/beta-recovery.json'],
      ];
    case 'darwin':
      return ['/usr/bin/tar', ['-xOf', file, 'Cindy.app/Contents/Resources/beta-recovery.json']];
    case 'linux':
      return ['/bin/bash', ['-o', 'pipefail', '-c', linuxReader, 'cindy-release', file,
        './usr/lib/cindy/resources/beta-recovery.json']];
    default:
      throw new Error('unsupported_recovery_platform');
  }
}

export async function readBetaReleaseSchema(file: string, platform: NodeJS.Platform): Promise<number> {
  const [command, args] = metadataCommand(file, platform);
  try {
    const { stdout } = await run(command, args, {
      windowsHide: true, encoding: 'utf8', maxBuffer: 4096, timeout: 120_000,
      env: platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : { PATH: '/usr/bin:/bin' },
    });
    const metadata = JSON.parse(stdout);
    if (metadata?.protocol === 1 && Number.isSafeInteger(metadata.schema) && metadata.schema >= 0) {
      return metadata.schema;
    }
  } catch (cause) {
    throw new Error('release_recovery_metadata_unavailable', { cause });
  }
  throw new Error('release_recovery_metadata_invalid');
}
