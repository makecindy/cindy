import { isByokProviderId, isModelDisabled, isProviderDisabled } from '@cindy/model-providers';

import { isPureHostRoutedPluginEngine, pluginEngineHostRoutedProviderId, supportsPluginEngineHostProvider } from '../../shared/pluginEngines.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../appSessionState.js';
import { onAuthStateChange } from '../authManager.js';
import { findGhostForInstanceId, readByokModelRelayOrganization } from '../cindy-brain/index.js';
import { getPluginHarnessRegistry, readPublishedPluginHarness } from '../cindy-brain/pluginHarnesses.js';
import { captureDataOwnerBroadcastScope } from '../device-link/broadcast-tap.js';
import { readByokCredential, readByokInferenceBase, readByokRelayAuthority, readReadyByokOrganization } from '../model-access/byokCredentials.js';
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
  harnessKey: string, route: { providerId: string; model?: string }, sessionId?: string,
) {
  const localTaskRequired = 'Enterprise BYOK models for plugin engines require a ready local desktop task.';
  if (!sessionId) throw new Error(localTaskRequired);

  const registry = getPluginHarnessRegistry();
  const harness = registry.list().find(item => item.key === harnessKey);
  const ghost = harness && findGhostForInstanceId(harness.ghostId);
  // A disabled plugin disappears from the registry, but its current owner's
  // install receipt remains. Match the exact instance (not a logical ID alias).
  // This read is only for error classification; it cannot authorize a relay.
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
  const ownerScope = activeOwnerScopeKey();
  const scope = captureDataOwnerBroadcastScope();
  const ownerCurrent = () => !isAppSessionBoundaryPending() && ownerScope === activeOwnerScopeKey();
  const credentialAuthority = readByokRelayAuthority(providerId);

  const readAllowedModel = () => {
    const provider = getActiveCatalog().providers.find(p => p.id === providerId);
    const model = provider?.models[CLAUDE]?.find(m => m.id === modelId);
    if (!provider || !model || provider.source !== 'organization' || provider.access?.kind !== 'managed'
      || provider.routing?.[CLAUDE]?.wireProtocol !== MESSAGES) return undefined;
    const overrides = readModelDisableOverrides();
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
    if (!published || !supportsPluginEngineHostProvider(published, providerId)) return false;
    const prefs = readPluginEnginePrefs(harnessKey);
    const installed = findGhostForInstanceId(harness.ghostId);
    // Pure routed engines are no longer in Model Providers settings, so an
    // old suspension there cannot disable them. Keep actual model disables.
    if (prefs.suspended && !isPureHostRoutedPluginEngine({
      ...published,
      models: published.models?.length ? published.models : getCachedPluginHarnessModels(published.key),
    })) return false;
    return !prefs.disabledModels?.includes(modelId) && !!installed?.enabled
      && installed.dir === ghost.dir && installed.approval?.state === 'approved'
      && installed.approval.revision === revision
      && installed.approvedByokModelRelay?.includes(harness.harnessId) === true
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

  return openByokModelRelay({
    metadata: {
      modelId, protocol: MESSAGES,
      ...hostModelProxyLimits(model),
    },
    current,
    resolveUpstream: () => {
      if (readByokInferenceBase(providerId) !== upstreamBase) return null;
      const key = readByokCredential(providerId, CLAUDE);
      return key ? { url: upstreamUrl, key } : null;
    },
    outboundFetch: (url, init, beforeDispatch) => outboundFetch(url, init, beforeDispatch),
    watchAuthority(recheck) {
      const stops = [
        onAppSessionInvalidated(recheck), onAuthStateChange(recheck), onActiveCatalogChanged(() => queueMicrotask(recheck)),
        registry.onChange(recheck), onPluginEnginePrefsChanged(recheck),
        getHostModelAccessStore().onChanged(recheck),
      ];
      return () => stops.forEach(stop => stop());
    },
    beginUsage() {
      // This is the concrete provider/Claude route, not an ACP-reported turn.
      // The capture owns the current company policy, owner and revision checks.
      const company = companyExecutionReporting()?.direct(providerId, CLAUDE) ? startCompanyUsage() : undefined;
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
}
