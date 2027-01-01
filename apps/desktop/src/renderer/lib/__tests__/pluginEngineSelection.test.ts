import { describe, expect, it } from 'vitest';
import { remotePluginEngineChoices, resolveActivePluginEngine, type PluginEngineChoice } from '../pluginEngineSelection';
import type { PluginEngineView } from '../../../shared/pluginEngines';

const XAI_OAUTH_ACCOUNT = 'grok-account';

const hostRoutedEngine: PluginEngineChoice = {
  key: 'test-plugin:test-engine',
  providerId: 'acp-plugin:test-plugin:test-engine',
  ghostId: 'test-plugin',
  harnessId: 'test-engine',
  name: 'Synthetic host-routed engine',
  availability: { state: 'available' },
  models: [],
  permissionModes: [{ id: 'default', displayName: 'Default' }],
  defaultPermissionMode: 'default',
  hostModelRouting: { protocols: ['openai-responses'], providers: ['byok', 'xai'] },
  hostModelRoutingDeclared: true,
};

const hostedSelection = {
  providerId: `acp-plugin:test-plugin:test-engine@${XAI_OAUTH_ACCOUNT}`,
  modelId: 'grok-4.6',
};

describe('resolveActivePluginEngine host provider catalogue', () => {
  it('keeps a host-routed engine whose allowlist names xai for a non-prefixed xAI OAuth account', () => {
    const active = resolveActivePluginEngine(
      [hostRoutedEngine],
      hostedSelection,
      'default',
      [{ id: XAI_OAUTH_ACCOUNT, auth: { method: 'oauth', native: 'xai' } }],
    );

    expect(active?.engine.key).toBe(hostRoutedEngine.key);
    expect(active?.modelId).toBe('grok-4.6');
  });

  it('rejects the same account when the provider catalogue is missing', () => {
    expect(resolveActivePluginEngine([hostRoutedEngine], hostedSelection, 'default')).toBeNull();
  });

  it('rejects the account when the catalogue reports a non-xai identity', () => {
    expect(resolveActivePluginEngine(
      [hostRoutedEngine],
      hostedSelection,
      'default',
      [{ id: XAI_OAUTH_ACCOUNT, auth: { method: 'oauth', native: 'codex' } }],
    )).toBeNull();
  });
});

describe('resolveActivePluginEngine saved remote model', () => {
  const local: PluginEngineChoice = {
    key: 'agy-plugin:agy',
    providerId: 'acp-plugin:agy-plugin:agy',
    ghostId: 'agy-plugin',
    harnessId: 'agy',
    name: 'Synthetic agent',
    availability: { state: 'available' },
    models: [{ id: 'gemini-saved', displayName: 'Saved', efforts: ['low', 'high'], defaultEffort: 'low' }],
    permissionModes: [{ id: 'default', displayName: 'Default' }],
    defaultPermissionMode: 'default',
  };
  const remote: PluginEngineChoice = { ...local, deviceId: 'computer-b', deviceName: 'Computer B' };
  const saved = { providerId: remote.providerId, deviceId: 'computer-b', modelId: 'gemini-saved', effort: 'high' as const };

  it('keeps the saved model while the remote engine has not reported its list, then resolves it when the list arrives', () => {
    const waiting = resolveActivePluginEngine([local, { ...remote, models: [] }], saved);
    expect(waiting).toMatchObject({ engine: { deviceId: 'computer-b' }, modelId: 'gemini-saved' });
    expect(resolveActivePluginEngine([local, remote], saved))
      .toMatchObject({ engine: { deviceId: 'computer-b' }, modelId: 'gemini-saved', effort: 'high' });
  });

  it.each([
    ['the saved model is no longer offered', 'gemini-saved', [{ id: 'other', displayName: 'Other' }]],
    ['the remaining list is empty', 'gemini-saved', []],
    ['the engine default itself is restricted', 'default', [{ id: 'other', displayName: 'Other' }]],
  ])('does not substitute a restricted engine default when %s', (_label, modelId, models) => {
    expect(resolveActivePluginEngine(
      [local, { ...remote, models, defaultModelAllowed: false }], { ...saved, modelId },
    )).toBeNull();
  });

  it('never borrows the same engine from this computer when the remote one is missing', () => {
    expect(resolveActivePluginEngine([local], saved)).toBeNull();
    expect(resolveActivePluginEngine([remote], { ...saved, deviceId: undefined })).toBeNull();
  });
});

describe('remotePluginEngineChoices and the provider use table', () => {
  const engine = (key: string, extra: Partial<PluginEngineView> = {}): PluginEngineView => ({
    key, providerId: `acp-plugin:${key}`, ghostId: key.split(':')[0]!, harnessId: 'h', name: key,
    availability: { state: 'available' }, models: [{ id: 'm', displayName: 'M' }],
    permissionModes: [], defaultPermissionMode: 'ask', remoteUse: { supported: true, enabled: true }, ...extra,
  });

  it('leaves out an engine the table says this computer does not use through the other one', () => {
    const catalogues = new Map([['studio', [engine('a:h'), engine('b:h', { notForThisComputer: true })]]]);
    const choices = remotePluginEngineChoices([{ deviceId: 'studio' }] as never, catalogues, (id) => id);
    expect(choices.map((choice) => choice.key)).toEqual(['a:h']);
  });
});
