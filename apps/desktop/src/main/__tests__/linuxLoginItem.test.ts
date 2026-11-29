import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  createLinuxLoginItemSettings,
  linuxAutostartEntry,
  resolveLinuxLauncher,
} from '../linux-login-item.js';
import { linuxUserDesktopName } from '../linuxInstallation.js';

const uid = process.getuid?.() ?? -1;

/** A marked user-directory installation, as install-user.sh lays it out. */
function userInstall(home: string) {
  const prefix = path.join(home, '.local', 'opt', 'cindy');
  const release = path.join(prefix, 'releases', '0.1.150');
  fs.mkdirSync(release, { recursive: true });
  fs.writeFileSync(path.join(release, 'Cindy'), '', { mode: 0o755 });
  fs.writeFileSync(path.join(prefix, '.cindy-user-install'), 'cindy-user-install-v1:cn\n');
  fs.symlinkSync('releases/0.1.150', path.join(prefix, 'current'));
  fs.writeFileSync(path.join(prefix, 'launch'), '#!/bin/sh\n', { mode: 0o755 });
  return { prefix: fs.realpathSync(prefix), execPath: path.join(prefix, 'current', 'Cindy') };
}

describe.skipIf(process.platform === 'win32')('Linux login startup', () => {
  let home: string;
  let config: string;

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-login-item-')));
    config = path.join(home, 'config');
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  function service(execPath: string, extra: Partial<Parameters<typeof createLinuxLoginItemSettings>[0]> = {}) {
    return createLinuxLoginItemSettings({
      execPath,
      isPackaged: true,
      home,
      uid,
      env: { XDG_CONFIG_HOME: config },
      ...extra,
    });
  }

  it('defaults off and never writes on read', () => {
    const { execPath } = userInstall(home);
    expect(service(execPath).read()).toEqual({ available: true, enabled: false, requiresApproval: false });
    expect(fs.existsSync(path.join(config, 'autostart'))).toBe(false);
  });

  it('registers the stable launch script under the menu entry name and removes it again', () => {
    const { prefix, execPath } = userInstall(home);
    const settings = service(execPath);
    const file = path.join(config, 'autostart', linuxUserDesktopName(prefix));

    expect(settings.set(true)).toEqual({ available: true, enabled: true, requiresApproval: false });
    const content = fs.readFileSync(file, 'utf8');
    expect(content).toContain(`\nExec=${prefix}/launch\n`);
    expect(content).not.toContain('releases/');
    expect(fs.readdirSync(path.join(config, 'autostart'))).toEqual([path.basename(file)]);

    expect(settings.set(false).enabled).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
  });

  it.each(['Hidden=true', 'X-GNOME-Autostart-enabled=false'])(
    'honors the desktop turning startup off with %s without re-enabling it',
    (line) => {
      const { prefix, execPath } = userInstall(home);
      const settings = service(execPath);
      settings.set(true);
      const file = path.join(config, 'autostart', linuxUserDesktopName(prefix));
      const edited = fs
        .readFileSync(file, 'utf8')
        .replace('X-GNOME-Autostart-enabled=true\n', '')
        .replace('[Desktop Entry]\n', `[Desktop Entry]\n${line}\n`);
      fs.writeFileSync(file, edited);
      expect(settings.read().enabled).toBe(false);
      expect(fs.readFileSync(file, 'utf8')).toBe(edited);
      expect(settings.set(true).enabled).toBe(true);
    },
  );

  it('leaves an entry it did not write untouched', () => {
    const { prefix, execPath } = userInstall(home);
    const file = path.join(config, 'autostart', linuxUserDesktopName(prefix));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const foreign = `[Desktop Entry]\nType=Application\nExec=${prefix}/launch --custom\n`;
    fs.writeFileSync(file, foreign);
    const settings = service(execPath);
    expect(settings.read().enabled).toBe(false);
    expect(() => settings.set(true)).toThrow('[PRECONDITION_FAILED]');
    expect(fs.readFileSync(file, 'utf8')).toBe(foreign);
  });

  it('refuses to follow a symlink placed at the entry path', () => {
    const { prefix, execPath } = userInstall(home);
    const file = path.join(config, 'autostart', linuxUserDesktopName(prefix));
    const victim = path.join(home, 'victim');
    fs.writeFileSync(victim, 'keep');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.symlinkSync(victim, file);
    expect(() => service(execPath).set(true)).toThrow('[PRECONDITION_FAILED]');
    expect(fs.readFileSync(victim, 'utf8')).toBe('keep');
  });

  it('is unavailable for development builds, unrecognized binaries and cloud instances', () => {
    const { execPath } = userInstall(home);
    expect(service(execPath, { isPackaged: false }).read()).toMatchObject({
      available: false,
      unavailableReason: 'development',
    });
    const loose = path.join(home, 'Cindy');
    fs.writeFileSync(loose, '', { mode: 0o755 });
    expect(service(loose).read()).toMatchObject({ available: false, unavailableReason: 'installation' });
    expect(() => service(loose).set(true)).toThrow('[UNSUPPORTED_CAPABILITY]');
    expect(service(execPath, { managedCloudInstance: () => true }).read().available).toBe(false);
  });

  it('falls back to ~/.config/autostart for a relative XDG_CONFIG_HOME', () => {
    const { prefix, execPath } = userInstall(home);
    service(execPath, { env: { XDG_CONFIG_HOME: 'relative' } }).set(true);
    expect(fs.existsSync(path.join(home, '.config', 'autostart', linuxUserDesktopName(prefix)))).toBe(true);
  });
});

describe('Debian package launcher', () => {
  const links: Record<string, string> = {
    '/usr/lib/cindy/Cindy': '/usr/lib/cindy/Cindy',
    '/usr/bin/cindy': '/usr/lib/cindy/Cindy',
    '/usr/lib/cindydev/CindyDev': '/usr/lib/cindydev/CindyDev',
    '/usr/bin/cindydev': '/usr/lib/cindydev/CindyDev',
    '/opt/Cindy/Cindy': '/opt/Cindy/Cindy',
  };
  const fakeFs = {
    ...fs,
    realpathSync: ((value: string) => {
      if (!(value in links)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return links[value];
    }) as typeof fs.realpathSync,
  };

  it.each([
    ['/usr/lib/cindy/Cindy', { desktopName: 'cindy.desktop', exec: '/usr/bin/cindy', name: 'Cindy' }],
    ['/usr/lib/cindydev/CindyDev', { desktopName: 'cindydev.desktop', exec: '/usr/bin/cindydev', name: 'CindyDev' }],
  ])('uses the /usr/bin link and menu entry of %s', (execPath, expected) => {
    expect(resolveLinuxLauncher(execPath, '/home/test', 1000, fakeFs)).toEqual(expected);
  });

  it('quotes only launcher paths that contain whitespace', () => {
    const entry = (exec: string) =>
      linuxAutostartEntry({ desktopName: 'a.desktop', exec, name: 'Cindy' }).split('\n')[3];
    expect(entry('/home/me/My Apps/cindy/launch')).toBe('Exec="/home/me/My Apps/cindy/launch"');
    expect(entry('/home/me/.local/opt/cindy/launch')).toBe('Exec=/home/me/.local/opt/cindy/launch');
  });

  it('rejects layouts without a matching /usr/bin link', () => {
    expect(resolveLinuxLauncher('/opt/Cindy/Cindy', '/home/test', 1000, fakeFs)).toBeNull();
  });

  it('writes a valid entry that never points at a versioned binary', () => {
    expect(
      linuxAutostartEntry({ desktopName: 'cindy.desktop', exec: '/usr/bin/cindy', name: 'Cindy' }),
    ).toBe(
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Cindy',
        'Exec=/usr/bin/cindy',
        'Terminal=false',
        'X-GNOME-Autostart-enabled=true',
        'X-Cindy-Login-Item=true',
        '',
      ].join('\n'),
    );
  });
});
