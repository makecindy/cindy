import {initializeCloudHostAccess,readCloudGuest,cloudGuestAuthorization,cloudGuestSaved,markCloudGuestSaved} from '@cindy/auth-client/linux-cloud';
import { readHostProcessStatus } from './control.mjs';
import { hasAdoptedDesktopProfileMarker, readSessionDeviceId, resolveAdoptedOrHostDeviceId } from './auth/device-identity.mjs';

import { createRequire } from 'node:module';
import { Writable } from 'node:stream';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';



import { AuthApiError, CindyAuthClient, discoverSsoOrgRealm, parseAuthSessionRecord } from '@cindy/auth-client';

import { readAuthEndpoints } from './auth/endpoints.mjs';
import { runHostLogin } from './auth/login.mjs';
import { hostPackageRegion } from './auth/region-policy.ts';
import { hasLocalModeTransition, pendingCloudToLocalTransitionOwner, persistedCloudOwnerProof, persistHostSessionMode } from './auth/local-mode.ts';
import { readBoundedFileNoFollowSyncWithStat } from '../../desktop/src/main/utils/readBoundedFile.js';
import { AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, AUTH_ACCOUNT_VAULT_KEY, AUTH_SESSION_KEY } from '../../desktop/src/main/authCredentialKeys.ts';
import {
  applyLoginCredentialsToVault,
  readAuthAccountVaultFromStore,
} from '../../desktop/src/main/authAccountVaultCore.ts';
import { prepareExplicitLoginRecovery } from './auth/unreadable-login-recovery.ts';
import { isGhostSkillProjectionBoundaryStableForOwner, readGhostSkillProjectionBoundaryState, withGhostSkillProjectionOwnerCommit } from '../../desktop/src/main/authBoundaryQuarantine.ts';
import { withCrossProcessLock } from '../../desktop/src/main/device-link/crossProcessLock.ts';
import { AUTH_ACCOUNT_VAULT_LOCK_FILE } from '../../desktop/src/main/authRefreshCommit.ts';
import { resolveRuntimeDeviceId } from '../../desktop/src/main/deviceId.ts';
import { configureAppDataDir, configureUserDataDir } from '../../desktop/src/main/userDataPath.ts';
import { createDesktopScanner } from './agent/profile-coexistence.ts';
import { allowSkillProjectionOwnerCommit, commitLoginSessionAndOwner } from './agent/skill-projection-owner.ts';
import { discoverHostOwner, resolveHostAppDataDir } from './profile-path.mjs';
import { restoreDeviceLinkRegistration } from './auth/device-link-registration.mjs';
import { createCredentialStore } from './credentials/store.mjs';
import { resolveHostDataDir, resolveHostRegion } from './profile-path.mjs';

export async function assertNoDesktopOnProfile(scan) {
  let pids;
  try { pids = await scan(); }
  catch (error) {
    throw new Error(`Cannot tell whether the Cindy desktop app is using this profile (${error instanceof Error ? error.message : String(error)}); `
      + 'sign-in is refused until it can be checked.');
  }
  if (pids.length > 0) throw new Error('Quit the Cindy desktop app that is using this profile, then run cindy-host login again.');
}

export function serveLoginAdmission(status) {
  if (status.running === false) return () => {};
  if (status.running !== true) throw new Error('Cindy Host is not responding. Stop it before changing its sign-in, then start it again.');
  const owner = status.runtime?.owner ?? null;
  if (!owner) return () => {};
  return (membership) => {
    if (membership?.id !== owner) {
      throw new Error('Cindy Host is running another account. Stop it (cindy-host stop), sign in, then start it again.');
    }
  };
}
import { hostAuthFetch } from './auth-fetch.mjs';
import { hostRuntimeLayout } from './runtime-layout.mjs';


export function openInSystemBrowser(url, { platform = process.platform, spawnProcess = spawn } = {}) {
  const command = platform === 'darwin' ? 'open' : platform === 'win32' ? 'rundll32.exe' : 'xdg-open';
  const args = platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  return new Promise((resolve, reject) => {
    const child = spawnProcess(command, args, { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

const PERSONAL_PROVIDER_NAMES = { apple: 'Apple', google: 'Google', wechat: 'WeChat' };
const STARTUP_SESSION_MAX_BYTES = 64 * 1024;
const STARTUP_READ_ATTEMPTS = 3;

function cannotProveSwitchOwnerLocally(store, owner) {
  try {
    if (typeof store.readDetailed !== 'function' || typeof store.probe !== 'function') return false;
    const [session, vault, tombstones] = [AUTH_SESSION_KEY, AUTH_ACCOUNT_VAULT_KEY, AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY].map(key => store.readDetailed(key));
    if ([session, vault, tombstones].some(read => read.status === 'io-error') || !store.probe().ok) return false;
    const record = session.status === 'ok' ? parseAuthSessionRecord(session.value) : null;
    if (!record || vault.status !== 'ok' || tombstones.status === 'decrypt-failed') return true;
    try { return persistedCloudOwnerProof(record, readAuthAccountVaultFromStore({ read: key => (key === AUTH_ACCOUNT_VAULT_KEY ? vault : tombstones).value ?? null }), owner) !== 'match'; }
    catch { return true; }
  } catch { return false; }
}

export class LoginMethodRequiredError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LoginMethodRequiredError';
    this.code = 'LOGIN_METHOD_REQUIRED';
    this.exitCode = 2;
  }
}

function isInteractive(io) {
  return Boolean((io.stdin ?? process.stdin).isTTY && (io.stdoutStream ?? process.stdout).isTTY);
}

async function readSecret(io, label, { signal, allowEmpty = false, cancelMessage = 'Phone sign-in cancelled. Run login again to retry.' } = {}) {
  const input = io.stdin ?? process.stdin;
  const output = io.stdoutStream ?? process.stdout;
  if (!isInteractive(io)) throw new Error('Run phone login in an interactive terminal.');
  const silent = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const terminal = createInterface({ input, output: silent, terminal: true, historySize: 0 });
  const controller = new AbortController();
  const cancelled = new Error(cancelMessage);
  const stop = () => controller.abort();
  terminal.once('close', stop);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    output.write(`${label} (hidden): `);
    const answer = (await terminal.question('', { signal: controller.signal })).trim();
    if (answer || allowEmpty) return answer;
  } catch {
    if (signal?.aborted) return null;
    throw cancelled;
  } finally {
    signal?.removeEventListener('abort', stop);
    terminal.close();
    output.write('\n');
  }
  throw cancelled;
}

async function readCallbackAddress(io, signal) {
  while (!signal.aborted) {
    const answer = await readSecret(io, 'Browser address', { signal, allowEmpty: true, cancelMessage: 'Sign-in cancelled. Run login again to retry.' });
    if (answer !== '') return answer;
  }
  return null;
}

async function choosePersonalLoginMethod(methods, io, out) {
  out('Choose how to sign in:');
  methods.forEach((method, index) => {
    if (method === 'phone') {
      out(`  ${index + 1}. Continue with a phone number and SMS code (--method=phone)`);
      return;
    }
    out(`  ${index + 1}. Continue with ${PERSONAL_PROVIDER_NAMES[method] ?? method} — Complete verification in your browser. (--method=${method})`);
  });
  const input = io.stdin ?? process.stdin;
  const output = io.stdoutStream ?? process.stdout;
  if (!input.isTTY || !output.isTTY) {
    throw new LoginMethodRequiredError('Choose a method with cindy-host login --method=<id>.');
  }
  const terminal = createInterface({ input, output });
  try {
    while (true) {
      let answer;
      try { answer = (await terminal.question(`Select a method [1-${methods.length}]: `)).trim(); }
      catch { throw new LoginMethodRequiredError('No method selected. Rerun with --method=<id>.'); }
      const index = Number(answer);
      if (answer && Number.isInteger(index) && index >= 1 && index <= methods.length) {
        return methods[index - 1];
      }
      out(`Enter a number from 1 to ${methods.length}.`);
    }
  } finally {
    terminal.close();
  }
}

export function reportLoginCommandFailure(error, write = (line) => console.error(line)) {
  const needsMethod = error instanceof LoginMethodRequiredError;
  write(`cindy-host login failed: ${needsMethod ? `[${error.code}] ` : ''}${error instanceof Error ? error.message : String(error)}`);
  return needsMethod ? error.exitCode : 1;
}

export function parseLoginArgs(argv) {
  const regionArg = argv.find((arg) => arg === '--region' || arg.startsWith('--region='));
  const region = regionArg?.slice('--region='.length);
  if (region !== undefined && region !== 'cn' && region !== 'global') {
    throw new Error('Use --region=cn or --region=global.');
  }
  const methodArg = argv.find((arg) => arg.startsWith('--method='))?.split('=')[1];
  return { region, method: methodArg };
}

/**
 * @param {string[]} argv arguments after `login`
 * @param {{stdout?: (line: string) => void, stderr?: (line: string) => void,
 *   stdin?: import('node:stream').Readable, stdoutStream?: import('node:stream').Writable}} [io]
 */
export async function runLoginCommand(argv, io = {}) {
  const out = io.stdout ?? ((line) => console.log(line));
  const err = io.stderr ?? ((line) => console.error(line));
  const { region: explicitRegion, method } = parseLoginArgs(argv);
  const orgArg = argv.find(arg => arg.startsWith('--org='));
  const organization = orgArg?.slice('--org='.length).trim();
  if (orgArg && (!organization || argv.includes('--cloud-guest'))) {
    throw new Error('Use --org=<organization> with an interactive login.');
  }

  const userDataDir = resolveHostDataDir();
  const deps = io.deps ?? {};
  const running = await (deps.readStatus ?? readHostProcessStatus)(userDataDir);
  const admitAccount = serveLoginAdmission(running);
  await assertNoDesktopOnProfile(deps.scanDesktops ?? createDesktopScanner(userDataDir));
  configureUserDataDir(userDataDir);
  configureAppDataDir(resolveHostAppDataDir());
  allowSkillProjectionOwnerCommit();
  const store = deps.store ?? await createCredentialStore({
    userDataDir,
    keyringApplication: process.env.CINDY_HOST_KEYRING_APPLICATION?.trim() || undefined,
  });

  const adopted = hasAdoptedDesktopProfileMarker(userDataDir);
  const deviceId = resolveAdoptedOrHostDeviceId(
    userDataDir,
    () => resolveRuntimeDeviceId(
      deps.machineIdSync ?? createRequire(import.meta.url)('node-machine-id').machineIdSync,
      '',
      userDataDir,
    ),
    adopted,
  );
  const createRealm = (region) => {
    const endpoints = readAuthEndpoints(region);
    const options = {
      baseUrl: endpoints.authApiBaseUrl,
      region,
      deviceId,
      clientType: 'desktop',
      fetch: (input, init) => hostAuthFetch(input, init),
    };
    return { endpoints, client: deps.createAuthClient ? deps.createAuthClient(options) : new CindyAuthClient(options) };
  };
  let region = explicitRegion ?? resolveHostRegion();
  let realm;
  let organizationDiscovery;
  if (organization && explicitRegion === undefined) {
    const cn = createRealm('cn');
    const global = createRealm('global');
    const regionFlags = '--region=cn or --region=global';
    const selected = await discoverSsoOrgRealm(
      organization, { cn: cn.client, global: global.client }, { allowPartialSuccess: true },
    ).catch(error => {
      if (error instanceof AuthApiError && error.code === 'ORG_REALM_AMBIGUOUS') {
        throw new AuthApiError(error.code, error.statusCode, `${error.message}. Rerun with ${regionFlags}.`);
      }
      throw error;
    });
    if (selected.unconfirmedRegion) {
      err(`Warning: Could not confirm the ${selected.unconfirmedRegion} auth region. Using ${selected.region}. `
        + `If this is not the correct region, rerun with ${regionFlags}.`);
    }
    region = selected.region;
    realm = region === 'cn' ? cn : global;
    organizationDiscovery = selected.discovery;
  } else {
    realm = createRealm(region);
  }
  const { endpoints, client } = realm;

  const noOpen = argv.includes('--no-open') || (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY);

  const guestStore = {
    read: key => store.read(key),
    write: (key, value) => store.write(key, value),
    remove: key => store.remove(key),
    withLock: task => withCrossProcessLock(path.join(userDataDir, AUTH_ACCOUNT_VAULT_LOCK_FILE),
      { label: 'cloud-guest-pkce', waitMs: 5_000 }, async (lock) => {
        if (!lock.held) throw new Error('Saved account credentials are busy; retry cindy-host login');
        return task();
      }),
  };
  let cloudGuest;
  if (argv.includes('--cloud-guest')) {
    const guest = await readCloudGuest();
    if (!guest) throw new Error('Missing provisioned guest configuration');
    const session = store.read(AUTH_SESSION_KEY);
    if (session) {
      if (parseAuthSessionRecord(session)?.realm !== region || readSessionDeviceId(session) !== deviceId ||
        !isGhostSkillProjectionBoundaryStableForOwner(guest.membershipId))
        throw new Error('Guest profile has a different account or device. Run cindy-host login to sign in.');
      await markCloudGuestSaved(guest, guestStore);
      return;
    }
    if (await cloudGuestSaved(guest))
      throw new Error('Cloud guest enrollment has already been used. Run cindy-host login to sign in to this profile.');
    cloudGuest = { guest, grant: await cloudGuestAuthorization(guest, deviceId, endpoints.authApiBaseUrl, guestStore, hostAuthFetch) };
  }
  const result = await runHostLogin({
    cloudGuest,
    organization,
    organizationDiscovery,
    client,
    deviceId,
    store,
    region,
    packageRegion: hostPackageRegion(),
    warn: err,
    admitAccount,
    persistSession: async (record, membership, pair) => {
      if (cloudGuest) await initializeCloudHostAccess(userDataDir);
      await assertNoDesktopOnProfile(deps.scanDesktops ?? createDesktopScanner(userDataDir));
      const lease = { profile: fs.realpathSync.native(userDataDir), assertCurrent() {} };
      const sessionPath = path.join(userDataDir, 'app-session.json');
      const statIdentity = stat => stat && `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.size}`;
      const sessionStat = () => statIdentity(fs.lstatSync(sessionPath, { bigint: true, throwIfNoEntry: false }));
      const readStartup = () => {
        for (let attempt = 1; ; attempt += 1) {
          try {
            const result = readBoundedFileNoFollowSyncWithStat(sessionPath, STARTUP_SESSION_MAX_BYTES);
            if (!result) {
              if (attempt < STARTUP_READ_ATTEMPTS) continue;
              return { mode: undefined, stat: sessionStat() };
            }
            const value = JSON.parse(result.bytes.toString('utf8'));
            const mode = value && !Array.isArray(value) && typeof value === 'object' ? value.activeMode ?? 'signed-out' : undefined;
            if (mode !== 'signed-out' && mode !== 'cloud' && mode !== 'local') throw new Error('invalid startup mode');
            return { mode, stat: statIdentity(result.stat) };
          } catch (error) {
            if (error?.code === 'ENOENT') return { mode: 'signed-out', stat: sessionStat() };
            if (error?.code === 'EIO' && attempt < STARTUP_READ_ATTEMPTS) continue;
            return { mode: undefined, stat: sessionStat() };
          }
        }
      };
      const startup = readStartup();
      const now = await (deps.readStatus ?? readHostProcessStatus)(userDataDir);
      serveLoginAdmission(now)(membership);
      if (now.running === true && now.runtime?.owner && !isGhostSkillProjectionBoundaryStableForOwner(membership.id)) {
        throw new Error('Stop Cindy Host (cindy-host stop), run cindy-host login again, then start it: this sign-in needs to set up the account\'s Skills.');
      }
      const unfinishedLocalSwitch = () => new Error('A switch to or from the local space has not finished. Start Cindy Host to finish it, then run cindy-host login again.');
      let repairOwner = null;
      if (hasLocalModeTransition(userDataDir)) {
        try { repairOwner = pendingCloudToLocalTransitionOwner(userDataDir, lease); } catch { throw unfinishedLocalSwitch(); }
        if (!repairOwner || repairOwner !== membership.id || !cannotProveSwitchOwnerLocally(store, repairOwner)) throw unfinishedLocalSwitch();
      }
      const checkRepair = () => {
        if (!repairOwner) return;
        let owner = null;
        try { owner = pendingCloudToLocalTransitionOwner(userDataDir, lease); } catch { owner = null; }
        if (owner !== repairOwner || membership.id !== owner || !cannotProveSwitchOwnerLocally(store, repairOwner)) throw unfinishedLocalSwitch();
      };
      const stable = readGhostSkillProjectionBoundaryState();
      const previousOwnerId = repairOwner ?? (stable?.phase === 'stable' ? stable.ownerId : discoverHostOwner(userDataDir).ownerId);
      let recovery = null;
      await commitLoginSessionAndOwner({
        userDataDir, record, nextOwnerId: membership.id, store, sessionKey: AUTH_SESSION_KEY, previousOwnerId,
        skipPreviousSessionRead: true,
        withVaultLock: (task) => withCrossProcessLock(path.join(userDataDir, AUTH_ACCOUNT_VAULT_LOCK_FILE),
          { label: 'auth-account-vault', waitMs: 5000 }, async (lock) => {
            if (!lock.held) throw new Error('Saved account credentials are busy; retry cindy-host login');
            checkRepair();
            return task();
          }),
        writeVault: () => {
          recovery = prepareExplicitLoginRecovery(store);
          if (pair) {
            try {
              applyLoginCredentialsToVault(recovery.baseVault, {
                pair,
                realm: region,
                passportId: pair.membership?.passportId,
                accountRefreshToken: pair.accountRefreshToken,
                memberships: [pair.membership],
                restoreLoggedOutAccount: true,
              });
              recovery.replaceVaultAndTombstones(recovery.baseVault);
            } catch (error) {
              recovery.rollback();
              recovery = null;
              throw error;
            }
          }
          return () => {
            recovery?.rollback();
            recovery = null;
          };
        },
        commitOwner: (options) => withGhostSkillProjectionOwnerCommit(options),
      });
      recovery?.finalizeSuccess();
      if (repairOwner) return err('Saved account credentials were repaired. Restart Cindy Host to return to this account, then switch to the local space again if you still want it.');
      if (startup.mode === 'local') {
        try {
          const unchanged = () => {
            if (hasLocalModeTransition(userDataDir) || sessionStat() !== startup.stat)
              throw new Error('Startup mode changed while signing in');
          };
          persistHostSessionMode(userDataDir, lease, 'cloud', unchanged);
        } catch {
          err('Signed in, but the startup mode could not be updated. If Cindy Host still opens the local space after a restart, sign in again.');
        }
      } else if (startup.mode === undefined) {
        err('Signed in, but the startup mode could not be updated. If Cindy Host still opens the local space after a restart, sign in again.');
      } else {
        let switchedToLocal = false;
        try {
          switchedToLocal = hasLocalModeTransition(userDataDir) || readStartup().mode === 'local';
        } catch {
          err('Signed in, but could not check whether Cindy Host switched to the local space meanwhile. If Cindy Host opens the local space after a restart, sign in again.');
        }
        if (switchedToLocal) {
          err('Signed in, but Cindy Host switched to the local space meanwhile and stays in the local space. To use this account, stop Cindy Host and run cindy-host login again.');
        }
      }
    },
    authApiBaseUrl: endpoints.authApiBaseUrl,
    readSecret: label => readSecret(io, label),
    showChallenge: url => out(`Open this link on a device with a browser. After verification, paste the full address here, including #cindy-captcha=. Keep it private.\n${url}`),
    readCallbackAddress: noOpen && isInteractive(io)
      ? signal => readCallbackAddress(io, signal)
      : undefined,
    openBrowser: async (url, { port }) => {
      out(organization
        ? noOpen
          ? 'Open the following Cindy login page on a device with a browser.'
          : 'Opening the Cindy login page in your browser…'
        : noOpen
          ? 'Complete verification in your browser. Open the Cindy sign-in link below on a device with a browser.'
          : 'Complete verification in your browser. Opening the Cindy sign-in page…');
      out(`If it does not open, visit:\n${url}`);
      if (!noOpen) out('To use a browser on another device, run login again with --no-open.');
      else if (isInteractive(io)) {
        out(`If that browser is on another device, its last page will not load. Copy the full address (it starts with http://127.0.0.1:${port}/) and paste it here within 60 seconds.`
          + '\nPaste it only into this terminal. Never send it to anyone: it signs in to your account.');
      } else {
        out(`The browser returns to 127.0.0.1:${port} on this computer. To use a browser on another device, run login in an interactive terminal, `
          + `or forward the port first: ssh -L ${port}:127.0.0.1:${port} <this computer>`);
      }
      if (!noOpen) {
        try { await openInSystemBrowser(url); }
        catch { err('The browser could not open automatically. Open the link above; login is still waiting.'); }
      }
    },
    method,
    choosePersonalMethod: !organization && !cloudGuest && !method
      ? (methods) => choosePersonalLoginMethod(methods, io, out)
      : undefined,
    onSignedIn: async (token) => {
      if (!endpoints.deviceLinkApiBaseUrl) return;
      let status;
      try { status = await readHostProcessStatus(userDataDir); }
      catch {
        err('This computer could not register with remote connections now; start Cindy Host and try signing in again if it stays unavailable.');
        return;
      }
      if (status.running !== false) return;
      let registration = 'failed';
      try {
        registration = await restoreDeviceLinkRegistration({ apiBaseUrl: endpoints.deviceLinkApiBaseUrl, token,
          version: hostRuntimeLayout().version });
      } catch { }
      if (registration !== 'registered') err('This computer could not register with remote connections now; start Cindy Host and try signing in again if it stays unavailable.');
    },
  });
  if (cloudGuest) await markCloudGuestSaved(cloudGuest.guest, guestStore);
  out(`Signed in (${result.realm}). Cindy host will reuse this login on restart.`);
  if (running.running === true) {
    out('This sign-in takes effect after Cindy Host restarts. As a systemd user service: '
      + 'systemctl --user restart cindy-host. Otherwise: cindy-host stop, then start cindy-host again.');
  }
  if (process.env.CINDY_HOST_DATA_DIR?.trim()) {
    err(`Profile: ${userDataDir}`);
  }
  return result;
}
