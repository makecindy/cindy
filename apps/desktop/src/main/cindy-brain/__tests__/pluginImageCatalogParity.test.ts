import { describe, expect, it } from 'vitest';
import {
  isModelDisabled,
  isModelDisabledWithUniqueLegacyBasename,
  isProviderDisabled,
  type ModelDisableOverrides,
} from '@cindy/model-providers';

import { hostPluginImageCatalog } from '../../../../../host/src/plugins/pluginCindyImageCore.js';
import { getActiveCatalog } from '../../maker-host/active-catalog.js';
import { deriveCindyMediaConfig, type CindyMediaCatalogConfig, type CindyMediaProviderSlice } from '../cindyMediaCatalog.js';
import { readCindyMediaCatalogConfig, type LegacyCindyMediaAction } from '../cindyMediaCatalogConfigCore.js';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';

type CatalogConfig = (kind: 'image', action?: LegacyCindyMediaAction) => CindyMediaCatalogConfig;

const createDesktopCatalog = createGhostProductionCallbacks<{ getCatalogMediaConfig: CatalogConfig }>({
  functions: ['getCatalogMediaConfig'],
});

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
  const ids = ['img-a', 'img-b', 'vendor/img-a', 'other/img-b', 'img-c'];
  const models = () => Array.from({ length: Math.floor(next() * 4) }, () => ({
    id: pick(ids), name: pick(['A', 'B']), ...(next() < 0.3 ? { defaultEnabled: next() < 0.5 } : {}),
  }));
  const flags = new Map<string, boolean>();
  return {
    providers: ['openai', 'xd', 'google', 'xd'].filter(() => next() < 0.8).map(id => ({
      id, imageModels: models(), ...(next() < 0.5 ? { imageDefaults: { standard: pick(ids) } } : {}),
    })),
    overrides: {
      disabledModels: Object.fromEntries(ids.filter(() => next() < 0.2).map(id => [`${pick(['xd', 'openai'])}:${id}`, true])),
      disabledProviders: Object.fromEntries(['openai', 'xd'].filter(() => next() < 0.1).map(id => [id, true])),
    },
    xdGatewayModels: ids.filter(() => next() < 0.5).map(id => ({ id, mode: pick(['image_generation', 'chat']) })),
    flag(key) {
      if (!flags.has(key)) flags.set(key, next() < 0.75);
      return flags.get(key)!;
    },
  };
}

function bindings(scenario: Scenario, ownSourcesReady: boolean) {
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
    getImageChannelRegistry: () => ({
      isProviderReady: () => ownSourcesReady,
      isProviderLegacyReady: () => ownSourcesReady,
      isProviderEditReady: () => ownSourcesReady,
    }),
    getActiveCatalog: () => ({ providers: scenario.providers }),
    getVideoProviderRegistry: () => null,
    isVideoCatalogProviderReady: () => false,
    log: { warn: () => {} },
    readCindyMediaCatalogConfig, deriveCindyMediaConfig, isProviderDisabled, isModelDisabled, isModelDisabledWithUniqueLegacyBasename,
  });
  const host = hostPluginImageCatalog({
    disableOverrides: shared.readModelDisableOverrides,
    providers: () => scenario.providers,
    xdGatewayModels: shared.getXdGatewayModels,
    isExecutableForLegacyInput: shared.isMediaModelExecutableForLegacyInput,
    isKnownEmbeddingModel: shared.isKnownEmbeddingModel,
    isXdGatewayProviderReady: shared.isXdGatewayProviderReady,
    isMediaModelVisible: shared.isCatalogMediaModelVisible,
    warn: () => {},
  });
  return { desktop, host };
}

const actions = [undefined, 'generate', 'edit'] as const;

describe('plugin image catalog: Host reads the same catalog Core as Desktop', () => {
  const realCatalog: Scenario = {
    providers: getActiveCatalog().providers.map(provider => provider.id === 'xd'
      ? { ...provider, imageModels: [{ id: 'gw-image', name: 'Gateway' }], imageDefaults: { standard: 'gw-image' } }
      : provider.id === 'openai' ? { ...provider, imageModels: [{ id: 'own-image', name: 'Own' }] } : provider),
    overrides: {},
    xdGatewayModels: [{ id: 'gw-image', mode: 'image_generation' }],
    flag: () => true,
  };
  const scenarios = [realCatalog, ...Array.from({ length: 1500 }, (_, index) => generated(index + 1))];

  it('without own image sources the Host config is exactly the Desktop config', () => {
    let nonEmpty = 0;
    for (const [index, scenario] of scenarios.entries()) {
      const { desktop, host } = bindings(scenario, false);
      for (const action of actions) {
        const expected = desktop.getCatalogMediaConfig('image', action);
        expect(host.config(action as LegacyCindyMediaAction), `scenario ${index} ${String(action)}`).toEqual(expected);
        if (expected.models.length) nonEmpty += 1;
      }
    }
    expect(nonEmpty).toBeGreaterThan(scenarios.length / 4);
  });

  it('with own image sources ready on Desktop the Host serves exactly the gateway slice', () => {
    let own = 0;
    for (const [index, scenario] of scenarios.entries()) {
      const { desktop, host } = bindings(scenario, true);
      for (const action of actions) {
        const expected = desktop.getCatalogMediaConfig('image', action).models;
        expect(host.config(action as LegacyCindyMediaAction).models, `scenario ${index} ${String(action)}`)
          .toEqual(expected.filter(model => model.providerId === 'xd'));
        own += expected.filter(model => model.providerId !== 'xd').length;
      }
    }
    expect(own).toBeGreaterThan(0);
    const { desktop, host } = bindings(realCatalog, true);
    expect(desktop.getCatalogMediaConfig('image', 'generate').models.map(model => model.id)).toContain('own-image');
    expect(host.config('generate').models.map(model => model.id)).toEqual(['gw-image']);
  });
});
