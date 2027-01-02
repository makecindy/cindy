import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import { applyScheduledModelSelection, formatScheduledModelSelectionFailure, resolveScheduledModelSelection, type ScheduledModelSelection } from '../scheduledModelSelection';
import { applyScheduledRuntimeModelSelection } from '../scheduledRuntimeModelSelection';

const prefix = 'Scheduled model selection could not be applied';

describe('scheduled model selection diagnostic', () => {
  it.each([
    ['deepseek/deepseek-v4-pro', 'custom:xai'],
    ['claude-opus-4-6', 'acp-plugin:_root__fixture:engine'],
    ['claude-opus-4-6', 'acp-plugin:_root__grok-acp:grok@custom:xai'],
    ['grok-4.6', 'acp-plugin:_root__grok-acp:grok@xai~acc2'],
    ['model_alias', 'provider_alias'],
    ['hf_model', 'provider_hf_alias'],
    ['model.alias.v1', 'provider.alias.v1'],
    ['npm_fixture', 'glpat-fixture'],
    ['sk_live_fixture', 'rk_test_fixture'],
    ['gsk_fixture', 'xai-fixture'],
    ['openai-xxxxxxxx', 'openai-xxxxxxxx'],
    ['gpt-5.5', 'acp-plugin:_root__grok-acp:grok@xai~acc2'],
  ])('shows the model %s and its runtime source %s', (model, source) => {
    expect(formatScheduledModelSelectionFailure(model, source, 'superseded')).toBe(
      `${prefix} (model: ${model}, source: ${source}; reason: the selection was superseded)`,
    );
  });

  it.each([
    [['', 'home', 'fixture', 'private-model'].join('/'), ['private', 'settings'].join('/')],
    [['private', 'config'].join('/'), ['C:', 'private', 'settings'].join('\\')],
    ['https://example.invalid/model?access_token=synthetic', 'custom:https://example.invalid/source'],
    ['deepseek/sk-synthetic123456', 'custom:sk-synthetic123456'],
    ['SK-synthetic123456', 'ghp_synthetic123456'],
    ['deepseek/AbOrT-preview', 'acp-plugin:_root__fixture:abort-preview'],
    ['model\nprivate', 'openai\nprivate'],
    ['eyJsyntheticheader.syntheticpayload.syntheticsignature', 'AIza' + 'synthetic'.repeat(3) + 'x'.repeat(8)],
    ['AIza' + 'synthetic'.repeat(3) + 'x'.repeat(8), 'acp-plugin:fixture:engine@eyJsyntheticheader.syntheticpayload.syntheticsignature'],
    ['meta/llama-4-405b', 'acp-plugin:fixture:engine@custom:https://example.invalid'],
    ['unknown/sonnet', 'acp-plugin:fixture:engine@other~acc2'],
    ['unknown/sonnet', 'acp-plugin:fixture:engine@xai~SK-synthetic123456'],
    ['unknown/sonnet', 'acp-plugin:fixture:engine~a1b2c3d4@xai~acc2'],
  ])('redacts unsafe model and source labels (%s, %s)', (model, source) => {
    expect(formatScheduledModelSelectionFailure(model, source, 'switch-failed')).toBe(
      `${prefix} (model: [redacted], source: [redacted]; reason: model switch failed)`,
    );
  });

  it('redacts underscore-prefixed credentials independently in both diagnostic fields', () => {
    const githubToken = 'ghp_' + 'X'.repeat(36);
    const googleKey = 'AIza' + 'X'.repeat(35);
    const jwt = 'eyJsyntheticheader.syntheticpayload.syntheticsignature';
    for (const credential of [githubToken, googleKey, jwt]) {
      expect(formatScheduledModelSelectionFailure(`model_${credential}`, 'provider_alias', 'switch-failed')).toBe(
        `${prefix} (model: [redacted], source: provider_alias; reason: model switch failed)`,
      );
      expect(formatScheduledModelSelectionFailure('model_alias', `provider_${credential}`, 'switch-failed')).toBe(
        `${prefix} (model: model_alias, source: [redacted]; reason: model switch failed)`,
      );
    }
  });

  it.each(['', 'alias_', 'alias-'])('redacts Hugging Face credentials in either diagnostic field (prefix %j)', alias => {
    const credential = 'hf_' + 'X'.repeat(34);
    expect(formatScheduledModelSelectionFailure(alias + credential, 'provider_alias', 'switch-failed')).toBe(
      `${prefix} (model: [redacted], source: provider_alias; reason: model switch failed)`,
    );
    expect(formatScheduledModelSelectionFailure('model_alias', alias + credential, 'switch-failed')).toBe(
      `${prefix} (model: model_alias, source: [redacted]; reason: model switch failed)`,
    );
  });

  it.each(['{"alg":"HS256"}', '{ "alg":"HS256"}', '\n{"alg":"HS256"}'])('redacts compact JWTs in both fields with header %j', header => {
    const h = Buffer.from(header).toString('base64url');
    const payload = Buffer.from('{"sub":"fixture"}').toString('base64url');
    const signature = Buffer.alloc(32, 1).toString('base64url');
    const credential = [h, payload, signature].join('.');
    expect(credential.length).toBeLessThanOrEqual(96);
    for (const label of [credential, `m_${credential}`, `m-${credential}`, `m.${credential}`,
      `m.${credential}.v1`, `m/${credential}`, `m:${credential}`, `m@${credential}`, `m~${credential}`]) {
      expect(formatScheduledModelSelectionFailure(label, 'source.alias.v1', 'switch-failed')).toBe(
        `${prefix} (model: [redacted], source: source.alias.v1; reason: model switch failed)`,
      );
      expect(formatScheduledModelSelectionFailure('model.alias.v1', label, 'switch-failed')).toBe(
        `${prefix} (model: model.alias.v1, source: [redacted]; reason: model switch failed)`,
      );
    }
  });

  it.each([
    ['npm', 'npm_' + 'X'.repeat(36)],
    ['GitLab', 'glpat-' + 'X'.repeat(20)],
    ['Stripe secret', 'sk_live_' + 'X'.repeat(24)],
    ['Stripe restricted', 'rk_test_' + 'X'.repeat(16)],
  ])('redacts %s credentials in both diagnostic fields', (_family, credential) => {
    for (const label of [credential, `alias.${credential}`]) {
      expect(formatScheduledModelSelectionFailure(label, 'source.alias', 'switch-failed')).toBe(
        `${prefix} (model: [redacted], source: source.alias; reason: model switch failed)`,
      );
      expect(formatScheduledModelSelectionFailure('model.alias', label, 'switch-failed')).toBe(
        `${prefix} (model: model.alias, source: [redacted]; reason: model switch failed)`,
      );
    }
  });

  it.each([
    ['Groq', 'gsk_' + 'X'.repeat(52)],
    ['xAI', 'xai-' + 'X'.repeat(80)],
    ['unrecognized vendor', 'fixturevendor-' + createHash('sha256').update('synthetic vendor fixture').digest('hex')],
    ['opaque lowercase hex', createHash('sha256').update('synthetic bare fixture').digest('hex').slice(0, 30)],
    ['opaque lowercase alphanumeric', 'z8bgx6vh9psq305j7lrctfmy2wn'],
    ['mixed case', 'Ab2Cv5Eg7Ws9Rm4Jt6Hq'],
    ['compound base64url', 'aXb3Zp17_Cv5Eg7Ws9-M4Jt6Hq2xL8Zy'],
  ])('redacts %s credentials in both fields irrespective of the alias prefix', (_family, credential) => {
    for (const label of [credential, `alias_${credential}`, `alias.${credential}`]) {
      expect(label.length).toBeLessThanOrEqual(96);
      expect(formatScheduledModelSelectionFailure(label, 'source.alias', 'switch-failed')).toBe(
        `${prefix} (model: [redacted], source: source.alias; reason: model switch failed)`,
      );
      expect(formatScheduledModelSelectionFailure('model.alias', label, 'switch-failed')).toBe(
        `${prefix} (model: model.alias, source: [redacted]; reason: model switch failed)`,
      );
    }
  });

  it('allows verified opaque labels but never verified credential shapes', () => {
    const knownModel = 'custom/generationwithacatalogverifiedlongname';
    const knownSource = 'acp-plugin:_root__fixture:engine@byok-customerwitharegisteredlongruntimeid';
    expect(formatScheduledModelSelectionFailure(knownModel, knownSource, 'superseded', true, true)).toContain(
      `model: ${knownModel}, source: ${knownSource};`,
    );
    expect(formatScheduledModelSelectionFailure(knownModel, knownSource, 'superseded')).toContain(
      'model: [redacted], source: [redacted];',
    );
    const groq = 'gsk_' + 'X'.repeat(52);
    const xai = 'xai-' + 'X'.repeat(80);
    expect(formatScheduledModelSelectionFailure(groq, xai, 'superseded', true, true)).toContain(
      'model: [redacted], source: [redacted];',
    );
  });

  it('redacts an encrypted JWT with an empty key segment in both fields', () => {
    const header = Buffer.from('{"alg":"dir","enc":"A128GCM"}').toString('base64url');
    const iv = Buffer.alloc(12, 1).toString('base64url');
    const ciphertext = Buffer.alloc(11, 2).toString('base64url');
    const tag = Buffer.alloc(16, 3).toString('base64url');
    const token = [header, '', iv, ciphertext, tag].join('.');
    expect(token).toHaveLength(96);
    expect(formatScheduledModelSelectionFailure(token, 'source.alias', 'switch-failed')).toBe(
      `${prefix} (model: [redacted], source: source.alias; reason: model switch failed)`,
    );
    expect(formatScheduledModelSelectionFailure('model.alias', token, 'switch-failed')).toBe(
      `${prefix} (model: model.alias, source: [redacted]; reason: model switch failed)`,
    );
  });

  it.each(['qwen2.5:7b', 'xd/codex/gpt-5.6-sol'])('shows a catalog-confirmed custom model identifier (%s)', async (model) => {
    const providerId = 'custom-providerwithanexactregisteredruntimeid';
    const provider = {
      id: providerId, name: providerId, source: 'user', connected: true, agents: ['codex'],
      auth: { method: 'none' },
      routing: { codex: { upstream: 'https://example.invalid', authStrategy: 'none' } },
      models: { codex: [{ id: model, name: model, contextWindow: 128_000, efforts: [], defaultEffort: null }] },
    } satisfies ProviderView;
    const selection: ScheduledModelSelection = {
      agentKind: 'codex', agentDeviceId: 'fixture-device', model, providerId, effort: null, fastMode: false,
    };
    await expect(applyScheduledModelSelection(selection, {
      getTarget: async () => ({ agentKind: 'codex', agentDeviceId: selection.agentDeviceId, status: 'active' }),
      isBusy: () => false,
      resolveSelection: async route => resolveScheduledModelSelection(route, [provider]),
      switchHarness: async () => ({ engineReady: true }),
      applyModel: async route => {
        await applyScheduledRuntimeModelSelection(async () => ({ deferred: false, superseded: true }), 'fixture-session', route);
      },
    })).rejects.toMatchObject({
      message: `${prefix} (model: ${model}, source: ${providerId}; reason: the selection was superseded)`,
    });
  });

  it('shows a namespaced custom model after exact runtime catalog resolution for a remote selection', async () => {
    const model = 'meta/llama-4-405b';
    const providerId = 'custom-providerwithanexactregisteredruntimeid';
    const provider = {
      id: providerId, name: providerId, source: 'user', connected: true, agents: ['codex'],
      auth: { method: 'none' },
      routing: { codex: { upstream: 'https://example.invalid', authStrategy: 'none' } },
      models: { codex: [{ id: model, name: model, contextWindow: 128_000, efforts: [], defaultEffort: null }] },
    } satisfies ProviderView;
    const selection: ScheduledModelSelection = {
      agentKind: 'codex', agentDeviceId: 'fixture-device', model, providerId, effort: null, fastMode: false,
    };
    await expect(applyScheduledModelSelection(selection, {
      getTarget: async () => ({ agentKind: 'codex', agentDeviceId: selection.agentDeviceId, status: 'active' }),
      isBusy: () => false,
      resolveSelection: async route => resolveScheduledModelSelection(route, [provider]),
      switchHarness: async () => ({ engineReady: true }),
      applyModel: async route => {
        await applyScheduledRuntimeModelSelection(async () => ({ deferred: false, superseded: true }), 'fixture-session', route);
      },
    })).rejects.toMatchObject({
      message: `${prefix} (model: ${model}, source: ${providerId}; reason: the selection was superseded)`,
    });
  });
});
