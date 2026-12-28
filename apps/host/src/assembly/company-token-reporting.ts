import path from 'node:path';
import {
  isAnalyticsReportingBuild,
  readCompanyTokenReportingPreferenceFromFile,
} from '../../../desktop/src/main/analyticsPreferenceStoreCore.js';
import { isAppSessionBoundaryPending, onAppSessionInvalidated } from '../../../desktop/src/main/appSessionState.js';
import { getPluginHarnessRegistry } from '../../../desktop/src/main/cindy-brain/pluginHarnesses.js';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { readByokInferenceBase } from '../../../desktop/src/main/model-access/byokCredentials.js';
import { effectiveXdGatewayBaseUrl } from '../../../desktop/src/main/model-access/effectiveEndpoint.js';
import {
  installCompanyUsageCapture,
  installExecutionReporting,
} from '../../../desktop/src/main/usage/companyTokenFacts.js';
import {
  createCompanyTokenReportingCore,
  type CompanyTokenReportingAuthState,
  type CompanyTokenReportingPorts,
} from '../../../desktop/src/main/usage/companyTokenReportingCore.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { readAuthEndpoints } from '../auth/endpoints.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';

const log = createLogger('host-company-token-reporting');

export type HostAnalyticsPreferenceListener = (personalAnalyticsAllowed: boolean, explicitEnabled?: boolean) => void;

export function createHostAnalyticsPreferenceNotifier() {
  const listeners = new Set<HostAnalyticsPreferenceListener>();
  return {
    subscribe(listener: HostAnalyticsPreferenceListener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    notify(personalAnalyticsAllowed: boolean, explicitEnabled?: boolean) {
      for (const listener of listeners) {
        try {
          listener(personalAnalyticsAllowed, explicitEnabled);
        } catch (error) {
          log.warn('company token reporting preference listener failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    },
  };
}

/**
 * Company reporting may write (and purge) the shared profile files only once this Host process has
 * verified it owns the profile. A queue hold reason, a detected Desktop, or a coexistence state that
 * was never checked keeps it suspended (`waiting-for-turns` is covered by the hold reason). This also
 * covers a signed-out Host that skipped the runtime/coexistence monitor: its 12h timer must not
 * purge Desktop's `company-token-outbox.json`.
 */
export function isHostProfileWriteBlocked(input: {
  holdReason: string | null | undefined;
  coexistenceState: string | null | undefined;
}): boolean {
  return Boolean(input.holdReason) || input.coexistenceState === undefined ||
    input.coexistenceState === null || input.coexistenceState === 'desktop-running';
}

export interface HostCompanyTokenReportingPorts {
  profileDir: string;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  projectAuthState: () => CompanyTokenReportingAuthState & { realm: string | null };
  getAccessToken: () => string | null;
  getRealm: () => string | null;
  fallbackRealm?: () => 'cn' | 'global';
  isAuthClosed: () => boolean;
  isBoundaryPending?: () => boolean;
  isShuttingDown: () => boolean;
  isProfileHeld: () => boolean;
  refreshAuth: (options: { serverRejectedToken: boolean }) => Promise<boolean>;
  onAuthEvent: (listener: () => void) => () => void;
  onSessionInvalidated?: (listener: () => void) => () => void;
  onProfileHold: (listener: () => void) => () => void;
  onProfileWritable: (listener: () => void) => () => void;
  subscribePreference: (listener: HostAnalyticsPreferenceListener) => () => void;
  isReportingBuild?: () => boolean;
  getAuthApiBaseUrl?: (realm: 'cn' | 'global') => string;
  getActiveCatalog?: CompanyTokenReportingPorts['getActiveCatalog'];
  getPluginHarnessRegistry?: CompanyTokenReportingPorts['getPluginHarnessRegistry'];
  readByokInferenceBase?: CompanyTokenReportingPorts['readByokInferenceBase'];
  effectiveXdGatewayBaseUrl?: CompanyTokenReportingPorts['effectiveXdGatewayBaseUrl'];
  installCompanyUsageCapture?: CompanyTokenReportingPorts['installCompanyUsageCapture'];
  installExecutionReporting?: CompanyTokenReportingPorts['installExecutionReporting'];
}

export function createHostCompanyTokenReporting(ports: HostCompanyTokenReportingPorts) {
  const reportingBuild = ports.isReportingBuild ?? (() => isAnalyticsReportingBuild(hostRuntimeLayout().packaged, process.env));
  const settingsFile = () => path.join(ports.profileDir, 'analytics-settings.json');
  const fallbackRealm = ports.fallbackRealm ?? (() => resolveHostRegion() as 'cn' | 'global');
  const boundaryPending = ports.isBoundaryPending ?? isAppSessionBoundaryPending;
  const onInvalidated = ports.onSessionInvalidated ?? onAppSessionInvalidated;
  const authBaseUrl = ports.getAuthApiBaseUrl ?? ((realm: 'cn' | 'global') => readAuthEndpoints(realm).authApiBaseUrl);

  return createCompanyTokenReportingCore({
    storageDir: ports.profileDir,
    fetch: ports.fetch,
    getAuthState: () => {
      const projected = ports.projectAuthState();
      if (ports.isAuthClosed() || ports.isShuttingDown() || boundaryPending()) {
        return { ...projected, mode: 'signed-out', isAuthenticated: false, canEnterApp: false, user: null };
      }
      return projected;
    },
    getAccessToken: () => ports.getAccessToken(),
    getActiveAuthRealm: () => {
      const realm = ports.getRealm();
      return realm === 'cn' || realm === 'global' ? realm : fallbackRealm();
    },
    onAuthStateChange: (listener) => {
      const offEvent = ports.onAuthEvent(listener);
      const offInvalidated = onInvalidated(listener);
      return () => {
        offEvent();
        offInvalidated();
      };
    },
    refreshAuth: (options) => ports.refreshAuth(options),
    getAuthApiBaseUrl: (realm) => authBaseUrl(realm),
    readPreference: () => readCompanyTokenReportingPreferenceFromFile(settingsFile, reportingBuild),
    subscribePreference: ports.subscribePreference,
    getActiveCatalog: ports.getActiveCatalog ?? (() => getActiveCatalog()),
    getPluginHarnessRegistry: ports.getPluginHarnessRegistry ?? (() => getPluginHarnessRegistry()),
    readByokInferenceBase: ports.readByokInferenceBase ?? ((id) => readByokInferenceBase(id)),
    effectiveXdGatewayBaseUrl: ports.effectiveXdGatewayBaseUrl ?? (() => effectiveXdGatewayBaseUrl()),
    canWrite: () => !ports.isProfileHeld() && !ports.isShuttingDown(),
    onSuspend: ports.onProfileHold,
    onResume: ports.onProfileWritable,
    installCompanyUsageCapture: ports.installCompanyUsageCapture,
    installExecutionReporting: ports.installExecutionReporting,
  });
}

export function wireHostCompanyTokenReporting(ports: {
  profileDir: string;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  projectAuthState: () => CompanyTokenReportingAuthState & { realm: string | null };
  getAccessToken: () => string | null;
  getRealm: () => string | null;
  isAuthClosed: () => boolean;
  isShuttingDown: () => boolean;
  isProfileHeld: () => boolean;
  refreshAuth: (options: { serverRejectedToken: boolean }) => Promise<boolean>;
  eventHub: { subscribe(listener: (event: { type?: string }) => void): () => void };
  profileHolds: { subscribe(listener: () => void): () => void };
  profileWritableListeners: Set<() => void>;
  subscribePreference: (listener: HostAnalyticsPreferenceListener) => () => void;
}) {
  return createHostCompanyTokenReporting({
    profileDir: ports.profileDir,
    fetch: ports.fetch,
    projectAuthState: ports.projectAuthState,
    getAccessToken: ports.getAccessToken,
    getRealm: ports.getRealm,
    isAuthClosed: ports.isAuthClosed,
    isShuttingDown: ports.isShuttingDown,
    isProfileHeld: ports.isProfileHeld,
    refreshAuth: ports.refreshAuth,
    onAuthEvent: (listener) => ports.eventHub.subscribe((event) => {
      if (event.type === 'auth_changed') listener();
    }),
    onProfileHold: (listener) => ports.profileHolds.subscribe(listener),
    onProfileWritable: (listener) => {
      ports.profileWritableListeners.add(listener);
      return () => { ports.profileWritableListeners.delete(listener); };
    },
    subscribePreference: ports.subscribePreference,
    installCompanyUsageCapture,
    installExecutionReporting,
  });
}
