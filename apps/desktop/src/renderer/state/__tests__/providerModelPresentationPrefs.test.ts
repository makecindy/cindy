import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __resetForTest,
  getProviderModelPresentationPrefs,
  isProviderModelGroupHidden,
  resetProviderModelOrder,
  setProviderGroupHidden,
  setProviderGroupModelOrder,
  setProviderGroupOrder,
  setProviderModelPresentationPrefsOwner,
} from '../providerModelPresentationPrefs';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

describe('providerModelPresentationPrefs store', () => {
  beforeEach(() => {
    vi.stubGlobal('window', {
      localStorage: createMemoryStorage(),
      addEventListener: vi.fn(),
    });
    __resetForTest();
  });

  afterEach(() => {
    __resetForTest();
    vi.unstubAllGlobals();
  });

  it('persists group order, intra-group model order, and group visibility toggles per owner', () => {
    setProviderModelPresentationPrefsOwner('owner-a');
    setProviderGroupOrder('magpie', ['supplier:openai', 'routing']);
    setProviderGroupModelOrder('magpie', 'supplier:openai', ['gpt-5-mini', 'gpt-5']);
    setProviderGroupHidden('magpie', 'supplier:anthropic', true);

    expect(getProviderModelPresentationPrefs('magpie')).toEqual({
      groupOrder: ['supplier:openai', 'routing'],
      modelOrderByGroup: { 'supplier:openai': ['gpt-5-mini', 'gpt-5'] },
      hiddenGroups: { 'supplier:anthropic': true },
    });
    expect(
      isProviderModelGroupHidden('magpie', {
        id: 'claude-sonnet-4',
        discoveredSource: { kind: 'magpie', providerId: 'anthropic', label: 'Claude Sonnet 4 · Anthropic' },
      }),
    ).toBe(true);

    setProviderModelPresentationPrefsOwner('owner-b');
    expect(getProviderModelPresentationPrefs('magpie')).toEqual({});

    setProviderModelPresentationPrefsOwner('owner-a');
    expect(getProviderModelPresentationPrefs('magpie')).toEqual({
      groupOrder: ['supplier:openai', 'routing'],
      modelOrderByGroup: { 'supplier:openai': ['gpt-5-mini', 'gpt-5'] },
      hiddenGroups: { 'supplier:anthropic': true },
    });
  });

  it('resets order overrides while preserving hiddenGroups toggles', () => {
    setProviderModelPresentationPrefsOwner('owner-a');
    setProviderGroupOrder('magpie', ['supplier:openai', 'routing']);
    setProviderGroupModelOrder('magpie', 'routing', ['auto/fast', 'auto/default']);
    setProviderGroupHidden('magpie', 'supplier:openai', true);

    resetProviderModelOrder('magpie');

    expect(getProviderModelPresentationPrefs('magpie')).toEqual({
      hiddenGroups: { 'supplier:openai': true },
    });

    setProviderGroupHidden('magpie', 'supplier:openai', false);
    expect(getProviderModelPresentationPrefs('magpie')).toEqual({});
  });
});
