import { describe, expect, it } from 'vitest';

import type { DiscoveredModelSource, ProviderView } from '@cindy/model-providers';
import {
  applyPresentationOrderToUnifiedEntries,
  isGroupedPresentationProvider,
  reorderListItem,
  resolveModelGroupInfo,
  ROUTING_GROUP_KEY,
  selectEffectiveModels,
} from '../providerModelPresentation.js';

interface TestModel {
  id: string;
  name: string;
  discoveredSource?: DiscoveredModelSource;
  enabled?: boolean;
}

const SAMPLE_MODELS: readonly TestModel[] = [
  {
    id: 'claude-sonnet-4',
    name: 'Claude Sonnet 4',
    discoveredSource: { kind: 'magpie', providerId: 'anthropic', label: 'Claude Sonnet 4 · Anthropic' },
    enabled: true,
  },
  {
    id: 'auto/default',
    name: 'Auto Default',
    discoveredSource: { kind: 'magpie', providerId: 'magpie', label: 'Auto Default · Magpie' },
    enabled: true,
  },
  {
    id: 'gpt-5',
    name: 'GPT-5',
    discoveredSource: {
      kind: 'magpie',
      providerId: 'openai',
      discoveredName: 'GPT-5',
      label: 'GPT-5 · OpenAI',
    },
    enabled: true,
  },
  {
    id: 'gpt-5-mini',
    name: 'GPT-5 Mini',
    discoveredSource: { kind: 'magpie', providerId: 'openai', label: 'GPT-5 Mini · OpenAI' },
    enabled: false,
  },
  {
    id: 'auto/fast',
    name: 'Auto Fast',
    discoveredSource: { kind: 'magpie', providerId: 'magpie', label: 'Auto Fast · Magpie' },
    enabled: true,
  },
];

describe('providerModelPresentation', () => {
  it('resolves routing and upstream supplier group metadata cleanly', () => {
    expect(resolveModelGroupInfo(SAMPLE_MODELS[1]!)).toEqual({
      groupKey: ROUTING_GROUP_KEY,
      groupLabel: ROUTING_GROUP_KEY,
      isRouting: true,
    });
    expect(resolveModelGroupInfo(SAMPLE_MODELS[2]!)).toEqual({
      groupKey: 'supplier:openai',
      groupLabel: 'OpenAI',
      isRouting: false,
    });
  });

  it('orders routing first and preserves upstream supplier and model order by default', () => {
    const result = selectEffectiveModels({
      items: SAMPLE_MODELS,
      getModel: (item) => item,
      isItemIndividuallyEnabled: (item) => item.enabled !== false,
    });

    expect(result.hasOrderOverride).toBe(false);
    expect(result.groups.map((g) => g.groupKey)).toEqual([
      'routing',
      'supplier:anthropic',
      'supplier:openai',
    ]);
    expect(result.groups[0]?.models.map((m) => m.id)).toEqual(['auto/default', 'auto/fast']);
    expect(result.groups[2]?.models.map((m) => m.id)).toEqual(['gpt-5', 'gpt-5-mini']);
    expect(result.visibleModels.map((m) => m.id)).toEqual([
      'auto/default',
      'auto/fast',
      'claude-sonnet-4',
      'gpt-5',
    ]);
  });

  it('applies groupOrder and modelOrderByGroup overrides while appending new upstream items', () => {
    const result = selectEffectiveModels({
      items: SAMPLE_MODELS,
      getModel: (item) => item,
      prefs: {
        groupOrder: ['supplier:openai', 'routing'],
        modelOrderByGroup: {
          'supplier:openai': ['gpt-5-mini', 'gpt-5'],
        },
      },
    });

    expect(result.hasOrderOverride).toBe(true);
    expect(result.groups.map((g) => g.groupKey)).toEqual([
      'supplier:openai',
      'routing',
      'supplier:anthropic',
    ]);
    expect(result.groups[0]?.models.map((m) => m.id)).toEqual(['gpt-5-mini', 'gpt-5']);
    expect(result.orderedModels.map((m) => m.id)).toEqual([
      'gpt-5-mini',
      'gpt-5',
      'auto/default',
      'auto/fast',
      'claude-sonnet-4',
    ]);
  });

  it('hides an entire group without mutating individual model toggles', () => {
    const hiddenResult = selectEffectiveModels({
      items: SAMPLE_MODELS,
      getModel: (item) => item,
      prefs: { hiddenGroups: { 'supplier:openai': true } },
      isItemIndividuallyEnabled: (item) => item.enabled !== false,
    });

    expect(hiddenResult.visibleModels.map((m) => m.id)).toEqual([
      'auto/default',
      'auto/fast',
      'claude-sonnet-4',
    ]);

    const restoredResult = selectEffectiveModels({
      items: SAMPLE_MODELS,
      getModel: (item) => item,
      prefs: {},
      isItemIndividuallyEnabled: (item) => item.enabled !== false,
    });

    expect(restoredResult.visibleModels.map((m) => m.id)).toEqual([
      'auto/default',
      'auto/fast',
      'claude-sonnet-4',
      'gpt-5',
    ]);
  });

  it('reorders list items safely', () => {
    expect(reorderListItem(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a']);
    expect(reorderListItem(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b']);
    expect(reorderListItem(['a', 'b', 'c'], 1, 1)).toEqual(['a', 'b', 'c']);
  });

  it('applies presentation order to unified model picker entries for grouped providers only', () => {
    const magpieProvider = {
      id: 'magpie',
      source: 'user',
      routing: { pi: { upstream: 'http://127.0.0.1:3425/v1', catalogPresetId: 'magpie' } },
      models: { pi: [] },
    } as unknown as ProviderView;
    const builtinProvider = {
      id: 'openai',
      source: 'builtin',
      routing: {},
      models: { pi: [] },
    } as unknown as ProviderView;

    expect(isGroupedPresentationProvider(magpieProvider)).toBe(true);
    expect(isGroupedPresentationProvider(builtinProvider)).toBe(false);

    const entries = [
      { providerId: 'openai', modelId: 'gpt-4o', sortOrder: 10 },
      {
        providerId: 'magpie',
        modelId: 'claude-sonnet-4',
        discoveredSource: { kind: 'magpie' as const, providerId: 'anthropic', label: 'Claude Sonnet 4 · Anthropic' },
        sortOrder: 0,
      },
      {
        providerId: 'magpie',
        modelId: 'auto/default',
        discoveredSource: { kind: 'magpie' as const, providerId: 'magpie', label: 'Auto Default · Magpie' },
        sortOrder: 1,
      },
    ];

    const updated = applyPresentationOrderToUnifiedEntries(
      entries,
      [builtinProvider, magpieProvider],
      (providerId) =>
        providerId === 'magpie'
          ? { groupOrder: ['routing', 'supplier:anthropic'] }
          : undefined,
    );

    expect(updated[0]?.sortOrder).toBe(10);
    expect(updated[1]?.sortOrder).toBe(1);
    expect(updated[2]?.sortOrder).toBe(0);
  });
});
