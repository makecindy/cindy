import { beforeEach, describe, expect, it, vi } from 'vitest';

const manageAppPreferences = vi.hoisted(() => vi.fn());
vi.mock('../preferences.js', () => ({ manageAppPreferences }));

import { configureModelSettingsActions, manageAppModels } from '../models.js';

// #12181: a provider that left the catalog keeps its per-model visibility
// overrides. value=null is documented as "delete the override and follow the
// default", so removing an orphan entry must not require re-adding the provider.
const orphan = { providerId: 'magpie-bac7deb4', agent: 'pi' as const, modelId: 'old-model' };
const live = { providerId: 'relay', agent: 'pi' as const, modelId: 'kept' };

describe('model visibility override cleanup', () => {
  beforeEach(() => {
    manageAppPreferences.mockReset();
    configureModelSettingsActions({
      owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
      list: async () => ({ providers: [{ id: 'relay', models: { pi: [{ id: 'kept', defaultEnabled: true }] } }],
        modelVisibilityOverrides: { 'pi:magpie-bac7deb4:old-model': false } }),
    } as unknown as Parameters<typeof configureModelSettingsActions>[0]);
  });

  it('removes an override whose provider is no longer in the catalog', async () => {
    manageAppPreferences.mockResolvedValue({ modelVisibility: { visible: true, customized: false } });

    const result = await manageAppModels({ operation: 'set', target: orphan, change: { setting: 'visible', value: null } },
      async () => {});

    expect(manageAppPreferences).toHaveBeenCalledWith('model-visibility', undefined,
      { target: orphan, visible: null, defaultEnabled: undefined });
    expect(result).toMatchObject({ setting: 'visible', result: { customized: false } });
  });

  // Codex P2: a reset for a key that was never in the catalog or in the overrides is not a
  // no-op — the renderer records it in followCatalogKeys and nothing removes it again, so a
  // mistyped target would pile up permanently. Only a stored orphan override may be cleared.
  it('refuses to reset a key that has neither a catalog entry nor an override', async () => {
    const mistyped = { providerId: 'magpie-bac7deb4', agent: 'pi' as const, modelId: 'old-modle' };

    await expect(manageAppModels({ operation: 'set', target: mistyped, change: { setting: 'visible', value: null } },
      async () => {})).rejects.toThrow('MODEL_NOT_IN_CATALOG');
    expect(manageAppPreferences).not.toHaveBeenCalled();
  });

  // Codex P1: media entries are not in the chat selector and are read through their own
  // source agent. This tool only owns the selector switch, so it never edits them —
  // refusing beats reporting a reset that cleaned a key nobody reads.
  it('never edits a media-only model through the selector switch', async () => {
    configureModelSettingsActions({
      owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
      list: async () => ({ providers: [{ id: 'relay', models: { pi: [], codex: [] },
        imageModels: [{ id: 'openai/old-image', name: 'Old Image', defaultEnabled: false, sourceAgent: 'codex' }] }],
        modelVisibilityOverrides: { 'codex:relay:openai/old-image': false } }),
    } as unknown as Parameters<typeof configureModelSettingsActions>[0]);

    for (const value of [null, false, true] as const) {
      await expect(manageAppModels({ operation: 'set',
        target: { providerId: 'relay', agent: 'codex', modelId: 'openai/old-image' },
        change: { setting: 'visible', value } }, async () => {})).rejects.toThrow('MODEL_NOT_IN_CATALOG');
    }
    expect(manageAppPreferences).not.toHaveBeenCalled();
  });

  // Codex P1: the override map joins its parts with `:`, and provider/model ids may contain
  // `:` too (`custom:xai`). A stored `pi:custom:xai:foo` is also spelled by the different
  // target `(pi, custom, xai:foo)`, so "the key exists" cannot prove ownership.
  it('refuses an orphan key another catalog entry spells the same way', async () => {
    configureModelSettingsActions({
      owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
      list: async () => ({ providers: [{ id: 'custom:xai', models: { pi: [{ id: 'foo', defaultEnabled: true }] } }],
        modelVisibilityOverrides: { 'pi:custom:xai:foo': false } }),
    } as unknown as Parameters<typeof configureModelSettingsActions>[0]);

    // (pi, custom, xai:foo) reads the same key but is not the model that owns it.
    await expect(manageAppModels({ operation: 'set',
      target: { providerId: 'custom', agent: 'pi', modelId: 'xai:foo' },
      change: { setting: 'visible', value: null } }, async () => {})).rejects.toThrow('MODEL_NOT_IN_CATALOG');
    expect(manageAppPreferences).not.toHaveBeenCalled();
  });

  it('keeps refusing an explicit on/off choice for a model outside the catalog', async () => {
    await expect(manageAppModels({ operation: 'set', target: orphan, change: { setting: 'visible', value: true } },
      async () => {})).rejects.toThrow('MODEL_NOT_IN_CATALOG');
    expect(manageAppPreferences).not.toHaveBeenCalled();
  });

  it('refuses an orphan key a media entry spells through its own source agent', async () => {
    configureModelSettingsActions({
      owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
      list: async () => ({ providers: [{ id: 'custom:xai', agents: ['pi'], models: { pi: [] },
        imageModels: [{ id: 'foo', name: 'Foo Image', defaultEnabled: true, sourceAgent: 'pi' }] }],
        modelVisibilityOverrides: { 'pi:custom:xai:foo': false } }),
    } as unknown as Parameters<typeof configureModelSettingsActions>[0]);

    // (pi, custom, xai:foo) spells the media route's key but the selector switch never owns it.
    await expect(manageAppModels({ operation: 'set',
      target: { providerId: 'custom', agent: 'pi', modelId: 'xai:foo' },
      change: { setting: 'visible', value: null } }, async () => {})).rejects.toThrow('MODEL_NOT_IN_CATALOG');
    expect(manageAppPreferences).not.toHaveBeenCalled();
  });

  it('refuses an orphan key the mirror projection spells under the first agent', async () => {
    configureModelSettingsActions({
      owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
      list: async () => ({ providers: [{ id: 'custom:xai', agents: ['codex', 'pi'], models: { codex: [], pi: [] },
        imageModels: [{ id: 'foo', name: 'Foo Image', defaultEnabled: true, sourceAgent: 'pi' }] }],
        modelVisibilityOverrides: { 'codex:custom:xai:foo': false } }),
    } as unknown as Parameters<typeof configureModelSettingsActions>[0]);

    // The legacy snapshot projects media under the first agent (codex), so that key belongs
    // to the media route even though the viewer reads it through `pi`.
    await expect(manageAppModels({ operation: 'set',
      target: { providerId: 'custom', agent: 'codex', modelId: 'xai:foo' },
      change: { setting: 'visible', value: null } }, async () => {})).rejects.toThrow('MODEL_NOT_IN_CATALOG');
    expect(manageAppPreferences).not.toHaveBeenCalled();
  });

  it('refuses an orphan key a live colon provider spells without the retired model', async () => {
    configureModelSettingsActions({
      owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
      list: async () => ({ providers: [{ id: 'custom:xai', agents: ['pi'], models: { pi: [] } }],
        modelVisibilityOverrides: { 'pi:custom:xai:foo': false } }),
    } as unknown as Parameters<typeof configureModelSettingsActions>[0]);

    // `custom:xai` still exists but `foo` was retired, so no entry scan can see the key.
    await expect(manageAppModels({ operation: 'set',
      target: { providerId: 'custom', agent: 'pi', modelId: 'xai:foo' },
      change: { setting: 'visible', value: null } }, async () => {})).rejects.toThrow('MODEL_NOT_IN_CATALOG');
    expect(manageAppPreferences).not.toHaveBeenCalled();
  });

  it('still clears an orphan key whose parts contain no colon', async () => {
    configureModelSettingsActions({
      owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
      list: async () => ({ providers: [{ id: 'relay', agents: ['pi'], models: { pi: [] },
        imageModels: [{ id: 'bar', name: 'Bar Image', defaultEnabled: true, sourceAgent: 'pi' }] }],
        modelVisibilityOverrides: { 'pi:magpie-bac7deb4:old-image': false } }),
    } as unknown as Parameters<typeof configureModelSettingsActions>[0]);
    manageAppPreferences.mockResolvedValue({ modelVisibility: { visible: true, customized: false } });

    const target = { providerId: 'magpie-bac7deb4', agent: 'pi' as const, modelId: 'old-image' };
    await expect(manageAppModels({ operation: 'set', target,
      change: { setting: 'visible', value: null } }, async () => {})).resolves.toMatchObject({ setting: 'visible' });
    expect(manageAppPreferences).toHaveBeenCalledWith('model-visibility', undefined,
      { target, visible: null, defaultEnabled: undefined });
  });

  it('reports failure when the override survives the reset', async () => {
    manageAppPreferences.mockResolvedValue({ modelVisibility: { visible: false, customized: true } });

    await expect(manageAppModels({ operation: 'set', target: orphan, change: { setting: 'visible', value: null } },
      async () => {})).rejects.toThrow('MODEL_VISIBILITY_NOT_CONFIRMED');
  });

  it('still applies and confirms an explicit choice for a catalog model', async () => {
    manageAppPreferences.mockResolvedValue({ modelVisibility: { visible: false, customized: true } });

    const result = await manageAppModels({ operation: 'set', target: live, change: { setting: 'visible', value: false } },
      async () => {});

    expect(manageAppPreferences).toHaveBeenCalledWith('model-visibility', undefined,
      { target: live, visible: false, defaultEnabled: true });
    expect(result).toMatchObject({ result: { visible: false, customized: true } });
  });
});

// Unit, through manageAppModels (what list_model_providers and configure_model_provider call).
// 2026-11-28: list_model_providers({}) returned 319,743 characters, the settings page's whole
// catalog; an Agent running on another computer could not read the file its harness spilled it
// into. Gap: no test read the list result at all. Minimal failing input: any catalog with many
// providers; here 24 providers × 3 engines × 60 models with settings-page metadata.
describe('provider catalog read by an Agent', () => {
  const heavy = (id: string, index: number) => ({ id, name: `Model ${index}`, contextWindow: 200_000,
    efforts: ['low', 'high'], defaultEffort: 'high', mode: index === 0 ? 'image_generation' : 'chat',
    ...(index === 0 ? { modalities: { input: ['text'], output: ['image'] } } : {}),
    ...(index === 1 ? { disabled: true } : {}), defaultEnabled: index !== 2,
    route: { baseUrl: 'https://upstream.invalid/v1', wireProtocol: 'openai-responses' },
    displayPricing: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    availableInterfaces: [{ profileId: 'p', providerId: 'x', revision: 'r', api: 'openai-responses', wireModelId: id, compatibility: [] }] });
  const catalog = () => ({
    dataOwnerId: 'owner', ownerGeneration: 7, providerOrder: ['relay-0', 'relay-1'],
    modelVisibilityOverrides: { 'pi:relay-0:m-2': true, 'pi:relay-1:m-3': false },
    providers: Array.from({ length: 24 }, (_, p) => ({
      id: `relay-${p}`, name: `Relay ${p}`, source: 'user', agents: ['claude-code', 'codex', 'pi'], connected: p !== 5,
      ...(p === 5 ? { suspended: true } : {}), ...(p === 1 ? { subscriptionAccountPool: 'openai' } : {}),
      routing: { pi: { baseUrl: 'https://upstream.invalid/v1' } },
      models: Object.fromEntries(['claude-code', 'codex', 'pi'].map(agent =>
        [agent, Array.from({ length: 60 }, (_, m) => heavy(`m-${m}`, m))])),
      imageModels: [{ id: 'img', name: 'Image', mode: 'image_generation', modalities: { input: ['text'], output: ['image'] }, sourceAgent: 'pi' }],
    })),
  });
  const presentation = vi.fn(async () => {});
  beforeEach(() => {
    presentation.mockClear();
    configureModelSettingsActions({ owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 7 }), list: async () => catalog(), presentation, readContextLimits: () => ({}),
    } as unknown as Parameters<typeof configureModelSettingsActions>[0]);
  });
  const size = (value: unknown) => JSON.stringify(value).length;

  it('lists every provider in a few kilobytes, without models or settings-page internals', async () => {
    const result = await manageAppModels({ operation: 'list' }, async () => {}) as Record<string, any>;

    expect(size(catalog())).toBeGreaterThan(1_000_000);
    expect(size(result)).toBeLessThan(8_000);
    expect(result.providers).toHaveLength(24);
    expect(result.providers[1]).toMatchObject({ id: 'relay-1', connected: true, subscriptionAccountPool: 'openai',
      models: { 'claude-code': 60, codex: 60, pi: 60, image: 1 } });
    expect(result.providers[5]).toMatchObject({ id: 'relay-5', connected: false, suspended: true });
    expect(result.providerOrder).toEqual(['relay-0', 'relay-1']);
    for (const internal of ['dataOwnerId', 'ownerGeneration', 'modelVisibilityOverrides']) expect(result).not.toHaveProperty(internal);
    expect(JSON.stringify(result)).not.toContain('upstream.invalid');
  });

  it('reads one provider’s models by engine, name and page, with the state the model tools act on', async () => {
    const first = await manageAppModels({ operation: 'list', providerId: 'relay-0', agent: 'pi', limit: 4 }, async () => {}) as Record<string, any>;

    expect(first).toMatchObject({ total: 61, offset: 0, nextOffset: 4, providers: [{ id: 'relay-0' }] });
    expect(first.models).toEqual([
      { kind: 'chat', agent: 'pi', id: 'm-0', name: 'Model 0', mode: 'image_generation', modalities: { input: ['text'], output: ['image'] },
        contextWindow: 200_000, efforts: ['low', 'high'], defaultEffort: 'high', visible: true },
      expect.objectContaining({ id: 'm-1', disabled: true, visible: true }),
      // Hidden by default, shown by this provider's own override; relay-1's override stays out.
      expect.objectContaining({ id: 'm-2', visible: true, visibilityCustomized: true }),
      expect.objectContaining({ id: 'm-3', visible: true }),
    ]);
    expect(first.models[3]).not.toHaveProperty('visibilityCustomized');

    const named = await manageAppModels({ operation: 'list', providerId: 'relay-0', query: 'IMG' }, async () => {}) as Record<string, any>;
    expect(named).toMatchObject({ total: 1, nextOffset: null, models: [{ kind: 'image', id: 'img', agents: ['pi'], mode: 'image_generation' }] });

    // A page never exceeds the character budget, whatever limit asks for.
    const widest = await manageAppModels({ operation: 'list', providerId: 'relay-0', limit: 200 }, async () => {}) as Record<string, any>;
    expect(widest.total).toBe(181);
    expect(size(widest)).toBeLessThan(32_000);
    const rest = await manageAppModels({ operation: 'list', providerId: 'relay-0', offset: widest.nextOffset, limit: 200 }, async () => {}) as Record<string, any>;
    expect(rest.offset).toBe(widest.models.length);
    expect(rest.models[0]).not.toEqual(widest.models[0]);

    expect(await manageAppModels({ operation: 'list', providerId: 'missing' }, async () => {}))
      .toMatchObject({ providers: [], models: [], total: 0 });
  });

  it('answers a provider change with that provider only', async () => {
    const result = await manageAppModels({ operation: 'provider', change: { action: 'rename', providerId: 'relay-3', name: 'Renamed' } },
      async () => {}) as Record<string, any>;

    expect(presentation).toHaveBeenCalledOnce();
    expect(result.providers.map((provider: { id: string }) => provider.id)).toEqual(['relay-3']);
    expect(size(result)).toBeLessThan(32_000);
  });

  // Compatibility: a plugin's own code was written against the settings-page catalog shape.
  it('keeps the original catalog shape for plugin code', async () => {
    const result = await manageAppModels({ operation: 'list', providerId: 'relay-0', catalog: 'full' }, async () => {}) as Record<string, any>;

    expect(result).toMatchObject({ scope: 'local', dataOwnerId: 'owner', ownerGeneration: 7,
      modelVisibilityOverrides: { 'pi:relay-0:m-2': true, 'pi:relay-1:m-3': false } });
    expect(result.providers).toHaveLength(1);
    expect(result.providers[0].models.pi[0].route).toEqual({ baseUrl: 'https://upstream.invalid/v1', wireProtocol: 'openai-responses' });
  });
});
