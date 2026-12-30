import { lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { clearInheritedServiceAttachment, desktopServiceRelease, installedService, rejectDirectServiceOpen } from '../unattendedDesktop.js';
import { assistantCommand } from '../unattendedAssistant.js';
import { registrationPath, usesDefaultDesktop } from '../unattendedHostCore.js';

const roots: string[] = [];
function temporaryHome() {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'cindy-service-desktop-')));
  roots.push(home);
  return home;
}
afterEach(() => {
  for (const home of roots.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe('desktop selection when an unattended service is installed', () => {
  const normal = { platform: 'darwin', packaged: true, customInstance: false, env: {}, region: 'cn', argv: [] } as const;
  it('only redirects regular packaged launches on macOS and Linux', () => {
    expect(usesDefaultDesktop(normal)).toBe(true);
    expect(usesDefaultDesktop({ ...normal, platform: 'linux', region: 'global' })).toBe(true);
    expect(usesDefaultDesktop({ ...normal, platform: 'win32' })).toBe(false);
    expect(usesDefaultDesktop({ ...normal, region: 'dev' })).toBe(false);
    expect(usesDefaultDesktop({ ...normal, packaged: false })).toBe(false);
    expect(usesDefaultDesktop({ ...normal, customInstance: true })).toBe(false);
    for (const arg of ['--user-data-dir=/test', '--isolated', '--isolated=dev', '--handover-to-host',
      '--reset-host-handover=id', '--profile-handover-result=id']) {
      expect(usesDefaultDesktop({ ...normal, argv: [arg] })).toBe(false);
    }
    for (const key of ['CINDY_HOST_API', 'XDT_USER_DATA_DIR', 'XDT_DEVICE_ID_OVERRIDE', 'XDT_ISOLATED_NAME', 'XDT_ISOLATED']) {
      expect(usesDefaultDesktop({ ...normal, env: { [key]: '1' } })).toBe(false);
    }
  });

  it('does not erase an explicit external Host connection on relaunch', () => {
    const env = { CINDY_HOST_API: 'http://127.0.0.1:32211', CINDY_HOST_INSTANCE: 'other' };
    const inherited = { ...env, CINDY_UNATTENDED_CLIENT_INSTANCE: 'old' };
    clearInheritedServiceAttachment(inherited);
    expect(inherited).toEqual(env);
  });

  it('uses only a trusted service record for this account and edition, preserving normal startup after disable', () => {
    const homedir = temporaryHome();
    const file = join(homedir, 'job');
    const registration = '/etc/systemd/system/cindy-host-global-501.service';
    expect(registrationPath({ platform: 'darwin', region: 'cn', uid: 501 }))
      .toBe('/Library/LaunchDaemons/app.cindy.host.boot.cn.501.plist');
    const credential = 'cindy-host-global-501-test.key';
    const data = ['[Service]', 'User=test', 'LoadCredentialEncrypted=' + credential + ':/etc/credstore.encrypted/' + credential,
      'ExecStart="/opt/cindy/bin/node" "/opt/cindy/bin/host.mjs" unattended serve', ''].join('\n');
    writeFileSync(file, data);
    const stat = () => Object.assign(lstatSync(file), { uid: 0, mode: 0o100644 });
    const files = {
      account: () => ({ uid: 501, username: 'test', homedir, gid: 501, shell: '/bin/sh' }),
      stat: (name: string) => name === registration ? stat() : undefined,
      canonical: (name: string) => name, read: () => data,
    };
    expect(installedService('linux', 'global', files)?.profile).toBe(join(homedir, '.cindy-host-unattended', 'global', 'profile'));
    expect(installedService('linux', 'cn', files)).toBeNull();
    expect(installedService('linux', 'global', { ...files, stat: () => undefined })).toBeNull();
    for (const changes of [{ uid: 501 }, { nlink: 2 }, { mode: 0o100666 }, { size: 100_000 }, { isFile: () => false }]) {
      expect(() => installedService('linux', 'global', { ...files, stat: () => Object.assign(stat(), changes) })).toThrow(AdmissionError);
    }
    expect(() => installedService('linux', 'global', { ...files, canonical: () => file })).toThrow(AdmissionError);
    expect(() => installedService('linux', 'global', { ...files, read: () => data.replace('User=test', 'User=other') }))
      .toThrow(AdmissionError);
  });

  it('refuses direct embedded access to the service database even through a custom profile', () => {
    const home = temporaryHome();
    expect(() => rejectDirectServiceOpen(home)).not.toThrow();
    writeFileSync(join(home, '.service-key-check'), 'enrolled');
    expect(() => rejectDirectServiceOpen(home)).toThrow(AdmissionError);
  });

  it('requires packaged build metadata even when Host was installed separately', () => {
    const home = temporaryHome();
    const file = join(home, 'cindy-source.json');
    const read = () => desktopServiceRelease(home, '1.2.3', 'global');
    expect(read).toThrow(AdmissionError);
    writeFileSync(file, JSON.stringify({ sourceCommit: 'unknown' }));
    expect(read).toThrow(AdmissionError);
    const commit = 'c'.repeat(40);
    writeFileSync(file, JSON.stringify({ sourceCommit: commit }));
    expect(read()).toEqual({ version: '1.2.3', region: 'global', commit });
  });
});

describe('unattended setup terminal', () => {
  const expected = { version: '1.2.3', commit: 'c'.repeat(40), region: 'global' as const };
  function installation(platform: 'linux' | 'darwin') {
    const home = temporaryHome();
    const file = join(home, 'package');
    writeFileSync(file, '');
    const dirs = ['/opt', '/opt/cindy-host', '/opt/cindy-host/bin'];
    const files = {
      stat(name: string) {
        if (name.startsWith('/opt/cindy-host-') || name === '/usr/bin/x-terminal-emulator') return undefined;
        const stat = lstatSync(dirs.includes(name) ? home : file);
        return Object.assign(stat, { uid: 0, mode: (dirs.includes(name) ? 0o040000 : 0o100000) | 0o755 });
      },
      read: () => JSON.stringify({ ...expected, arch: 'arm64', platform }),
    };
    return files;
  }

  it('opens only the matching package with the action selected by the main process', () => {
    expect(assistantCommand('darwin', 'arm64', expected, false, installation('darwin'))).toEqual({
      binary: '/usr/bin/open', args: ['-a', '/System/Applications/Utilities/Terminal.app', '/opt/cindy-host/enable-unattended.command'],
    });
    expect(assistantCommand('linux', 'arm64', expected, true, installation('linux'))).toEqual({
      binary: '/usr/bin/gnome-terminal', args: ['--', '/opt/cindy-host/disable-unattended.command'],
    });
  });

  it('rejects stale or mismatched release metadata, non-root files, links and writable directories', () => {
    const files = installation('darwin');
    for (const change of [{ region: 'cn' }, { arch: 'x64' }, { environment: 'dev' }, { commit: 'f'.repeat(40) }]) {
      expect(assistantCommand('darwin', 'arm64', expected, false, {
        ...files, read: () => JSON.stringify({ ...JSON.parse(files.read()), ...change }),
      })).toBeNull();
    }
    for (const [suffix, change] of [
      ['/opt', { mode: 0o040777 }], ['/node', { nlink: 2 }], ['.command', { uid: 501 }],
      ['/bin', { isDirectory: () => false }], ['/host.mjs', { uid: 501 }], ['/unattended-assistant.mjs', { isFile: () => false }],
    ] as const) {
      expect(assistantCommand('darwin', 'arm64', expected, false, {
        ...files, stat(name) {
          const stat = files.stat(name);
          return stat && name.endsWith(suffix) ? Object.assign(stat, change) : stat;
        },
      })).toBeNull();
    }
  });
});
