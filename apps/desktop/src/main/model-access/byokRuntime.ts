import type { ByokCache } from './byokCache.js';
import { setByokMediaRefresh } from './byokMedia.js';
import { BYOK_MEDIA_PASSTHROUGH_CAPABILITY, BYOK_PLUGIN_ENGINES_CAPABILITY, BYOK_UPSTREAM_GUIDE_COPY_CAPABILITY, BYOK_PROVIDERS_PATHS, BYOK_CREDENTIALS_PATH, isByokImageMode, type ByokProvider, type Provider } from '@cindy/model-providers';
import {
  hasEligibleByokPluginBinding,
  normalizeByokInferenceBase,
  setByokCredentialReader,
  setByokRelayAuthorityReader,
  setReadyByokOrganizationReader,
  setByokEndpointReader,
  setByokManagedProviderReader,
  setByokPluginDirectoryReader,
  resetByokPluginInstallStates,
  setByokPluginInstallChanged,
} from './byokCredentials.js';
import { isDeepStrictEqual } from 'node:util';
import { setManagedProviders } from '../maker-host/active-catalog.js';
import { beginProviderRouteMutation } from '../maker-host/provider-route.js';
import { serverApiFetch } from '../serverApiClient.desktop.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { createByokSync, type ByokConnection, type ByokDirectoryProvider } from './byokSync.js';
import {
  BYOK_ERROR_CODES,
  byokCodexHostState,
  byokCredentialRevisionState,
  byokDispatchState,
  invalidateByokRequestDeltaGateways,
  projectByokProviders,
} from './byokProvider.js';
import { buildByokPricing, setByokPricing } from './byokPricing.js';
import { cindyAutoModelIdsChanged } from './modelsSyncRefresh.js';
import { reconcilePluginHarnesses } from '../cindy-brain/pluginHarnesses.js';
import { createLogger } from '../logger.js';

const log = createLogger('byokRuntime');

export function createByokRuntime(
  onPricingChanged?: () => void,
  cache?: ByokCache,
  onCodexRoutesChanged?: () => void,
  onCindyAutoModelsChanged?: () => void,
  onDirectoryAccepted?: () => void,
  onBindingProjectionChanged?: () => void,
  onReadyCredentialsChanged?: () => void,
) {
  let installed: readonly ByokConnection[] = [];
  const relayAuthorities = new Map<string, object>();
  setByokRelayAuthorityReader(providerId => relayAuthorities.get(providerId) ?? null);
  const replaceInstalled = (next: readonly ByokConnection[]) => {
    const previousById = new Map(installed.map(connection => [connection.provider.id, connection.credential]));
    const live = new Set<string>();
    for (const { provider, credential } of next) {
      const id = provider.id;
      live.add(id);
      const previous = previousById.get(id);
      if (!previous || previous.apiKey !== credential.apiKey
        || normalizeByokInferenceBase(previous.endpoint) !== normalizeByokInferenceBase(credential.endpoint)) {
        relayAuthorities.set(id, {});
      }
    }
    for (const id of relayAuthorities.keys()) {
      if (!live.has(id)) relayAuthorities.delete(id);
    }
    installed = next;
  };
  let installedDirectory: readonly ByokProvider[] = [];
  let installedOrganization: string | null = null;
  let liveDirectory = false;
  let authoritativeDirectory = false;
  let pausedPluginProviderIds: ReadonlySet<string> = new Set();
  setByokPluginDirectoryReader(() => ({ organizationId: installedOrganization, live: liveDirectory, authoritative: authoritativeDirectory,
    providers: installedDirectory, pausedPluginProviderIds }));
  setReadyByokOrganizationReader(providerId =>
    installed.some(entry => entry.provider.id === providerId) ? installedOrganization : null);
  setByokCredentialReader((providerId, agent) => {
    const connection = installed.find((entry) => entry.provider.id === providerId);
    if (!connection) return null;
    if (agent === 'byok-plugin') {
      return liveDirectory && !pausedPluginProviderIds.has(providerId) && hasEligibleByokPluginBinding(connection.provider)
        && connection.provider.models.some(model => model.pluginEngine?.wireProtocol === 'anthropic-messages')
        ? connection.credential.apiKey : null;
    }
    if (agent === 'media') {
      return !connection.provider.upstreamAccess && connection.provider.mediaModels?.length ? connection.credential.apiKey : null;
    }
    if (agent === 'image') {
      return connection.provider.models.some((model) => isByokImageMode(model.mode))
        ? connection.credential.apiKey
        : null;
    }
    if (agent !== 'pi' && agent !== 'codex' && agent !== 'claude-code') return null;
    return connection.provider.models.some((model) => model.agents?.includes(agent))
      ? connection.credential.apiKey
      : null;
  });
  setByokEndpointReader((providerId) => {
    const connection = installed.find((entry) => entry.provider.id === providerId);
    return connection?.credential.endpoint ?? null;
  });
  setByokManagedProviderReader((providerId) =>
    installedDirectory.some((provider) => provider.id === providerId),
  );
  const project = (
    entries: readonly ByokDirectoryProvider[],
    ready: readonly ByokConnection[],
  ): Provider[] => projectByokProviders(entries, ready, pausedPluginProviderIds);
  const notifyBindingProjectionChanged = () => {
    try { onBindingProjectionChanged?.(); }
    catch { log.warn('BYOK Plugin detail refresh failed'); }
  };
  setByokPluginInstallChanged(identityChanged => {
    if (!liveDirectory || !installedDirectory.some(p => p.pluginEngine)) return;
    try {
      setManagedProviders(project(installedDirectory, installed));
    } finally {
      if (identityChanged) {
        reconcilePluginHarnesses();
        notifyBindingProjectionChanged();
      }
    }
  });
  const sync = createByokSync({
    onReadyCredentialsChanged: () => {
      try { onReadyCredentialsChanged?.(); }
      catch { log.warn('BYOK credential readiness notification failed'); }
    },
    capabilities: [BYOK_PLUGIN_ENGINES_CAPABILITY, BYOK_UPSTREAM_GUIDE_COPY_CAPABILITY, BYOK_MEDIA_PASSTHROUGH_CAPABILITY],
    cache,
    onDirectoryAccepted,
    fetch: async (path, options) => {
      const logLabel = (BYOK_PROVIDERS_PATHS as readonly string[]).includes(path)
        ? '/api/model-access/byok/providers'
        : path === BYOK_CREDENTIALS_PATH
          ? '/api/model-access/byok/credentials'
          : '/api/model-access/byok';
      const startedAt = Date.now();
      const response = await serverApiFetch(path, {
        ...options,
        baseUrl: () => getClientEndpoint('modelAccessApiBaseUrl'),
        redactErrorDetails: true,
        logLabel,
        allowedRedactedErrorCodes: BYOK_ERROR_CODES,
        timeoutMs: 20_000,
      });
      log.debug('byok.sync.request_succeeded', 'path=' + logLabel, 'elapsedMs=' + (Date.now() - startedAt));
      return response;
    },
    replace: (owner, connections, directory = connections.map((entry) => entry.provider), live = false, authoritative = live, paused = new Set<string>()) => {
      const bindings = (providers: readonly ByokProvider[], pausedIds: ReadonlySet<string>) => providers.filter(p => p.pluginEngine || p.invalidPluginEngine)
        .map(p => [p.id, p.pluginEngine, p.invalidPluginEngine, !pausedIds.has(p.id) && hasEligibleByokPluginBinding(p), p.models.filter(m => m.pluginEngine).map(m => m.id)]);
      const previousBindings = bindings(installedDirectory, pausedPluginProviderIds);
      const nextBindings = bindings(directory, paused);
      const bindingStateChanged = authoritativeDirectory !== authoritative
        || ((previousBindings.length > 0 || nextBindings.length > 0)
          && (liveDirectory !== live || installedOrganization !== (owner?.organizationId ?? null)
            || !isDeepStrictEqual(previousBindings, nextBindings)));
      if (!live || installedOrganization !== (owner?.organizationId ?? null)) resetByokPluginInstallStates();
      else if (bindingStateChanged) resetByokPluginInstallStates(directory);
      installedOrganization = owner?.organizationId ?? null;
      liveDirectory = live;
      authoritativeDirectory = authoritative;
      pausedPluginProviderIds = paused;
      if (
        !bindingStateChanged && isDeepStrictEqual(installed, connections) &&
        isDeepStrictEqual(installedDirectory, directory)
      )
        return;
      const cindyAutoChanged = cindyAutoModelIdsChanged(
        installedDirectory.flatMap((provider) => provider.models),
        directory.flatMap((provider) => provider.models),
      );
      const previousDispatchState = byokDispatchState(installedDirectory, installed);
      const nextDispatchState = byokDispatchState(directory, connections);
      const previousCodexState = byokCodexHostState(installedDirectory, installed);
      const nextProviders = project(directory, connections);
      const nextPricing = buildByokPricing(directory);

      const previousDispatchById = new Map(
        previousDispatchState.map((state) => [state.providerId, state]),
      );
      const nextDispatchById = new Map(nextDispatchState.map((state) => [state.providerId, state]));
      const ids = new Set([...previousDispatchById.keys(), ...nextDispatchById.keys()]);
      const changedIds = [...ids].filter(
        (id) => !isDeepStrictEqual(previousDispatchById.get(id), nextDispatchById.get(id)),
      );
      const gates = changedIds.map(beginProviderRouteMutation);
      invalidateByokRequestDeltaGateways(previousDispatchById, changedIds);
      const previous = installed;

      try {
        replaceInstalled(structuredClone(connections));
        installedDirectory = structuredClone(directory);
        if (bindingStateChanged && directory.some(p => p.invalidPluginEngine)) log.warn('BYOK plugin binding rejected');
        setByokPricing(nextPricing);
        setManagedProviders(nextProviders);
        if (bindingStateChanged) reconcilePluginHarnesses();
        for (const [index, gate] of gates.entries()) {
          const id = changedIds[index]!;
          if (!isDeepStrictEqual(
            byokCredentialRevisionState(previousDispatchById.get(id)),
            byokCredentialRevisionState(nextDispatchById.get(id)),
          )) gate.commit();
        }
      } catch (error) {
        if (directory.length === 0 && connections.length === 0) {
          replaceInstalled([]);
          installedDirectory = [];
          setByokPricing({});
          for (const gate of gates) gate.commit();
          log.warn('cleared credentials despite a catalog notification failure');
        } else {
          replaceInstalled(previous.filter((entry) =>
            connections.some((next) => isDeepStrictEqual(entry, next)),
          ));
          installedDirectory = structuredClone(directory);
          setByokPricing(nextPricing);
          for (const gate of gates) gate.commit();
          setManagedProviders(project(directory, installed));
          throw error;
        }
      } finally {
        for (const gate of gates) gate();
        if (!isDeepStrictEqual(previousCodexState, byokCodexHostState(installedDirectory, installed))) {
          try {
            onCodexRoutesChanged?.();
          } catch {
            log.warn('Codex Host refresh notification failed');
          }
        }
      }
      if (bindingStateChanged) notifyBindingProjectionChanged();
      try {
        onPricingChanged?.();
      } catch {
        log.warn('reference price notification failed');
      }
      if (cindyAutoChanged) {
        try {
          onCindyAutoModelsChanged?.();
        } catch {
          log.warn('Cindy Auto refresh notification failed');
        }
      }
    },
  });
  setByokMediaRefresh(() => sync.sync());
  return sync;
}
