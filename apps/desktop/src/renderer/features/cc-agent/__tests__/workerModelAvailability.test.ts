import type { ProviderView } from '@cindy/model-providers';
import { describe, expect, it } from 'vitest';

import type { AgentCapabilities, ModelDescriptor } from '@/hooks/useAgentCapabilities';
import { selectWorkerModels } from '../workerModelAvailability';

const model = (id: string): ModelDescriptor => ({
  id,
  displayName: id,
  contextWindow: 200_000,
  efforts: ['high'],
  defaultEffort: 'high',
});

const capabilities = (models: ModelDescriptor[]): AgentCapabilities =>
  ({ availableModels: models }) as AgentCapabilities;

const provider = (
  id: string,
  connected: boolean,
  agent: 'claude-code' | 'codex',
  models: ModelDescriptor[],
): ProviderView =>
  ({
    id,
    name: id,
    connected,
    agents: [agent],
    routing: { [agent]: {} },
    models: {
      [agent]: models.map((entry) => ({ ...entry, name: entry.displayName })),
    },
  }) as unknown as ProviderView;

describe('selectWorkerModels', () => {
  const standard = model('gpt-5.5');
  const budget = model('codex/gpt-5.5');
  const caps = capabilities([standard, budget]);

  it('only offers local Codex models backed by a connected provider', () => {
    expect(
      selectWorkerModels({
        agent: 'codex',
        capabilities: caps,
        providers: [provider('openai', true, 'codex', [standard])],
        providersLoading: false,
        providersError: null,
      }).map((entry) => entry.id),
    ).toEqual(['gpt-5.5']);

    expect(
      selectWorkerModels({
        agent: 'codex',
        capabilities: caps,
        providers: [provider('xd', true, 'codex', [budget])],
        providersLoading: false,
        providersError: null,
      }).map((entry) => entry.id),
    ).toEqual(['codex/gpt-5.5']);

    expect(
      selectWorkerModels({
        agent: 'codex',
        capabilities: caps,
        providers: [provider('custom', true, 'codex', [])],
        providersLoading: false,
        providersError: null,
      }),
    ).toEqual([]);
  });

  it('only offers local Claude models backed by a connected provider', () => {
    const opus = model('claude-opus-4-8');
    const sonnet = model('claude-sonnet-4-6');

    expect(
      selectWorkerModels({
        agent: 'claude-code',
        capabilities: capabilities([opus, sonnet]),
        providers: [provider('anthropic', true, 'claude-code', [sonnet])],
        providersLoading: false,
        providersError: null,
      }).map((entry) => entry.id),
    ).toEqual(['claude-sonnet-4-6']);
  });

  it('excludes ignored local models while retaining a model enabled by another provider', () => {
    const hidden = model('hidden-model');
    const shared = model('shared-model');

    expect(
      selectWorkerModels({
        agent: 'claude-code',
        capabilities: capabilities([hidden, shared]),
        providers: [
          provider('provider-a', true, 'claude-code', [hidden, shared]),
          provider('provider-b', true, 'claude-code', [shared]),
        ],
        providersLoading: false,
        providersError: null,
        isVisible: (providerId, entry) =>
          entry.id === 'shared-model' && providerId === 'provider-b',
      }).map((entry) => entry.id),
    ).toEqual(['shared-model']);
  });

  it('uses each controlled device provider snapshot without leaking models across devices', () => {
    const deviceA = selectWorkerModels({
      agent: 'codex',
      capabilities: caps,
      deviceId: 'device-a',
      providers: [provider('openai', true, 'codex', [standard])],
      providersLoading: false,
      providersError: null,
    });
    const deviceB = selectWorkerModels({
      agent: 'codex',
      capabilities: caps,
      deviceId: 'device-b',
      providers: [provider('xd', true, 'codex', [budget])],
      providersLoading: false,
      providersError: null,
    });

    expect(deviceA.map((entry) => entry.id)).toEqual(['gpt-5.5']);
    expect(deviceB.map((entry) => entry.id)).toEqual(['codex/gpt-5.5']);
  });

  it('falls back to controlled-device capabilities for old peers without provider:list', () => {
    expect(
      selectWorkerModels({
        agent: 'codex',
        capabilities: caps,
        deviceId: 'old-device',
        providers: [],
        providersLoading: false,
        providersError: 'unknown channel',
        providersUnsupported: true,
      }),
    ).toEqual([standard, budget]);
  });

  it('fails closed when the controlled-device provider list has a real read error', () => {
    expect(
      selectWorkerModels({
        agent: 'codex',
        capabilities: caps,
        deviceId: 'offline-device',
        providers: [provider('openai', true, 'codex', [standard])],
        providersLoading: false,
        providersError: 'proxy policy: request not allowed remotely',
        providersUnsupported: false,
      }),
    ).toEqual([]);
  });

  it('does not submit a stale selection while a new device provider snapshot is loading', () => {
    expect(
      selectWorkerModels({
        agent: 'codex',
        capabilities: caps,
        deviceId: 'device-b',
        providers: [],
        providersLoading: true,
        providersError: null,
      }),
    ).toEqual([]);
  });

  it('hides subscription-direct models for SSH remote leads (main-side guard would reject them)', () => {
    const chatgpt = model('chatgpt/gpt-5.5');
    const grok = model('xai/grok-4.3');
    const capsWithSub = capabilities([standard, chatgpt, grok]);
    const providers = [provider('openai', true, 'codex', [standard, chatgpt, grok])];

    expect(
      selectWorkerModels({
        agent: 'codex',
        capabilities: capsWithSub,
        providers,
        providersLoading: false,
        providersError: null,
        excludeSubscriptionDirect: true,
      }).map((entry) => entry.id),
    ).toEqual(['gpt-5.5']);

    expect(
      selectWorkerModels({
        agent: 'codex',
        capabilities: capsWithSub,
        providers,
        providersLoading: false,
        providersError: null,
      }).map((entry) => entry.id),
    ).toEqual(['gpt-5.5', 'chatgpt/gpt-5.5', 'xai/grok-4.3']);
  });

  it('hides chat-bridged Codex providers for SSH remote leads, keeping same-id models offered elsewhere', () => {
    const bridged = {
      ...provider('deepseek', true, 'codex', [model('deepseek-chat'), model('shared-model')]),
      routing: { codex: { wireProtocol: 'openai-chat' } },
    } as unknown as ProviderView;
    const direct = provider('openai', true, 'codex', [standard, model('shared-model')]);
    const capsAll = capabilities([model('deepseek-chat'), model('shared-model'), standard]);

    expect(
      selectWorkerModels({
        agent: 'codex',
        capabilities: capsAll,
        providers: [bridged, direct],
        providersLoading: false,
        providersError: null,
        excludeChatBridgedCodex: true,
      }).map((entry) => entry.id),
    ).toEqual(['shared-model', 'gpt-5.5']);

    const opus = model('claude-opus-4-8');
    expect(
      selectWorkerModels({
        agent: 'claude-code',
        capabilities: capabilities([opus]),
        providers: [provider('anthropic', true, 'claude-code', [opus])],
        providersLoading: false,
        providersError: null,
        excludeChatBridgedCodex: true,
      }).map((entry) => entry.id),
    ).toEqual(['claude-opus-4-8']);
  });

  it('retains only the explicitly selected routable model from a hidden connected local provider', () => {
    const selected = model('claude-sonnet-4-6');
    const otherHidden = model('claude-opus-4-8');
    const hiddenProvider = {
      ...provider('custom-claude', true, 'claude-code', [selected, otherHidden]),
      source: 'user',
      hidden: true,
    } as unknown as ProviderView;

    expect(
      selectWorkerModels({
        agent: 'claude-code',
        capabilities: capabilities([selected, otherHidden]),
        providers: [hiddenProvider],
        providersLoading: false,
        providersError: null,
      }),
    ).toEqual([]);

    expect(
      selectWorkerModels({
        agent: 'claude-code',
        capabilities: capabilities([selected, otherHidden]),
        providers: [hiddenProvider],
        providersLoading: false,
        providersError: null,
        keepSelected: { providerId: 'custom-claude', modelId: selected.id },
      }).map((entry) => entry.id),
    ).toEqual([selected.id]);
  });

  it('retains only the explicitly selected routable model when hidden by per-model visibility', () => {
    const hiddenSelected = model('claude-sonnet-4-6');
    const hiddenOther = model('claude-haiku-4-5');
    const visibleModel = model('claude-opus-4-8');

    expect(
      selectWorkerModels({
        agent: 'claude-code',
        capabilities: capabilities([hiddenSelected, hiddenOther, visibleModel]),
        providers: [
          provider('anthropic', true, 'claude-code', [hiddenSelected, hiddenOther, visibleModel]),
        ],
        providersLoading: false,
        providersError: null,
        isVisible: (_providerId, entry) => entry.id === visibleModel.id,
        keepSelected: { providerId: 'anthropic', modelId: hiddenSelected.id },
      }).map((entry) => entry.id),
    ).toEqual([hiddenSelected.id, visibleModel.id]);
  });

  it('does not retain keepSelected when the exact source is disconnected, suspended, disabled, retired, paid-gated, or missing the model', () => {
    const target = model('claude-sonnet-4-6');
    const capsOne = capabilities([target]);

    const disconnected = {
      ...provider('custom-claude', false, 'claude-code', [target]),
      hidden: true,
    } as unknown as ProviderView;
    const suspended = {
      ...provider('custom-claude', true, 'claude-code', [target]),
      hidden: true,
      suspended: true,
    } as unknown as ProviderView;
    const disabledModel = {
      ...provider('custom-claude', true, 'claude-code', [target]),
      hidden: true,
      models: { 'claude-code': [{ ...target, name: target.displayName, disabled: true }] },
    } as unknown as ProviderView;
    const retiredModel = {
      ...provider('custom-claude', true, 'claude-code', [target]),
      hidden: true,
      models: { 'claude-code': [{ ...target, name: target.displayName, status: 'retired' }] },
    } as unknown as ProviderView;
    const paidModel = {
      ...provider('custom-claude', true, 'claude-code', [target]),
      hidden: true,
      models: {
        'claude-code': [{ ...target, name: target.displayName, availability: 'requires_payment' }],
      },
    } as unknown as ProviderView;
    const routingDisabled = {
      ...provider('custom-claude', true, 'claude-code', [target]),
      hidden: true,
      routing: { 'claude-code': { disabled: true } },
    } as unknown as ProviderView;
    const otherHiddenOfferingTarget = {
      ...provider('other-claude', true, 'claude-code', [target]),
      hidden: true,
    } as unknown as ProviderView;

    for (const providers of [
      [disconnected],
      [suspended],
      [disabledModel],
      [retiredModel],
      [paidModel],
      [routingDisabled],
      [otherHiddenOfferingTarget],
    ]) {
      expect(
        selectWorkerModels({
          agent: 'claude-code',
          capabilities: capsOne,
          providers,
          providersLoading: false,
          providersError: null,
          keepSelected: { providerId: 'custom-claude', modelId: target.id },
        }),
      ).toEqual([]);
    }
  });

  it('still excludes SSH-disallowed chat-bridged and subscription-direct models even when keepSelected matches', () => {
    const bridgedModel = model('deepseek-chat');
    const chatgpt = model('chatgpt/gpt-5.5');
    const bridgedProvider = {
      ...provider('deepseek', true, 'codex', [bridgedModel]),
      hidden: true,
      routing: { codex: { wireProtocol: 'openai-chat' } },
    } as unknown as ProviderView;
    const subProvider = {
      ...provider('openai', true, 'codex', [chatgpt]),
      hidden: true,
    } as unknown as ProviderView;

    expect(
      selectWorkerModels({
        agent: 'codex',
        capabilities: capabilities([bridgedModel]),
        providers: [bridgedProvider],
        providersLoading: false,
        providersError: null,
        excludeChatBridgedCodex: true,
        keepSelected: { providerId: 'deepseek', modelId: bridgedModel.id },
      }),
    ).toEqual([]);

    expect(
      selectWorkerModels({
        agent: 'codex',
        capabilities: capabilities([chatgpt]),
        providers: [subProvider],
        providersLoading: false,
        providersError: null,
        excludeSubscriptionDirect: true,
        keepSelected: { providerId: 'openai', modelId: chatgpt.id },
      }),
    ).toEqual([]);
  });
});
