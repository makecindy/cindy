
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import {
  createBrowserControlRuntime,
  browserUploadDirectory,
  setBrowserControlRuntimeConfig,
  setBrowserLaunchDisplayEnvProvider,
  type BrowserLaunchDisplayEnv,
  type BrowserProxyRoute,
  type BrowserControlRuntime,
} from '@cindy/browser-control-runtime';

import type { BrowserMcpDeps } from '@cindy/mcps';

import { createLogger } from '../logger.js';
import { createRecipeFileBroker } from './browser-backend/rsb-webview-upload-policy.js';
import {
  userBrowserCapabilities,
  UserBrowserBackend,
  type UserBrowserPageControl,
  type UserBrowserBackendOptions,
} from './browser-backend/user-browser-backend.js';
import { artifactSessionRoot } from './browser-backend/rsb-webview-artifacts.js';
import {
  extractBrowserAvailability,
  resolveBrowserAvailability,
  type BrowserAvailability,
} from './browser-availability.js';
import { browserExperienceStore } from '../browser-recipes/experience.js';
import {
  buildManagedConfig,
  MANAGED_CDP_PORT,
  MANAGED_PROFILE,
  managedBrowserGuardIdentity,
  type ManagedBrowserConfigOptions,
} from './browser-managed-config.js';
import {
  assertManagedBrowserStopped,
  managedBrowserNeedsStopFromStatus,
  cleanupCopiedLoginsThen,
  RealProfileError,
  createBrowserProfileLifecycleQueue,
  managedConfigPatchBeforeStop,
  FOREIGN_AGENT_BROWSER_ERROR,
  isRealProfileError,
  listInstalledChromium,
  probeOsSourceProfileReadAccess,
  readCopiedLoginsCdpPort,
  resolveSourceBrowserFromOs,
  resolveSourceBrowserFromOsAsync,
  wrapRuntimeWithRealProfile,
  wrapRuntimeWithProfileLifecycleQueue,
  activeManagedProfileName,
} from './browser-real-profile/index.js';
import { createBrowserBackendIpcHandlers } from './browser-backend/settings-ipc.js';
import {
  readCdpBrowserCommandLine,
  terminateManagedChromePortOwner,
  windowsChromeProcessControl,
} from './browser-backend/proxy-auth.js';
import {
  createUserBrowserLauncher,
  openExtensionStoreInUserBrowser,
} from './browser-backend/open-extension-store.js';
import { ExternalLinkHandoff } from './browser-backend/external-link-handoff.js';
import { resolveBrowserScreenshot } from './browserScreenshotResolver.js';
import { compressInlineImage } from './inlineImageCompressor.js';
import { raiseAgentBrowserWindow } from './raise-agent-browser-window.js';
import { hasSecretPages, isSecretPage } from '../input-handoff/secretTaint.js';
import {
  BrowserOpenForLoginError,
  browserOpenForLoginErrorCodeFromData,
} from '../../shared/browserBackend.js';

export { extractBrowserAvailability, type BrowserAvailability } from './browser-availability.js';
import { BrowserBackendController, resolveBackendProfile } from './browser-backend/controller.js';
import { BrowserBackendHealthService } from './browser-backend/health-service.js';
import { ExternalChromeBackend } from './browser-backend/external-chrome-backend.js';
import type { BackendKind, BrowserBackend, BrowserBackendCallOptions } from './browser-backend/types.js';
import type { createBrowserBackendSettingsStore } from '../browser-backend-settings-store.js';
import type { createUserRecipeLoader, UserRecipesResult } from '../browser-recipes/loader.js';
import type { createUserRecipeWriter, WriteUserRecipeResult } from '../browser-recipes/writer.js';

export type { BrowserLaunchDisplayEnv };

export interface BrowserRuntimePorts {
  tempDir(): string;
  deviceName(): string;
  managedLaunch?: Pick<ManagedBrowserConfigOptions, 'cdpPort' | 'executablePath' | 'headless' | 'useMockKeychain'>;
  settings: ReturnType<typeof createBrowserBackendSettingsStore>;
  recipes: ReturnType<typeof createUserRecipeLoader> & ReturnType<typeof createUserRecipeWriter>;
  secretIo: { readStrict(key: string): string | null; write(key: string, value: string): boolean };
  createEmbeddedBackend(resolveUploadRoots: (sessionId: string) => Promise<string[]>): BrowserBackend;
  getLaunchDisplayEnv?: () => BrowserLaunchDisplayEnv | null;
}
export async function openManagedBrowserForLogin(
  externalBackend: {
    call: (
      request: Parameters<BrowserControlRuntime['call']>[0],
      options?: BrowserBackendCallOptions,
    ) => ReturnType<BrowserControlRuntime['call']>;
  },
  options?: { assertBeforeStart?: () => void },
): Promise<void> {
  options?.assertBeforeStart?.();
  const status = await externalBackend.call({ action: 'status' }).catch(() => {
    throw new BrowserOpenForLoginError('BROWSER_STATUS_UNAVAILABLE');
  });
  if (!status.ok) {
    if (status.message === FOREIGN_AGENT_BROWSER_ERROR || status.message?.includes('Another Cindy')) {
      throw new Error(FOREIGN_AGENT_BROWSER_ERROR);
    }
    throw new BrowserOpenForLoginError('BROWSER_STATUS_UNAVAILABLE');
  }
  const running = (status.data as { running?: unknown } | undefined)?.running;
  if (running !== true && running !== false) {
    throw new BrowserOpenForLoginError('BROWSER_STATUS_UNAVAILABLE');
  }
  const proxyMode = (status.data as { proxy?: { mode?: unknown } } | undefined)?.proxy?.mode;
  if (!running || proxyMode === 'unknown') {
    options?.assertBeforeStart?.();
    const started = await externalBackend.call(
      { action: 'start' },
      options?.assertBeforeStart ? { assertBeforeStart: options.assertBeforeStart } : undefined,
    );
    if (!started.ok) {
      const reason = browserOpenForLoginErrorCodeFromData(started.data);
      if (reason) throw new BrowserOpenForLoginError(reason);
      if (
        started.message === FOREIGN_AGENT_BROWSER_ERROR ||
        started.message?.includes('Another Cindy')
      ) {
        throw new BrowserOpenForLoginError(FOREIGN_AGENT_BROWSER_ERROR);
      }
      throw new Error('Agent browser failed to start.');
    }
  }
  options?.assertBeforeStart?.();
  await raiseAgentBrowserWindow(externalBackend);
}

export function createBrowserRuntime(ports: BrowserRuntimePorts) {
if (ports.getLaunchDisplayEnv) {
  setBrowserLaunchDisplayEnvProvider(ports.getLaunchDisplayEnv);
}
const app = { getPath: (_: 'temp') => ports.tempDir() };
const genericOAuthSecretIo = ports.secretIo;
const { readBrowserBackendSettings, readBrowserBackendSettingsState, writeBrowserBackendKind, writeBrowserUseRealProfile, resetBrowserBackendSettings } = ports.settings;
const { loadUserBrowserRecipes, userRecipesDir, writeUserRecipe } = ports.recipes;
const managedLaunch = ports.managedLaunch ?? {};
const managedPort = managedLaunch.cdpPort ?? MANAGED_CDP_PORT;
let currentRsbBackend: BrowserBackend | null = null;
const createRsbBackend = () =>
  (currentRsbBackend = ports.createEmbeddedBackend(id => resolveSessionUploadRoots(id)));


const logger = createLogger('mcp/cindy_browser');

const LEGACY_MANAGED_PROFILE = 'XDMaker';

function healLegacyManagedProfileDir(): void {
  const runtimeDir = process.env.XDT_BROWSER_RUNTIME_DIR;
  if (!runtimeDir) return;
  try {
    const legacy = nodePath.join(runtimeDir, 'browser', LEGACY_MANAGED_PROFILE);
    const current = nodePath.join(runtimeDir, 'browser', MANAGED_PROFILE);
    if (fs.existsSync(legacy) && !fs.existsSync(current)) {
      fs.renameSync(legacy, current);
      logger.info(
        `managed profile dir renamed in place: ${LEGACY_MANAGED_PROFILE} -> ${MANAGED_PROFILE}`,
      );
    }
  } catch (err) {
    logger.warn(`managed profile dir rename failed (fresh profile will be used): ${String(err)}`);
  }
}
healLegacyManagedProfileDir();

function realProfileRuntimeDir(): string {
  return process.env.XDT_BROWSER_RUNTIME_DIR ?? '';
}

const browserRuntimeLogSink = (
  level: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal',
  scope: string,
  args: unknown[],
) => {
  const hostLevel = level === 'trace' ? 'debug' : level === 'fatal' ? 'error' : level;
  const fn = (logger[hostLevel] ?? logger.info).bind(logger);
  fn(`[${scope}]`, ...args);
};

let lastProxyLaunch: {
  proxyServer?: string;
  proxyAllowedHostnames?: readonly string[];
} = {};

let lastManagedIdentity = {
  useRealProfile: false,
  cdpPort: managedPort,
};

function rememberManagedIdentity(opts: ManagedBrowserConfigOptions): void {
  if (typeof opts.useRealProfile === 'boolean') {
    lastManagedIdentity.useRealProfile = opts.useRealProfile;
    if (!opts.useRealProfile && opts.cdpPort === undefined) {
      lastManagedIdentity.cdpPort = managedPort;
    }
  }
  if (typeof opts.cdpPort === 'number') {
    lastManagedIdentity.cdpPort = opts.cdpPort;
  }
}

function currentGuardIdentity(): { cdpHttpUrl: string; managedUserDataDir?: string } {
  const runtimeDir = realProfileRuntimeDir();
  if (!runtimeDir) {
    return { cdpHttpUrl: `http://127.0.0.1:${lastManagedIdentity.cdpPort}` };
  }
  return managedBrowserGuardIdentity({
    runtimeDir,
    useRealProfile: lastManagedIdentity.useRealProfile,
    cdpPort: lastManagedIdentity.cdpPort,
  });
}

function applyManagedConfig(opts: ManagedBrowserConfigOptions): void {
  if ('proxyServer' in opts || 'proxyAllowedHostnames' in opts) {
    lastProxyLaunch = {
      proxyServer: opts.proxyServer,
      proxyAllowedHostnames: opts.proxyAllowedHostnames,
    };
  }
  const merged = { ...managedLaunch, ...lastProxyLaunch, ...opts };
  rememberManagedIdentity(merged);
  setBrowserControlRuntimeConfig(buildManagedConfig(merged));
}

function currentRealProfileLaunchOpts(): {
  useRealProfile: boolean;
  cdpPort?: number;
} {
  const useRealProfile = readBrowserBackendSettings().useRealProfile === true;
  const remembered = useRealProfile ? readCopiedLoginsCdpPort(realProfileRuntimeDir()) : null;
  return {
    useRealProfile,
    ...(remembered ? { cdpPort: remembered } : {}),
  };
}

function getManagedBrowserIdentity(): {
  cdpPort: number;
  cdpHttpUrl: string;
  managedUserDataDir?: string;
  useRealProfile: boolean;
} {
  const guard = currentGuardIdentity();
  const parsedPort = Number(new URL(guard.cdpHttpUrl).port);
  return {
    cdpPort: Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : lastManagedIdentity.cdpPort,
    cdpHttpUrl: guard.cdpHttpUrl,
    ...(guard.managedUserDataDir ? { managedUserDataDir: guard.managedUserDataDir } : {}),
    useRealProfile: lastManagedIdentity.useRealProfile,
  };
}

function wrapManagedRuntime(inner: BrowserControlRuntime) {
  return wrapRuntimeWithRealProfile(inner, {
    isolatedCdpPort: managedPort,
    isEnabled: () => readBrowserBackendSettings().useRealProfile,
    getRuntimeDir: realProfileRuntimeDir,
    applyConfig: (opts) => {
      applyManagedConfig({ ...lastProxyLaunch, ...opts });
    },
  });
}

function createManagedRuntime(route: BrowserProxyRoute): BrowserControlRuntime {
  lastProxyLaunch = {
    proxyServer: route.mode === 'proxied' ? route.server : undefined,
    proxyAllowedHostnames: route.allowedHostnames,
  };
  const merged = {
    ...managedLaunch,
    ...currentRealProfileLaunchOpts(),
    ...lastProxyLaunch,
  };
  rememberManagedIdentity(merged);
  return wrapManagedRuntime(
    createBrowserControlRuntime({
      config: buildManagedConfig(merged),
      logSink: browserRuntimeLogSink,
      windowsChromeProcessControl,
    }),
  ) as BrowserControlRuntime;
}

const initialUseRealProfile = readBrowserBackendSettings().useRealProfile;
const rememberedCopiedLoginsCdpPort = initialUseRealProfile
  ? readCopiedLoginsCdpPort(realProfileRuntimeDir())
  : null;
lastManagedIdentity = {
  useRealProfile: initialUseRealProfile === true,
  cdpPort: rememberedCopiedLoginsCdpPort ?? managedPort,
};

const directBrowserRuntime = createBrowserControlRuntime({
  config: buildManagedConfig({
    ...managedLaunch,
    proxyServer: undefined,
    useRealProfile: initialUseRealProfile,
    ...(rememberedCopiedLoginsCdpPort ? { cdpPort: rememberedCopiedLoginsCdpPort } : {}),
  }),
  logSink: browserRuntimeLogSink,
  windowsChromeProcessControl,
});

const externalChromeBackend = new ExternalChromeBackend(
  wrapManagedRuntime(directBrowserRuntime),
  logger,
  {
    createRuntime: createManagedRuntime,
    cdpHttpUrl: () => currentGuardIdentity().cdpHttpUrl,
    managedUserDataDir: () => currentGuardIdentity().managedUserDataDir,
    managedProfileName: () => activeManagedProfileName(readBrowserBackendSettings().useRealProfile),
    terminateManagedPortOwner: async ({ cdpHttpUrl, cdpPort, userDataDir }) =>
      await terminateManagedChromePortOwner({
        cdpHttpUrl,
        cdpPort,
        userDataDir,
        logger,
      }),
    ...(process.platform === 'darwin'
      ? {
          createLinkHandoff: (isAgentOpeningTab: () => boolean) => new ExternalLinkHandoff({
            cdpHttpUrl: () => currentGuardIdentity().cdpHttpUrl,
            managedUserDataDir: () => currentGuardIdentity().managedUserDataDir,
            isAgentOpeningTab,
            logger,
          }),
        }
      : {}),
  },
);

const browserProfileLifecycleQueue = createBrowserProfileLifecycleQueue();
const externalBackend: BrowserBackend = {
  kind: 'external',
  activate: () => externalChromeBackend.activate(),
  call: wrapRuntimeWithProfileLifecycleQueue(externalChromeBackend, browserProfileLifecycleQueue).call,
  dispose: () => browserProfileLifecycleQueue.run(() => externalChromeBackend.dispose()),
};

type SessionUploadRootResolver = (sessionId: string) => Promise<string[]>;

let resolveSessionUploadRoots: SessionUploadRootResolver = async () => [];

function setBrowserSessionUploadRootResolver(resolver: SessionUploadRootResolver): void {
  resolveSessionUploadRoots = resolver;
}

const initialKind = readBrowserBackendSettings().kind;

let userBrowserPageControlProvider: () => UserBrowserPageControl | null = () => null;

let userBrowserUnavailableReason: UserBrowserBackendOptions['getUnavailableReason'];
function setUserBrowserPageControlProvider(
  provider: () => UserBrowserPageControl | null,
  unavailableReason?: UserBrowserBackendOptions['getUnavailableReason'],
): void {
  userBrowserPageControlProvider = provider;
  userBrowserUnavailableReason = unavailableReason;
}

let currentUserBrowserBackend: UserBrowserBackend | null = null;
function clearUserBrowserMarksForSession(sessionId: string): void {
  if (backendController.kind === 'user-browser') {
    void currentUserBrowserBackend?.clearSessionMarks(sessionId).catch(() => undefined);
    return;
  }
  if (backendController.kind === 'rsb-webview') {
    void Promise.resolve(currentRsbBackend?.clearSessionMarks?.(sessionId)).catch(() => undefined);
  }
}

function clearEmbeddedBrowserMarksForSession(sessionId: string): void {
  if (backendController.kind !== 'rsb-webview') return;
  void Promise.resolve(currentRsbBackend?.clearSessionMarks?.(sessionId)).catch(() => undefined);
}

function createUserBrowserBackend(): UserBrowserBackend {
  return (currentUserBrowserBackend = new UserBrowserBackend({
    getPageControl: () => userBrowserPageControlProvider(),
    getLauncher: control => createUserBrowserLauncher(control.bridge),
    getUnavailableReason: () => userBrowserUnavailableReason?.() ?? 'plugin-missing',
    getDeviceName: () => ports.deviceName(),
    resolveUploadRoots: async (sessionId) => [
      artifactSessionRoot(nodePath.join(app.getPath('temp'), 'cindy-browser-artifacts'), sessionId),
      ...(await resolveSessionUploadRoots(sessionId)),
    ],
    logger,
  }));
}

const backendController = new BrowserBackendController({
  initialKind,
  externalBackend,
  createRsbBackend,
  createUserBrowserBackend,
  persistKind: writeBrowserBackendKind,
  logger,
});
const browserBackendHealthService = new BrowserBackendHealthService(
  backendController,
  logger,
  () => listInstalledChromium({ platform: process.platform, home: os.homedir() }).length > 0,
);

async function setActiveBrowserBackendKind(kind: BackendKind): Promise<void> {
  await backendController.setKind(kind);
}

async function managedPortHeldByAnotherCindy(): Promise<boolean> {
  const runtimeDir = realProfileRuntimeDir();
  if (!runtimeDir) return false;
  const commandLine = await readCdpBrowserCommandLine(currentGuardIdentity().cdpHttpUrl).catch(
    () => null,
  );
  return commandLine !== null && !commandLine.includes(`--user-data-dir=${runtimeDir}${nodePath.sep}`);
}

function commitHostBrowserBackendKind(kind: BackendKind, persist: () => Promise<void>): Promise<boolean> {
  return backendController.setKind(kind, persist);
}

async function stopExternalRuntimeIfUsed(): Promise<void> {
  const useRealProfile = readBrowserBackendSettings().useRealProfile;
  const patch = managedConfigPatchBeforeStop({
    rememberedCdpPort: useRealProfile ? readCopiedLoginsCdpPort(realProfileRuntimeDir()) : null,
  });
  if (patch) {
    applyManagedConfig({ ...lastProxyLaunch, ...patch });
  }
  const status = await externalChromeBackend.call({ action: 'status' }).catch(() => {
    throw new RealProfileError('BROWSER_STATUS_UNAVAILABLE', 'The agent browser status request failed.');
  });
  managedBrowserNeedsStopFromStatus(status);
  const stop = await externalChromeBackend.call({ action: 'stop' }).catch(() => null);
  try {
    assertManagedBrowserStopped({ status, stop });
  } catch (err) {
    if (isRealProfileError(err) && err.code === 'STOP_FAILED' && (await managedPortHeldByAnotherCindy())) {
      throw new RealProfileError(
        'FOREIGN_AGENT_BROWSER',
        'Another Cindy is using the agent browser port, so copied logins cannot be changed now.',
      );
    }
    throw err;
  }
  if (!stop?.ok) {
    throw new RealProfileError(
      'STOP_FAILED',
      'Could not stop the agent browser before changing copied logins.',
    );
  }
}

async function applyBrowserUseRealProfile(enabled: boolean): Promise<boolean> {
  await stopExternalRuntimeIfUsed();
  if (!enabled) {
    cleanupCopiedLoginsThen(realProfileRuntimeDir(), () => {
      writeBrowserUseRealProfile(false);
    });
  } else {
    writeBrowserUseRealProfile(true);
  }
  applyManagedConfig({ ...lastProxyLaunch, useRealProfile: enabled });
  return readBrowserBackendSettings().useRealProfile;
}

function setBrowserUseRealProfile(enabled: boolean): Promise<boolean> {
  return backendController.runLifecycle(() =>
    browserProfileLifecycleQueue.run(() => applyBrowserUseRealProfile(enabled)),
  );
}

function browserRecipeSecretId(key: string): string {
  if (!['spotify', 'xiaoyuzhou'].includes(key)) throw new Error('Unknown browser recipe credential');
  return `browser-recipe-${key}`;
}

function getBrowserMcpDeps(): {
  experienceStore: NonNullable<BrowserMcpDeps['experienceStore']>;
  getRuntime(): BrowserControlRuntime;
  resolveProfile: NonNullable<BrowserMcpDeps['resolveProfile']>;
  getBackendScope: NonNullable<BrowserMcpDeps['getBackendScope']>;
  getBackendKind: NonNullable<BrowserMcpDeps['getBackendKind']>;
  resolveScreenshot: NonNullable<BrowserMcpDeps['resolveScreenshot']>;
  compressInlineImage: NonNullable<BrowserMcpDeps['compressInlineImage']>;
  setBackend(kind: BackendKind): Promise<BackendKind>;
  supportsResourceDownloads(): boolean;
  supportsSemanticQueries(): boolean;
  backendCapabilities: NonNullable<BrowserMcpDeps['backendCapabilities']>;
  logger: typeof logger;
  getUserRecipes(): Promise<UserRecipesResult>;
  saveUserRecipe(input: Parameters<typeof writeUserRecipe>[0]): Promise<WriteUserRecipeResult>;
  recipeSecrets: { read(key: string): string | null; write(key: string, value: string): boolean };
  recipeFiles: NonNullable<BrowserMcpDeps['recipeFiles']>;
  pageReadsRestricted(target: { profile?: string; targetId?: string }): Promise<boolean>;
} {
  return {
    experienceStore: browserExperienceStore(userRecipesDir()),
    recipeFiles: async (sessionId) => {
      const sessionRoots = sessionId ? await resolveSessionUploadRoots(sessionId) : [];
      const roots = sessionId ? [
        artifactSessionRoot(nodePath.join(app.getPath('temp'), 'cindy-browser-artifacts'), sessionId),
        ...sessionRoots,
      ] : [];
      return createRecipeFileBroker(roots, sessionRoots, sessionId ? (backendController.kind === 'external'
        ? artifactSessionRoot(browserUploadDirectory, sessionId) : roots[0]) : undefined);
    },
    recipeSecrets: {
      read: (key) => genericOAuthSecretIo.readStrict(browserRecipeSecretId(key)),
      write: (key, value) => genericOAuthSecretIo.write(browserRecipeSecretId(key), value),
    },
    setBackend: async (kind) => {
      await setActiveBrowserBackendKind(kind);
      return backendController.getCurrentBackendKind();
    },
    getUserRecipes: () => loadUserBrowserRecipes(),
    saveUserRecipe: (input) => writeUserRecipe(input),
    getRuntime: () => backendController,
    resolveProfile: (profile) => resolveBackendProfile(backendController.kind, profile, () =>
      activeManagedProfileName(readBrowserBackendSettings().useRealProfile)),
    getBackendScope: () => backendController.getBackendScope(),
    getBackendKind: () => backendController.getCurrentBackendKind(),
    resolveScreenshot: (result) =>
      resolveBrowserScreenshot(result, {
        runtimeDir: process.env.XDT_BROWSER_RUNTIME_DIR,
      }),
    compressInlineImage,
    supportsResourceDownloads: () => backendController.kind === 'rsb-webview',
    supportsSemanticQueries: () => backendController.kind === 'rsb-webview',
    backendCapabilities: () =>
      backendController.kind === 'user-browser' ? userBrowserCapabilities(userBrowserPageControlProvider()) : {},
    pageReadsRestricted: async ({ profile, targetId }) => {
      if (!hasSecretPages()) return false;
      const listed = await backendController.call({ action: 'tabs', ...(profile ? { profile } : {}) });
      if (!listed.ok) return true;
      const tabs = (listed.data as { tabs?: Array<Record<string, unknown>> } | undefined)?.tabs ?? [];
      const named = targetId
        ? tabs.filter(
            (tab) =>
              tab.targetId === targetId ||
              tab.tabId === targetId ||
              tab.suggestedTargetId === targetId ||
              tab.label === targetId ||
              (typeof tab.targetId === 'string' && tab.targetId.startsWith(targetId)),
          )
        : [];
      if (targetId && named.length === 0) return true;
      return (targetId ? named : tabs).some((tab) => typeof tab.url === 'string' && isSecretPage(tab.url));
    },
    logger,
  };
}

async function getBrowserAvailability(): Promise<BrowserAvailability> {
  const res = await externalBackend.call({ action: 'status' });
  if (!res.ok) throw new Error('BROWSER_STATUS_FAILED');
  const useRealProfile = readBrowserBackendSettings().useRealProfile === true;
  return resolveBrowserAvailability(res.data, {
    useRealProfile,
    resolveRealProfileSource: () => resolveSourceBrowserFromOsAsync().catch(() => null),
  });
}

function getActiveBrowserBackendKind(): BackendKind {
  return backendController.getCurrentBackendKind();
}

function recoverActiveBrowserBackend() {
  return browserBackendHealthService.recover();
}

function getBrowserBackendHealth() {
  return browserBackendHealthService.getHealth();
}

function createBrowserSettingsHandlers<Event>(assertTrusted: (event: Event) => void) {

  return createBrowserBackendIpcHandlers<Event>({
    assertTrusted,
    getState: () => {
      const state = readBrowserBackendSettingsState();
      return {
        active: backendController.getCurrentBackendKind(),
        systemDefault: state.defaults.kind,
        isOverride: state.customizedKeys.includes('kind'),
        useRealProfile: state.value.useRealProfile,
      };
    },
    setKind: async (kind) => {
      await setActiveBrowserBackendKind(kind);
      return backendController.getCurrentBackendKind();
    },
    setUseRealProfile: async (enabled) => {
      return setBrowserUseRealProfile(enabled);
    },
    reset: async () => {
      await backendController.setKind(
        readBrowserBackendSettingsState().defaults.kind,
        () => browserProfileLifecycleQueue.run(async () => {
          if (readBrowserBackendSettings().useRealProfile) {
            await applyBrowserUseRealProfile(false);
          }
          resetBrowserBackendSettings();
        }),
      );
      return backendController.getCurrentBackendKind();
    },
    getHealth: getBrowserBackendHealth,
    recover: recoverActiveBrowserBackend,
    probeSourceRead: () => probeOsSourceProfileReadAccess(),
    openExtensionStore: () =>
      openExtensionStoreInUserBrowser({ resolveBrowser: () => resolveSourceBrowserFromOs() }),
  });
}


async function openBrowserForLogin(options?: { assertBeforeStart?: () => void }): Promise<void> {
  return openManagedBrowserForLogin(externalBackend, options);
}

function disposeBrowserRuntime(): Promise<void> {
  externalChromeBackend.beginQuiescence();
  return backendController.dispose().finally(() => externalBackend.dispose());
}
return { setBrowserSessionUploadRootResolver, setUserBrowserPageControlProvider, clearUserBrowserMarksForSession, clearEmbeddedBrowserMarksForSession, setActiveBrowserBackendKind, setBrowserUseRealProfile, getBrowserMcpDeps, getBrowserAvailability, getActiveBrowserBackendKind, getManagedBrowserIdentity, recoverActiveBrowserBackend, getBrowserBackendHealth, createBrowserSettingsHandlers, openBrowserForLogin, disposeBrowserRuntime, commitHostBrowserBackendKind };
}
