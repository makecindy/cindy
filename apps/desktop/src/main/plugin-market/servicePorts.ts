import type { PluginMarketApi } from './api.js';
import type { GhostManager } from '../cindy-brain/GhostManager.js';
import type { AuthState } from '../authManager.js';
import { throwIpcError } from '../utils/ipcValidate.js';

type Brain = typeof import('../cindy-brain/index.js');
type MarketAuth = Pick<AuthState, 'isAuthenticated' | 'mode' | 'dataOwnerId' | 'ownerGeneration'> & {
  user: Pick<NonNullable<AuthState['user']>, 'membershipKind' | 'orgId' | 'orgSlug'> | null;
};

type DesktopEffects = Pick<Brain,
  'confirmLegacyLibraryReattach' | 'hasAdditionalGhostActivity' | 'hasPendingGhostCalls' |
  'hasRunningGhostCindyWork' | 'hasRunningGhostErrand' | 'installOrUpdateMarketGhostPackage' |
  'isBuiltinGhostRemovedByUser' | 'refreshPluginUsageBindings' | 'republishGhostRoster' | 'uninstallGhostAndCleanup'
> & Pick<typeof import('./install.js'), 'packCustomMarketPlugin' | 'commitCustomMarketPlugin'> & {
  tempRoot(): string;
  selectDirectory(options: { properties: ['openDirectory']; defaultPath?: string }): Promise<{ canceled: boolean; filePaths: string[] }>;
  downloadVerifiedPlugin: typeof import('./download.js').downloadVerifiedPlugin;
  capturePluginUsageOperationReporter: typeof import('../plugin-usage/current.js').capturePluginUsageOperationReporter;
};

export interface PluginMarketServicePorts {
  beginAttentionDiscovery?: () => number | undefined;
  onAttentionAvailability?: import('./service.js').PluginMarketService['noteAttentionAvailability'];
  getAuthState(): MarketAuth;
  getAccessToken(): string | null;
  endpoint(): string;
  locale: typeof import('../i18n.desktop.js').getResolvedMainLocale;
  getGhostManager(): GhostManager;
  readInitializedGhostUninstallRoster: Brain['readInitializedGhostUninstallRoster'];
  isGhostAvailableForActiveSession: Brain['isGhostAvailableForActiveSession'];
  builtinSeedYieldsToStoreVersion: Brain['builtinSeedYieldsToStoreVersion'];
  defaultInstallSubject: typeof import('./defaultInstallSubject.js').defaultInstallSubject;
  readonly desktopEffects?: Readonly<DesktopEffects>;
}

type DesktopFactory = {
  createApi(): PluginMarketApi;
  ports(): PluginMarketServicePorts & { desktopEffects: DesktopEffects };
};

let desktop: DesktopFactory | undefined;

export function installDesktopMarketFactory(factory: DesktopFactory): void {
  if (desktop) throwIpcError('PRECONDITION_FAILED', 'Desktop plugin market is already configured');
  desktop = Object.freeze({ ...factory });
}

export function desktopMarketFactory(): DesktopFactory {
  if (!desktop) throwIpcError('PRECONDITION_FAILED', 'Desktop plugin market is not configured');
  return desktop;
}

export function requireDesktopEffects(ports: PluginMarketServicePorts): Readonly<DesktopEffects> {
  if (!ports.desktopEffects) throwIpcError('UNSUPPORTED_CAPABILITY', 'Desktop plugin market operation unavailable');
  return ports.desktopEffects;
}
