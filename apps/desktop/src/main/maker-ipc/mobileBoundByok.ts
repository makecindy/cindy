import type { MobileBoundByokCatalog } from '@cindy/device-link';
import { isModelDisabled, isModelSelectableForNewRoute, isProviderDisabled, type Provider } from '@cindy/model-providers';

import {
  byokMessagesEffortOptions,
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineHostRoutedProviderId,
  pluginEngineKeyFromProviderId,
  supportsPluginEngineHostModel,
  type PluginEngineView,
} from '../../shared/pluginEngines.js';
import { getDeviceLinkInvokeContext, type MobileBoundByokSelection } from '../device-link/invoke-context.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { readModelDisableOverrides } from '../maker-host/model-disable-store.js';
import { readReadyByokOrganization } from '../model-access/byokCredentials.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { listPluginEngineViews } from './pluginEnginesIpc.js';

function availableModels(provider: Provider, overrides: ReturnType<typeof readModelDisableOverrides>) {
  if (!provider.id.startsWith('byok-') || provider.source !== 'organization' || provider.access?.kind !== 'managed'
    || provider.byokPluginBindingInvalid || isProviderDisabled(overrides, provider.id)
    || !readReadyByokOrganization(provider.id)) return [];
  return (provider.byokPluginModels ?? []).filter(model =>
    model.byokPluginEngine?.wireProtocol === 'anthropic-messages'
    && isModelSelectableForNewRoute(model) && !isModelDisabled(overrides, provider.id, model.id));
}

function offersBoundModel(engine: PluginEngineView, providerId: string, modelId: string): boolean {
  return engine.availability.state === 'available'
    && !engine.suspended && !engine.hidden && !engine.accountProviderOf
    && engine.boundByokModels?.[providerId]?.includes(modelId) === true
    && !engine.disabledModels?.some(model => model.id === modelId)
    && supportsPluginEngineHostModel(engine, providerId, modelId);
}

export function projectMobileBoundByokCatalog(providerIds: ReadonlySet<string>): MobileBoundByokCatalog {
  const engines = listPluginEngineViews().filter(engine => engine.boundByokModels !== undefined);
  const overrides = readModelDisableOverrides();
  return {
    version: 1,
    routes: getActiveCatalog().providers.filter(provider => providerIds.has(provider.id)).flatMap(provider =>
      availableModels(provider, overrides).filter(model => model.defaultEnabled !== false).flatMap(model =>
        engines.filter(engine => offersBoundModel(engine, provider.id, model.id)).map(engine => ({
          providerId: provider.id,
          modelId: model.id,
          modelName: model.name,
          routeProviderId: pluginEngineHostRoutedProviderId(engine.key, provider.id),
          engineName: engine.name,
          ...byokMessagesEffortOptions(model),
          permissionModes: engine.permissionModes.map(({ id, displayName }) => ({ id, displayName })),
          defaultPermissionMode: engine.defaultPermissionMode,
          pluginOwnLogin: !engine.accounts?.methods.length,
        })))),
  };
}

export function admitMobileBoundByokSelection(target: MobileBoundByokSelection): ReturnType<typeof byokMessagesEffortOptions>['efforts'][number] | '' | undefined {
  const context = getDeviceLinkInvokeContext();
  if (!context) return undefined;
  const routeProviderId = typeof target.providerId === 'string' ? target.providerId.trim() : null;
  const providerId = pluginEngineHostProviderIdFromProviderId(routeProviderId);
  if (!providerId?.startsWith('byok-')) return undefined;
  if (!context.assertMobileBoundByokSelection || target.remoteHostId || target.agentDeviceId) {
    throwIpcError('MODEL_SELECTION_UNAVAILABLE', 'The selected plugin model is not available on this computer');
  }
  context.assertMobileBoundByokSelection();
  const provider = getActiveCatalog().providers.find(item => item.id === providerId);
  const key = pluginEngineKeyFromProviderId(routeProviderId);
  const engine = listPluginEngineViews().find(item => item.key === key);
  const model = provider && availableModels(provider, readModelDisableOverrides()).find(item => item.id === target.model);
  if (!model || !engine || !offersBoundModel(engine, providerId, model.id)) {
    throwIpcError('MODEL_SELECTION_UNAVAILABLE', 'The selected model is no longer bound to this plugin engine');
  }
  const { efforts, defaultEffort } = byokMessagesEffortOptions(model);
  if (target.effort === undefined || target.effort === null || target.effort === '') return defaultEffort ?? '';
  const effort = efforts.find(item => item === target.effort);
  if (!effort) throwIpcError('MODEL_SELECTION_UNAVAILABLE', 'The selected thinking effort is no longer available for this model');
  return effort;
}
