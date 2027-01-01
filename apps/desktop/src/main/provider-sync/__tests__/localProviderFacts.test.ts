import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { CustomProviderConfig, ProviderView } from '@cindy/model-providers';
import { isProviderDefinitionFingerprint, isProviderEntryKey } from '@cindy/model-providers/provider-use';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import {
  buildLocalProviderFacts,
  createBoundProviderReader,
  createLocalProviderReader,
  localProviderEntryKeys,
  pluginEngineCanServeRemotely,
  providerIdDigest,
  providerNameWithoutEmail,
  providerPlaceFingerprint,
  type LocalProviderInventory,
  type LocalProviderSources,
} from '../localProviderFacts.js';

const STUDIO = 'studio-1';

function provider(id: string, extra: Partial<ProviderView> = {}): ProviderView {
  return {
    id, name: id, source: 'user', agents: ['codex'], auth: { method: 'apiKey' }, routing: {}, models: {}, connected: true,
    ...extra,
  } as ProviderView;
}

const builtin = (id: string, extra: Partial<ProviderView> = {}) =>
  provider(id, { source: 'builtin', auth: { method: 'oauth' }, ...extra });

function custom(id: string, extra: Partial<CustomProviderConfig> = {}): CustomProviderConfig {
  return {
    id, name: id,
    runtimes: { codex: { baseUrl: 'https://relay.example/v1', models: [{ id: 'm-1' }] } },
    ...extra,
  } as CustomProviderConfig;
}

function engine(harnessId: string, extra: Partial<PluginEngineView> = {}): PluginEngineView {
  const key = `instance-on-this-computer:${harnessId}`;
  return {
    key, providerId: `acp-plugin:${key}`, ghostId: 'acme-agent', harnessId, name: harnessId,
    availability: { state: 'available' }, models: [{ id: 'default', displayName: 'Default' }],
    permissionModes: [], defaultPermissionMode: 'ask',
    ...extra,
  } as PluginEngineView;
}

function inventory(input: Partial<LocalProviderInventory> & { pinned?: Record<string, string>; open?: string[] }): LocalProviderInventory {
  return {
    providers: [], customConfigs: [], pluginEngines: [],
    runLocation: (id) => input.pinned?.[id],
    remoteAllowed: (id) => input.open?.includes(id) ?? false,
    ...input,
  };
}

const facts = (input: Parameters<typeof inventory>[0]) => buildLocalProviderFacts(inventory(input));
const one = (input: Parameters<typeof inventory>[0]) => {
  const all = facts(input);
  expect(all).toHaveLength(1);
  return all[0]!;
};

describe('what this computer has', () => {
  it('records a built-in sign-in the way its switches are set', () => {
    expect(one({ providers: [builtin('anthropic', { name: 'Anthropic' })], open: ['anthropic'] })).toEqual({
      localId: 'anthropic', kind: 'builtin', name: 'Anthropic', family: 'anthropic',
      presence: 'here', use: { mode: 'direct' }, status: 'ready',
    });
    expect(one({ providers: [builtin('openai')] })).toMatchObject({ presence: 'here', use: { mode: 'direct' }, status: 'serving-closed' });
    expect(one({ providers: [builtin('xai', { connected: false, suspended: true })] }))
      .toMatchObject({ presence: 'here', use: { mode: 'off' }, status: 'needs-login' });
    expect(one({ providers: [builtin('openai', { connected: false })], pinned: { openai: 'laptop-2' } }))
      .toMatchObject({ presence: 'here', use: { mode: 'via', via: ['laptop-2'] }, status: 'needs-login' });
    expect(one({ providers: [builtin('openai', { suspended: true })], pinned: { openai: 'laptop-2' } }).use).toEqual({ mode: 'off' });
  });

  it('does not take a built-in sign-in that was never used here for something this computer has', () => {
    const never = one({ providers: [builtin('openai', { connected: false })] });
    expect(never).toMatchObject({ presence: 'known', use: { mode: 'direct' }, status: 'needs-login' });
    expect(one({ providers: [builtin('openai', { connected: false })], pinned: { openai: 'local' } }).presence).toBe('known');
    expect(one({ providers: [builtin('openai', { connected: false })], pinned: { openai: 'not a device' } }))
      .toMatchObject({ presence: 'known', use: { mode: 'direct' } });
  });

  it('leaves out what has its own account-wide channel, and what is no longer here', () => {
    expect(facts({
      providers: [
        builtin('xd', { auth: { method: 'managed' } }),
        builtin('gemini', { auth: { method: 'apiKey' } }),
        builtin('some-later-login'),
        builtin('openai', { auth: { method: 'apiKey' } }),
        provider('company-pool', { source: 'organization' }),
        provider('byok-acme'),
        provider('gone', { removed: true }),
        provider('merged', { subscriptionPoolAlias: true, auth: { method: 'oauth', native: 'codex' } }),
      ],
    })).toEqual([]);
  });

  it('describes an API provider without anything secret', () => {
    const config = custom('relay', {
      name: 'Relay (me@example.com)',
      runtimes: {
        codex: {
          baseUrl: 'https://user:pass@relay.example/v1?api_key=SECRET', modelsUrl: 'https://relay.example/models#frag',
          headers: { authorization: 'Bearer SECRET' }, headersState: 'configured',
          models: [{ id: 'm-1', name: 'M 1' }],
        },
      },
    });
    const fact = one({ providers: [provider('relay', { name: 'Relay (me@example.com)' })], customConfigs: [config], open: ['relay'] });
    expect(fact).toEqual({
      localId: 'relay', kind: 'api', name: 'Relay', presence: 'here', use: { mode: 'direct' }, status: 'ready',
      fingerprint: providerPlaceFingerprint(custom('relay', {
        runtimes: { codex: { baseUrl: 'https://relay.example/v1', modelsUrl: 'https://relay.example/models', models: [] } },
      })),
    });
    expect(isProviderDefinitionFingerprint(fact.fingerprint)).toBe(true);
    expect(JSON.stringify(fact)).not.toMatch(/SECRET|example|me@|pass|m-1|M 1|https/);
    expect(config.runtimes.codex?.headers).toEqual({ authorization: 'Bearer SECRET' });
  });

  it('has no fingerprint for a provider it has no saved configuration of, or whose sign-in cannot be repeated elsewhere', () => {
    const unsaved = one({ providers: [provider('relay', { routing: { codex: { upstream: 'https://relay.example/v1' } } } as Partial<ProviderView>)] });
    expect(unsaved).toMatchObject({ kind: 'api', status: 'serving-closed' });
    expect(unsaved).not.toHaveProperty('fingerprint');
    const odd = one({ providers: [provider('odd')], customConfigs: [custom('odd', { auth: { method: 'oauth', native: 'codex' } })] });
    expect(odd).toMatchObject({ kind: 'api' });
    expect(odd).not.toHaveProperty('fingerprint');
    const nowhere = one({ providers: [provider('nowhere')], customConfigs: [custom('nowhere', { runtimes: {} })] });
    expect(nowhere).toMatchObject({ kind: 'api' });
    expect(nowhere).not.toHaveProperty('fingerprint');
  });

  it('tells a missing key from a missing sign-in', () => {
    expect(one({ providers: [provider('relay', { connected: false })], customConfigs: [custom('relay')] }).status).toBe('needs-key');
    const oauth = { method: 'oauth', oauth: { clientId: 'public-client', tokenUrl: 'https://id.example/token?hint=1' } } as CustomProviderConfig['auth'];
    const signIn = one({
      providers: [provider('portal', { connected: false, auth: { method: 'oauth', oauth: oauth!.oauth } as ProviderView['auth'] })],
      customConfigs: [custom('portal', { auth: oauth })],
    });
    expect(signIn).toMatchObject({ kind: 'api', status: 'needs-login' });
    expect(isProviderDefinitionFingerprint(signIn.fingerprint)).toBe(true);
    expect(signIn.fingerprint).not.toBe(providerPlaceFingerprint(custom('portal')));
    expect(JSON.stringify(signIn)).not.toMatch(/id\.example|public-client|hint/);
  });

  it('keeps another account of a subscription apart, and never sends its e-mail address', () => {
    const fact = one({
      providers: [provider('openai-2', { name: 'ChatGPT · second@example.com', auth: { method: 'oauth', native: 'codex' }, subscriptionPool: 'openai' })],
      customConfigs: [custom('openai-2', { auth: { method: 'oauth', native: 'codex' } })],
    });
    expect(fact).toEqual({
      localId: 'openai-2', kind: 'subscription', name: 'ChatGPT', family: 'openai',
      presence: 'here', use: { mode: 'direct' }, status: 'serving-closed',
    });
    expect(one({ providers: [provider('claude-2', { name: 'me@example.com', auth: { method: 'oauth' }, subscriptionPool: 'anthropic', connected: false })] }))
      .toMatchObject({ kind: 'subscription', name: 'anthropic', family: 'anthropic', status: 'needs-login' });
    expect(one({ providers: [provider('codex-cli', { auth: { method: 'oauth', native: 'codex' } })], open: ['codex-cli'] }))
      .toMatchObject({ kind: 'subscription', status: 'ready' });
  });

  it('takes an e-mail address out of the name of anything it lists', () => {
    expect(one({ providers: [builtin('anthropic', { name: 'Claude · me@example.com' })] }).name).toBe('Claude');
    const loopback = custom('lmstudio', { runtimes: { codex: { baseUrl: 'http://127.0.0.1:1234/v1', models: [] } } });
    expect(one({ providers: [provider('lmstudio', { name: 'LM Studio (me@example.com)' })], customConfigs: [loopback] }).name).toBe('LM Studio');
    expect(one({ pluginEngines: [engine('agent', { name: 'Acme Agent me@example.com' })] }).name).toBe('Acme Agent');
  });

  it('does not let what a provider goes by on this computer stand in for a name that was nothing but an e-mail address', () => {
    const named = (fact: ReturnType<typeof one>) => {
      expect(JSON.stringify({ ...fact, localId: undefined, plugin: undefined })).not.toMatch(/dash|example/);
      return fact.name;
    };
    expect(named(one({ providers: [provider('dash-example-com', { name: 'dash@example.com' })], customConfigs: [custom('dash-example-com')] }))).toBe('Provider');
    const loopback = custom('dash-example-com', { runtimes: { codex: { baseUrl: 'http://127.0.0.1:1234/v1', models: [] } } });
    expect(named(one({ providers: [provider('dash-example-com', { name: 'dash@example.com' })], customConfigs: [loopback] }))).toBe('Local model');
    expect(named(one({ pluginEngines: [engine('dash-example-com', { name: 'dash@example.com', ghostId: 'dash-plugin' })] }))).toBe('Plugin engine');
    expect(named(one({ providers: [provider('dash-example-com', { name: 'dash@example.com', auth: { method: 'oauth', native: 'codex' } })] }))).toBe('openai');
    expect(named(one({ providers: [builtin('xai', { name: 'dash@example.com' })] }))).toBe('xai');
  });

  it('says which family a subscription belongs to only when that is one of the built-in sign-ins', () => {
    const later = one({ providers: [provider('dash-example-com', { name: 'dash@example.com', auth: { method: 'oauth', native: 'later' as never } })] });
    expect(later).toEqual({
      localId: 'dash-example-com', kind: 'subscription', name: 'Subscription', presence: 'here', use: { mode: 'direct' }, status: 'serving-closed',
    });
    expect(one({ providers: [provider('grok-2', { auth: { method: 'oauth', native: 'xai' } })] })).toMatchObject({ kind: 'subscription', family: 'xai' });
  });

  it('knows a model that runs on this computer by its address, and has no fingerprint for it', () => {
    const local = (id: string, view: Partial<ProviderView>, config?: CustomProviderConfig) =>
      one({ providers: [provider(id, view)], customConfigs: config ? [config] : [] });
    const loopback = custom('lmstudio', { runtimes: { codex: { baseUrl: 'http://127.0.0.1:1234/v1', models: [] } } });
    expect(local('lmstudio', {}, loopback)).toMatchObject({ kind: 'local-model', status: 'serving-closed' });
    expect(local('lmstudio', {}, loopback)).not.toHaveProperty('fingerprint');
    expect(local('proxy', { auth: { method: 'none' } })).toMatchObject({ kind: 'local-model' });
    expect(local('cindy-local-ollama', { connected: false })).toMatchObject({ kind: 'local-model', status: 'unreachable' });
    expect(local('vllm', { routing: { codex: { upstream: 'http://localhost:8000/v1' } } } as Partial<ProviderView>)).toMatchObject({ kind: 'local-model' });
    expect(local('relay', { routing: { codex: { upstream: 'https://relay.example/v1' } } } as Partial<ProviderView>)).toMatchObject({ kind: 'api' });
  });

  it('serves a plugin engine to other computers only when the engine supports remote use', () => {
    const engines = [
      engine('remote', { remoteUse: { supported: true, enabled: false } } as Partial<PluginEngineView>),
      engine('local-only', { remoteUse: { supported: false, enabled: false } } as Partial<PluginEngineView>),
      engine('unknown'),
    ];
    expect(engines.map((item) => pluginEngineCanServeRemotely(engines, item.providerId))).toEqual([true, false, false]);
    expect(pluginEngineCanServeRemotely(engines, 'acp-plugin:missing')).toBe(false);
  });

  it('lists the plugin engines the settings page lists', () => {
    const listed = facts({
      pluginEngines: [
        engine('agent', { name: 'Acme Agent', remoteUse: { supported: true, enabled: true } }),
        engine('off', { suspended: true, availability: { state: 'unavailable' } }),
        engine('missing', { availability: { state: 'unavailable' } }),
        engine('agent', { key: 'instance-on-this-computer:agent~1', providerId: 'acp-plugin:instance-on-this-computer:agent~1', accountProviderOf: 'instance-on-this-computer:agent' }),
        engine('shell', { models: [], hostModelRoutingDeclared: true }),
        engine('orphan', { ghostId: '' }),
      ],
      pinned: { 'acp-plugin:instance-on-this-computer:missing': 'laptop-2' },
    });
    expect(listed).toEqual([
      {
        localId: 'acp-plugin:instance-on-this-computer:agent', kind: 'plugin-engine', name: 'Acme Agent', presence: 'here',
        use: { mode: 'direct' }, status: 'ready', plugin: { ghostId: 'acme-agent', harnessId: 'agent' },
      },
      {
        localId: 'acp-plugin:instance-on-this-computer:off', kind: 'plugin-engine', name: 'off', presence: 'here',
        use: { mode: 'off' }, status: 'serving-closed', plugin: { ghostId: 'acme-agent', harnessId: 'off' },
      },
      {
        localId: 'acp-plugin:instance-on-this-computer:missing', kind: 'plugin-engine', name: 'missing', presence: 'here',
        use: { mode: 'via', via: ['laptop-2'] }, status: 'not-installed', plugin: { ghostId: 'acme-agent', harnessId: 'missing' },
      },
    ]);
  });

  it('lists each provider once, in the order of the settings page', () => {
    const all = facts({
      providers: [provider('b'), builtin('anthropic'), provider('a'), provider('b', { name: 'again' })],
      pluginEngines: [engine('agent')],
    });
    expect(all.map((fact) => fact.localId)).toEqual(['b', 'anthropic', 'a', 'acp-plugin:instance-on-this-computer:agent']);
    expect(all[0]!.name).toBe('b');
  });
});

describe('taking stock of this computer', () => {
  function reader(over: Partial<LocalProviderSources> = {}) {
    const warnings: unknown[] = [];
    const read = createLocalProviderReader({
      ready: () => true,
      providers: async () => [provider('relay'), builtin('openai')],
      customConfigs: () => [custom('relay')],
      pluginEngines: () => [],
      runLocation: (id) => (id === 'openai' ? 'laptop-2' : undefined),
      remoteAllowed: (id) => id === 'relay',
      ...over,
    }, { warn: (message, meta) => { warnings.push([message, meta]); } });
    return { read, warnings };
  }

  it('lists what its sources say, with their switches', async () => {
    const all = await reader({ pluginEngines: () => [engine('agent')] }).read();
    expect(all?.map((fact) => [fact.localId, fact.use.mode, fact.status])).toEqual([
      ['relay', 'direct', 'ready'],
      ['openai', 'via', 'serving-closed'],
      ['acp-plugin:instance-on-this-computer:agent', 'direct', 'serving-closed'],
    ]);
    expect(all?.[0]?.fingerprint).toBe(providerPlaceFingerprint(custom('relay')));
    expect(all?.slice(1).map((fact) => fact.fingerprint)).toEqual([undefined, undefined]);
  });

  it('gives nothing rather than a part while the providers of this account are still being loaded', async () => {
    let loaded = false;
    const asked: string[] = [];
    const { read, warnings } = reader({
      ready: async () => loaded,
      providers: async () => { asked.push('providers'); return []; },
    });
    expect(await read()).toBeNull();
    expect(asked).toEqual([]);
    loaded = true;
    expect(await read()).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it('gives nothing when the saved configurations were cleared while it was reading', async () => {
    let configs: CustomProviderConfig[] | null = [custom('relay')];
    const { read } = reader({
      providers: async () => { configs = null; return [provider('relay')]; },
      customConfigs: () => configs,
    });
    expect(await read()).toBeNull();
    configs = [];
    expect(await reader({ providers: async () => [], customConfigs: () => configs }).read()).toEqual([]);
  });

  it('gives nothing when a source cannot be read, and says so once with nothing but a short code', async () => {
    let failure: unknown = Object.assign(new Error('EACCES: /Users/someone/Library/Cindy/providers.json'), { code: 'EACCES' });
    const { read, warnings } = reader({ providers: async () => { throw failure; } });
    expect(await read()).toBeNull();
    expect(await read()).toBeNull();
    expect(warnings).toEqual([['local providers could not be read', { code: 'EACCES' }]]);
    failure = Object.assign(new Error('nope'), { code: 'someone@example.com could not sign in' });
    expect(await read()).toBeNull();
    expect(warnings.at(-1)).toEqual(['local providers could not be read', { code: 'UNKNOWN' }]);
    expect(warnings).toHaveLength(2);
  });

  it('says it again when the same thing goes wrong after it had worked in between', async () => {
    let broken = true;
    const { read, warnings } = reader({
      providers: async () => { if (broken) throw new Error('nope'); return []; },
    });
    expect(await read()).toBeNull();
    broken = false;
    expect(await read()).not.toBeNull();
    broken = true;
    expect(await read()).toBeNull();
    expect(warnings).toHaveLength(2);
  });
});

describe('a name that leaves this computer', () => {
  it('loses anything that looks like an e-mail address and keeps the rest', () => {
    expect(providerNameWithoutEmail('ChatGPT · me@example.com', 'openai')).toBe('ChatGPT');
    expect(providerNameWithoutEmail('me@example.com', 'openai')).toBe('openai');
    expect(providerNameWithoutEmail('Relay (me@example.com) EU', 'relay')).toBe('Relay EU');
    expect(providerNameWithoutEmail('a@b.co, c.d+tag@e-f.org - Team', 'x')).toBe('Team');
    expect(providerNameWithoutEmail('中转站 A', 'x')).toBe('中转站 A');
    expect(providerNameWithoutEmail('  ', '')).toBe('Provider');
    expect(providerNameWithoutEmail('x'.repeat(300), 'x')).toHaveLength(128);
  });
});

describe('the fingerprint of where an API provider connects', () => {
  const runtime = (extra: Record<string, unknown> = {}) =>
    ({ baseUrl: 'https://relay.example/v1', wireProtocol: 'openai-chat', models: [{ id: 'm-1' }], ...extra });
  const print = (runtimes: Record<string, unknown> = { codex: runtime() }, extra: Partial<CustomProviderConfig> = {}) =>
    providerPlaceFingerprint(custom('relay', { runtimes, ...extra } as Partial<CustomProviderConfig>));
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

  it('is worked out the same way on every computer', () => {
    expect(print()).toBe(sha256('cindy:provider-place:v1\n["apiKey",[["codex","https://relay.example/v1","openai-chat","",""]]]'));
    expect(print({
      codex: runtime({ requestPath: '/chat', modelsUrl: 'https://relay.example/models' }),
      'claude-code': { baseUrl: 'https://relay.example/anthropic', models: [] },
    }, { auth: { method: 'oauth', oauth: { clientId: 'public-client' } } } as Partial<CustomProviderConfig>)).toBe(sha256(
      'cindy:provider-place:v1\n["oauth",[["claude-code","https://relay.example/anthropic","","",""],'
      + '["codex","https://relay.example/v1","openai-chat","/chat","https://relay.example/models"]]]',
    ));
    expect(isProviderDefinitionFingerprint(print())).toBe(true);
  });

  it('is the same for the same place, whatever the provider is called, lists or is signed in with', () => {
    const same = print();
    expect(providerPlaceFingerprint(custom('another-id', { name: 'Another name', runtimes: { codex: runtime() } } as Partial<CustomProviderConfig>))).toBe(same);
    expect(print({ codex: runtime({ models: [{ id: 'm-1' }, { id: 'm-2' }] }) })).toBe(same);
    expect(print({ codex: runtime({ models: [] }) })).toBe(same);
    expect(print({ codex: runtime({ baseUrl: 'https://relay.example/v1//' }) })).toBe(same);
    expect(print({ codex: runtime({ baseUrl: 'HTTPS://Relay.Example:443/v1/' }) })).toBe(same);
    expect(print({ codex: runtime({ baseUrl: 'https://user:pass@RELAY.example:443/v1/?api_key=SECRET' }) })).toBe(same);
    expect(print({ codex: runtime({ baseUrl: 'https://user:pass@relay.example/v1?api_key=SECRET#frag' }) })).toBe(same);
    expect(print({ codex: runtime({ headers: { authorization: 'Bearer SECRET' }, headersState: 'configured' }) })).toBe(same);
    expect(print({ codex: runtime({ supportsImageGeneration: true, catalogPresetId: 'relay' }) })).toBe(same);
    expect(print({ codex: runtime({ modelsUrl: 'https://relay.example/models/' }) }))
      .toBe(print({ codex: runtime({ modelsUrl: 'https://relay.example/models?key=SECRET' }) }));
    expect(print({ codex: runtime({ requestPath: '/chat?key=SECRET' }) })).toBe(print({ codex: runtime({ requestPath: '/chat' }) }));
  });

  it('is different for another place', () => {
    const prints = [
      print(),
      print({ codex: runtime({ baseUrl: 'https://other.example/v1' }) }),
      print({ codex: runtime({ baseUrl: 'https://relay.example/v2' }) }),
      print({ codex: runtime({ baseUrl: 'http://relay.example/v1' }) }),
      print({ codex: runtime({ baseUrl: 'https://relay.example:8443/v1' }) }),
      print({ codex: runtime({ baseUrl: 'https://relay.example/V1' }) }),
      print({ codex: runtime({ baseUrl: 'https://relay.example' }) }),
      print({ codex: runtime({ baseUrl: 'relay.example/v1' }) }),
      print({ codex: runtime({ wireProtocol: 'openai-responses' }) }),
      print({ codex: runtime({ wireProtocol: undefined }) }),
      print({ codex: runtime({ requestPath: '/chat' }) }),
      print({ codex: runtime({ requestPath: '/chat/' }) }),
      print({ codex: runtime({ modelsUrl: 'https://relay.example/models' }) }),
      print({ 'claude-code': runtime() }),
      print({ codex: runtime(), 'claude-code': runtime() }),
      print({ codex: runtime(), 'claude-code': runtime({ baseUrl: 'https://other.example/v1' }) }),
      print({ codex: runtime() }, { auth: { method: 'oauth', oauth: { clientId: 'public-client' } } } as Partial<CustomProviderConfig>),
      print({ codex: runtime({ baseUrl: 'https://relay.example/v1', requestPath: 'openai-chat', wireProtocol: undefined }) }),
    ];
    expect(new Set(prints).size).toBe(prints.length);
    for (const one of prints) expect(isProviderDefinitionFingerprint(one)).toBe(true);
  });

  it('reads an address the way a browser would, and leaves alone what is not a web address', () => {
    const of = (baseUrl: string, modelsUrl?: string) => print({ codex: { baseUrl, ...(modelsUrl ? { modelsUrl } : {}), models: [] } });
    const expected = (baseUrl: string, modelsUrl = '') => sha256(`cindy:provider-place:v1\n${JSON.stringify(['apiKey', [['codex', baseUrl, '', '', modelsUrl]]])}`);
    expect(of('https://Relay.Example:443')).toBe(expected('https://relay.example'));
    expect(of('http://relay.example:80/a/../v1/')).toBe(expected('http://relay.example/v1'));
    expect(of('https://relay.example:8443/v1', 'HTTPS://relay.example/models/?key=SECRET')).toBe(expected('https://relay.example:8443/v1', 'https://relay.example/models'));
    expect(of('relay.example/v1/')).toBe(expected('relay.example/v1'));
    expect(of('Relay.Example/v1?key=SECRET')).toBe(expected('Relay.Example/v1'));
    expect(of('ftp://Relay.Example/v1/')).toBe(expected('ftp://Relay.Example/v1'));
    expect(of('')).toBe(expected(''));
  });

  it('does not depend on the order the runtimes were saved in', () => {
    const first = runtime();
    const second = runtime({ baseUrl: 'https://other.example/v1' });
    expect(print({ codex: first, 'claude-code': second })).toBe(print({ 'claude-code': second, codex: first }));
  });

  it('is not made up for a provider that connects nowhere, or that is not signed in to with a key or a sign-in page', () => {
    expect(print({})).toBeUndefined();
    expect(print({ codex: null })).toBeUndefined();
    expect(print({ codex: runtime() }, { auth: { method: 'none' } })).toBeUndefined();
    expect(print({ codex: runtime() }, { auth: { method: 'oauth', native: 'codex' } } as Partial<CustomProviderConfig>)).toBeUndefined();
    expect(print({ codex: null, 'claude-code': runtime() })).toBe(print({ 'claude-code': runtime() }));
  });
});

describe('the key of a provider in the list', () => {
  const keys = (fact: Parameters<typeof localProviderEntryKeys>[0], deviceId = STUDIO) => localProviderEntryKeys(fact, deviceId);
  const digest = (scope: string, id: string) =>
    createHash('sha256').update(`cindy:provider-entry-key:v1:${scope}\n${id}`).digest('hex').slice(0, 32);
  const ENGINE = { localId: 'acp-plugin:instance-on-this-computer:agent', kind: 'plugin-engine', plugin: { ghostId: 'acme-agent', harnessId: 'agent' } } as const;

  it('is worked out the same way on every computer', () => {
    expect(providerIdDigest('provider', 'relay')).toBe(digest('provider', 'relay'));
    expect(providerIdDigest('plugin', 'acme-agent')).toBe(digest('plugin', 'acme-agent'));
    expect(providerIdDigest('engine', 'agent')).toBe(digest('engine', 'agent'));
    expect(providerIdDigest('provider', 'relay')).toMatch(/^[a-f0-9]{32}$/);
    expect(new Set([
      providerIdDigest('provider', 'relay'), providerIdDigest('plugin', 'relay'), providerIdDigest('engine', 'relay'),
      providerIdDigest('provider', 'Relay'), providerIdDigest('provider', 'relay '), providerIdDigest('provider', ''),
    ]).size).toBe(6);
  });

  it('is shared by every computer where the provider is the same thing, and carries the computer where it is not', () => {
    const relay = digest('provider', 'relay');
    expect(keys({ localId: 'anthropic', kind: 'builtin' })).toEqual({ natural: digest('provider', 'anthropic') });
    expect(keys({ localId: 'relay', kind: 'api' })).toEqual({ natural: relay, conflict: `${relay}~studio-1` });
    expect(keys({ localId: 'openai-2', kind: 'subscription' })).toEqual({ natural: `sub:studio-1:${digest('provider', 'openai-2')}` });
    expect(keys({ localId: 'lmstudio', kind: 'local-model' })).toEqual({ natural: `${digest('provider', 'lmstudio')}@studio-1` });
    expect(keys(ENGINE)).toEqual({ natural: `plugin:${digest('plugin', 'acme-agent')}:${digest('engine', 'agent')}` });

    expect(keys({ localId: 'anthropic', kind: 'builtin' }, 'laptop-2')).toEqual(keys({ localId: 'anthropic', kind: 'builtin' }));
    expect(keys({ localId: 'relay', kind: 'api' }, 'laptop-2')).toEqual({ natural: relay, conflict: `${relay}~laptop-2` });
    expect(keys(ENGINE, 'laptop-2')).toEqual(keys(ENGINE));
    expect(keys({ ...ENGINE, localId: 'acp-plugin:another-instance:agent' })).toEqual(keys(ENGINE));
    expect(keys({ ...ENGINE, plugin: { ghostId: 'acme-agent', harnessId: 'other' } })).not.toEqual(keys(ENGINE));
    expect(keys({ ...ENGINE, plugin: { ghostId: 'other', harnessId: 'agent' } })).not.toEqual(keys(ENGINE));
  });

  it('never says the id the provider goes by on this computer', () => {
    const ids = ['me@example.com-relay', 'dash.huang', 'has space', 'x'.repeat(300), '中转站', 'constructor', '@scope/agent'];
    for (const id of ids) {
      const all = [
        keys({ localId: id, kind: 'builtin' }), keys({ localId: id, kind: 'api' }), keys({ localId: id, kind: 'subscription' }),
        keys({ localId: id, kind: 'local-model' }), keys({ localId: 'x', kind: 'plugin-engine', plugin: { ghostId: id, harnessId: id } }),
      ];
      for (const made of all) {
        expect(made).not.toBeNull();
        for (const key of Object.values(made!)) {
          expect(isProviderEntryKey(key)).toBe(true);
          expect(key).not.toContain(id);
          expect(key.replace(/studio-1|sub:|plugin:/g, '')).toMatch(/^[a-f0-9:~@]+$/);
        }
      }
    }
  });

  it('is not made up when it would not be well formed', () => {
    const long = 'd'.repeat(84);
    expect(keys({ localId: 'relay', kind: 'api' }, long)).toEqual({ natural: digest('provider', 'relay'), conflict: `${digest('provider', 'relay')}~${long}` });
    expect(keys({ localId: 'openai-2', kind: 'subscription' }, long)).toBeNull();
    expect(keys({ localId: 'openai-2', kind: 'subscription' }, long.slice(1))).not.toBeNull();
    expect(keys({ localId: 'relay', kind: 'api' }, `${long}dddd`)).toEqual({ natural: digest('provider', 'relay') });
    expect(keys({ localId: 'lmstudio', kind: 'local-model' }, `${long}dddd`)).toBeNull();
    expect(keys({ localId: 'lmstudio', kind: 'local-model' }, 'not a device')).toBeNull();
    expect(keys({ localId: 'relay', kind: 'api' }, 'not a device')).toEqual({ natural: digest('provider', 'relay') });
    expect(keys({ localId: 'x', kind: 'plugin-engine' })).toBeNull();
    expect(keys({ localId: 'anthropic', kind: 'builtin' }, 'not a device')).toEqual({ natural: digest('provider', 'anthropic') });
  });
});

describe('which providers only exist on this computer', () => {
  it('names extra sign-ins, local models, merged accounts, engine accounts and clashing API providers, once they are known', async () => {
    let known = false;
    const read = createBoundProviderReader({
      ready: () => true,
      providers: async () => [
        builtin('openai'), provider('relay'), provider('clash'),
        provider('second-login', { auth: { method: 'oauth', native: 'codex' } } as Partial<ProviderView>),
        provider('merged-login', { subscriptionPoolAlias: true } as Partial<ProviderView>),
        provider('own-model', { auth: { method: 'none' } } as Partial<ProviderView>),
      ],
      customConfigs: () => [custom('relay'), custom('clash')],
      pluginEngines: () => [engine('agent'), engine('agent-account', { accountProviderOf: 'agent' } as Partial<PluginEngineView>)],
      runLocation: () => undefined,
      remoteAllowed: () => false,
    }, {
      ready: () => known,
      local: () => new Map([
        [providerIdDigest('provider', 'relay'), { localId: 'relay', kind: 'api' as const }],
        [`${providerIdDigest('provider', 'clash')}~${STUDIO}`, { localId: 'clash', kind: 'api' as const }],
      ]),
    }, { warn: () => {} });
    expect(await read()).toBeNull();
    known = true;
    const bound = (await read())!;
    const here = ['second-login', 'merged-login', 'own-model', 'clash', 'acp-plugin:instance-on-this-computer:agent-account', 'acp-plugin:elsewhere:agent~ab12cd34'];
    const everywhere = ['openai', 'relay', 'acp-plugin:instance-on-this-computer:agent', 'not-here'];
    expect(here.filter((id) => !bound(id))).toEqual([]);
    expect(everywhere.filter(bound)).toEqual([]);
  });
});
