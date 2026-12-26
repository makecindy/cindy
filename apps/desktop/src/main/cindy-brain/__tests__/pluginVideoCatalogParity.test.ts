import { describe, expect, it } from 'vitest';
import {
  isModelDisabled,
  isModelDisabledWithUniqueLegacyBasename,
  isProviderDisabled,
  type ModelDisableOverrides,
} from '@cindy/model-providers';

import { hostPluginVideoCatalog } from '../../../../../host/src/plugins/pluginCindyVideoCore.js';
import { createGatewayVideoProviders } from '../../cindy-proxy-media/video/gatewayVideoProvidersCore.js';
import { VideoProviderRegistry } from '../../cindy-proxy-media/video/registry.js';
import type { VideoProvider } from '../../cindy-proxy-media/video/types.js';
import { deriveCindyMediaConfig, type CindyMediaCatalogConfig, type CindyMediaProviderSlice } from '../cindyMediaCatalog.js';
import { readCindyMediaCatalogConfig, type LegacyCindyMediaAction } from '../cindyMediaCatalogConfigCore.js';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';

type CatalogConfig = (kind: 'video', action?: LegacyCindyMediaAction) => CindyMediaCatalogConfig;

const createDesktopCatalog = createGhostProductionCallbacks<{ getCatalogMediaConfig: CatalogConfig }>({
  functions: ['getCatalogMediaConfig', 'isVideoCatalogProviderReady'],
});

const refuse = (): never => { throw new Error('not dispatched in this test'); };
const gatewayProviders = () => createGatewayVideoProviders({ baseUrl: 'https://gateway.invalid', getApiKey: () => null, fetchImplementation: refuse });
const gatewayAliases = gatewayProviders().flatMap(provider => provider.capabilities.modelAliases.map(alias => alias.alias));
const xaiProvider: VideoProvider = {
  ...gatewayProviders()[0]!,
  id: 'xai-video',
  capabilities: { ...gatewayProviders()[0]!.capabilities, modelAliases: [{ alias: 'grok-video', summary: 'xai', internalModel: 'grok-video' }],
    expectedSecondsByAlias: { 'grok-video': 90 } },
};

interface Scenario {
  providers: CindyMediaProviderSlice[];
  overrides: ModelDisableOverrides;
  xdGatewayModels: { id: string; mode: string }[];
  flag(key: string): boolean;
}

function generated(seed: number): Scenario {
  let state = seed;
  const next = () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
  const pick = <T,>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;
  const ids = [...gatewayAliases, 'grok-video', 'unknown-video', 'vendor/seedance-fast'];
  const models = () => Array.from({ length: Math.floor(next() * 4) }, () => ({
    id: pick(ids), name: pick(['A', 'B']), ...(next() < 0.3 ? { defaultEnabled: next() < 0.5 } : {}),
  }));
  const flags = new Map<string, boolean>();
  return {
    providers: ['xai', 'xd', 'openai', 'xd'].filter(() => next() < 0.8).map(id => ({
      id, videoModels: models(), ...(next() < 0.5 ? { videoDefaults: { standard: pick(ids) } } : {}),
    })),
    overrides: {
      disabledModels: Object.fromEntries(ids.filter(() => next() < 0.2).map(id => [`${pick(['xd', 'xai'])}:${id}`, true])),
      disabledProviders: Object.fromEntries(['xai', 'xd'].filter(() => next() < 0.1).map(id => [id, true])),
    },
    xdGatewayModels: ids.filter(() => next() < 0.5).map(id => ({ id, mode: pick(['video_generation', 'image_generation', 'chat']) })),
    flag(key) {
      if (!flags.has(key)) flags.set(key, next() < 0.75);
      return flags.get(key)!;
    },
  };
}

function bindings(scenario: Scenario, grokReady: boolean) {
  const desktopRegistry = new VideoProviderRegistry();
  for (const provider of gatewayProviders()) desktopRegistry.register(provider);
  desktopRegistry.register(xaiProvider, 'xai');
  const hostRegistry = new VideoProviderRegistry();
  for (const provider of gatewayProviders()) hostRegistry.register(provider);
  const shared = {
    readModelDisableOverrides: () => scenario.overrides,
    getXdGatewayModels: () => scenario.xdGatewayModels,
    isMediaModelExecutableForLegacyInput: (modelId: string, capability: string) => scenario.flag(`exec:${modelId}:${capability}`),
    isKnownEmbeddingModel: () => false,
    isXdGatewayProviderReady: (providerId: string) => providerId !== 'xd' || scenario.flag('gateway'),
    isCatalogMediaModelVisible: (providerId: string, modelId: string, defaultEnabled?: boolean) =>
      scenario.flag(`visible:${providerId}:${modelId}:${String(defaultEnabled)}`),
  };
  const desktop = createDesktopCatalog({
    ...shared,
    getImageChannelRegistry: () => null,
    getActiveCatalog: () => ({ providers: scenario.providers }),
    getVideoProviderRegistry: () => desktopRegistry,
    isAppSessionBoundaryPending: () => false,
    hasGrokOAuthLogin: () => grokReady,
    log: { warn: () => {} },
    readCindyMediaCatalogConfig, deriveCindyMediaConfig, isProviderDisabled, isModelDisabled, isModelDisabledWithUniqueLegacyBasename,
  });
  const host = hostPluginVideoCatalog({
    disableOverrides: shared.readModelDisableOverrides,
    providers: () => scenario.providers,
    xdGatewayModels: shared.getXdGatewayModels,
    isExecutableForLegacyInput: shared.isMediaModelExecutableForLegacyInput,
    isKnownEmbeddingModel: shared.isKnownEmbeddingModel,
    isXdGatewayProviderReady: shared.isXdGatewayProviderReady,
    isMediaModelVisible: shared.isCatalogMediaModelVisible,
    warn: () => {},
  }, () => hostRegistry);
  return { desktop, host };
}

const actions = [undefined, 'generate', 'edit'] as const;
const scenarios = Array.from({ length: 1500 }, (_, index) => generated(index + 1));

describe('plugin video catalog: Host reads the same catalog Core and gateway models as Desktop', () => {
  it('both sides register the same gateway video models', () => {
    expect(gatewayAliases).toEqual(expect.arrayContaining(['seedance-fast', 'seedance-pro', 'bytedance/seedance-2.5']));
  });

  it('without a Grok login the Host video config is exactly the Desktop config', () => {
    let nonEmpty = 0;
    for (const [index, scenario] of scenarios.entries()) {
      const { desktop, host } = bindings(scenario, false);
      for (const action of actions) {
        const expected = desktop.getCatalogMediaConfig('video', action);
        expect(host.config(action as LegacyCindyMediaAction), `scenario ${index} ${String(action)}`).toEqual(expected);
        if (expected.models.length) nonEmpty += 1;
      }
    }
    expect(nonEmpty).toBeGreaterThan(scenarios.length / 4);
  });

  it('with a Grok login on Desktop the Host serves exactly the gateway slice', () => {
    let own = 0;
    for (const [index, scenario] of scenarios.entries()) {
      const { desktop, host } = bindings(scenario, true);
      for (const action of actions) {
        const expected = desktop.getCatalogMediaConfig('video', action).models;
        expect(host.config(action as LegacyCindyMediaAction).models, `scenario ${index} ${String(action)}`)
          .toEqual(expected.filter(model => model.providerId === 'xd'));
        own += expected.filter(model => model.providerId !== 'xd').length;
      }
    }
    expect(own).toBeGreaterThan(0);
  });
});
