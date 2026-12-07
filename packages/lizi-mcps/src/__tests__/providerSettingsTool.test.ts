import { describe, expect, it, vi } from 'vitest';

import { createXdtHelperMcpServer } from '../lizi_xdtHelperMcpServer.js';
import { appProviderChange } from '../xdt-helper/app_models.js';
import { isProviderSettingsWrite, projectProviderSettingsError } from '../xdt-helper/provider_settings.js';

const plugin = { agentKind: 'codex' as const, workingDir: '',
  hostCaller: { kind: 'plugin' as const, pluginId: 'dashboard', dataOwnerId: 'owner', ownerGeneration: 1 } };

function payload(result: unknown): Record<string, unknown> {
  const first = (result as { content?: Array<{ type: string; text?: string }> }).content?.[0];
  if (!first?.text) throw new Error('tool result has no text content');
  return JSON.parse(first.text) as Record<string, unknown>;
}

// Unit, provider-groups.md §10 / agent-user-parity: group and provider switches
// were read-only for Agents and plugins. One fake host callback is enough to
// check registration, the settings-page value ranges and the request shape.
describe('provider settings tools', () => {
  it('registers both tools in settings and forwards exact group and policy changes', async () => {
    const call = vi.fn(async () => ({ scope: 'local' }));
    const server = createXdtHelperMcpServer({ providerSettings: { call } }, plugin);
    try {
      expect(server.hostTools.describe('configure_provider_group')).toMatchObject({ category: 'settings' });
      expect(server.hostTools.describe('configure_provider_policy')).toMatchObject({ category: 'settings' });
      const change = { action: 'save', strategy: 'order', autoSwitch: false, add: ['device:pc-2:anthropic'],
        update: [{ key: 'local', paused: true, limit: null }], order: ['local', 'device:pc-2:anthropic'] };
      expect(payload(await server.hostTools.call('configure_provider_group', { device: 'pc-1', providerId: 'anthropic', change })))
        .toEqual({ ok: true, scope: 'local' });
      expect(call).toHaveBeenLastCalledWith({ target: 'group', device: 'pc-1', providerId: 'anthropic', change, callerSessionId: undefined });
      await server.hostTools.call('configure_provider_policy', { providerId: 'openai',
        change: { action: 'set', setting: 'shareVisibility', value: { usage: true } } });
      expect(call).toHaveBeenLastCalledWith({ target: 'policy', providerId: 'openai', callerSessionId: undefined,
        change: { action: 'set', setting: 'shareVisibility', value: { usage: true } } });
      await server.hostTools.call('configure_provider_policy', { providerId: 'openai', change: { action: 'set', setting: 'allowFast', value: false } });
      expect(call).toHaveBeenCalledTimes(3);
    } finally { await server.close(); }
  });

  it.each([
    ['empty save', { action: 'save' }],
    ['limit above the settings page maximum', { action: 'save', update: [{ key: 'local', limit: 17 }] }],
    ['weight outside 1-100', { action: 'save', update: [{ key: 'local', weight: 0 }] }],
    ['member update without a change', { action: 'save', update: [{ key: 'local' }] }],
    ['strategy not offered for one provider', { action: 'save', strategy: 'cheapest' }],
    ['duplicate order keys', { action: 'save', order: ['local', 'local'] }],
    ['raw config instead of a patch', { action: 'save', config: { members: [] } }],
  ])('rejects %s before calling the host', async (_name, change) => {
    const call = vi.fn(async () => ({}));
    const server = createXdtHelperMcpServer({ providerSettings: { call } }, plugin);
    try {
      expect(payload(await server.hostTools.call('configure_provider_group', { providerId: 'anthropic', change })))
        .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
      expect(call).not.toHaveBeenCalled();
    } finally { await server.close(); }
  });

  it.each([
    ['unknown setting', { action: 'set', setting: 'allowCredits', value: true }],
    ['empty visibility', { action: 'set', setting: 'shareVisibility', value: {} }],
    ['non-boolean switch', { action: 'set', setting: 'allowFast', value: 'off' }],
  ])('rejects a policy change with %s', async (_name, change) => {
    const call = vi.fn(async () => ({}));
    const server = createXdtHelperMcpServer({ providerSettings: { call } }, plugin);
    try {
      expect(payload(await server.hostTools.call('configure_provider_policy', { providerId: 'anthropic', change })))
        .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
      expect(call).not.toHaveBeenCalled();
    } finally { await server.close(); }
  });

  it('refuses SSH callers and projects host failures without leaking details', async () => {
    const call = vi.fn(async () => { throw new Error('[PROVIDER_GROUP_CHANGED] private detail'); });
    const server = createXdtHelperMcpServer({ providerSettings: { call } }, plugin);
    const ssh = createXdtHelperMcpServer({ providerSettings: { call } },
      { agentKind: 'codex', workingDir: '', sessionId: 'task', remoteHostId: 'ssh' });
    try {
      const conflict = payload(await server.hostTools.call('configure_provider_group', { providerId: 'anthropic', change: { action: 'delete' } }));
      expect(conflict).toMatchObject({ ok: false, errorCode: 'PROVIDER_GROUP_CHANGED' });
      expect(JSON.stringify(conflict)).not.toContain('private detail');
      expect(payload(await ssh.hostTools.call('configure_provider_group', { providerId: 'anthropic', change: { action: 'get' } })))
        .toMatchObject({ ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE' });
      expect(call).toHaveBeenCalledTimes(1);
    } finally { await server.close(); await ssh.close(); }
  });

  it('keeps validation reasons, hides unknown failures and classifies writes', () => {
    expect(projectProviderSettingsError(new Error('[INVALID_CHANGE] 本机不能移出组。')))
      .toEqual({ code: 'INVALID_CHANGE', message: expect.stringContaining('本机不能移出组') });
    expect(projectProviderSettingsError(new Error('/private/path failure')).code).toBe('PROVIDER_SETTINGS_FAILED');
    expect(projectProviderSettingsError(new Error('[DEVICE_LINK_DEVICE_OFFLINE] x')).code).toBe('DEVICE_LINK_DEVICE_OFFLINE');
    expect(isProviderSettingsWrite({ change: { action: 'get' } })).toBe(false);
    expect(isProviderSettingsWrite({ change: { action: 'candidates' } })).toBe(false);
    expect(isProviderSettingsWrite({ change: { action: 'delete' } })).toBe(true);
    expect(isProviderSettingsWrite({ change: { action: 'set', setting: 'allowFast', value: true } })).toBe(true);
  });

  // Unit, subscription-account-pools: Settings can drag accounts within one provider,
  // configure_model_provider could not. The host checks the full list; the schema only
  // admits a duplicate-free order of at least two accounts.
  it('accepts a subscription account reorder with distinct account ids only', () => {
    const reorder = (accountIds: string[]) => appProviderChange.safeParse({ action: 'subscriptionAccounts', providerId: 'anthropic',
      command: { action: 'reorder', accountIds } }).success;
    expect(reorder(['default', 'acct-2'])).toBe(true);
    expect(reorder(['default'])).toBe(false);
    expect(reorder(['default', 'default'])).toBe(false);
  });
});
