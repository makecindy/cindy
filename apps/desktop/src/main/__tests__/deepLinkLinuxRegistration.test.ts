import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { linuxUserDesktopName } from '../linuxInstallation';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../logger', () => ({ createLogger: () => ({ warn }) }));

import { reconcileLinuxUserDesktopRegistration } from '../deepLinkLinuxRegistration';

function stageUserInstall(
  home: string,
  name: string,
  region: 'cn' | 'global',
  options?: { helperContent?: string; omitHelper?: boolean; helperSymlink?: boolean },
) {
  const prefix = path.join(home, name);
  const release = path.join(prefix, 'releases', '2.0.0-new');
  const exePath = path.join(release, 'Cindy');
  const helperDir = path.join(release, 'resources', 'linux');
  const helperPath = path.join(helperDir, 'register-desktop.sh');
  fs.mkdirSync(helperDir, { recursive: true });
  fs.writeFileSync(exePath, '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(prefix, '.cindy-user-install'), `cindy-user-install-v1:${region}\n`);
  fs.symlinkSync('releases/2.0.0-new', path.join(prefix, 'current'));
  if (!options?.omitHelper) {
    if (options?.helperSymlink) {
      const target = path.join(home, 'external-helper.sh');
      fs.writeFileSync(target, '#!/bin/sh\n', { mode: 0o755 });
      fs.symlinkSync(target, helperPath);
    } else {
      fs.writeFileSync(helperPath, options?.helperContent ?? '#!/bin/sh\n', { mode: 0o755 });
    }
  }
  return {
    prefix: fs.realpathSync(prefix),
    exePath,
    helperPath: options?.omitHelper ? helperPath : fs.realpathSync(helperPath),
  };
}

describe.runIf(process.platform !== 'win32')('reconcileLinuxUserDesktopRegistration', () => {
  let root: string;
  let home: string;
  let dataDir: string;
  let appsDir: string;
  const uid = process.getuid?.() ?? -1;

  beforeEach(() => {
    warn.mockReset();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-linux-deeplink-reconcile-'));
    home = path.join(root, 'home');
    dataDir = path.join(home, '.local', 'share');
    appsDir = path.join(dataDir, 'applications');
    fs.mkdirSync(appsDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('reconciles a pre-change CN opt-in desktop entry on destination startup and skips once migrated', async () => {
    const install = stageUserInstall(home, 'cindy-cn', 'cn');
    const desktopPath = path.join(appsDir, linuxUserDesktopName(install.prefix));
    fs.writeFileSync(desktopPath, [
      '[Desktop Entry]',
      'Type=Application',
      'Name=Cindy (User)',
      `Exec=${install.prefix}/launch %U`,
      'MimeType=x-scheme-handler/cindy;x-scheme-handler/xdt-maker;application/x-xd-cindy;application/x-xd-cshare;',
    ].join('\n') + '\n');

    const runHelper = vi.fn(async (_helperPath: string, prefix: string) => {
      fs.writeFileSync(desktopPath, [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Cindy (User)',
        `Exec=${prefix}/launch %U`,
        'MimeType=x-scheme-handler/cindy;x-scheme-handler/cindycn;x-scheme-handler/xdt-maker;application/x-xd-cindy;application/x-xd-cshare;',
      ].join('\n') + '\n');
    });

    const env = { HOME: home, XDG_DATA_HOME: dataDir };
    const migrated = await reconcileLinuxUserDesktopRegistration('cn', {
      platform: 'linux', execPath: install.exePath, home, uid, env, runHelper,
    });
    expect(migrated).toBe(true);
    expect(runHelper).toHaveBeenCalledTimes(1);
    expect(runHelper).toHaveBeenCalledWith(install.helperPath, install.prefix, env);

    const secondRun = await reconcileLinuxUserDesktopRegistration('cn', {
      platform: 'linux', execPath: install.exePath, home, uid, env, runHelper,
    });
    expect(secondRun).toBe(false);
    expect(runHelper).toHaveBeenCalledTimes(1);
  });

  it('preserves opt-in semantics when the user never registered a desktop entry', async () => {
    const install = stageUserInstall(home, 'cindy-cn', 'cn');
    const runHelper = vi.fn();

    const migrated = await reconcileLinuxUserDesktopRegistration('cn', {
      platform: 'linux', execPath: install.exePath, home, uid, env: { HOME: home }, runHelper,
    });

    expect(migrated).toBe(false);
    expect(runHelper).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('skips non-CN regions, non-linux platforms, and global installations', async () => {
    const cnInstall = stageUserInstall(home, 'cindy-cn', 'cn');
    const globalInstall = stageUserInstall(home, 'cindy-global', 'global');
    for (const install of [cnInstall, globalInstall]) {
      fs.writeFileSync(
        path.join(appsDir, linuxUserDesktopName(install.prefix)),
        'MimeType=x-scheme-handler/cindy;x-scheme-handler/xdt-maker;\n',
      );
    }
    const runHelper = vi.fn();

    expect(await reconcileLinuxUserDesktopRegistration('global', {
      platform: 'linux', execPath: cnInstall.exePath, home, uid, env: { HOME: home }, runHelper,
    })).toBe(false);
    expect(await reconcileLinuxUserDesktopRegistration('cn', {
      platform: 'darwin', execPath: cnInstall.exePath, home, uid, env: { HOME: home }, runHelper,
    })).toBe(false);
    expect(await reconcileLinuxUserDesktopRegistration('cn', {
      platform: 'linux', execPath: globalInstall.exePath, home, uid, env: { HOME: home }, runHelper,
    })).toBe(false);
    expect(runHelper).not.toHaveBeenCalled();
  });

  it('rejects symlinked desktop entries, symlinked helpers, and XDG_DATA_HOME outside HOME', async () => {
    const install = stageUserInstall(home, 'cindy-cn', 'cn');
    const externalTarget = path.join(root, 'outside.desktop');
    fs.writeFileSync(externalTarget, 'MimeType=x-scheme-handler/cindy;\n');
    const desktopPath = path.join(appsDir, linuxUserDesktopName(install.prefix));
    fs.symlinkSync(externalTarget, desktopPath);
    const runHelper = vi.fn();

    expect(await reconcileLinuxUserDesktopRegistration('cn', {
      platform: 'linux', execPath: install.exePath, home, uid, env: { HOME: home }, runHelper,
    })).toBe(false);

    fs.rmSync(desktopPath);
    fs.writeFileSync(desktopPath, 'MimeType=x-scheme-handler/cindy;\n');
    const symlinkHelperInstall = stageUserInstall(home, 'cindy-cn-symlink', 'cn', { helperSymlink: true });
    fs.writeFileSync(
      path.join(appsDir, linuxUserDesktopName(symlinkHelperInstall.prefix)),
      'MimeType=x-scheme-handler/cindy;\n',
    );
    expect(await reconcileLinuxUserDesktopRegistration('cn', {
      platform: 'linux', execPath: symlinkHelperInstall.exePath, home, uid, env: { HOME: home }, runHelper,
    })).toBe(false);

    const outsideData = path.join(root, 'outside-data');
    fs.mkdirSync(path.join(outsideData, 'applications'), { recursive: true });
    fs.writeFileSync(
      path.join(outsideData, 'applications', linuxUserDesktopName(install.prefix)),
      'MimeType=x-scheme-handler/cindy;\n',
    );
    expect(await reconcileLinuxUserDesktopRegistration('cn', {
      platform: 'linux', execPath: install.exePath, home, uid,
      env: { HOME: home, XDG_DATA_HOME: outsideData }, runHelper,
    })).toBe(false);
    expect(runHelper).not.toHaveBeenCalled();
  });

  it('logs a warning without failing startup if register-desktop.sh fails', async () => {
    const install = stageUserInstall(home, 'cindy-cn', 'cn');
    fs.writeFileSync(
      path.join(appsDir, linuxUserDesktopName(install.prefix)),
      'MimeType=x-scheme-handler/cindy;\n',
    );
    const runHelper = vi.fn(async () => {
      throw Object.assign(new Error('missing tool'), { code: 'ENOENT' });
    });

    await expect(reconcileLinuxUserDesktopRegistration('cn', {
      platform: 'linux', execPath: install.exePath, home, uid, env: { HOME: home }, runHelper,
    })).resolves.toBe(false);
    expect(warn).toHaveBeenCalledWith('could not refresh Linux user desktop registration', { code: 'ENOENT' });
  });
});
