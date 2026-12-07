import '../downloader/transport.desktop.js';
import { readGithubAppToken, onGithubAppAuthorizationChanged } from './githubAppAuthorization.desktop.js';
import { githubInstallationAccess } from './githubInstallationAccess.js';
import path from 'node:path';
import { createGithubStar } from './githubStar.js';
import { app, BrowserWindow, ipcMain } from 'electron';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { configureManagedGhRoot, exposeInstalledManagedGh, exposeManagedGhOnPath } from './ghBinary.js';
import { checkGhBinary, createGithubSetup, type GithubDeviceFlowResult, type GithubSetup } from './githubSetup.js';
import { ghArtifact, GH_VERSION } from './ghArtifact.js';
import { installTool } from '../managed-tools/installer.js';
import { getSharedGhCliTokenSource } from './ghCliTokenSource.js';
import { githubConnection } from './githubConnection.js';
import { readGhostSecret } from '../secrets/providerSecretStore.js';
import {
  createPluginLogicalIdentity,
  pluginInstallStoragePart,
  pluginNewInstallRelId,
} from '../../shared/pluginIdentity.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { getActiveAppSession, activeOwnerScopeKey, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../appSessionState.js';
import { getGhostSetupChangeBus } from '../cindy-brain/ghostSetupChangeBus.js';
import { getDeepLinkMainWindow } from '../deepLink.js';
import { isSecondaryAppWindow } from '../secondary-windows.js';
import {
  normalizeGithubOrganization,
  parseGithubSetupStartOptions,
  type GithubConnectionState,
  type GithubSetupOpenRequest,
  type GithubSetupStartOptions,
} from '../../shared/githubSetup.js';

export const GITHUB_SETUP_OPEN_CHANNEL = 'git-context:github-setup:open';

let activeSetup: GithubSetup | null = null;

const cindyGithubRootInstance = () => pluginInstallStoragePart(
  pluginNewInstallRelId(createPluginLogicalIdentity(null, 'cindy-github')),
);

function readGithubPluginToken(): string | null {
  return readGhostSecret(cindyGithubRootInstance(), 'github_pat') ?? readGhostSecret('cindy-github', 'github_pat');
}

/** Host-only credential for actions the user invokes with their local GitHub sign-in. */
export async function readLocalGithubToken(): Promise<string | null> {
  const owner = activeOwnerScopeKey();
  const source = getSharedGhCliTokenSource();
  source.invalidate();
  const token = await source.readToken();
  if (owner !== activeOwnerScopeKey()) return null;
  if (token) return token;
  const appToken = await readGithubAppToken().catch(() => null);
  if (owner !== activeOwnerScopeKey()) return null;
  return appToken ?? readGithubPluginToken();
}

/**
 * This computer's effective GitHub sign-in for the active owner: gh first, then the fallback token the
 * requested plugin would actually use (`fallback`: its installed instance and declared secret key; the
 * GitHub plugin's own token when omitted).
 */
export async function readGithubConnection(
  fallback?: { instanceId: string; key: string },
): Promise<GithubConnectionState> {
  const owner = activeOwnerScopeKey();
  const source = getSharedGhCliTokenSource();
  source.invalidate();
  const gh = await source.readTokenDetailed();
  if (owner !== activeOwnerScopeKey()) return { status: 'missing' };
  const result = await githubConnection({
    readGh: async () => gh.ok ? gh.token : null,
    readFallback: () =>
      owner !== activeOwnerScopeKey()
        ? null
        : fallback
          ? readGhostSecret(fallback.instanceId, fallback.key)
          : readGithubPluginToken(),
    readApp: readGithubAppToken,
    fetch: outboundFetch,
  });
  if (owner !== activeOwnerScopeKey()) return { status: 'missing' };
  if (result.status === 'missing' && !gh.ok && (gh.reason === 'gh-timeout' || gh.reason === 'gh-exec-failed')) {
    return { status: 'network', source: 'gh-cli' };
  }
  return result;
}

/**
 * Open Cindy's own GitHub sign-in dialog in the window the user is looking at (or the main window),
 * but only a window that mounts the App (the main and secondary windows; detached sidebar windows run
 * their own entry and could not show it),
 * for a task that asked to connect a plugin signing in through this computer's GitHub login.
 * Does not take focus; returns false when no app window can show it.
 */
export function openGithubSignIn(request?: GithubSetupOpenRequest): boolean {
  const main = getDeepLinkMainWindow();
  const focused = BrowserWindow.getFocusedWindow();
  const win = focused && !focused.isDestroyed() && (focused === main || isSecondaryAppWindow(focused)) ? focused : main;
  if (!win || win.isDestroyed()) return false;
  const organization = normalizeGithubOrganization(request?.organization);
  const mode = request?.mode === 'refresh' ? 'refresh' : undefined;
  if (mode || organization) {
    win.webContents.send(GITHUB_SETUP_OPEN_CHANNEL, {
      ...(mode ? { mode } : {}),
      ...(organization ? { organization } : {}),
    });
  } else {
    win.webContents.send(GITHUB_SETUP_OPEN_CHANNEL);
  }
  return true;
}

/**
 * Start the shared host-owned GitHub CLI device flow without installing `gh` in the background,
 * and wait briefly for the public one-time device code so both Desktop and IM/remote channels can
 * present it immediately.
 */
export async function startGithubDeviceFlow(
  options?: GithubSetupStartOptions,
  signal?: AbortSignal,
): Promise<GithubDeviceFlowResult> {
  if (isAppSessionBoundaryPending() || signal?.aborted) return { status: 'cancelled' };
  return activeSetup?.startDeviceFlow(options, signal) ?? { status: 'unavailable' };
}

const connectedListeners = new Set<() => void>();
/**
 * Called whenever this computer's GitHub sign-in may have changed (Cindy's sign-in finished, the
 * GitHub plugin's token changed). Main-side waiters re-read the connection themselves.
 */
export function onGithubConnectionChanged(listener: () => void): () => void {
  connectedListeners.add(listener);
  return () => { connectedListeners.delete(listener); };
}

/** Local app UI only. These channels intentionally have no device-link grant:
 * authorizing this machine's GitHub identity is not a shared-task capability. */
export function registerGithubSetupIpc(invalidateStatuses: () => void): void {
  const root = path.join(app.getPath('userData'), 'managed-tools');
  configureManagedGhRoot(root);
  // A gh installed by onboarding in an earlier launch; a missing one stays missing.
  void exposeInstalledManagedGh().catch(() => undefined);
  const changed = () => {
    getSharedGhCliTokenSource().invalidate();
    invalidateStatuses();
    for (const listener of [...connectedListeners]) {
      try { listener(); } catch { /* a waiter's failure never blocks the sign-in */ }
    }
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('git-context:github-connected');
    }
  };
  let accessGeneration = 0;
  const stopAppChanges = onGithubAppAuthorizationChanged(() => { accessGeneration++; changed(); });
  const setup = createGithubSetup(changed, async (signal, update) => {
    const artifact = ghArtifact(process.platform, process.arch);
    if (!artifact) throw new Error('unsupported');
    const binary = await installTool({
      root,
      artifact,
      signal,
      onProgress: ({ status, download }) => update({ phase: status, percent: download.percent ?? undefined, download }),
      validate: (binary) => checkGhBinary(binary, GH_VERSION),
    });
    exposeManagedGhOnPath(root, binary);
    return binary;
  });
  activeSetup = setup;
  const stopOwnerChanges = onAppSessionInvalidated(() => { void setup.cancel(); });
  const star = createGithubStar({
    owner: () => getActiveAppSession().dataOwnerId ? activeOwnerScopeKey() : null,
    readToken: async () => {
      const owner = activeOwnerScopeKey();
      // `gh auth switch` happens outside Cindy: never act as a previously cached account.
      const source = getSharedGhCliTokenSource();
      source.invalidate();
      const token = await source.readToken();
      if (owner !== activeOwnerScopeKey()) return null;
      if (token) return token;
      // A temporary App refresh failure falls through to backup PAT instead of failing the action.
      const appToken = await readGithubAppToken().catch(() => null);
      if (owner !== activeOwnerScopeKey()) return null;
      return appToken ?? readGithubPluginToken();
    },
    fetch: outboundFetch,
  });
  const unsubscribes = ['cindy-github', cindyGithubRootInstance()].map(id => getGhostSetupChangeBus().subscribe(id, (event) => {
    if (event.source === 'secret') changed();
  }));
  const githubApp = async (action: 'status' | 'connect' | 'disconnect' | 'install') => {
    const { getScheduleWebhookHost } = await import('../scheduler-host/webhook/runtime.js');
    const host = getScheduleWebhookHost();
    if (!host) return { available: false };
    if (action === 'status') return host.githubStatus();
    if (action === 'disconnect') { await host.disconnectGithub(); return host.githubStatus(); }
    const owner = activeOwnerScopeKey();
    const url = action === 'connect' ? await host.connectGithub() : await host.installGithub();
    if (owner !== activeOwnerScopeKey()) throwIpcError('INVALID_PARAMS', 'Account changed');
    if (typeof url !== 'string') throwIpcError('INVALID_PARAMS', 'GitHub connection unavailable');
    const parsed = new URL(url);
    if (parsed.origin !== 'https://github.com' || parsed.username || parsed.password
      || !(parsed.pathname === '/login/oauth/authorize' || /^\/apps\/[a-z0-9-]+\/installations\/new$/.test(parsed.pathname))) {
      throwIpcError('INVALID_PARAMS', 'Invalid GitHub connection URL');
    }
    const { shell } = await import('electron');
    await shell.openExternal(parsed.toString());
    return { opened: true };
  };
  for (const [channel, handle] of [
    [
      'git-context:github-setup:connection',
      readGithubConnection,
    ],
    ['git-context:github-app:access', () => {
      const owner = activeOwnerScopeKey();
      const generation = accessGeneration;
      return githubInstallationAccess(readGithubAppToken, outboundFetch,
        () => owner === activeOwnerScopeKey() && generation === accessGeneration);
    }],
    ['git-context:github-app:status', () => githubApp('status')],
    ['git-context:github-app:connect', () => githubApp('connect')],
    ['git-context:github-app:install', () => githubApp('install')],
    ['git-context:github-app:disconnect', () => githubApp('disconnect')],
    ['git-context:github-star:check', star.check],
    ['git-context:github-star:add', star.star],
    ['git-context:github-setup:status', () => setup.snapshot()],
    ['git-context:github-setup:cancel', () => setup.cancel()],
  ] as const) {
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      assertTrustedAppRendererEvent(event);
      if (args.length) throwIpcError('INVALID_PARAMS', 'No arguments expected');
      return handle();
    });
  }
  ipcMain.handle('git-context:github-setup:start', (event, ...args: unknown[]) => {
    assertTrustedAppRendererEvent(event);
    if (isAppSessionBoundaryPending()) return { phase: 'cancelled' };
    if (args.length > 1) throwIpcError('INVALID_PARAMS', 'At most one setup options argument expected');
    if (args.length === 0 || args[0] === undefined) return setup.start();
    const parsed = parseGithubSetupStartOptions(args[0]);
    if (!parsed) throwIpcError('INVALID_PARAMS', 'Invalid GitHub setup options');
    return setup.start(parsed);
  });
  app.once('before-quit', () => {
    if (activeSetup === setup) activeSetup = null;
    stopAppChanges();
    stopOwnerChanges();
    unsubscribes.forEach(unsubscribe => unsubscribe());
    setup.cancel();
  });
}
