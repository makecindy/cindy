import { spawn } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { cutoverReleaseMatches, parseCutoverReleaseIdentity, type CutoverReleaseIdentity } from './hostReleaseIdentityCore.js';
import { desktopServiceRelease, installedService } from './unattendedDesktop.js';

const system = {
  stat: (file: string) => lstatSync(file, { throwIfNoEntry: false }),
  read: (file: string) => readFileSync(file, 'utf8'),
};

export function assistantCommand(
  platform: NodeJS.Platform, arch: string, expected: CutoverReleaseIdentity, active: boolean, files = system,
) {
  if ((platform !== 'linux' && platform !== 'darwin') || !expected.region) return null;
  const trusted = (file: string, type: 'dir' | 'file' | 'manifest' | 'executable') => {
    const stat = files.stat(file);
    if (!stat || stat.uid !== 0 || (stat.mode & 0o022)) return false;
    if (type === 'dir') return stat.isDirectory();
    if (!stat.isFile() || stat.nlink !== 1) return false;
    if (type === 'manifest') return stat.size <= 65536;
    return type === 'file' || !!(stat.mode & 0o111);
  };
  if (!trusted('/opt', 'dir')) return null;
  for (const root of ['/opt/cindy-host-' + expected.region, '/opt/cindy-host']) {
    const release = root + '/release.json';
    const command = root + (active ? '/disable-unattended.command' : '/enable-unattended.command');
    if (!trusted(root, 'dir') || !trusted(root + '/bin', 'dir') || !trusted(release, 'manifest')
        || !trusted(root + '/bin/host.mjs', 'file')
        || !trusted(command, 'executable') || !trusted(root + '/bin/unattended-assistant.mjs', 'file')
        || !['node', 'cindy-boot'].every(name => trusted(root + '/bin/' + name, 'executable'))) continue;
    const actual = JSON.parse(files.read(release));
    if (actual.platform !== platform || actual.arch !== arch || actual.environment === 'dev'
        || !cutoverReleaseMatches(parseCutoverReleaseIdentity(actual), expected).ok) continue;
    if (platform === 'darwin') return { binary: '/usr/bin/open', args: ['-a', '/System/Applications/Utilities/Terminal.app', command] };
    for (const terminal of ['x-terminal-emulator', 'gnome-terminal', 'konsole', 'xterm']) {
      const binary = '/usr/bin/' + terminal;
      if (files.stat(binary)) return { binary, args: [terminal === 'gnome-terminal' ? '--' : '-e', command] };
    }
  }
  return null;
}

export async function launchUnattendedAssistant(region: string, version: string, active: boolean) {
  if (region !== 'global' && region !== 'cn') return 'unavailable';
  try {
    if (!!installedService(process.platform, region) !== active) return 'unavailable';
    const expected = desktopServiceRelease(process.resourcesPath, version, region);
    const launch = assistantCommand(process.platform, process.arch, expected, active);
    if (!launch) return 'unavailable';
    return await new Promise<'opened' | 'unavailable'>(resolve => {
      const child = spawn(launch.binary, launch.args, { cwd: '/', detached: true, stdio: 'ignore' });
      child.once('error', () => resolve('unavailable'));
      if (process.platform === 'darwin') {
        child.once('exit', code => resolve(code === 0 ? 'opened' : 'unavailable'));
      } else {
        child.once('spawn', () => {
          child.unref();
          resolve('opened');
        });
      }
    });
  } catch { return 'unavailable'; }
}
