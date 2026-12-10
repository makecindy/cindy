import { describe, it, expect } from 'vitest';

import {
  buildSensitiveMediaBlocklist,
  buildSystemPathBlocklist,
  buildWin32SystemBlocklist,
  isPathAllowedAgainst,
} from '../filePathPolicy';

describe('isPathAllowedAgainst — prefix boundary + `..` collapse', () => {
  const bl = ['/data/foo'];

  it('blocks the root itself and files strictly inside it', () => {
    expect(isPathAllowedAgainst('/data/foo', bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst('/data/foo/x.png', bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst('/data/foo/deep/y.pdf', bl, 'linux')).toBe(false);
  });

  it('does NOT treat a sibling with a shared prefix as inside (/data/foobar)', () => {
    expect(isPathAllowedAgainst('/data/foobar/x.png', bl, 'linux')).toBe(true);
    expect(isPathAllowedAgainst('/data/foo-bar/x.png', bl, 'linux')).toBe(true);
  });

  it('collapses `..` before the check so escapes back into a blocked dir are caught', () => {
    expect(isPathAllowedAgainst('/data/foo/../foo/secret.svg', bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst('/data/bar/../foo/secret.svg', bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst('/data/foo/../bar/ok.png', bl, 'linux')).toBe(true);
  });

  it('rejects non-absolute / empty input (fail-closed)', () => {
    expect(isPathAllowedAgainst('', bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst('relative/x.png', bl, 'linux')).toBe(false);
  });

  it('win32: case-insensitive + backslash boundary', () => {
    const wbl = ['C:\\Windows'];
    expect(isPathAllowedAgainst('C:\\Windows\\System32\\a.png', wbl, 'win32')).toBe(false);
    expect(isPathAllowedAgainst('c:\\windows\\system32\\a.png', wbl, 'win32')).toBe(false);
    expect(isPathAllowedAgainst('C:\\Windows123\\a.png', wbl, 'win32')).toBe(true);
    expect(isPathAllowedAgainst('D:\\photos\\a.png', wbl, 'win32')).toBe(true);
  });

  it('win32: extended-length / device-namespace prefixes cannot bypass the blocklist', () => {
    const wbl = ['C:\\Windows'];
    expect(isPathAllowedAgainst('\\\\?\\C:\\Windows\\System32\\a.svg', wbl, 'win32')).toBe(false);
    expect(isPathAllowedAgainst('\\\\.\\C:\\Windows\\System32\\a.svg', wbl, 'win32')).toBe(false);
    expect(isPathAllowedAgainst('\\\\?\\c:\\windows\\system32\\a.svg', wbl, 'win32')).toBe(false);
    expect(isPathAllowedAgainst('\\\\?\\D:\\photos\\a.svg', wbl, 'win32')).toBe(true);
  });

  it('win32: \\\\?\\UNC namespace canonicalizes to the plain UNC share', () => {
    const wbl = ['\\\\server\\share'];
    expect(isPathAllowedAgainst('\\\\?\\UNC\\server\\share\\secret.svg', wbl, 'win32')).toBe(false);
    expect(isPathAllowedAgainst('\\\\server\\share\\secret.svg', wbl, 'win32')).toBe(false);
    expect(isPathAllowedAgainst('\\\\server\\other\\ok.svg', wbl, 'win32')).toBe(true);
  });
});

describe('buildSystemPathBlocklist', () => {
  it('posix: temp-safe (no bare /var — macOS temp is /var/folders)', () => {
    const list = buildSystemPathBlocklist({ platform: 'linux' });
    expect(list).toContain('/var/log');
    expect(list).not.toContain('/var');
  });

  it('win32: derives from env, defaults to canonical C-drive paths', () => {
    const list = buildWin32SystemBlocklist({});
    expect(list).toContain('C:\\Windows');
    expect(list).toContain('C:\\Program Files');
    const collapsed = buildWin32SystemBlocklist({
      SystemRoot: 'C:\\Windows',
      ProgramFiles: 'C:\\PF',
      'ProgramFiles(x86)': 'C:\\PF',
      ProgramData: 'C:\\PD',
    } as NodeJS.ProcessEnv);
    expect(collapsed.filter((p) => p === 'C:\\PF')).toHaveLength(1);
  });
});

describe('buildSensitiveMediaBlocklist (linux)', () => {
  const identity = (p: string) => p;
  const HOME = '/home/alice';
  const bl = buildSensitiveMediaBlocklist({
    platform: 'linux',
    homeDir: HOME,
    env: {} as NodeJS.ProcessEnv,
    realpathSync: identity,
  });

  it('blocks credential dot-dirs and OS internals; allows normal media', () => {
    for (const rel of ['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.azure']) {
      expect(isPathAllowedAgainst(`${HOME}/${rel}/x.svg`, bl, 'linux')).toBe(false);
    }
    for (const f of ['.npmrc', '.netrc', '.git-credentials', '.pypirc']) {
      expect(isPathAllowedAgainst(`${HOME}/${f}`, bl, 'linux')).toBe(false);
    }
    for (const f of ['.cargo/credentials.toml', '.cargo/credentials', '.m2/settings.xml', '.m2/settings-security.xml', '.config/containers/auth.json']) {
      expect(isPathAllowedAgainst(`${HOME}/${f}`, bl, 'linux')).toBe(false);
    }
    expect(isPathAllowedAgainst(`${HOME}/.cargo/bin/rustc`, bl, 'linux')).toBe(true);
    expect(isPathAllowedAgainst(`${HOME}/.m2/repository/x/y.jar`, bl, 'linux')).toBe(true);
    expect(isPathAllowedAgainst(`${HOME}/projects/app/.npmrc`, bl, 'linux')).toBe(true);
    expect(isPathAllowedAgainst(`${HOME}/.config/gcloud/creds.png`, bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst('/etc/shadow.png', bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${HOME}/Downloads/pic.png`, bl, 'linux')).toBe(true);
    expect(isPathAllowedAgainst(`${HOME}/projects/app/out.pdf`, bl, 'linux')).toBe(true);
    expect(isPathAllowedAgainst('/mnt/vol/repo/img.png', bl, 'linux')).toBe(true);
    expect(isPathAllowedAgainst(`${HOME}/.local/share/keyrings/login.keyring`, bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${HOME}/.gnome2/keyrings/default.keyring`, bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${HOME}/.local/share/myapp/asset.png`, bl, 'linux')).toBe(true);
    expect(isPathAllowedAgainst(`${HOME}/.config/xdt-maker/cache/a.png`, bl, 'linux')).toBe(true);
    expect(isPathAllowedAgainst('/var/folders/xx/T/attach.png', bl, 'linux')).toBe(true);
    expect(isPathAllowedAgainst(`${HOME}/.config/google-chrome/Default/hist.png`, bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${HOME}/.config/chromium/Default/hist.png`, bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${HOME}/.config/google-chrome/Default/hist.png`, bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${HOME}/.mozilla/firefox/profile/cookies.png`, bl, 'linux')).toBe(false);
  });

  it('derives config roots from $XDG_CONFIG_HOME and covers Chrome channel variants', () => {
    const XDG = '/home/alice/.custom-config';
    const xdgBl = buildSensitiveMediaBlocklist({
      platform: 'linux',
      homeDir: HOME,
      env: { XDG_CONFIG_HOME: XDG } as NodeJS.ProcessEnv,
      realpathSync: identity,
    });
    expect(isPathAllowedAgainst(`${XDG}/google-chrome/Default/hist.png`, xdgBl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${XDG}/chromium/Default/hist.png`, xdgBl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${XDG}/gcloud/creds.png`, xdgBl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${HOME}/.config/gcloud/creds.png`, xdgBl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${XDG}/google-chrome-beta/Default/hist.png`, xdgBl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${XDG}/google-chrome-unstable/Default/hist.png`, xdgBl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${XDG}/google-chrome-canary/Default/hist.png`, xdgBl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${XDG}/google-chrome-for-testing/Default/hist.png`, xdgBl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${XDG}/microsoft-edge/Default/hist.png`, xdgBl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${XDG}/microsoft-edge-beta/Default/hist.png`, xdgBl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${XDG}/microsoft-edge-dev/Default/hist.png`, xdgBl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${HOME}/.config/microsoft-edge/Default/hist.png`, bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${XDG}/BraveSoftware/Brave-Browser/Default/hist.png`, xdgBl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${XDG}/vivaldi/Default/hist.png`, xdgBl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${XDG}/opera/Default/hist.png`, xdgBl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${HOME}/.config/BraveSoftware/Brave-Browser/Default/hist.png`, bl, 'linux')).toBe(false);
  });

  it('blocks Flatpak / Snap sandboxed browser profile roots; other sandboxed apps stay allowed', () => {
    for (const rel of [
      '.var/app/org.mozilla.firefox/.mozilla/firefox/prof/cookies.png',
      '.var/app/org.chromium.Chromium/config/chromium/Default/hist.png',
      '.var/app/com.google.Chrome/config/google-chrome/Default/hist.png',
      '.var/app/com.microsoft.Edge/config/microsoft-edge/Default/hist.png',
      '.var/app/com.brave.Browser/config/BraveSoftware/Brave-Browser/Default/hist.png',
      'snap/firefox/common/.mozilla/firefox/prof/cookies.png',
      'snap/chromium/common/chromium/Default/hist.png',
      'snap/brave/current/.config/BraveSoftware/Brave-Browser/Default/hist.png',
    ]) {
      expect(isPathAllowedAgainst(`${HOME}/${rel}`, bl, 'linux')).toBe(false);
    }
    expect(isPathAllowedAgainst(`${HOME}/.var/app/org.gimp.GIMP/data/out.png`, bl, 'linux')).toBe(true);
    expect(isPathAllowedAgainst(`${HOME}/snap/vlc/common/thumb.png`, bl, 'linux')).toBe(true);
  });

  it('honors $CHROME_USER_DATA_DIR as a full profile root (no channel suffix)', () => {
    const UDD = '/home/alice/chrome-profiles/main';
    const uddBl = buildSensitiveMediaBlocklist({
      platform: 'linux',
      homeDir: HOME,
      env: { CHROME_USER_DATA_DIR: UDD } as NodeJS.ProcessEnv,
      realpathSync: identity,
    });
    expect(isPathAllowedAgainst(`${UDD}/Default/hist.png`, uddBl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst('/home/alice/chrome-profiles-archive/pic.png', uddBl, 'linux')).toBe(true);
  });

  it('honors $CHROME_CONFIG_HOME as an alternate Chrome/Chromium config prefix', () => {
    const CHROME = '/home/alice/.chrome-cfg';
    const XDG = '/home/alice/.custom-config';
    const chBl = buildSensitiveMediaBlocklist({
      platform: 'linux',
      homeDir: HOME,
      env: { CHROME_CONFIG_HOME: CHROME, XDG_CONFIG_HOME: XDG } as NodeJS.ProcessEnv,
      realpathSync: identity,
    });
    expect(isPathAllowedAgainst(`${CHROME}/google-chrome/Default/hist.png`, chBl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${CHROME}/chromium/Default/hist.png`, chBl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${XDG}/google-chrome/Default/hist.png`, chBl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${XDG}/gcloud/creds.png`, chBl, 'linux')).toBe(false);
  });
});

describe('buildSensitiveMediaBlocklist (darwin)', () => {
  const HOME = '/Users/alice';
  const bl = buildSensitiveMediaBlocklist({
    platform: 'darwin',
    homeDir: HOME,
    env: {} as NodeJS.ProcessEnv,
    realpathSync: (p) => p,
  });

  it('blocks browser profiles including Edge on macOS', () => {
    expect(
      isPathAllowedAgainst(`${HOME}/Library/Application Support/Google/Chrome/Default/hist.png`, bl, 'darwin'),
    ).toBe(false);
    expect(
      isPathAllowedAgainst(`${HOME}/Library/Application Support/Firefox/Profiles/cookies.png`, bl, 'darwin'),
    ).toBe(false);
    expect(
      isPathAllowedAgainst(`${HOME}/Library/Application Support/Microsoft Edge/Default/hist.png`, bl, 'darwin'),
    ).toBe(false);
    expect(isPathAllowedAgainst(`${HOME}/Library/Safari/History.png`, bl, 'darwin')).toBe(false);
    expect(
      isPathAllowedAgainst(`${HOME}/Library/Containers/com.apple.Safari/Data/hist.png`, bl, 'darwin'),
    ).toBe(false);
    expect(isPathAllowedAgainst(`${HOME}/Downloads/photo.png`, bl, 'darwin')).toBe(true);
    expect(
      isPathAllowedAgainst(`${HOME}/Library/Containers/com.example.App/Data/pic.png`, bl, 'darwin'),
    ).toBe(true);
  });

  it('blocks Chromium + Chrome/Edge channel profile roots (siblings under Application Support)', () => {
    for (const rel of [
      'Google/Chrome Beta',
      'Google/Chrome Dev',
      'Google/Chrome Canary',
      'Google/Chrome for Testing',
      'Chromium',
      'Microsoft Edge Beta',
      'Microsoft Edge Dev',
      'Microsoft Edge Canary',
      'BraveSoftware/Brave-Browser',
      'com.operasoftware.Opera',
      'com.operasoftware.OperaGX',
      'Vivaldi',
    ]) {
      expect(
        isPathAllowedAgainst(`${HOME}/Library/Application Support/${rel}/Default/hist.png`, bl, 'darwin'),
      ).toBe(false);
    }
    expect(
      isPathAllowedAgainst(`${HOME}/Library/Application Support/xdt-maker/cache/a.png`, bl, 'darwin'),
    ).toBe(true);
  });
});

describe('buildSensitiveMediaBlocklist — firmlink / symlink double-coverage', () => {
  it('macOS: realpath-resolved /private/etc and firmlinked home both match', () => {
    const HOME = '/Users/alice';
    const firmlink: Record<string, string> = {
      '/etc': '/private/etc',
      [`${HOME}/.ssh`]: '/System/Volumes/Data/Users/alice/.ssh',
    };
    const bl = buildSensitiveMediaBlocklist({
      platform: 'darwin',
      homeDir: HOME,
      realpathSync: (p) => firmlink[p] ?? p,
    });
    expect(isPathAllowedAgainst('/private/etc/x.pdf', bl, 'darwin')).toBe(false);
    expect(
      isPathAllowedAgainst('/System/Volumes/Data/Users/alice/.ssh/id_rsa.svg', bl, 'darwin'),
    ).toBe(false);
    expect(isPathAllowedAgainst('/etc/x.pdf', bl, 'darwin')).toBe(false);
    expect(isPathAllowedAgainst(`${HOME}/.ssh/id_rsa.svg`, bl, 'darwin')).toBe(false);
  });

  it('missing roots under a symlinked home map through the nearest existing ancestor', () => {
    const HOME = '/home/alice';
    const REAL_HOME = '/mnt/data/home/alice';
    const realpathSync = (target: string): string => {
      if (target === HOME) return REAL_HOME;
      if (target.startsWith(`${HOME}/`)) throw new Error('ENOENT');
      return target;
    };
    const bl = buildSensitiveMediaBlocklist({ platform: 'linux', homeDir: HOME, env: {} as NodeJS.ProcessEnv, realpathSync });
    expect(isPathAllowedAgainst(`${REAL_HOME}/.ssh/id_rsa.png`, bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${REAL_HOME}/.config/google-chrome/Default/hist.png`, bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${HOME}/.ssh/id_rsa.png`, bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst(`${REAL_HOME}/Downloads/pic.png`, bl, 'linux')).toBe(true);
  });
});

describe('buildSensitiveMediaBlocklist — env-redirected credential dirs', () => {
  it('honors CLOUDSDK_CONFIG / GH_CONFIG_DIR / GNUPGHOME / DOCKER_CONFIG / AZURE_CONFIG_DIR', () => {
    const HOME = '/home/alice';
    const bl = buildSensitiveMediaBlocklist({
      platform: 'linux',
      homeDir: HOME,
      env: {
        CLOUDSDK_CONFIG: '/srv/creds/gcloud',
        GH_CONFIG_DIR: '/srv/creds/gh',
        GNUPGHOME: '/srv/creds/gnupg',
        DOCKER_CONFIG: '/srv/creds/docker',
        AZURE_CONFIG_DIR: '/srv/creds/azure',
      } as NodeJS.ProcessEnv,
      realpathSync: (p) => p,
    });
    for (const dir of ['gcloud', 'gh', 'gnupg', 'docker', 'azure']) {
      expect(isPathAllowedAgainst(`/srv/creds/${dir}/token.png`, bl, 'linux')).toBe(false);
    }
    expect(isPathAllowedAgainst('/srv/creds-archive/pic.png', bl, 'linux')).toBe(true);
    expect(isPathAllowedAgainst(`${HOME}/.config/gcloud/creds.png`, bl, 'linux')).toBe(false);
  });

  it('blocks file-valued credential env paths EXACTLY, without over-blocking their parent dir', () => {
    const HOME = '/home/alice';
    const bl = buildSensitiveMediaBlocklist({
      platform: 'linux',
      homeDir: HOME,
      env: {
        AWS_SHARED_CREDENTIALS_FILE: '/work/aws-creds',
        AWS_CONFIG_FILE: '/work/aws-config',
        AWS_WEB_IDENTITY_TOKEN_FILE: '/var/run/secrets/aws-token',
        GOOGLE_APPLICATION_CREDENTIALS: '/work/sa.json',
        AZURE_FEDERATED_TOKEN_FILE: '/var/run/secrets/azure/token',
        NPM_CONFIG_USERCONFIG: '/work/npmrc',
        REGISTRY_AUTH_FILE: '/work/auth.json',
        KUBECONFIG: '/tmp/kubeconfig:/tmp/kube2.yaml',
      } as NodeJS.ProcessEnv,
      realpathSync: (p) => p,
    });
    expect(isPathAllowedAgainst('/work/aws-creds', bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst('/work/aws-config', bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst('/work/sa.json', bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst('/var/run/secrets/aws-token', bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst('/var/run/secrets/azure/token', bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst('/work/npmrc', bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst('/work/auth.json', bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst('/tmp/kubeconfig', bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst('/tmp/kube2.yaml', bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst('/work/diagram.png', bl, 'linux')).toBe(true);
    expect(isPathAllowedAgainst('/tmp/screenshot.png', bl, 'linux')).toBe(true);
  });

  it('honors npm lowercase npm_config_userconfig (script-set, POSIX)', () => {
    const bl = buildSensitiveMediaBlocklist({
      platform: 'linux',
      homeDir: '/home/alice',
      env: { npm_config_userconfig: '/work/lower-npmrc' } as NodeJS.ProcessEnv,
      realpathSync: (p) => p,
    });
    expect(isPathAllowedAgainst('/work/lower-npmrc', bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst('/work/diagram.png', bl, 'linux')).toBe(true);
  });

  it('blocks podman/containers auth.json under XDG_RUNTIME_DIR and redirected XDG_CONFIG_HOME', () => {
    const HOME = '/home/alice';
    const bl = buildSensitiveMediaBlocklist({
      platform: 'linux',
      homeDir: HOME,
      env: { XDG_RUNTIME_DIR: '/run/user/1000', XDG_CONFIG_HOME: '/home/alice/.cfg' } as NodeJS.ProcessEnv,
      realpathSync: (p) => p,
    });
    expect(isPathAllowedAgainst('/run/user/1000/containers/auth.json', bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst('/home/alice/.cfg/containers/auth.json', bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst('/run/user/1000/containers/thumb.png', bl, 'linux')).toBe(true);
  });

  it('blocks cargo credential files under a redirected $CARGO_HOME', () => {
    const HOME = '/home/alice';
    const bl = buildSensitiveMediaBlocklist({
      platform: 'linux',
      homeDir: HOME,
      env: { CARGO_HOME: '/opt/cargo' } as NodeJS.ProcessEnv,
      realpathSync: (p) => p,
    });
    expect(isPathAllowedAgainst('/opt/cargo/credentials.toml', bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst('/opt/cargo/credentials', bl, 'linux')).toBe(false);
    expect(isPathAllowedAgainst('/opt/cargo/registry/cache/x.crate', bl, 'linux')).toBe(true);
  });

  it('splits KUBECONFIG by the platform delimiter (`;` on win32)', () => {
    const bl = buildSensitiveMediaBlocklist({
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      env: {
        SystemRoot: 'C:\\Windows',
        KUBECONFIG: 'C:\\work\\kubeconfig;C:\\work\\kube2.yaml',
      } as NodeJS.ProcessEnv,
      realpathSync: (p) => p,
    });
    expect(isPathAllowedAgainst('C:\\work\\kubeconfig', bl, 'win32')).toBe(false);
    expect(isPathAllowedAgainst('C:\\work\\kube2.yaml', bl, 'win32')).toBe(false);
    expect(isPathAllowedAgainst('C:\\work\\diagram.png', bl, 'win32')).toBe(true);
  });
});

describe('buildSensitiveMediaBlocklist (win32)', () => {
  const bl = buildSensitiveMediaBlocklist({
    platform: 'win32',
    homeDir: 'C:\\Users\\alice',
    env: {
      SystemRoot: 'C:\\Windows',
      ProgramFiles: 'C:\\Program Files',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
      ProgramData: 'C:\\ProgramData',
    } as NodeJS.ProcessEnv,
    realpathSync: (p) => p,
  });

  it('blocks system dirs, credential dirs and browser profiles; allows user media', () => {
    expect(isPathAllowedAgainst('C:\\Windows\\System32\\a.png', bl, 'win32')).toBe(false);
    expect(isPathAllowedAgainst('C:\\Users\\alice\\.ssh\\key.svg', bl, 'win32')).toBe(false);
    expect(
      isPathAllowedAgainst(
        'C:\\Users\\alice\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\fav.png',
        bl,
        'win32',
      ),
    ).toBe(false);
    expect(
      isPathAllowedAgainst('C:\\Users\\alice\\AppData\\Roaming\\gcloud\\creds.png', bl, 'win32'),
    ).toBe(false);
    expect(
      isPathAllowedAgainst('C:\\Users\\alice\\AppData\\Roaming\\GitHub CLI\\hosts.png', bl, 'win32'),
    ).toBe(false);
    for (const root of ['Roaming', 'Local']) {
      for (const store of ['Credentials', 'Protect', 'Vault']) {
        expect(
          isPathAllowedAgainst(
            `C:\\Users\\alice\\AppData\\${root}\\Microsoft\\${store}\\blob.png`,
            bl,
            'win32',
          ),
        ).toBe(false);
      }
    }
    expect(
      isPathAllowedAgainst('C:\\Users\\alice\\AppData\\Roaming\\xdt-maker\\cache\\a.png', bl, 'win32'),
    ).toBe(true);
    expect(isPathAllowedAgainst('C:\\Users\\alice\\Downloads\\pic.png', bl, 'win32')).toBe(true);
    expect(isPathAllowedAgainst('D:\\projects\\app\\out.pdf', bl, 'win32')).toBe(true);
  });

  it('blocks Chromium + Chrome/Edge channel profile roots under AppData\\Local', () => {
    for (const rel of [
      'Chromium\\User Data',
      'Google\\Chrome Beta\\User Data',
      'Google\\Chrome Dev\\User Data',
      'Google\\Chrome SxS\\User Data',
      'Google\\Chrome for Testing\\User Data',
      'Microsoft\\Edge Beta\\User Data',
      'Microsoft\\Edge Dev\\User Data',
      'Microsoft\\Edge SxS\\User Data',
      'BraveSoftware\\Brave-Browser\\User Data',
      'Vivaldi\\User Data',
    ]) {
      expect(
        isPathAllowedAgainst(`C:\\Users\\alice\\AppData\\Local\\${rel}\\Default\\fav.png`, bl, 'win32'),
      ).toBe(false);
    }
    expect(
      isPathAllowedAgainst(
        'C:\\Users\\alice\\AppData\\Roaming\\Opera Software\\Opera Stable\\Default\\fav.png',
        bl,
        'win32',
      ),
    ).toBe(false);
  });

  it('derives browser-profile roots from %LOCALAPPDATA% / %APPDATA% when AppData is redirected', () => {
    const redirected = buildSensitiveMediaBlocklist({
      platform: 'win32',
      homeDir: 'C:\\Users\\alice',
      env: {
        SystemRoot: 'C:\\Windows',
        LOCALAPPDATA: 'D:\\Redirected\\Local',
        APPDATA: 'D:\\Redirected\\Roaming',
      } as NodeJS.ProcessEnv,
      realpathSync: (p) => p,
    });
    expect(
      isPathAllowedAgainst('D:\\Redirected\\Local\\Google\\Chrome\\User Data\\Default\\fav.png', redirected, 'win32'),
    ).toBe(false);
    expect(
      isPathAllowedAgainst('D:\\Redirected\\Local\\Microsoft\\Edge\\User Data\\Default\\fav.png', redirected, 'win32'),
    ).toBe(false);
    expect(
      isPathAllowedAgainst('D:\\Redirected\\Roaming\\Mozilla\\Firefox\\Profiles\\x\\a.png', redirected, 'win32'),
    ).toBe(false);
  });
});
