import { describe, expect, it } from 'vitest';
import type { ProviderView } from '../registry.js';
import type { CatalogModel } from '../types.js';
import { sameRunLocationProvider, duplicateSubscriptionProviders, sameSubscriptionAccounts, listedSourceFolds, effectiveRunLocation } from '../subscriptionIdentity.js';
const model: CatalogModel = { id: 'sol', name: 'Sol', contextWindow: 200_000, efforts: ['high'], defaultEffort: 'high' };
const source = (id: string, extra: Partial<ProviderView> = {}) => ({
  id, connected: true, agents: ['codex'], models: { codex: [model] },
  subscriptionAccountKeys: ['person-workspace'], ...extra,
} as ProviderView);
describe('subscription presentation identity', () => {
  it('folds verified logins even with different connection ids, without changing routes', () => {
    const local = source('openai'); const remote = source('independent');
    expect(sameRunLocationProvider(local, remote)).toBe(true);
    expect([...duplicateSubscriptionProviders([local, remote])]).toEqual([['independent', 'openai']]);
    expect(remote.id).toBe('independent');
  });
  it('keeps different workspaces, unknown old peers, additional models and paused sources separate', () => {
    const local = source('openai');
    for (const other of [
      source('independent', { subscriptionAccountKeys: ['other-workspace'] }),
      source('independent', { subscriptionAccountKeys: undefined }),
      source('independent', { suspended: true }),
      source('independent', { models: { codex: [{ ...model, id: 'extra', name: 'Extra' }] } }),
      source('independent', { subscriptionAccountKeys: ['person-workspace', 'second-person'] }),
    ]) expect(duplicateSubscriptionProviders([local, other]).size).toBe(0);
    expect(sameRunLocationProvider(local, source('openai', { subscriptionAccountKeys: undefined }))).toBe(false);
  });
  it('retains different visible models and rejects malformed duplicate identity sets', () => {
    const a = source('a'); const b = source('b');
    expect(duplicateSubscriptionProviders([a, b], id => id === 'b').size).toBe(0);
    expect(sameSubscriptionAccounts(source('a', { subscriptionAccountKeys: ['a', 'a'] }), source('b', { subscriptionAccountKeys: ['a', 'b'] }))).toBe(false);
    const withImages = source('a', { imageModels: [{ id: 'image', name: 'Image' }] });
    expect(duplicateSubscriptionProviders([withImages, b]).get('b')).toBe('a');
    expect(duplicateSubscriptionProviders([b, withImages]).size).toBe(0);
  });
  it('never folds groups; a logged-out built-in can still borrow a matching route', () => {
    const group = { ...source('group'), group: { members: [] } };
    expect(duplicateSubscriptionProviders([group, source('openai')]).size).toBe(0);
    expect(sameRunLocationProvider(source('openai', { connected: false, subscriptionAccountKeys: undefined }), source('openai'))).toBe(true);
  });
  it.each([
    { efforts: ['ultra'] },
    { reasoningEfforts: ['xhigh'] },
    { effortsUnknown: true },
    { thinkingToggle: true },
    { supportsFastMode: true },
    { supportsUltrafastMode: true },
    { fastModelId: 'sol-fast' },
  ])('keeps the connection offering extra selectable capabilities: %j', capabilities => {
    const ordinary = source('openai');
    const additional = source('independent', {
      models: { codex: [{ ...ordinary.models.codex![0], ...capabilities }] } as ProviderView['models'],
    });
    expect(duplicateSubscriptionProviders([ordinary, additional]).size).toBe(0);
    expect(duplicateSubscriptionProviders([additional, { ...additional, id: 'same' }]).get('same')).toBe('independent');
  });
});

describe('listedSourceFolds', () => {
  const hidden = (folds: ReturnType<typeof listedSourceFolds>) => [
    ...[...folds.hiddenBase].map(id => `base:${id}`),
    ...[...folds.hiddenOther].flatMap(([device, ids]) => [...ids].map(id => `${device}:${id}`)),
  ].sort();
  it('lists an equal source on another computer once, under the base computer', () => {
    expect(hidden(listedSourceFolds({ base: [source('openai')], others: [{ deviceId: 'rog', providers: [source('openai')] }] })))
      .toEqual(['rog:openai']);
  });
  it('keeps groups, different accounts and sources with more models', () => {
    const others = [{ deviceId: 'rog', providers: [
      { ...source('group'), group: { members: [] } } as ProviderView,
      source('other', { subscriptionAccountKeys: ['other-workspace'] }),
      source('more', { models: { codex: [model, { ...model, id: 'extra', name: 'Extra' }] } }),
    ] }];
    expect(hidden(listedSourceFolds({ base: [source('openai')], others }))).toEqual([]);
  });
  it('folds equal sources offered by two other computers when the base computer has none', () => {
    const others = [{ deviceId: 'rog', providers: [source('openai')] }, { deviceId: 'mini', providers: [source('openai-2')] }];
    expect(hidden(listedSourceFolds({ base: [], others }))).toEqual(['mini:openai-2']);
  });
  it('folds two other computers offering more than this computer, keeping one of them', () => {
    const more = (id: string) => source(id, { models: { codex: [model, { ...model, id: 'extra', name: 'Extra' }] } });
    const others = [{ deviceId: 'rog', providers: [more('openai')] }, { deviceId: 'mini', providers: [more('openai')] }];
    expect(hidden(listedSourceFolds({ base: [source('openai')], others }))).toEqual(['mini:openai']);
  });
  it('keeps the current source listed and lets its equal step aside', () => {
    const others = [{ deviceId: 'rog', providers: [source('openai')] }];
    expect(hidden(listedSourceFolds({ base: [source('openai')], others, current: { deviceId: 'rog', providerId: 'openai' } })))
      .toEqual(['base:openai']);
    const current = listedSourceFolds({ base: [source('a'), source('b')], current: { deviceId: null, providerId: 'b' } });
    expect(hidden(current)).toEqual(['base:a']);
    expect([...current.foldedInto]).toEqual([['\na', { deviceId: null, providerId: 'b' }]]);
  });
  it('honors the run location only where asked', () => {
    const base = [{ ...source('openai'), runLocation: 'rog' } as ProviderView];
    const others = [{ deviceId: 'rog', providers: [source('openai')] }];
    expect(hidden(listedSourceFolds({ base, others, honorRunLocation: true }))).toEqual(['base:openai']);
    expect(hidden(listedSourceFolds({ base, others }))).toEqual(['rog:openai']);
    expect(hidden(listedSourceFolds({ base, others, honorRunLocation: true, current: { deviceId: null, providerId: 'openai' } }))).toEqual([]);
  });
  it('keeps this computer as the run location while its provider is momentarily unusable', () => {
    expect(effectiveRunLocation({}, [{ deviceId: 'rog' }])).toBe('local');
    expect(effectiveRunLocation({ runLocation: 'rog' }, [{ deviceId: 'rog' }])).toBe('rog');
    expect(effectiveRunLocation({ runLocation: 'rog' }, [])).toBe('local');
  });
  it('lists another computer\'s copy of an unusable local provider and asks before using it', () => {
    const base = [source('openai', { connected: false })];
    const others = [{ deviceId: 'rog', providers: [source('openai')] }, { deviceId: 'mini', providers: [source('openai')] }];
    const picker = listedSourceFolds({ base, others, honorRunLocation: true });
    expect(hidden(picker)).toEqual(['mini:openai']);
    expect([...picker.askBeforeUse]).toEqual([['rog\nopenai', 'openai']]);
    const onLocal = listedSourceFolds({ base, others, honorRunLocation: true, current: { deviceId: null, providerId: 'openai' } });
    expect([...onLocal.askBeforeUse.keys()]).toEqual(['rog\nopenai']);
    expect(onLocal.hiddenBase.size).toBe(0);
    expect(listedSourceFolds({ base, others, honorRunLocation: true, current: { deviceId: 'rog', providerId: 'openai' } })
      .askBeforeUse.size).toBe(0);
    expect(hidden(listedSourceFolds({ base, others }))).toEqual(['mini:openai', 'rog:openai']);
    expect(listedSourceFolds({ base: [source('openai')], others, honorRunLocation: true }).askBeforeUse.size).toBe(0);
  });
  it('keeps other computers with known different accounts listed beside the current copy of an unusable local provider', () => {
    const base = [source('anthropic', { connected: false, subscriptionAccountKeys: undefined })];
    const others = ['a', 'b', 'c'].map(deviceId => ({ deviceId, providers: [source('anthropic', { subscriptionAccountKeys: [`acct-${deviceId}`] })] }));
    const fresh = listedSourceFolds({ base, others, honorRunLocation: true });
    expect(hidden(fresh)).toEqual([]);
    expect([...fresh.askBeforeUse.keys()]).toEqual(['a\nanthropic', 'b\nanthropic', 'c\nanthropic']);
    const existing = listedSourceFolds({ base, others, honorRunLocation: true, current: { deviceId: 'a', providerId: 'anthropic' } });
    expect(hidden(existing)).toEqual(['base:anthropic']);
    expect(existing.askBeforeUse.size).toBe(0);
    const pinned = base.map(provider => ({ ...provider, runLocation: 'a' }));
    expect(hidden(listedSourceFolds({ base: pinned, others, honorRunLocation: true }))).toEqual(['base:anthropic']);
    const sameAccount = ['a', 'b', 'c'].map(deviceId => ({ deviceId, providers: [source('anthropic')] }));
    expect(hidden(listedSourceFolds({ base, others: sameAccount, honorRunLocation: true, current: { deviceId: 'a', providerId: 'anthropic' } })))
      .toEqual(['b:anthropic', 'base:anthropic', 'c:anthropic']);
  });
  it('never folds exempt base sources such as provider groups or own shares', () => {
    const others = [{ deviceId: 'rog', providers: [source('openai')] }];
    expect(hidden(listedSourceFolds({ base: [source('openai')], others, baseExempt: id => id === 'openai' }))).toEqual([]);
  });

  it('folds same-account xAI OAuth connections across different ids and older peers while keeping local disabled/different accounts separate', () => {
    const xai = (id: string, extra: Partial<ProviderView> = {}) => ({
      id,
      connected: true,
      agents: ['pi'],
      auth: { method: 'oauth', native: 'xai' },
      models: { pi: [model] },
      ...extra,
    } as ProviderView);
    const local = xai('xai-local', {
      subscriptionAccount: { source: 'oauth', identity: 'dashhuang@gmail.com' },
      subscriptionAccountKeys: ['xai:dashhuang@gmail.com'],
    });
    const remoteOldPeer = xai('xai-mini', {
      subscriptionAccount: { source: 'oauth', identity: 'DashHuang@gmail.com' },
    });
    const remoteOtherEmail = xai('xai-work', {
      subscriptionAccount: { source: 'oauth', identity: 'work@xd.com' },
    });
    const xaiApiKey = {
      id: 'xai-api',
      connected: true,
      agents: ['pi'],
      auth: { method: 'apiKey' },
      models: { pi: [model] },
      subscriptionAccount: { source: 'oauth', identity: 'dashhuang@gmail.com' },
    } as ProviderView;

    expect(sameRunLocationProvider(local, remoteOldPeer)).toBe(true);
    expect(sameRunLocationProvider(local, remoteOtherEmail)).toBe(false);
    expect(sameRunLocationProvider(local, xaiApiKey)).toBe(false);
    expect(hidden(listedSourceFolds({
      base: [local],
      others: [{ deviceId: 'mini', providers: [remoteOldPeer, remoteOtherEmail, xaiApiKey] }],
    }))).toEqual(['mini:xai-mini']);

    expect(hidden(listedSourceFolds({
      base: [{ ...local, suspended: true }],
      others: [{ deviceId: 'mini', providers: [remoteOldPeer] }],
    }))).toEqual([]);
  });

  it('does not mark remote copies unavailable when the base computer only has unconfigured builtin slots', () => {
    const builtinSlot = (id: string, extra: Partial<ProviderView> = {}) => ({
      id,
      name: id,
      source: 'builtin',
      connected: false,
      agents: ['claude-code'],
      auth: { method: 'oauth' },
      models: { 'claude-code': [] },
      ...extra,
    } as ProviderView);
    const remoteBuiltin = (id: string, accountKey: string, extra: Partial<ProviderView> = {}) => ({
      id,
      name: id,
      source: 'builtin',
      connected: true,
      agents: ['claude-code'],
      auth: { method: 'oauth' },
      models: { 'claude-code': [model] },
      subscriptionAccountKeys: [accountKey],
      ...extra,
    } as ProviderView);
    const base = [
      builtinSlot('anthropic', { subscriptionAccount: { source: 'unknown' } }),
      builtinSlot('xai', { auth: { method: 'oauth', native: 'xai' }, subscriptionAccount: { source: 'oauth' } }),
      builtinSlot('openai', { openAiAccount: { source: 'unknown', reconnectRequired: false } }),
    ];
    const others = [
      {
        deviceId: 'studio',
        providers: [
          remoteBuiltin('anthropic', 'acc-1'),
          remoteBuiltin('xai', 'xai:a@example.com', { auth: { method: 'oauth', native: 'xai' } }),
          remoteBuiltin('openai', 'oa-1'),
        ],
      },
      { deviceId: 'mini', providers: [remoteBuiltin('anthropic', 'acc-1')] },
      { deviceId: 'work', providers: [remoteBuiltin('anthropic', 'acc-2')] },
    ];

    const picker = listedSourceFolds({ base, others, honorRunLocation: true });
    expect(picker.askBeforeUse.size).toBe(0);
    expect(hidden(picker)).toEqual(['mini:anthropic']);

    const onRemoteCurrent = listedSourceFolds({
      base,
      others,
      honorRunLocation: true,
      current: { deviceId: 'studio', providerId: 'anthropic' },
    });
    expect(onRemoteCurrent.askBeforeUse.size).toBe(0);
    expect(hidden(onRemoteCurrent)).toEqual(['mini:anthropic']);
  });

  it.each([
    ['retained presentation', { removed: false }],
    ['subscription pool', { subscriptionPool: 'anthropic' as const }],
    ['subscription read unavailable', { subscriptionReadUnavailable: true as const }],
    ['subscription read unreachable', { subscriptionReadUnreachable: true as const }],
    ['bound account keys', { subscriptionAccountKeys: ['acc-1'] }],
    ['subscription identity', { subscriptionAccount: { source: 'oauth' as const, identity: 'user@example.com' } }],
    ['subscription reconnect required', { subscriptionAccount: { source: 'oauth' as const, reconnectRequired: true } }],
    ['openai reconnect required', { openAiAccount: { source: 'oauth' as const, reconnectRequired: true } }],
    ['openai identity', { openAiAccount: { source: 'oauth' as const, identity: 'user@example.com' } }],
    ['openai account key', { openAiAccount: { source: 'oauth' as const, accountKey: 'oa-1' } }],
    ['discovery failure', { modelDiscoveryFailure: { kind: 'unauthorized' as const, at: '2026-01-01T00:00:00Z' } }],
    ['custom name', { customName: true as const }],
  ])('still asks before using a remote copy when a disconnected builtin was configured (%s)', (_label, marker) => {
    const base: ProviderView[] = [{
      id: 'anthropic',
      name: 'Anthropic',
      source: 'builtin',
      connected: false,
      agents: ['claude-code'],
      auth: { method: 'oauth' },
      routing: {},
      models: { 'claude-code': [] },
      ...marker,
    }];
    const others = [{
      deviceId: 'studio',
      providers: [{
        id: 'anthropic',
        name: 'Anthropic',
        source: 'builtin',
        connected: true,
        agents: ['claude-code'],
        auth: { method: 'oauth' },
        routing: {},
        models: { 'claude-code': [model] },
        subscriptionAccountKeys: ['acc-1'],
      } satisfies ProviderView],
    }];
    const picker = listedSourceFolds({ base, others, honorRunLocation: true });
    expect([...picker.askBeforeUse]).toEqual([['studio\nanthropic', 'anthropic']]);
  });

  it('still asks before using a remote copy when the current task uses an unconfigured local slot or a disconnected user provider', () => {
    const unconfiguredLocal: ProviderView = {
      id: 'anthropic',
      name: 'Anthropic',
      source: 'builtin',
      connected: false,
      agents: ['claude-code'],
      auth: { method: 'oauth' },
      routing: {},
      models: { 'claude-code': [] },
    };
    const remoteAnthropic: ProviderView = {
      id: 'anthropic',
      name: 'Anthropic',
      source: 'builtin',
      connected: true,
      agents: ['claude-code'],
      auth: { method: 'oauth' },
      routing: {},
      models: { 'claude-code': [model] },
      subscriptionAccountKeys: ['acc-1'],
    };
    const currentLocal = listedSourceFolds({
      base: [unconfiguredLocal],
      others: [{ deviceId: 'studio', providers: [remoteAnthropic] }],
      honorRunLocation: true,
      current: { deviceId: null, providerId: 'anthropic' },
    });
    expect([...currentLocal.askBeforeUse]).toEqual([['studio\nanthropic', 'anthropic']]);

    const disconnectedUser = { ...unconfiguredLocal, id: 'custom-a', source: 'user' as const };
    const remoteUser = { ...remoteAnthropic, id: 'custom-a', source: 'user' as const, subscriptionAccountKeys: undefined };
    const userPicker = listedSourceFolds({
      base: [disconnectedUser],
      others: [{ deviceId: 'studio', providers: [remoteUser] }],
      honorRunLocation: true,
    });
    expect([...userPicker.askBeforeUse]).toEqual([['studio\ncustom-a', 'custom-a']]);
  });
});
