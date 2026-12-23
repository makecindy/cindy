import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import path from 'node:path';
import { readHostProcessStatus, requestHostRemote } from '../control.mjs';
import { parsePluginsCommand } from '../plugins-cli.ts';
import { activateBootVault } from './vault.ts';
import { prepareProfile, registrationPath, serviceIdentity, type BootIdentity } from '../../../desktop/src/main/unattendedHostCore.js';
export { prepareProfile, serviceIdentity } from '../../../desktop/src/main/unattendedHostCore.js';

export function bootRegistration(id: BootIdentity) {
  const linux = id.platform === 'linux';
  const name = linux ? 'cindy-host-' + id.region + '-' + id.uid + '.service'
    : 'app.cindy.host.boot.' + id.region + '.' + id.uid;
  const result = spawnSync(linux ? '/usr/bin/systemctl' : '/bin/launchctl',
    linux ? ['is-enabled', name] : ['print', 'system/' + name], { encoding: 'utf8', timeout: 5000 });
  return result.error ? 'unknown' : result.status === 0 && (!linux || result.stdout.trim() === 'enabled')
    ? 'registered' : 'not-confirmed';
}

export async function serviceStatus(id: BootIdentity, ports = { bootRegistration, readHostProcessStatus, requestHostRemote }) {
  const registration = ports.bootRegistration(id);
  const host = await ports.readHostProcessStatus(id.profile).catch(() => ({ running: null }));
  const runtime = ('runtime' in host && host.runtime?.state) || 'unavailable';
  if (!host.running) return { registration, running: host.running, runtime, ready: false };
  const link = await ports.requestHostRemote(id.profile, 'status').catch(() => null);
  const ready = registration === 'registered' && runtime === 'ready' && link?.enabled === true && link.status === 'online' && !link.issue;
  return { registration, running: true, runtime, remoteEnabled: link?.enabled ?? null,
    link: link?.status ?? 'unavailable', issue: link?.issue ?? null, ready };
}

export function parseServiceAction([action, ...rest]: string[]) {
  const usage = () => { throw new Error("Run 'cindy-host help unattended' for usage."); };
  if (action === 'login') {
    if (!rest.every(flag => flag === '--no-open' || /^--(method|org)=.+$/.test(flag))) usage();
  } else if (action === 'remote') {
    if (rest.length > 1 || !['enable', 'disable', 'status', 'rejoin'].includes(rest[0] ?? 'status')) usage();
  } else if (action === 'providers') {
    if (rest.length !== 1 || rest[0] !== 'list') usage();
  } else if (action === 'plugins') {
    try { parsePluginsCommand(rest); }
    catch { usage(); }
  } else if (action === 'teammates') {
    const sub = rest[0] ?? 'list';
    if (sub === 'list') {
      if (!rest.slice(1).every(flag => flag === '--json')) usage();
    } else if (sub === 'rename') {
      const positional = rest.slice(1).filter(arg => arg !== '--json');
      if (positional.length !== 2) usage();
    } else if (sub === 'sync') {
      const positional = rest.slice(1).filter(arg => arg !== '--json' && arg !== '--name-only');
      if (positional.length !== 1) usage();
    } else usage();
  } else if (!['serve', 'open', 'status'].includes(action) || rest.length) usage();
  return action;
}

let configured: BootIdentity | undefined;
export const currentUnattended = (): BootIdentity | undefined => configured;

export function configureUnattended(region: string | null) {
  const account = userInfo();
  const id = serviceIdentity(process.platform, account, region ?? '', path.dirname(process.execPath));
  const action = parseServiceAction(process.argv.slice(3));
  if (action === 'login' && lstatSync(registrationPath(id), { throwIfNoEntry: false }))
    throw new Error('Disable the service before changing its sign-in.');
  process.umask(0o077);
  if (!prepareProfile(id, action === 'login') && action !== 'status')
    throw new Error('Sign in to the unattended profile first. See cindy-host help unattended.');
  process.env.CINDY_HOST_DATA_DIR = id.profile;
  process.env.CINDY_HOST_APP_DATA_DIR = path.dirname(id.profile);
  process.env.CINDY_HOST_PORT = '0';
  process.env.CINDY_HOST_DEVICE_NAME = hostname().slice(0, 44) + ' · Cindy Host (Boot)';
  delete process.env.CINDY_REMOTE_DAEMON_MODE;
  delete process.env.CINDY_REMOTE_DAEMON_ROOT;
  delete process.env.XDT_USER_DATA_DIR;
  process.env.HOME = account.homedir;
  delete process.env.XDT_DEVICE_ID_OVERRIDE;
  delete process.env.CINDY_HOST_OWNER;
  if (action === 'serve' || action === 'login') activateBootVault(id, action === 'login');
  if (action !== 'status') process.argv.splice(2, 1);
  configured = id;
  return id;
}
