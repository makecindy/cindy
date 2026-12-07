import { describe, expect, it } from 'vitest';
import {
  ANTIGRAVITY_HARNESS_NAME,
  ANTIGRAVITY_MARK_DATA_URL,
  GOOGLE_GEMINI_MARK_DATA_URL,
  GOOGLE_GEMINI_PROVIDER_NAME,
  isAntigravityPluginId,
  isAntigravityProviderId,
  normalizeAntigravityProviderName,
  pluginEngineDefaultProviderName,
  pluginEngineHarnessIconDataUrl,
  pluginEngineHarnessName,
  pluginEngineProviderIconDataUrl,
} from '../branding.js';

// Unit: the display matchers power installed plugin cards and engine/quota rows.
// PR #12735 missed modern root and namespaced installation keys, leaving the
// generic icon in those views. Bare IDs alone could not reproduce this fallback.
describe('Antigravity display identity', () => {
  it.each(['agy-plugin', '_root__agy-plugin', '_ns__local__agy-plugin', '_ns__example-org__agy-plugin'])(
    'recognizes the installed plugin and its provider for %s',
    (id) => {
      expect(isAntigravityPluginId(id)).toBe(true);
      expect(isAntigravityProviderId(`acp-plugin:${id}:agy`)).toBe(true);
      expect(isAntigravityProviderId(`acp-plugin:${id}:antigravity:account:acc-2`)).toBe(true);
      expect(isAntigravityProviderId(`remote:computer:acp-plugin:${id}:antigravity~second`)).toBe(true);
      expect(isAntigravityProviderId(`remote:computer:acp-plugin:${id}:antigravity:account:acc-2`)).toBe(true);
    },
  );

  it('keeps unrelated plugin and harness IDs on their own icon paths', () => {
    expect(isAntigravityPluginId('_root__agy-plugin-preview')).toBe(false);
    expect(isAntigravityProviderId('acp-plugin:_ns__local__other:agy')).toBe(false);
    expect(isAntigravityProviderId('acp-plugin:_root__agy-plugin:other')).toBe(false);
  });

  it('uses the exact legacy name only for plugin quota sources', () => {
    expect(isAntigravityProviderId('acp-plugin:legacy:cli', 'Antigravity')).toBe(true);
    expect(isAntigravityProviderId('remote:computer:acp-plugin:legacy:cli', ' ANTIGRAVITY ')).toBe(true);
    expect(isAntigravityProviderId('acp-plugin:legacy:cli', 'Antigravity Preview')).toBe(false);
    expect(isAntigravityProviderId('codex:account', 'Antigravity')).toBe(false);
  });

  it('separates Google Gemini provider branding from Antigravity harness branding', () => {
    const agy = {
      ghostId: '_root__cindy-antigravity-acp',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      name: 'Antigravity',
      iconDataUrl: 'data:image/png;base64,old',
    };
    expect(pluginEngineDefaultProviderName(agy)).toBe(GOOGLE_GEMINI_PROVIDER_NAME);
    expect(pluginEngineProviderIconDataUrl(agy)).toBe(GOOGLE_GEMINI_MARK_DATA_URL);
    expect(pluginEngineHarnessName(agy)).toBe(ANTIGRAVITY_HARNESS_NAME);
    expect(pluginEngineHarnessIconDataUrl(agy)).toBe(ANTIGRAVITY_MARK_DATA_URL);

    // Legacy Antigravity default provider names normalize to Google Gemini while custom renames stay intact.
    expect(normalizeAntigravityProviderName('Antigravity')).toBe('Google Gemini');
    expect(normalizeAntigravityProviderName('Antigravity · dash@google.com')).toBe('Google Gemini · dash@google.com');
    expect(normalizeAntigravityProviderName('Antigravity 2')).toBe('Google Gemini 2');
    expect(normalizeAntigravityProviderName('Work Gemini')).toBe('Work Gemini');

    // Other plugin engines keep their own name and icon on both provider and harness surfaces.
    const other = {
      ghostId: '_root__dsh-acp',
      providerId: 'acp-plugin:_root__dsh-acp:dsh',
      name: 'DeepSeek Harness',
      iconDataUrl: 'data:image/png;base64,dsh',
    };
    expect(pluginEngineDefaultProviderName(other)).toBe('DeepSeek Harness');
    expect(pluginEngineProviderIconDataUrl(other)).toBe('data:image/png;base64,dsh');
    expect(pluginEngineHarnessName(other)).toBe('DeepSeek Harness');
    expect(pluginEngineHarnessIconDataUrl(other)).toBe('data:image/png;base64,dsh');
  });
});
