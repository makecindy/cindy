import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import type { UserInfo } from 'node:os';
import path from 'node:path';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';

export interface BootIdentity {
  platform: 'linux' | 'darwin';
  uid: number;
  username: string;
  region: 'cn' | 'global';
  profile: string;
  bin: string;
}

type Account = Pick<UserInfo<string>, 'uid' | 'username' | 'homedir'>;

export function serviceIdentity(platform: NodeJS.Platform, account: Account, region: string, bin: string): BootIdentity {
  if (platform !== 'linux' && platform !== 'darwin') throw new Error('Unattended Host needs Linux or macOS.');
  const { uid, username, homedir } = account;
  if (!Number.isSafeInteger(uid) || uid <= 0 || !/^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(username)
      || !path.isAbsolute(homedir) || !homedir.trim() || (region !== 'cn' && region !== 'global'))
    throw new Error('Use a regular local account and a packaged Host release.');
  const profile = path.join(realpathSync(homedir), '.cindy-host-unattended', region, 'profile');
  return { profile, uid, username, bin, platform, region };
}

export function prepareProfile(id: BootIdentity, create: boolean) {
  const root = path.dirname(id.profile);
  for (const dir of [path.dirname(root), root, id.profile]) {
    if (create) {
      try { mkdirSync(dir, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    const meta = lstatSync(dir, { throwIfNoEntry: false });
    if (!meta && !create) return false;
    if (!meta?.isDirectory() || meta.uid !== id.uid || (meta.mode & 0o077) || realpathSync(dir) !== dir)
      throw new Error('Unattended Host requires private, user-owned directories without links.');
  }
  return true;
}

export function registrationPath(id: Pick<BootIdentity, 'platform' | 'uid' | 'region'>) {
  return id.platform === 'linux'
    ? '/etc/systemd/system/cindy-host-' + id.region + '-' + id.uid + '.service'
    : '/Library/LaunchDaemons/app.cindy.host.boot.' + id.region + '.' + id.uid + '.plist';
}

export function matchesBootJob(id: Pick<BootIdentity, 'platform' | 'uid' | 'username' | 'region'>, job: string) {
  const { platform, region, uid, username } = id;
  if (platform === 'linux') {
    const credential = 'cindy-host-' + region + '-' + uid + '-' + username + '.key';
    return job.includes('\nUser=' + username + '\n')
      && job.includes('\nLoadCredentialEncrypted=' + credential + ':/etc/credstore.encrypted/' + credential + '\n')
      && /^ExecStart="([^"]+)\/node" "\1\/host\.mjs" unattended serve$/m.test(job);
  }
  const xml = job.replace(/>\s+</g, '><');
  return xml.includes('<key>Label</key><string>app.cindy.host.boot.' + region + '.' + uid + '</string>')
    && xml.includes('<key>UserName</key><string>' + username + '</string>')
    && /<key>ProgramArguments<\/key><array><string>([^<]+)\/node<\/string><string>\1\/host\.mjs<\/string><string>unattended<\/string><string>serve<\/string><\/array>/.test(xml);
}

export function desktopProfileForService(id: BootIdentity, home: string) {
  const root = id.platform === 'linux' ? '.config' : 'Library/Application Support';
  return path.join(home, root, BRAND_IDENTITY.userDataDirNameByRegion[id.region]);
}

export function usesDefaultDesktop(options: {
  packaged: boolean;
  customInstance: boolean;
  platform: NodeJS.Platform;
  region: string;
  env: NodeJS.ProcessEnv;
  argv: readonly string[];
}) {
  const { packaged, customInstance, platform, region, env, argv } = options;
  return packaged && !customInstance && (platform === 'darwin' || platform === 'linux')
    && (region === 'global' || region === 'cn')
    && !env.CINDY_HOST_API?.trim() && !env.XDT_USER_DATA_DIR?.trim() && !env.XDT_DEVICE_ID_OVERRIDE?.trim()
    && (!env.XDT_ISOLATED || env.XDT_ISOLATED === '0') && !env.XDT_ISOLATED_NAME
    && !argv.some(arg => /^--(?:user-data-dir|isolated|handover-to-host|reset-host-handover|profile-handover-result)(?:=|$)/.test(arg));
}
