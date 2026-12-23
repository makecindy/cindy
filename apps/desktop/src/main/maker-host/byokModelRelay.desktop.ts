import { isByokProviderId, isModelDisabled, isProviderDisabled, isModelSelectableForNewRoute } from '@cindy/model-providers';

import { byokMessagesEffortOptions, isPureHostRoutedPluginEngine, pluginEngineHostRoutedProviderId, supportsPluginEngineHostProvider, supportsPluginEngineHostModel } from '../../shared/pluginEngines.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../appSessionState.js';
import { onAuthStateChange } from '../authManager.js';
import { findGhostForInstanceId, readByokModelRelayOrganization, readBoundByokModels } from '../cindy-brain/index.js';
import { getPluginHarnessRegistry, readPublishedPluginHarness } from '../cindy-brain/pluginHarnesses.js';
import { captureDataOwnerBroadcastScope } from '../device-link/broadcast-tap.js';
import { readByokCredential, readByokInferenceBase, readByokPluginDirectory, readByokRelayAuthority, readReadyByokOrganization } from '../model-access/byokCredentials.js';
import { parsePluginEngineProviderId } from '../plugin-engine-accounts/ids.js';
import { recordModelTurnUsage, rebroadcastTodaySpend } from '../usageBroadcaster.js';
import { companyExecutionReporting, companyModelTokens, startCompanyUsage } from '../usage/companyTokenFacts.js';
import { turnUsageAdmission } from '../usage/turnUsageAdmission.js';
import { getActiveCatalog, onActiveCatalogChanged } from './active-catalog.js';
import { byokModelRelayRevokedStartupError, openByokModelRelay } from './byokModelRelay.js';
import { hostModelProxyLimits } from './pluginHarnessModelProxy.js';
import { checkModelRoute, describeModelRouteRejection } from './model-route-guard.js';
import { getHostModelAccessStore, readModelDisableOverrides } from './model-disable-store.js';
import { outboundFetch } from './outbound-fetch.desktop.js';
import { getCachedPluginHarnessModels } from './pluginEngineModelCache.js';
import { onPluginEnginePrefsChanged, readPluginEnginePrefs } from './plugin-engine-prefs-store.js';

const CLAUDE = 'claude-code';
const MESSAGES = 'anthropic-messages';

export async function openDesktopByokModelRelay(
  harnessKey: string, route: NonNullable<import('@cindy/maker-core').AcpEndpointConnectOptions['hostModelRoute']>, sessionId?: string,
) {
  const localTaskRequired = 'Enterprise BYOK models for plugin engines require a ready local desktop task.';
  if (!sessionId) throw new Error(localTaskRequired);

  const registry = getPluginHarnessRegistry();
  const harness = registry.list().find(item => item.key === harnessKey);
  const ghost = harness && findGhostForInstanceId(harness.ghostId);
  const ref = harness ?? parsePluginEngineProviderId(`acp-plugin:${harnessKey}`);
  const priorInstall = harness ? ghost : ref && findGhostForInstanceId(ref.ghostId);
  const hadApproval = !!ref && !!priorInstall && installedGhostStoragePart(priorInstall) === ref.ghostId
    && priorInstall.approvedByokModelRelay?.includes(ref.harnessId) === true;
  const denied = (message: string) => hadApproval ? byokModelRelayRevokedStartupError() : new Error(message);
  if (isAppSessionBoundaryPending()) throw denied(localTaskRequired);
  const organization = harness && supportsPluginEngineHostProvider(harness, route.providerId) && ghost && readByokModelRelayOrganization(harness.ghostId);
  const revision = ghost?.approval?.state === 'approved' ? ghost.approval.revision : undefined;
  if (!harness || !ghost || !organization || !revision) {
    throw denied('This plugin engine has not been approved to use enterprise BYOK models.');
  }

  const { providerId } = route;
  const modelId = route.model;
  if (!isByokProviderId(providerId) || !modelId || modelId === 'default') {
    throw new Error('Choose an available enterprise BYOK model for this task engine.');
  }
  const boundModels = readBoundByokModels(harness.ghostId);
  const bound = boundModels !== undefined;
  if (bound && !boundModels[providerId]?.includes(modelId)) throw denied('The selected model is not bound to this plugin engine.');
  const ownerScope = activeOwnerScopeKey();
  const scope = captureDataOwnerBroadcastScope();
  const ownerCurrent = () => !isAppSessionBoundaryPending() && ownerScope === activeOwnerScopeKey();
  const credentialAuthority = readByokRelayAuthority(providerId);
  const initialBinding = bound ? readByokPluginDirectory().providers.find(p => p.id === providerId)?.pluginEngine : undefined;
  const bindingRemoved = () => {
    if (!initialBinding || !ownerCurrent()) return false;
    const directory = readByokPluginDirectory();
    if (!directory.live || !directory.authoritative || directory.organizationId !== organization) return false;
    const provider = directory.providers.find(p => p.id === providerId);
    if (!provider || provider.invalidPluginEngine) return false;
    const visibleModel = provider.models.find(model => model.id === modelId);
    if (!visibleModel) return false;
    if (visibleModel.pluginEngine?.wireProtocol !== MESSAGES) return true;
    const binding = provider.pluginEngine;
    if (!binding) return false;
    return binding.pluginId !== initialBinding.pluginId && binding.ghostId !== initialBinding.ghostId
      && !readBoundByokModels(harness.ghostId)?.[providerId]?.includes(modelId);
  };

  const readAllowedModel = () => {
    const provider = getActiveCatalog().providers.find(p => p.id === providerId);
    const model = (bound ? provider?.byokPluginModels : provider?.models[CLAUDE])?.find(m => m.id === modelId);
    if (!provider || !model || provider.source !== 'organization' || provider.access?.kind !== 'managed'
      || (bound ? model.byokPluginEngine?.wireProtocol : provider.routing?.[CLAUDE]?.wireProtocol) !== MESSAGES) return undefined;
    const overrides = readModelDisableOverrides();
    if (bound) return isProviderDisabled(overrides, providerId) || isModelDisabled(overrides, providerId, modelId)
      || !isModelSelectableForNewRoute(model) ? undefined : model;
    const verdict = checkModelRoute([{
      ...provider, connected: true, suspended: isProviderDisabled(overrides, providerId),
      models: { [CLAUDE]: [{ ...model, disabled: model.disabled || isModelDisabled(overrides, providerId, modelId) }] },
    }], CLAUDE, modelId, providerId);
    if (verdict.kind === 'reject') throw denied(describeModelRouteRejection(verdict.reason, modelId, providerId));
    return verdict.kind === 'pass' ? model : undefined;
  };
  const current = () => {
    if (!ownerCurrent() || readReadyByokOrganization(providerId) !== organization
      || !credentialAuthority || credentialAuthority !== readByokRelayAuthority(providerId)) return false;
    const published = readPublishedPluginHarness(harnessKey);
    if (!published || !supportsPluginEngineHostModel(published, providerId, modelId)) return false;
    const currentBinding = readBoundByokModels(harness.ghostId);
    if (bound !== (currentBinding !== undefined) || (bound && !currentBinding?.[providerId]?.includes(modelId))) return false;
    const prefs = readPluginEnginePrefs(harnessKey);
    const installed = findGhostForInstanceId(harness.ghostId);
    if (prefs.suspended && !isPureHostRoutedPluginEngine({
      ...published,
      models: published.models?.length ? published.models : getCachedPluginHarnessModels(published.key),
    })) return false;
    return !prefs.disabledModels?.includes(modelId) && !!installed?.enabled
      && installed.dir === ghost.dir && installed.approval?.state === 'approved'
      && installed.approval.revision === revision
      && (bound || installed.approvedByokModelRelay?.includes(harness.harnessId) === true)
      && readByokModelRelayOrganization(harness.ghostId) === organization
      && !!readAllowedModel();
  };
  const model = readAllowedModel();
  if (!model || !current()) throw denied('The selected enterprise BYOK model connection is not available.');
  const upstreamBase = readByokInferenceBase(providerId);
  if (!upstreamBase || new URL(upstreamBase).protocol !== 'https:') {
    throw new Error('The enterprise BYOK model connection does not have a secure endpoint.');
  }
  const upstreamUrl = `${upstreamBase}/v1/messages`;

  let selectedEffort = route.effort;
  let effortOptions = byokMessagesEffortOptions(model);
  const byokModelEffort: import('@cindy/maker-core').AcpLineTransport['byokModelEffort'] = bound ? {
    read() {
      const { efforts, defaultEffort } = effortOptions;
      return { efforts, effort: efforts.find(effort => effort === selectedEffort) ?? defaultEffort };
    },
    set(effort) {
      if (!effortOptions.efforts.some(offered => offered === effort)) return false;
      selectedEffort = effort;
      return true;
    },
  } : undefined;
  const relay = await openByokModelRelay({
    metadata: {
      modelId, protocol: MESSAGES,
      ...hostModelProxyLimits(model),
    },
    current,
    bindingRemoved,
    ...(byokModelEffort ? { readEffort: () => byokModelEffort.read().effort } : {}),
    resolveUpstream: () => {
      if (readByokInferenceBase(providerId) !== upstreamBase) return null;
      const key = readByokCredential(providerId, bound ? "byok-plugin" : CLAUDE);
      return key ? { url: upstreamUrl, key } : null;
    },
    outboundFetch: (url, init, beforeDispatch) => outboundFetch(url, init, beforeDispatch),
    watchAuthority(recheck) {
      const stops = [
        onAppSessionInvalidated(recheck), onAuthStateChange(recheck),
        onActiveCatalogChanged(() => queueMicrotask(() => {
          if (bound) {
            const refreshed = readAllowedModel();
            effortOptions = byokMessagesEffortOptions(refreshed ?? { efforts: [] });
          }
          recheck();
        })),
        registry.onChange(recheck), onPluginEnginePrefsChanged(recheck),
        getHostModelAccessStore().onChanged(recheck),
      ];
      return () => stops.forEach(stop => stop());
    },
    beginUsage() {
      const reporting = companyExecutionReporting();
      const company = (bound ? reporting?.directByokPlugin?.(providerId) : reporting?.direct(providerId, CLAUDE))
        ? startCompanyUsage() : undefined;
      return (usage, recordedAt) => {
        if (!ownerCurrent()) return;
        const deltas = {
          inputTokens: usage.input_tokens ?? 0,
          outputTokens: usage.output_tokens ?? 0,
          cacheReadTokens: usage.cache_read_input_tokens ?? 0,
          cacheCreateTokens: usage.cache_creation_input_tokens ?? 0,
        };
        void turnUsageAdmission.run(ownerCurrent, () => recordModelTurnUsage({
          sessionId, recordedAt, agentKind: 'acp', model: modelId,
          providerId: pluginEngineHostRoutedProviderId(harnessKey, providerId),
          engineName: readPluginEnginePrefs(harnessKey).name ?? harness.name,
          attribution: { provider: providerId, billingSource: 'provider' },
          inputTokensDelta: deltas.inputTokens,
          outputTokensDelta: deltas.outputTokens,
          cacheReadTokensDelta: deltas.cacheReadTokens,
          cacheCreateTokensDelta: deltas.cacheCreateTokens,
        }).then(() => { if (ownerCurrent()) return rebroadcastTodaySpend(scope); })).catch(() => {});
        company?.([companyModelTokens(modelId, deltas)]);
      };
    },
  });
  return bound ? { ...relay, byokModelEffort, byokRelay: { ...relay.byokRelay!, administratorAuthorized: () => current() } } : relay;
}
