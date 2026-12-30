import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const HOST_RELEASE = 'cindy-host/release.json';
const linuxReader = [
  'if [ -x /usr/bin/dpkg-deb ]; then',
  '  /usr/bin/dpkg-deb --fsys-tarfile "$1" | /usr/bin/tar -xOf - "$2"',
  'else',
  '  /usr/bin/bsdtar -xOf "$1" "data.tar*" | /usr/bin/bsdtar -xOf - "$2"',
  'fi',
].join('\n');

function readerCommand(file: string, platform: NodeJS.Platform, executableName: string): [string, string[]] {
  switch (platform) {
    case 'win32':
      return [
        path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'),
        ['-xOf', file, `resources/${HOST_RELEASE}`],
      ];
    case 'darwin':
      return ['/usr/bin/tar', ['-xOf', file, `${executableName}.app/Contents/Resources/${HOST_RELEASE}`]];
    case 'linux':
      return ['/bin/bash', ['-o', 'pipefail', '-c', linuxReader, 'cindy-release', file,
        `./usr/lib/${executableName.toLowerCase()}/resources/${HOST_RELEASE}`]];
    default:
      throw new Error('unsupported_host_package_platform');
  }
}

export async function packageHasManagedHost(
  file: string, platform: NodeJS.Platform, executableName: string,
): Promise<boolean> {
  try {
    const [command, args] = readerCommand(file, platform, executableName);
    const { stdout } = await run(command, args, {
      windowsHide: true, encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 120_000,
      env: platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : { PATH: '/usr/bin:/bin' },
    });
    const release: unknown = JSON.parse(stdout);
    return typeof release === 'object' && release !== null && !Array.isArray(release);
  } catch {
    return false;
  }
}
