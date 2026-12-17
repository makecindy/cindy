import { describe, expect, it } from 'vitest';
import { resolveActivePluginEngine, type PluginEngineChoice } from '../pluginEngineSelection';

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
  hostModelRouting: { protocols: ['anthropic-messages'], providers: ['byok', 'xai'] },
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
