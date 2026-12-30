// @vitest-environment jsdom
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, renderHook, screen, within } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { groupUsageCostRows, type UsageCostRow } from '@cindy/maker-shared/usage-cost-details';
import zhCN from '@/i18n/locales/zh-CN/common.json';
import type { SessionUsageMoney } from '@/hooks/useSessionUsageMoney';
import { turnEstimateAmounts } from '../../../../shared/turnEstimateAmounts';
import { buildTurnUsageDetails } from '../../../../shared/turnUsageDetails';
import type { RegionalMoney } from '../../../../shared/regionalMoney';
import type { ChatMessage } from '@/lib/makerChatStore';
import { QuotaHoverCard } from '../QuotaHoverCard';
import { MixedBalanceHeader } from '../MixedBalanceCard';
import { useSessionQuotaInsights } from '../useSessionQuotaInsights';
import {
  buildQuotaRoutingInfo,
  buildQuotaSwitchNotice,
  projectSessionQuotaUsage,
} from '../sessionQuotaRouting';

const buildProviderConsumptionSummary = (input: Parameters<typeof projectSessionQuotaUsage>[0]) =>
  projectSessionQuotaUsage(input).consumptionSummary;

function lookupKey(obj: Record<string, unknown>, key: string): string {
  const value = key.split('.').reduce<unknown>((acc, part) => {
    if (acc && typeof acc === 'object' && part in (acc as Record<string, unknown>)) {
      return (acc as Record<string, unknown>)[part];
    }
    return undefined;
  }, obj);
  return typeof value === 'string' ? value : key;
}

const mockT = ((key: string, params?: Record<string, unknown>) => {
  const template = lookupKey(zhCN as unknown as Record<string, unknown>, key);
  if (!params) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (_, k: string) =>
    params[k] !== undefined ? String(params[k]) : `{{${k}}}`,
  );
}) as unknown as TFunction;

vi.mock('@/lib/makerChatStore', () => {
  const snapshot = { historyLoaded: true, hasMoreMessages: false, messages: [] };
  return {
    makerChatStore: {
      getSnapshot: () => snapshot,
      hasClearedHistory: () => false,
      subscribe: () => () => {},
    },
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: mockT,
    i18n: { resolvedLanguage: 'zh-CN', language: 'zh-CN' },
  }),
}));

const usd = (amount: number, kind: 'actual-cost' | 'value-estimate' = 'value-estimate') => ({
  amount,
  currency: 'USD' as const,
  approximate: kind === 'value-estimate',
  kind,
});

const cny = (amount: number, kind: 'actual-cost' | 'value-estimate' = 'actual-cost') => ({
  amount,
  currency: 'CNY' as const,
  approximate: false,
  kind,
});

function taskOverview(...amounts: RegionalMoney[]): SessionUsageMoney {
  const actualAmounts = amounts.filter((money) => money.kind === 'actual-cost');
  const estimatedAmounts = amounts.filter((money) => money.kind === 'value-estimate');
  return {
    actualAmounts,
    estimatedAmounts,
    actualMoney: actualAmounts[0] ?? null,
    estimatedValueMoney: estimatedAmounts[0] ?? null,
    totalMoney: null,
  };
}

function receiptMessage(
  { providerId, providerName, model }: Pick<UsageCostRow, 'providerId' | 'providerName' | 'model'>,
  index: number,
): ChatMessage {
  return {
    clientId: `receipt-${index}`, content: '', role: 'assistant',
    turnUsageDetails: {
      providerId, providerName, model,
      inputTokens: 1_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, totalTokens: 1_000,
      cacheHitRate: null,
    },
  };
}

function pricedReceiptMessage(row: UsageCostRow, index: number): ChatMessage {
  return { ...receiptMessage(row, index), turnMoney: row.money };
}

describe('sessionQuotaRouting projections', () => {
  it('builds smart routing info with route name, strategy label, and chosen provider', () => {
    const info = buildQuotaRoutingInfo({
      binding: {
        selection: { type: 'route', id: 'coding-main' },
        routeName: '编程主力',
        autoSwitch: true,
      },
      config: {
        version: 1,
        routes: [
          {
            id: 'coding-main',
            name: '编程主力',
            strategy: 'headroom',
            candidates: [],
          },
        ],
      } as never,
      providerName: 'Google Gemini',
      modelName: 'Gemini 3.1 Pro',
      t: mockT,
    });

    expect(info).toEqual({
      routeName: '编程主力',
      strategyLabel: '剩得最多的先用',
      autoSwitch: true,
      providerName: 'Google Gemini',
      modelName: 'Gemini 3.1 Pro',
      isSourceRoute: false,
    });
  });

  it('builds a fallback notice with readable provider names and model transition detail', () => {
    const notice = buildQuotaSwitchNotice({
      lastRouteChange: {
        at: '2026-12-06T03:00:00.000Z',
        by: 'fallback',
        reason: 'quota-exhausted',
        from: {
          agentKind: 'claude-code',
          providerId: 'anthropic',
          model: 'claude-opus-4-6',
          agentDeviceId: null,
        },
        to: {
          agentKind: 'acp',
          providerId: 'acp-plugin:antigravity',
          model: 'gemini-3.1-pro',
          agentDeviceId: null,
        },
      },
      pluginEngines: [{ key: 'antigravity', name: 'Google Gemini' }],
      t: mockT,
    });

    expect(notice).toEqual({
      kind: 'fallback',
      summary: '配额受限，已从 Anthropic 回退至 Google Gemini',
      detail: '模型：Opus 4.6 → Gemini 3.1 Pro',
    });
  });

  it('builds a manual model-switch notice when only model changes within the same provider', () => {
    const notice = buildQuotaSwitchNotice({
      lastRouteChange: {
        at: '2026-12-06T03:05:00.000Z',
        by: 'user',
        reason: 'explicit',
        from: {
          agentKind: 'claude-code',
          providerId: 'anthropic',
          model: 'claude-sonnet-4-6',
          agentDeviceId: null,
        },
        to: {
          agentKind: 'claude-code',
          providerId: 'anthropic',
          model: 'claude-opus-4-6',
          agentDeviceId: null,
        },
      },
      t: mockT,
    });

    expect(notice).toEqual({
      kind: 'manual',
      summary: '已从 Sonnet 4.6 切换至 Opus 4.6',
      detail: null,
    });
  });

  it('uses the ACP catalogue name in both switch directions and keeps host-routed accounts distinct', () => {
    const key = 'usage-routing:acp';
    const providerId = `acp-plugin:${key}@xai`;
    const alternateId = `acp-plugin:${key}@openai`;
    const pluginEngines = [{ key, providerId: `acp-plugin:${key}`, name: 'ACP Engine' }];
    const native = { agentKind: 'codex', providerId: 'openai', model: 'gpt-5', agentDeviceId: null };
    const hosted = { agentKind: 'acp', providerId, model: 'grok-4', agentDeviceId: null };
    const change = { at: '2026-12-06T03:00:00Z', by: 'user' as const, reason: 'explicit' };
    expect(buildQuotaSwitchNotice({ lastRouteChange: { ...change, from: native, to: hosted }, pluginEngines, t: mockT }))
      .toMatchObject({ summary: '已从 OpenAI 切换至 ACP Engine' });
    expect(buildQuotaSwitchNotice({ lastRouteChange: { ...change, from: hosted, to: native }, pluginEngines, t: mockT }))
      .toMatchObject({ summary: '已从 ACP Engine 切换至 OpenAI' });

    const summary = buildProviderConsumptionSummary({
      currentProviderId: providerId,
      pluginEngines,
      costDetails: [
        { category: 'conversation', providerId: alternateId, model: 'gpt-5', money: usd(1) },
        { category: 'conversation', providerId, model: 'grok-4', money: usd(2) },
      ],
      sessionUsage: taskOverview(usd(3)),
      t: mockT,
    });
    expect(summary?.segments).toMatchObject([
      { role: 'current', label: 'ACP Engine', costText: '$2.00' },
      { role: 'previous', label: 'ACP Engine', costText: '$1.00' },
    ]);
  });

  it('uses the latest real model switch and preserves its provider when replaying old receipts', () => {
    const runtime = {
      at: '2026-12-06T03:00:00.000Z',
      by: 'fallback' as const,
      reason: 'quota',
      from: { agentKind: 'claude-code', providerId: 'anthropic', model: 'claude-opus-4-6', agentDeviceId: null },
      to: { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4', agentDeviceId: null },
    };
    const switchedModelAt = '2026-12-06T03:01:00.000Z';
    const counts = { inputTokens: 2_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, totalTokens: 2_000, cacheHitRate: null };
    const messages: ChatMessage[] = [
      {
        clientId: 'provider-switch', role: 'assistant', content: '', systemCardType: 'agent-switch',
        systemCardData: {
          fromProviderId: 'anthropic', toProviderId: 'openai',
          fromModel: 'claude-opus-4-6', toModel: 'gpt-5.4',
        },
        createdAt: runtime.at,
      },
      {
        clientId: 'first-receipt', role: 'assistant', content: '',
        turnUsageDetails: { ...counts, model: 'gpt-5.4' },
      },
      {
        clientId: 'model-only-switch', role: 'assistant', content: '', systemCardType: 'agent-switch',
        systemCardData: { fromModel: 'gpt-5.4', toModel: 'gpt-5.5', modelOnly: true },
        createdAt: switchedModelAt,
      },
      {
        clientId: 'second-receipt', role: 'assistant', content: '',
        turnUsageDetails: { ...counts, model: 'gpt-5.5' },
      },
    ];
    expect(buildQuotaSwitchNotice({ lastRouteChange: runtime, messages, t: mockT })).toMatchObject({
      kind: 'manual',
      summary: '已从 GPT-5.4 切换至 GPT-5.5',
    });
    expect(buildQuotaSwitchNotice({ lastRouteChange: { ...runtime, at: '2026-12-06T03:02:00.000Z' }, messages, t: mockT }))
      .toMatchObject({ kind: 'fallback', summary: '配额受限，已从 Anthropic 回退至 OpenAI' });
    expect(buildQuotaSwitchNotice({ lastRouteChange: { ...runtime, at: switchedModelAt }, messages, t: mockT }))
      .toMatchObject({ kind: 'manual', summary: '已从 GPT-5.4 切换至 GPT-5.5' });

    const usage = buildProviderConsumptionSummary({
      lastRouteChange: runtime,
      messages,
      currentProviderId: 'openai',
      sessionUsage: null,
      t: mockT,
    });
    expect(usage?.segments).toMatchObject([
      { role: 'current', scope: 'model', label: 'GPT-5.5', tokensText: '2.0k' },
      { role: 'previous', scope: 'model', label: 'GPT-5.4', tokensText: '2.0k' },
    ]);
  });

  it('preserves quota fallback attribution for its dispatched model card and accepts later model switches', () => {
    const fromModel = 'gpt-5.4';
    const toModel = 'deepseek-v3';
    const lastRouteChange = {
      at: '2026-12-06T03:00:00Z', by: 'fallback' as const, reason: 'quota',
      from: { agentKind: 'pi', providerId: 'openai', model: fromModel, agentDeviceId: null },
      to: { agentKind: 'pi', providerId: 'deepseek', model: toModel, agentDeviceId: null },
    };
    const modelCard = (from: string, to: string, minute: number): ChatMessage => ({
      clientId: `dispatch-${minute}`, content: '', role: 'assistant', systemCardType: 'agent-switch',
      createdAt: `2026-12-06T03:0${minute}:00Z`,
      systemCardData: { fromModel: from, toModel: to, modelOnly: true },
    });
    const dispatch = modelCard('GPT-5.4', toModel, 1);
    const expected = { kind: 'fallback', summary: '配额受限，已从 OpenAI 回退至 DeepSeek' };
    expect(buildQuotaSwitchNotice({ lastRouteChange, messages: [dispatch], t: mockT })).toMatchObject(expected);
    const savedRoute: ChatMessage = {
      clientId: 'saved-route', content: '', role: 'assistant', systemCardType: 'agent-switch',
      createdAt: lastRouteChange.at,
      systemCardData: {
        fromProviderId: 'openai', toProviderId: 'deepseek', fromModel, toModel,
        attribution: { at: lastRouteChange.at, by: 'fallback', reason: 'quota' },
      },
    };
    expect(buildQuotaSwitchNotice({ messages: [savedRoute, dispatch], t: mockT })).toMatchObject(expected);
    const costDetails: UsageCostRow[] = [
      { category: 'conversation', providerId: 'openai', model: fromModel, money: usd(1) },
    ];
    expect(buildProviderConsumptionSummary({
      lastRouteChange, messages: [dispatch], costDetails, sessionUsage: taskOverview(usd(1)),
      currentProviderId: 'deepseek', currentModelId: toModel, t: mockT,
    })?.segments).toMatchObject([
      { role: 'current', scope: 'provider', label: 'DeepSeek', pending: true },
      { role: 'previous', scope: 'provider', label: 'OpenAI', costText: '$1.00' },
    ]);

    const returnToOldModel = modelCard(toModel, fromModel, 2);
    for (const later of [[returnToOldModel], [returnToOldModel, modelCard(fromModel, toModel, 3)]]) {
      expect(buildQuotaSwitchNotice({ lastRouteChange, messages: [dispatch, ...later], t: mockT }))
        .toMatchObject({ kind: 'manual' });
    }
  });

  it.each(['shared', 'replacement'])('keeps quota attribution for a provider-aware dispatch to %s', toModel => {
    const from = { agentKind: 'pi', providerId: 'openai', model: 'shared', agentDeviceId: null };
    const to = { ...from, providerId: 'deepseek', model: toModel };
    const route = { at: '2026-12-06T03:00:00Z', by: 'fallback' as const, reason: 'quota', from, to };
    const endpoints = { fromModel: from.model, toModel, fromProviderId: from.providerId, toProviderId: to.providerId };
    const marker: ChatMessage = {
      clientId: 'model-change:input', role: 'assistant', content: '', systemCardType: 'agent-switch',
      createdAt: '2026-12-06T03:01:00Z', systemCardData: { ...endpoints, modelOnly: true, dispatchModelBoundary: true },
    };
    const saved: ChatMessage = { ...marker, clientId: 'route', createdAt: route.at,
      systemCardData: { ...endpoints, attribution: { by: route.by, reason: route.reason, at: route.at } } };
    const expected = { kind: 'fallback', summary: '配额受限，已从 OpenAI 回退至 DeepSeek' };
    expect(buildQuotaSwitchNotice({ lastRouteChange: route, messages: [marker], t: mockT })).toMatchObject(expected);
    expect(buildQuotaSwitchNotice({ messages: [saved, marker], t: mockT })).toMatchObject(expected);
    expect(buildQuotaSwitchNotice({ lastRouteChange: route, messages: [{ ...marker, clientId: 'manual', systemCardData: { ...endpoints, modelOnly: true } }], t: mockT }))
      .toMatchObject({ kind: 'manual' });
  });

  it('names a runtime-only device switch with exact device evidence', () => {
    const from = { agentKind: 'claude-code', providerId: 'anthropic', model: 'claude-opus-4-6', agentDeviceId: null };
    const to = { ...from, agentDeviceId: 'destination' };
    const lastRouteChange = {
      at: '2026-12-06T03:02:00.000Z', by: 'provider-group' as const, reason: 'quota-rebalance', from, to,
    };
    const namedSwitch = (deviceId: string, name: string, createdAt: string): ChatMessage => ({
      clientId: deviceId,
      role: 'assistant',
      content: '',
      createdAt,
      systemCardType: 'agent-switch',
      systemCardData: {
        fromProviderId: from.providerId, toProviderId: to.providerId,
        fromModel: from.model, toModel: to.model,
        fromAgentDeviceId: null, toAgentDeviceId: deviceId, toAgentDeviceName: name,
      },
    });
    const messages = [
      namedSwitch('destination', '工作室 Mac', '2026-12-06T03:00:00.000Z'),
      namedSwitch('other', '其他电脑', '2026-12-06T03:01:00.000Z'),
    ];
    expect(buildQuotaSwitchNotice({ lastRouteChange, messages, t: mockT })).toMatchObject({
      summary: '配额受限，已从 Anthropic · 本机 回退至 Anthropic · 工作室 Mac',
    });
    const returnedToHost = { ...lastRouteChange, from: to, to: from, at: '2026-12-06T03:03:00.000Z' };
    const departure = {
      ...namedSwitch('destination', '工作室 Mac', lastRouteChange.at),
      systemCardData: {
        fromProviderId: to.providerId, toProviderId: from.providerId,
        fromModel: to.model, toModel: from.model,
        fromAgentDeviceId: 'destination', fromAgentDeviceName: '工作室 Mac', toAgentDeviceId: null,
      },
    };
    expect(buildQuotaSwitchNotice({
      lastRouteChange: returnedToHost, messages: [departure], t: mockT,
    })).toMatchObject({
      summary: '配额受限，已从 Anthropic · 工作室 Mac 回退至 Anthropic · 本机',
    });
    expect(buildQuotaSwitchNotice({
      lastRouteChange, deviceNameFor: (id) => id === 'destination' ? '另一台测试电脑' : null,
      taskHostDeviceName: '任务所在电脑', t: mockT,
    })).toMatchObject({
      summary: '配额受限，已从 Anthropic · 任务所在电脑 回退至 Anthropic · 另一台测试电脑',
    });
    expect(buildQuotaSwitchNotice({ lastRouteChange, t: mockT })).toMatchObject({
      summary: '配额受限，已从 Anthropic · 本机 回退至 Anthropic · 另一台电脑',
    });
    const oldBoundary = namedSwitch('destination', '工作室 Mac', lastRouteChange.at);
    oldBoundary.systemCardData = {
      ...oldBoundary.systemCardData, fromAgentDeviceId: 'destination', toAgentDeviceId: undefined,
    };
    expect(buildQuotaSwitchNotice({ messages: [oldBoundary], t: mockT })).toBeNull();
  });

  it('computes current, previous, and total consumption with shares after a provider fallback', () => {
    const costDetails: UsageCostRow[] = [
      {
        category: 'conversation',
        providerId: 'anthropic',
        providerName: 'Anthropic',
        billingSource: 'subscription',
        model: 'claude-opus-4-6',
        money: usd(2.18),
      },
      {
        category: 'conversation',
        providerId: 'acp-plugin:antigravity',
        providerName: 'Google Gemini',
        billingSource: 'subscription',
        model: 'gemini-3.1-pro',
        money: usd(0.42),
      },
    ];
    const messages = [
      {
        role: 'assistant',
        turnMoney: costDetails[0].money,
        turnUsageDetails: {
          providerId: 'anthropic',
          providerName: 'Anthropic',
          model: 'claude-opus-4-6',
          inputTokens: 200_000,
          outputTokens: 12_000,
          cacheReadTokens: 100_000,
          cacheCreateTokens: 0,
          totalTokens: 312_000,
          cacheHitRate: 0.33,
        },
      },
      {
        role: 'assistant',
        turnMoney: costDetails[1].money,
        turnUsageDetails: {
          providerId: 'acp-plugin:antigravity',
          providerName: 'Google Gemini',
          model: 'gemini-3.1-pro',
          inputTokens: 100_000,
          outputTokens: 8_000,
          cacheReadTokens: 20_000,
          cacheCreateTokens: 0,
          totalTokens: 128_000,
          cacheHitRate: 0.16,
        },
      },
    ] as unknown as ChatMessage[];

    const summary = buildProviderConsumptionSummary({
      messages,
      costDetails,
      sessionUsage: taskOverview(...costDetails.map((row) => row.money)),
      lastRouteChange: {
        at: '2026-12-06T03:00:00.000Z',
        by: 'fallback',
        reason: 'quota',
        from: { agentKind: 'claude-code', providerId: 'anthropic', model: 'claude-opus-4-6', agentDeviceId: null },
        to: { agentKind: 'acp', providerId: 'acp-plugin:antigravity', model: 'gemini-3.1-pro', agentDeviceId: null },
      },
      currentProviderId: 'acp-plugin:antigravity',
      currentProviderName: 'Google Gemini',
      currentModelId: 'gemini-3.1-pro',
      currentModelName: 'Gemini 3.1 Pro',
      sessionTokens: 440_000,
      t: mockT,
    });

    expect(summary).not.toBeNull();
    expect(summary!.totalCostText).toBe('$2.60');
    expect(summary!.totalTokensText).toBe('440.0k');
    expect(summary!.segments).toHaveLength(2);
    expect(summary!.segments[0]).toMatchObject({
      role: 'current',
      label: 'Google Gemini',
      costText: '$0.42',
      tokensText: '128.0k',
      sharePercent: 16,
      pending: false,
    });
    expect(summary!.segments[1]).toMatchObject({
      role: 'previous',
      label: 'Anthropic',
      costText: '$2.18',
      tokensText: '312.0k',
      sharePercent: 84,
      pending: false,
    });
  });

  it('shows pending current segment right after fallback before first turn completes', () => {
    const costDetails: UsageCostRow[] = [
      {
        category: 'conversation',
        providerId: 'anthropic',
        providerName: 'Anthropic',
        billingSource: 'subscription',
        model: 'claude-opus-4-6',
        money: usd(1.85),
      },
    ];
    const summary = buildProviderConsumptionSummary({
      costDetails,
      sessionUsage: taskOverview(...costDetails.map((row) => row.money)),
      lastRouteChange: {
        at: '2026-12-06T03:00:00.000Z',
        by: 'fallback',
        reason: 'quota',
        from: { agentKind: 'claude-code', providerId: 'anthropic', model: 'claude-opus-4-6', agentDeviceId: null },
        to: { agentKind: 'acp', providerId: 'acp-plugin:antigravity', model: 'gemini-3.1-pro', agentDeviceId: null },
      },
      currentProviderId: 'acp-plugin:antigravity',
      currentProviderName: 'Google Gemini',
      currentModelName: 'Gemini 3.1 Pro',
      messages: costDetails.map(pricedReceiptMessage),
      sessionTokens: 1_000,
      t: mockT,
    });

    expect(summary).not.toBeNull();
    expect(summary!.segments[0]).toMatchObject({
      role: 'current',
      label: 'Google Gemini',
      pending: true,
      sharePercent: 0,
    });
    expect(summary!.segments[1]).toMatchObject({
      role: 'previous',
      label: 'Anthropic',
      costText: '$1.85',
      sharePercent: 100,
    });
  });

  it.each([
    { scope: 'provider', firstProvider: 'openai', secondProvider: 'deepseek', nextProvider: 'xai' },
    { scope: 'model', firstProvider: 'openai', secondProvider: 'openai', nextProvider: 'openai' },
  ])('uses the latest recorded usage after staging the third $scope', ({
    firstProvider, secondProvider, nextProvider, scope,
  }) => {
    const from = { agentKind: 'pi', providerId: firstProvider, model: 'gpt-5.4', agentDeviceId: null };
    const to = { agentKind: 'pi', providerId: secondProvider, model: 'gpt-5.5', agentDeviceId: null };
    const lastRouteChange = { at: '2026-12-06T03:00:00Z', by: 'user' as const, reason: 'explicit', from, to };
    const messages: ChatMessage[] = [{
      clientId: 'committed-switch', role: 'assistant', content: '', systemCardType: 'agent-switch',
      systemCardData: {
        fromModel: from.model, toModel: to.model,
        fromProviderId: from.providerId, toProviderId: to.providerId, modelOnly: scope === 'model',
      },
      createdAt: lastRouteChange.at,
    }];
    const costDetails: UsageCostRow[] = [
      { category: 'conversation', providerId: from.providerId, model: from.model, money: usd(1) },
      { category: 'conversation', providerId: to.providerId, model: to.model, money: usd(2) },
    ];
    const [firstReceipt, secondReceipt] = costDetails.map(receiptMessage);
    const input = { costDetails, sessionUsage: taskOverview(usd(3)), t: mockT };
    for (const history of [
      { lastRouteChange, messages: [firstReceipt, secondReceipt] },
      { messages: [firstReceipt, ...messages, secondReceipt] },
    ]) {
      expect(buildProviderConsumptionSummary({
        ...input, ...history, currentProviderId: to.providerId, currentModelId: to.model,
      })?.segments).toMatchObject([
        { role: 'current', scope, costText: '$2.00' },
        { role: 'previous', scope, costText: '$1.00' },
      ]);
      expect(buildProviderConsumptionSummary({
        ...input, ...history, currentProviderId: nextProvider, currentModelId: 'gpt-5.6',
      })?.segments).toMatchObject([
        { role: 'current', scope, pending: true },
        { role: 'previous', scope, costText: '$2.00' },
        { role: 'earlier', scope, costText: '$1.00' },
      ]);
    }
  });

  it('includes the selected connection before its first receipt in a reopened task', () => {
    const fromModel = 'claude-sonnet-4-6';
    const toModel = 'claude-opus-4-6';
    const connections = [{ id: 'account-a', name: 'Claude' }, { id: 'account-b', name: 'Claude' }];
    const savedBoundary: ChatMessage = {
      clientId: 'saved-model-change', content: '', role: 'assistant', systemCardType: 'agent-switch',
      createdAt: '2026-12-06T03:00:00Z', systemCardData: { fromModel, toModel, modelOnly: true },
    };
    const costDetails: UsageCostRow[] = [
      { category: 'conversation', providerId: 'account-a', model: fromModel, money: usd(1) },
      { category: 'conversation', providerId: 'account-a', model: toModel, money: usd(2) },
    ];
    const input = {
      messages: [savedBoundary], costDetails, currentModelId: toModel,
      providers: connections, sessionUsage: taskOverview(usd(3)), t: mockT,
    };
    expect(buildProviderConsumptionSummary({ ...input, currentProviderId: 'account-a' })?.segments)
      .toMatchObject([
        { role: 'current', scope: 'model', costText: '$2.00' },
        { role: 'previous', scope: 'model', costText: '$1.00' },
      ]);
    expect(buildProviderConsumptionSummary({ ...input, currentProviderId: 'account-b' })?.segments)
      .toMatchObject([
        { key: 'p:id:account-b', role: 'current', scope: 'provider', pending: true, costText: null },
        { key: 'p:id:account-a', role: 'previous', scope: 'provider', costText: '$3.00' },
      ]);
  });

  it('uses receipt chronology for the previous source and keeps uncertain usage in earlier history', () => {
    const rows: UsageCostRow[] = [
      { category: 'conversation', providerId: 'openai', model: 'gpt-5', money: usd(1) },
      { category: 'conversation', providerId: 'deepseek', model: 'deepseek-r1', money: usd(2) },
      { category: 'conversation', providerId: 'openai', model: 'gpt-5', money: usd(3) },
    ];
    const messages = rows.map(receiptMessage);
    const input = {
      costDetails: groupUsageCostRows(rows), currentProviderId: 'xai',
      sessionUsage: taskOverview(usd(6)), t: mockT,
    };
    expect(buildProviderConsumptionSummary({ ...input, messages })?.segments).toMatchObject([
      { role: 'current', label: 'xAI', pending: true },
      { role: 'previous', label: 'OpenAI', costText: '$4.00' },
      { role: 'earlier', label: 'DeepSeek', costText: '$2.00' },
    ]);
    expect(buildProviderConsumptionSummary(input)?.segments).toMatchObject([
      { role: 'current', label: 'xAI', pending: true },
      { role: 'earlier', foldedCount: 2, costText: '$6.00' },
    ]);
    expect(buildProviderConsumptionSummary({
      ...input,
      lastRouteChange: {
        at: '2026-12-06T03:00:00Z', by: 'user', reason: 'explicit',
        from: { agentKind: 'codex', providerId: 'openai', model: 'gpt-5', agentDeviceId: null },
        to: { agentKind: 'pi', providerId: 'xai', model: 'grok-4', agentDeviceId: null },
      },
    })?.segments).toMatchObject([
      { role: 'current', label: 'xAI', pending: true },
      { role: 'previous', label: 'OpenAI', costText: '$4.00' },
      { role: 'earlier', label: 'DeepSeek', costText: '$2.00' },
    ]);
  });

  it('uses token shares without summing incompatible currencies across providers', () => {
    const costDetails: UsageCostRow[] = [
      {
        category: 'conversation',
        providerId: 'deepseek',
        providerName: 'DeepSeek',
        billingSource: 'provider',
        model: 'deepseek-reasoner',
        money: cny(1.5),
      },
      {
        category: 'conversation',
        providerId: 'anthropic',
        providerName: 'Anthropic',
        billingSource: 'subscription',
        model: 'claude-opus-4-6',
        money: usd(0.8),
      },
    ];
    const messages = [
      {
        role: 'assistant',
        turnMoney: costDetails[0].money,
        turnUsageDetails: {
          providerId: 'deepseek',
          providerName: 'DeepSeek',
          model: 'deepseek-reasoner',
          inputTokens: 70_000,
          outputTokens: 5_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 75_000,
          cacheHitRate: 0,
        },
      },
      {
        role: 'assistant',
        turnMoney: costDetails[1].money,
        turnUsageDetails: {
          providerId: 'anthropic',
          providerName: 'Anthropic',
          model: 'claude-opus-4-6',
          inputTokens: 20_000,
          outputTokens: 5_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 25_000,
          cacheHitRate: 0,
        },
      },
    ] as unknown as ChatMessage[];

    const summary = buildProviderConsumptionSummary({
      messages,
      costDetails,
      sessionUsage: taskOverview(...costDetails.map((row) => row.money)),
      currentProviderId: 'anthropic',
      currentProviderName: 'Anthropic',
      t: mockT,
    });

    expect(summary).not.toBeNull();
    expect(summary!.totalCostText).toBe('$0.80 + ¥1.50');
    expect(summary!.segments[0].sharePercent).toBe(25);
    expect(summary!.segments[1].sharePercent).toBe(75);
  });

  it('matches the current catalog name to ledger rows by model identity', () => {
    const result = buildProviderConsumptionSummary({
      sessionUsage: taskOverview(usd(2)),
      currentProviderId: 'openai',
      currentModelId: 'gpt-5.3-codex',
      currentModelName: 'GPT-5.3 Codex',
      costDetails: ['gpt-5.2-codex', 'gpt-5.3-codex'].map((model) => ({
        category: 'conversation',
        providerId: 'openai',
        model,
        money: usd(1),
      })),
      t: mockT,
    });

    expect(result?.segments.map(({ role, label, costText, pending }) => ({ role, label, costText, pending }))).toEqual([
      { role: 'current', label: 'GPT-5.3 Codex', costText: '$1.00', pending: false },
      { role: 'previous', label: 'GPT-5.2-CODEX', costText: '$1.00', pending: false },
    ]);
  });

  it('attributes a multi-source receipt exactly and hides per-source token counts for partial history', () => {
    const costDetails: UsageCostRow[] = [
      { category: 'conversation', providerId: 'openai', model: 'gpt-5', money: usd(1) },
      { category: 'conversation', providerId: 'deepseek', model: 'deepseek-r1', money: cny(1) },
    ];
    const counts = { inputTokens: 8_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0 };
    const messages: ChatMessage[] = [{
      clientId: 'multi-source-usage',
      content: '',
      role: 'assistant',
      turnUsageDetails: {
        ...counts,
        cacheHitRate: null,
        totalTokens: 10_000,
        providerId: 'openai',
        perModelCost: costDetails,
        perModelTokens: [
          { ...counts, inputTokens: 1_000, providerId: 'openai', model: 'gpt-5' },
          { ...counts, cacheReadTokens: 1_000, providerId: 'deepseek', model: 'deepseek-r1' },
        ],
      },
    }];
    const input = { costDetails, messages, sessionUsage: taskOverview(usd(1), cny(1)), sessionTokens: 10_000, currentProviderId: 'openai', t: mockT };

    expect(buildProviderConsumptionSummary(input)?.segments).toMatchObject([
      { role: 'current', costText: '$1.00', tokensText: '1.0k', sharePercent: 10 },
      { role: 'previous', costText: '¥1.00', tokensText: '9.0k', sharePercent: 90 },
    ]);
    const partial = buildProviderConsumptionSummary({ ...input, historyComplete: false, sessionTokens: 15_000 });
    expect(partial?.totalTokensText).toBe('15.0k');
    expect(partial?.segments).toMatchObject([
      { costText: '$1.00', tokensText: null, sharePercent: null },
      { costText: '¥1.00', tokensText: null, sharePercent: null },
    ]);
  });

  it('uses the complete receipt sum when the session counter excludes ACP turns', () => {
    const counts = { inputTokens: 1_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, cacheHitRate: null };
    const messages = [
      { role: 'assistant', turnUsageDetails: { ...counts, totalTokens: 1_000, providerId: 'openai', model: 'gpt-5' } },
      { role: 'assistant', turnUsageDetails: { ...counts, inputTokens: 9_000, totalTokens: 9_000,
        providerId: 'acp-plugin:gemini', providerName: 'Google Gemini', model: 'gemini-3.1-pro' } },
    ] as ChatMessage[];
    const input = {
      messages,
      sessionUsage: null,
      currentProviderId: 'acp-plugin:gemini',
      currentProviderName: 'Google Gemini',
      t: mockT,
    };
    const result = buildProviderConsumptionSummary({ ...input, sessionTokens: 1_000 });
    expect(result?.totalTokensText).toBe('10.0k');
    expect(result?.segments).toMatchObject([
      { role: 'current', tokensText: '9.0k', sharePercent: 90 },
      { role: 'previous', tokensText: '1.0k', sharePercent: 10 },
    ]);
    const largerCounter = buildProviderConsumptionSummary({ ...input, sessionTokens: 11_000 });
    expect(largerCounter?.totalTokensText).toBe('11.0k');
    expect(largerCounter?.segments.map((segment) => segment.tokensText)).toEqual([null, null]);
  });

  it.each(['auto', 'auto/coding'])('keeps a delegated Cindy model %s out of the usage model groups', (modelId) => {
    const costDetails: UsageCostRow[] = [
      { category: 'conversation', providerId: 'xd', model: 'gpt-5.4', money: usd(1, 'actual-cost') },
      { category: 'conversation', providerId: 'xd', model: 'gpt-5.5', money: usd(2, 'actual-cost') },
    ];
    const input = {
      currentProviderId: 'xd', currentModelId: modelId, currentModelName: 'Auto',
      costDetails, sessionUsage: taskOverview(...costDetails.map((row) => row.money)), t: mockT,
    };
    expect(buildProviderConsumptionSummary(input)).toBeNull();
    expect(buildProviderConsumptionSummary({
      ...input,
      costDetails: [{ ...costDetails[0], providerId: 'openai' }, costDetails[1]],
    })?.segments).toMatchObject([
      { role: 'current', scope: 'provider', label: 'Cindy AI', costText: '$2.00', pending: false },
      { role: 'previous', scope: 'provider', label: 'OpenAI', costText: '$1.00' },
    ]);
  });

  it('keeps the discount route separate while accepting both discount wire IDs', () => {
    const selection = 'openai-codex/gpt-5.5';
    const receipt = 'codex/gpt-5.5';
    const base = 'gpt-5.5';
    const label = 'GPT-5.5 · 折扣';
    const costDetails: UsageCostRow[] = [
      { category: 'conversation', providerId: 'xd', model: base, money: usd(5, 'actual-cost') },
      { category: 'conversation', providerId: 'xd', model: receipt, money: usd(0.25, 'actual-cost') },
      { category: 'conversation', providerId: 'xd', model: selection, money: usd(0.75, 'actual-cost') },
    ];
    const lastRouteChange = {
      at: '2026-12-06T03:00:00Z', by: 'user' as const, reason: 'explicit',
      from: { agentKind: 'codex', providerId: 'xd', model: base, agentDeviceId: null },
      to: { agentKind: 'codex', providerId: 'xd', model: receipt, agentDeviceId: null },
    };
    const input = {
      costDetails, lastRouteChange, currentProviderId: 'xd', currentModelId: selection,
      sessionUsage: taskOverview(usd(6, 'actual-cost')), t: mockT,
    };
    expect(buildProviderConsumptionSummary(input)?.segments).toMatchObject([
      { role: 'current', scope: 'model', label, costText: '$1.00' },
      { role: 'previous', scope: 'model', costText: '$5.00' },
    ]);
    const withEarlierModel = buildProviderConsumptionSummary({
      ...input,
      costDetails: [{ category: 'conversation', providerId: 'xd', model: 'gpt-5.4', money: usd(2, 'actual-cost') }, ...costDetails],
      sessionUsage: taskOverview(usd(8, 'actual-cost')),
    });
    expect(withEarlierModel?.segments).toMatchObject([
      { role: 'current', label, costText: '$1.00' },
      { role: 'previous', costText: '$5.00' },
      { role: 'earlier', costText: '$2.00' },
    ]);
    expect(buildQuotaSwitchNotice({ lastRouteChange, t: mockT })?.summary).toContain(label);
    expect(buildQuotaSwitchNotice({
      lastRouteChange: { ...lastRouteChange, from: { ...lastRouteChange.from, model: selection } },
      t: mockT,
    })).toBeNull();
  });

  it('counts all session tokens but only complete receipts toward the cache hit rate', () => {
    const missing: ChatMessage = {
      clientId: 'missing', role: 'assistant', content: '',
      turnUsageDetails: buildTurnUsageDetails({ inputTokens: 60_000, cacheUsageUnavailable: true })!,
    };
    const complete: ChatMessage = {
      clientId: 'complete', role: 'assistant', content: '',
      turnUsageDetails: buildTurnUsageDetails({
        inputTokens: 20_000, cacheReadTokens: 80_000, cacheCreateTokens: 0,
      })!,
    };
    const input = { historyComplete: true, sessionUsage: null, t: mockT };
    expect.soft(projectSessionQuotaUsage({ ...input, messages: [missing] }))
      .toMatchObject({ totalTokens: 60_000, cacheHitRate: null });
    expect(projectSessionQuotaUsage({ ...input, messages: [missing, complete] }))
      .toMatchObject({ totalTokens: 160_000, cacheHitRate: 0.8 });
  });

  it('keeps task totals when a priced Codex route and its serving receipts cannot be distinguished', () => {
    const providerId = 'xd';
    const standard = 'gpt-5.5';
    const discounted = 'codex/gpt-5.5';
    const costDetails: UsageCostRow[] = [5, 1].map((amount) => ({
      category: 'conversation', providerId, model: standard, money: usd(amount, 'actual-cost'),
    }));
    const receipts = costDetails.map(receiptMessage);
    receipts[1].turnUsageDetails = {
      ...receipts[1].turnUsageDetails!, inputTokens: 9_000, totalTokens: 9_000,
    };
    const endpoint = (model: string) => ({ agentKind: 'codex', providerId, model, agentDeviceId: null });
    const transition = {
      at: '2026-12-06T03:00:00Z', by: 'user' as const, reason: 'explicit',
      from: endpoint(standard), to: endpoint(discounted),
    };
    const input = {
      messages: receipts, costDetails, currentProviderId: providerId, t: mockT,
      sessionUsage: taskOverview(usd(6, 'actual-cost')),
    };
    const expected = { totalTokens: 10_000, cacheHitRate: 0, consumptionSummary: null };
    expect(projectSessionQuotaUsage({
      ...input, currentModelId: discounted, lastRouteChange: transition,
    })).toEqual(expected);
    expect(projectSessionQuotaUsage({
      ...input, currentModelId: standard, lastRouteChange: { ...transition, from: transition.to, to: transition.from },
    })).toEqual(expected);

    const newer = 'gpt-5.4';
    const olderSwitch: ChatMessage = {
      clientId: 'discount-switch', role: 'assistant', content: '', systemCardType: 'agent-switch',
      systemCardData: { fromModel: standard, toModel: discounted, modelOnly: true },
    };
    expect(projectSessionQuotaUsage({
      ...input, messages: [...receipts, olderSwitch], currentModelId: newer,
      lastRouteChange: { ...transition, from: endpoint(standard), to: endpoint(newer) },
    })).toEqual(expected);

    const otherProvider = { ...costDetails[0], providerId: 'openai', money: usd(2, 'actual-cost') };
    expect(buildProviderConsumptionSummary({
      ...input, currentModelId: discounted, lastRouteChange: transition,
      messages: [receiptMessage(otherProvider, 2), ...receipts], costDetails: [...costDetails, otherProvider],
      sessionUsage: taskOverview(usd(8, 'actual-cost')),
    })?.segments).toMatchObject([
      { role: 'current', scope: 'provider', label: 'Cindy AI', costText: '$6.00' },
      { role: 'previous', scope: 'provider', label: 'OpenAI', costText: '$2.00' },
    ]);
  });

  it('matches a windowed selection to the base model on native receipts and keeps the window in the notice', () => {
    const base = 'claude-opus-4-6';
    const windowed = `${base}[1m]`;
    const priorModel = 'claude-sonnet-4-6';
    const providerId = 'anthropic';
    const costDetails: UsageCostRow[] = [
      { category: 'conversation', providerId, model: priorModel, money: usd(1) },
      { category: 'conversation', providerId, model: base, money: usd(2) },
    ];
    const lastRouteChange = {
      at: '2026-12-06T03:00:00Z', by: 'user' as const, reason: 'explicit',
      from: { agentKind: 'claude-code', providerId, model: priorModel, agentDeviceId: null },
      to: { agentKind: 'claude-code', providerId, model: windowed, agentDeviceId: null },
    };
    const input = {
      costDetails, messages: costDetails.map(receiptMessage), lastRouteChange, currentProviderId: providerId,
      currentModelId: windowed, currentModelName: 'Opus 4.6 (1M)', sessionUsage: taskOverview(usd(3)), t: mockT,
    };
    expect(buildProviderConsumptionSummary(input)?.segments).toMatchObject([
      { role: 'current', scope: 'model', label: 'Opus 4.6', costText: '$2.00', tokensText: '1.0k', pending: false },
      { role: 'previous', scope: 'model', label: 'Sonnet 4.6', costText: '$1.00' },
    ]);
    expect(buildQuotaSwitchNotice({ lastRouteChange, t: mockT })?.summary).toContain('Opus 4.6[1m]');

    const mixedReceiptIds = [...costDetails, { ...costDetails[1], model: windowed }];
    expect(buildProviderConsumptionSummary({
      ...input, costDetails: mixedReceiptIds, messages: mixedReceiptIds.map(receiptMessage),
      sessionUsage: taskOverview(usd(5)),
    })?.segments).toMatchObject([
      { role: 'current', label: 'Opus 4.6', costText: '$4.00', tokensText: '2.0k', pending: false },
      { role: 'previous', label: 'Sonnet 4.6', costText: '$1.00' },
    ]);
    const windowOnly = mixedReceiptIds.slice(1);
    const switchedWindow = { ...lastRouteChange, from: { ...lastRouteChange.from, model: base } };
    expect(buildProviderConsumptionSummary({
      ...input, lastRouteChange: switchedWindow, costDetails: windowOnly,
      messages: windowOnly.map(receiptMessage), sessionUsage: taskOverview(usd(4)),
    })).toBeNull();
    expect(buildQuotaSwitchNotice({ lastRouteChange: switchedWindow, t: mockT })?.summary).toContain('Opus 4.6[1m]');
  });

  it('keeps pinned Claude editions separate from a stable selection across switch history', () => {
    const providerId = 'anthropic';
    const stableModel = 'claude-haiku-4-5';
    const datedModel = 'claude-haiku-4-5-20251001';
    const opus: UsageCostRow = {
      category: 'conversation', providerId, model: 'claude-opus-4-6', money: usd(1),
    };
    const haiku: UsageCostRow = { ...opus, model: datedModel, money: usd(2) };
    const datedReceipt = receiptMessage(haiku, 1);
    datedReceipt.turnUsageDetails = {
      ...datedReceipt.turnUsageDetails!, inputTokens: 9_000, totalTokens: 9_000,
    };
    const lastRouteChange = {
      at: '2026-12-06T03:00:00Z', by: 'user' as const, reason: 'explicit',
      from: { agentKind: 'claude-code', providerId, model: opus.model, agentDeviceId: null },
      to: { agentKind: 'claude-code', providerId, model: stableModel, agentDeviceId: null },
    };
    const input = {
      lastRouteChange, currentProviderId: providerId, currentModelId: stableModel, currentModelName: 'Haiku 4.5',
      messages: [receiptMessage(opus, 0), datedReceipt], costDetails: [opus, haiku],
      sessionUsage: taskOverview(usd(3)), t: mockT,
    };
    const stable = { ...haiku, model: stableModel };
    expect(buildProviderConsumptionSummary({
      ...input,
      messages: [input.messages[0], { ...datedReceipt, turnUsageDetails: { ...datedReceipt.turnUsageDetails!, model: stableModel } }],
      costDetails: [opus, stable],
    })?.segments).toMatchObject([
      { role: 'current', label: 'Haiku 4.5', tokensText: '9.0k', costText: '$2.00', pending: false },
      { role: 'previous', tokensText: '1.0k', costText: '$1.00' },
    ]);
    const pinnedToOpus: ChatMessage = {
      clientId: 'earlier-pinned-selection',
      role: 'assistant',
      content: '',
      createdAt: '2026-12-06T02:00:00Z',
      systemCardType: 'agent-switch',
      systemCardData: { fromModel: datedModel, toModel: opus.model, modelOnly: true },
    };
    const olderPinnedHistory = {
      ...input,
      messages: [{ ...datedReceipt, turnMoney: haiku.money }, pinnedToOpus, pricedReceiptMessage(opus, 0)],
    };
    const overview = { totalTokens: 10_000, cacheHitRate: 0, consumptionSummary: null };
    expect(projectSessionQuotaUsage(input)).toEqual(overview);
    expect(projectSessionQuotaUsage({
      ...input, lastRouteChange: { ...lastRouteChange, from: { ...lastRouteChange.from, model: datedModel } },
    })).toEqual(overview);
    for (const costDetails of [undefined, input.costDetails]) {
      expect(projectSessionQuotaUsage({ ...olderPinnedHistory, costDetails })).toEqual(overview);
    }

    const otherEdition = { ...haiku, model: 'claude-haiku-4-5-20251002' };
    const editions = { ...input, messages: [...input.messages, receiptMessage(otherEdition, 2)],
      costDetails: [opus, haiku, otherEdition], sessionUsage: taskOverview(usd(5)),
    };
    expect(projectSessionQuotaUsage(editions)).toEqual({ totalTokens: 11_000, cacheHitRate: 0, consumptionSummary: null });
    expect(buildProviderConsumptionSummary({
      ...editions, currentModelId: datedModel,
      lastRouteChange: { ...lastRouteChange, to: { ...lastRouteChange.to, model: datedModel } },
    })?.segments).toMatchObject([
      { role: 'current', tokensText: '9.0k', costText: '$2.00' },
      { role: 'previous', tokensText: '1.0k', costText: '$1.00' },
      { role: 'earlier', tokensText: '1.0k', costText: '$2.00' },
    ]);
  });

  it('requires complete evidence before saying an unitemized current source has no usage', () => {
    const costDetails: UsageCostRow[] = [
      { category: 'conversation', providerId: 'openai', model: 'gpt-5', money: usd(1) },
    ];
    const currentProviderId = 'acp-plugin:gemini:acp';
    const priorReceipt = receiptMessage(costDetails[0], 0);
    const agentReceipt = receiptMessage({ providerId: currentProviderId, model: 'gemini-3.1-pro' }, 1);
    const input = {
      costDetails, sessionUsage: taskOverview(usd(1)), currentProviderId, t: mockT,
      messages: [priorReceipt], sessionTokens: 1_000,
    };

    expect(buildProviderConsumptionSummary({ ...input, historyComplete: false })).toBeNull();
    expect(buildProviderConsumptionSummary({ ...input, sessionTokens: 2_000 })).toBeNull();
    expect(buildProviderConsumptionSummary(input)?.segments[0]).toMatchObject({ role: 'current', pending: true });
    expect(buildProviderConsumptionSummary({
      ...input, historyComplete: false, sessionTokens: 2_000, messages: [priorReceipt, agentReceipt],
    })?.segments[0]).toMatchObject({ role: 'current', pending: false, tokensText: null, sharePercent: null });
    expect(buildProviderConsumptionSummary({
      ...input, sessionTokens: 2_000, messages: [priorReceipt, agentReceipt],
    })?.segments[0]).toMatchObject({ role: 'current', pending: false, tokensText: '1.0k' });
  });

  it('does not mark a selected ACP model unused when a receipt combines multiple models', () => {
    const providerId = 'acp-plugin:gemini:acp';
    const previousModel = 'gemini-3.1-pro';
    const currentModel = 'gemini-4-neon';
    const priorReceipt = receiptMessage({ providerId, model: previousModel }, 0);
    const combinedReceipt = receiptMessage({ providerId, model: previousModel }, 1);
    const counts = {
      inputTokens: 9_000, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0,
    };
    combinedReceipt.turnUsageDetails = {
      ...counts, providerId, totalTokens: 9_000, cacheHitRate: null, models: [previousModel, currentModel],
    };
    const input = {
      currentProviderId: providerId, currentModelId: currentModel, sessionUsage: null, t: mockT,
      messages: [priorReceipt, combinedReceipt],
      lastRouteChange: {
        at: '2026-12-06T03:00:00Z', by: 'user' as const, reason: 'explicit',
        from: { agentKind: 'acp' as const, providerId, model: previousModel, agentDeviceId: null },
        to: { agentKind: 'acp' as const, providerId, model: currentModel, agentDeviceId: null },
      },
    };
    expect(projectSessionQuotaUsage(input)).toMatchObject({ consumptionSummary: null, totalTokens: 10_000 });
    expect(projectSessionQuotaUsage({ ...input, historyComplete: false, sessionTokens: 1_000 }))
      .toMatchObject({ consumptionSummary: null, totalTokens: 1_000 });
    const attributed = {
      ...combinedReceipt,
      turnUsageDetails: {
        ...combinedReceipt.turnUsageDetails,
        perModelTokens: [
          { ...counts, providerId, model: previousModel, inputTokens: 1_000 },
          { ...counts, providerId, model: currentModel, inputTokens: 8_000 },
        ],
      },
    };
    expect(buildProviderConsumptionSummary({ ...input, messages: [priorReceipt, attributed] })?.segments)
      .toMatchObject([
        { role: 'current', tokensText: '8.0k', pending: false },
        { role: 'previous', tokensText: '2.0k' },
      ]);
  });

  it.each([undefined, 'subscription'] as const)('falls back to task usage when the current provider could own a legacy receipt (%s)', (billingSource) => {
    const openai = receiptMessage({ providerId: 'openai', model: 'gpt-5' }, 0);
    const legacy = receiptMessage({ model: 'gemini-3.1-pro' }, 1);
    const usage = { ...legacy.turnUsageDetails!, billingSource, inputTokens: 9_000, totalTokens: 9_000 };
    legacy.turnUsageDetails = usage;
    const currentProviderId = 'acp-plugin:gemini:acp';
    const input = {
      currentProviderId, messages: [openai, legacy], sessionUsage: null, t: mockT,
    };
    expect(projectSessionQuotaUsage(input)).toEqual({ totalTokens: 10_000, cacheHitRate: 0, consumptionSummary: null });
    const attributed = { ...legacy, turnUsageDetails: { ...usage, providerId: currentProviderId } };
    expect(buildProviderConsumptionSummary({ ...input, messages: [openai, attributed] })?.segments).toMatchObject([
      { role: 'current', tokensText: '9.0k', pending: false },
      { role: 'previous', tokensText: '1.0k' },
    ]);
  });

  it('retains a native unknown-model receipt without treating it as a model switch or unused current model', () => {
    const providerId = 'deepseek';
    const currentModelId = 'deepseek-r1';
    const prior = receiptMessage({ providerId, model: 'deepseek-v3' }, 0);
    const unresolved = receiptMessage({ providerId, model: 'unknown' }, 1);
    const unresolvedUsage = { ...unresolved.turnUsageDetails!, inputTokens: 9_000, totalTokens: 9_000 };
    unresolved.turnUsageDetails = unresolvedUsage;
    const input = {
      currentProviderId: providerId, currentModelId, sessionUsage: null, t: mockT,
      messages: [prior, unresolved],
    };
    expect(projectSessionQuotaUsage(input)).toEqual({ totalTokens: 10_000, cacheHitRate: 0, consumptionSummary: null });
    const resolved = { ...unresolved, turnUsageDetails: { ...unresolvedUsage, model: currentModelId } };
    expect(buildProviderConsumptionSummary({ ...input, messages: [prior, resolved] })?.segments).toMatchObject([
      { role: 'current', tokensText: '9.0k', pending: false },
      { role: 'previous', tokensText: '1.0k' },
    ]);
  });

  it.each([true, false])('keeps unattributed ledger costs separate with historyComplete=%s', (historyComplete) => {
    const costDetails: UsageCostRow[] = [
      { category: 'conversation', model: 'claude-opus-4-6', money: usd(10, 'actual-cost') },
      { category: 'conversation', providerId: 'openai', model: 'gpt-5', money: usd(1, 'actual-cost') },
    ];
    const result = buildProviderConsumptionSummary({
      costDetails,
      sessionUsage: taskOverview(...costDetails.map((row) => row.money)),
      historyComplete,
      currentProviderId: 'openai',
      t: mockT,
    });
    expect(result?.totalCostText).toBe('$11.00');
    expect(result?.segments).toMatchObject([
      { role: 'current', label: 'OpenAI', costText: '$1.00' },
      { role: 'earlier', label: mockT('quotaCard.unknownProvider'), costText: '$10.00' },
    ]);
  });

  it('keeps spending on renamed connections together and separates equal names with different IDs', () => {
    const costDetails: UsageCostRow[] = [
      { category: 'conversation', providerId: 'account-a', providerName: 'Old name', model: 'gpt-5', money: usd(2) },
      { category: 'conversation', providerId: 'account-a', providerName: 'Shared name', model: 'gpt-5', money: usd(1) },
      { category: 'conversation', providerId: 'account-b', providerName: 'Shared name', model: 'gpt-5', money: usd(4) },
    ];
    const result = buildProviderConsumptionSummary({
      costDetails,
      sessionUsage: taskOverview(...costDetails.map((row) => row.money)),
      currentProviderId: 'account-a',
      currentProviderName: 'Shared name',
      t: mockT,
    });
    expect(result?.segments).toHaveLength(2);
    expect(result?.segments).toMatchObject([
      { role: 'current', label: 'Shared name', costText: '$3.00' },
      { role: 'previous', label: 'Shared name', costText: '$4.00' },
    ]);
    expect(result?.segments[0].key).not.toBe(result?.segments[1].key);
  });

  it('counts attributed media in the task total and provider shares', () => {
    const costDetails: UsageCostRow[] = [
      { category: 'conversation', providerId: 'openai', model: 'gpt-5', money: usd(1, 'actual-cost') },
      { category: 'conversation', providerId: 'deepseek', model: 'deepseek-reasoner', money: usd(1, 'actual-cost') },
      { category: 'additional', providerId: 'xd', model: 'image-model', money: usd(4, 'actual-cost') },
    ];
    const result = buildProviderConsumptionSummary({ costDetails, sessionUsage: taskOverview(usd(6, 'actual-cost')), currentProviderId: 'deepseek', t: mockT });
    expect(result?.totalCostText).toBe('$6.00');
    expect(result?.segments).toMatchObject([
      { role: 'current', label: 'DeepSeek', costText: '$1.00', sharePercent: 17 },
      { role: 'previous', label: 'OpenAI', costText: '$1.00', sharePercent: 17 },
      { role: 'earlier', label: 'Cindy AI', costText: '$4.00', sharePercent: 67 },
    ]);
    const legacyMedia = buildProviderConsumptionSummary({
      costDetails: costDetails.map((row) => row.category === 'additional'
        ? { ...row, providerId: undefined, model: '', billingSource: 'cindy-ai' }
        : row),
      currentProviderId: 'deepseek',
      sessionUsage: taskOverview(usd(6, 'actual-cost')),
      t: mockT,
    });
    expect(legacyMedia).toEqual(result);
  });

  it.each(['additional', 'conversation'] as const)(
    'omits token shares if a provider also has an unmatched %s charge',
    (category) => {
      const conversation: UsageCostRow[] = [
        { category: 'conversation', providerId: 'openai', model: 'gpt-5', money: usd(1, 'actual-cost') },
        { category: 'conversation', providerId: 'xd', model: 'gpt-6', money: cny(1) },
      ];
      const charge = { category, providerId: 'xd', model: 'gpt-6', money: cny(100) };
      const input = {
        currentProviderId: 'xd', messages: conversation.map(pricedReceiptMessage), t: mockT,
        costDetails: conversation, sessionUsage: taskOverview(conversation[0].money, conversation[1].money),
      };
      expect(buildProviderConsumptionSummary(input)?.segments).toMatchObject([
        { role: 'current', sharePercent: 50 },
        { role: 'previous', sharePercent: 50 },
      ]);
      const result = buildProviderConsumptionSummary({
        ...input, costDetails: [...conversation, charge], sessionUsage: taskOverview(conversation[0].money, cny(101)),
      });
      expect(result?.segments).toMatchObject([
        { role: 'current', costText: '¥101.00', tokensText: '1.0k', sharePercent: null },
        { role: 'previous', costText: '$1.00', tokensText: '1.0k', sharePercent: null },
      ]);
    },
  );

  it('includes the unitemized remainder in model scope and suppresses a split when known costs are missing', () => {
    const costDetails: UsageCostRow[] = [
      { category: 'conversation', providerId: 'openai', model: 'gpt-5', money: usd(1, 'actual-cost') },
      { category: 'conversation', providerId: 'openai', model: 'gpt-6', money: usd(1, 'actual-cost') },
      { category: 'conversation', providerId: 'openai', model: '', money: usd(10, 'actual-cost') },
    ];
    const actualMoney = usd(12, 'actual-cost');
    const input = {
      costDetails,
      currentProviderId: 'openai',
      currentModelId: 'gpt-6',
      sessionUsage: taskOverview(actualMoney),
      t: mockT,
    };
    const result = buildProviderConsumptionSummary(input);
    expect(result?.totalCostText).toBe('$12.00');
    expect(result?.segments).toMatchObject([
      { role: 'current', label: 'GPT-6', costText: '$1.00', sharePercent: 8 },
      { role: 'previous', label: 'GPT-5', costText: '$1.00', sharePercent: 8 },
      { role: 'earlier', label: mockT('usageCost.unknownModel'), costText: '$10.00', sharePercent: 83 },
    ]);
    expect(buildProviderConsumptionSummary({ ...input, costDetails: costDetails.slice(0, 2) })).toBeNull();
    const withMedia = buildProviderConsumptionSummary({
      ...input,
      sessionUsage: taskOverview(usd(16, 'actual-cost')),
      costDetails: [
        ...costDetails,
        { category: 'additional', providerId: 'openai', model: 'image-model', money: usd(4, 'actual-cost') },
      ],
    });
    expect(withMedia?.totalCostText).toBe('$16.00');
    expect(withMedia?.segments).toMatchObject([
      { role: 'current', costText: '$1.00' },
      { role: 'previous', costText: '$1.00' },
      { role: 'earlier', costText: '$14.00', foldedCount: 2 },
    ]);
  });

  it('shows child usage under its model without an unrecorded remainder', () => {
    const providerId = 'byok-openai-codex';
    const message = {
      clientId: 'parent-with-child', role: 'assistant', content: '', turnMoney: usd(3),
      turnUsageDetails: {
        providerId, billingSource: 'provider', model: 'served-main',
        inputTokens: 400, outputTokens: 60, cacheReadTokens: 60, cacheCreateTokens: 0,
        totalTokens: 520, cacheHitRate: 60 / 460,
        perModelTokens: [
          { providerId, billingSource: 'provider', model: 'served-main', inputTokens: 100,
            outputTokens: 20, cacheReadTokens: 10, cacheCreateTokens: 0 },
          { providerId, billingSource: 'provider', model: 'served-child', inputTokens: 300,
            outputTokens: 40, cacheReadTokens: 50, cacheCreateTokens: 0 },
        ],
        perModelCost: [
          { providerId, billingSource: 'provider', model: 'served-main', money: usd(1) },
          { providerId, billingSource: 'provider', model: 'served-child', money: usd(2) },
        ],
      },
    } as ChatMessage;
    const summary = buildProviderConsumptionSummary({ messages: [message],
      sessionUsage: taskOverview(usd(3)), sessionTokens: 520, currentProviderId: providerId,
      currentModelId: 'served-child', t: mockT });
    expect(summary?.segments.map(({ label }) => label)).not.toContain(mockT('usageCost.unknownModel'));
    expect(summary?.segments).toMatchObject([
      { role: 'current', costText: '$2.00', tokensText: '390' },
      { role: 'previous', costText: '$1.00', tokensText: '130' },
    ]);
  });

  it('publishes money only when the ledger and normalized task overview agree', () => {
    const oldEstimate = usd(5);
    const turnUsageDetails = {
      model: 'gpt-5.4',
      inputTokens: 1_000_000,
      outputTokens: 0,
      cacheReadTokens: 1_000_000,
      cacheCreateTokens: 0,
      totalTokens: 2_000_000,
      cacheHitRate: 0.5,
    };
    const [correctedEstimate] = turnEstimateAmounts({ turnCost: oldEstimate, turnUsageDetails });
    expect(correctedEstimate?.amount).toBe(2.75);
    const secondEstimate = usd(1);
    const rawRows: UsageCostRow[] = [
      { category: 'conversation', providerId: 'openai', model: 'gpt-5.4', money: oldEstimate },
      { category: 'conversation', providerId: 'openai', model: 'gpt-5.4-mini', money: secondEstimate },
    ];
    const correctedRows = [{ ...rawRows[0], money: correctedEstimate }, rawRows[1]];
    const sessionUsage = taskOverview(correctedEstimate, secondEstimate);
    const context = {
      sessionId: 'reopened-codex-task',
      currentProviderId: 'openai',
      currentModelId: 'gpt-5.4-mini',
    };
    const initialProps: { costDetails: UsageCostRow[] | null; sessionUsage: SessionUsageMoney | null } = {
      costDetails: null, sessionUsage: null,
    };
    const { result, rerender } = renderHook(
      (input: typeof initialProps) => useSessionQuotaInsights({ ...context, ...input, enabled: true }),
      { initialProps },
    );

    rerender({ costDetails: rawRows, sessionUsage: null });
    expect(result.current.consumptionSummary).toBeNull();
    rerender({ costDetails: null, sessionUsage });
    expect(result.current.consumptionSummary).toBeNull();
    rerender({ costDetails: rawRows, sessionUsage });
    expect(result.current.consumptionSummary).toBeNull();

    for (const different of [usd(3.75, 'actual-cost'), cny(3.75, 'value-estimate')]) {
      rerender({ costDetails: correctedRows, sessionUsage: taskOverview(different) });
      expect(result.current.consumptionSummary).toBeNull();
    }

    rerender({ costDetails: correctedRows, sessionUsage });
    expect(result.current.consumptionSummary).toMatchObject({
      totalCostText: '$3.75',
      totalCostIsEstimate: true,
      segments: [
        { role: 'current', costText: '$1.00', sharePercent: 27 },
        { role: 'previous', costText: '$2.75', sharePercent: 73 },
      ],
    });

    const messages: ChatMessage[] = rawRows.map((row, index) => ({
      clientId: `legacy-receipt-${index}`,
      role: 'assistant',
      content: '',
      turnMoney: row.money,
      turnUsageDetails: { ...turnUsageDetails, model: row.model, providerId: row.providerId },
    }));
    expect(buildProviderConsumptionSummary({ ...context, messages, sessionUsage, t: mockT })).toBeNull();
  });

  it('folds 4+ providers into current, previous, and earlier folded count', () => {
    const costDetails: UsageCostRow[] = [
      { category: 'conversation', providerName: 'OpenAI', model: 'gpt-5', money: usd(0.5) },
      { category: 'conversation', providerName: 'DeepSeek', model: 'deepseek-r1', money: usd(0.5) },
      { category: 'conversation', providerName: 'Anthropic', model: 'claude-4', money: usd(1.0) },
      { category: 'conversation', providerName: 'Google Gemini', model: 'gemini-3.1-pro', money: usd(2.0) },
    ];
    const summary = buildProviderConsumptionSummary({
      costDetails,
      messages: costDetails.map(receiptMessage),
      sessionUsage: taskOverview(...costDetails.map((row) => row.money)),
      currentProviderName: 'Google Gemini',
      t: mockT,
    });

    expect(summary).not.toBeNull();
    expect(summary!.segments.map((s) => [s.role, s.label, s.costText])).toEqual([
      ['current', 'Google Gemini', '$2.00'],
      ['previous', 'Anthropic', '$1.00'],
      ['earlier', '更早 2 个来源', '$1.00'],
    ]);
  });

  it('uses a share basis that accounts for every source in a folded group', () => {
    const providerIds = ['openai', 'anthropic', 'deepseek', 'xai'];
    const messages: ChatMessage[] = providerIds.map((providerId, index) => {
      const tokens = index === 0 ? 97_000 : 1_000;
      return {
        clientId: providerId, role: 'assistant', content: '',
        ...(index > 0 ? { turnMoney: usd(1) } : {}),
        turnUsageDetails: {
          providerId, model: 'model', inputTokens: tokens, outputTokens: 0,
          cacheReadTokens: 0, cacheCreateTokens: 0, totalTokens: tokens, cacheHitRate: null,
        },
      };
    });
    const price = (providerId: string): UsageCostRow => ({
      category: 'conversation', providerId, model: 'model', money: usd(1),
    });
    const costDetails = providerIds.slice(1).map(price);
    const input = {
      messages, costDetails, sessionUsage: taskOverview(usd(3)), currentProviderId: 'xai',
      sessionTokens: 100_000, t: mockT,
    };
    const shares = (result: ReturnType<typeof buildProviderConsumptionSummary>) =>
      result?.segments.map(({ role, sharePercent }) => [role, sharePercent]);
    expect(shares(buildProviderConsumptionSummary(input))).toEqual([
      ['current', 1], ['previous', 1], ['earlier', 98],
    ]);
    expect(shares(buildProviderConsumptionSummary({
      ...input, costDetails: providerIds.map(price), sessionUsage: taskOverview(usd(4)),
      messages: messages.map((message) => ({ ...message, turnMoney: usd(1) })),
    }))).toEqual([['current', 25], ['previous', 25], ['earlier', 50]]);
    expect(shares(buildProviderConsumptionSummary({ ...input, sessionTokens: 101_000 })))
      .toEqual([['current', null], ['previous', null], ['earlier', null]]);
  });

  it.each(['deepseek-v3', 'deepseek-r1'])('requires price coverage for each receipt, including %s', (unpricedModel) => {
    const costDetails: UsageCostRow[] = [
      { category: 'conversation', providerId: 'openai', model: 'gpt-5', money: usd(1) },
      { category: 'conversation', providerId: 'deepseek', model: 'deepseek-v3', money: usd(1) },
    ];
    const unpricedRow = { ...costDetails[1], model: unpricedModel };
    const unpriced = receiptMessage(unpricedRow, 2);
    unpriced.turnUsageDetails = {
      ...unpriced.turnUsageDetails!, inputTokens: 98_000, totalTokens: 98_000,
    };
    const input = {
      messages: [...costDetails.map(pricedReceiptMessage), unpriced],
      costDetails, currentProviderId: 'deepseek', sessionUsage: taskOverview(usd(2)), t: mockT,
    };
    expect(buildProviderConsumptionSummary(input)?.segments).toMatchObject([
      { role: 'current', sharePercent: 99 },
      { role: 'previous', sharePercent: 1 },
    ]);
    expect(buildProviderConsumptionSummary({
      ...input, costDetails: [...costDetails, { ...unpricedRow, money: usd(2) }],
      messages: [...input.messages.slice(0, -1), { ...unpriced, turnMoney: usd(2) }],
      sessionUsage: taskOverview(usd(4)),
    })?.segments).toMatchObject([
      { role: 'current', sharePercent: 75 },
      { role: 'previous', sharePercent: 25 },
    ]);
  });

  it('returns null when only a single provider and single model were used without switches', () => {
    const costDetails: UsageCostRow[] = [
      { category: 'conversation', providerName: 'Anthropic', model: 'claude-opus-4-6', money: usd(1.2) },
    ];
    const summary = buildProviderConsumptionSummary({
      costDetails,
      sessionUsage: taskOverview(...costDetails.map((row) => row.money)),
      currentProviderName: 'Anthropic',
      currentModelName: 'claude-opus-4-6',
      t: mockT,
    });

    expect(summary).toBeNull();
  });

  it('reconstructs fallback notice and per-harness consumption from persisted agent_switch boundaries across CC -> ACP -> Pi', () => {
    const messages = [
      {
        role: 'assistant',
        turnUsageDetails: {
          model: 'claude-opus-4-6',
          inputTokens: 100_000,
          outputTokens: 10_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 110_000,
          cacheHitRate: 0,
        },
        turnMoney: usd(1.4),
      },
      {
        role: 'assistant',
        systemCardType: 'agent-switch',
        systemCardData: {
          fromAgentKind: 'cc',
          toAgentKind: 'acp',
          fromProviderId: 'anthropic',
          toProviderId: 'acp-plugin:antigravity',
          toEngineName: 'Google Gemini',
          fromModel: 'claude-opus-4-6',
          toModel: 'gemini-3.1-pro',
          attribution: { by: 'fallback', reason: 'quota' },
        },
      },
      {
        role: 'assistant',
        turnUsageDetails: {
          model: 'gemini-3.1-pro',
          inputTokens: 80_000,
          outputTokens: 5_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 85_000,
          cacheHitRate: 0,
        },
      },
      {
        role: 'assistant',
        systemCardType: 'agent-switch',
        systemCardData: {
          fromAgentKind: 'acp',
          toAgentKind: 'pi',
          fromProviderId: 'acp-plugin:antigravity',
          toProviderId: 'deepseek',
          fromEngineName: 'Google Gemini',
          fromModel: 'gemini-3.1-pro',
          toModel: 'deepseek-reasoner',
          attribution: { by: 'model-group', reason: 'unavailable' },
        },
      },
      {
        role: 'assistant',
        turnUsageDetails: {
          providerId: 'deepseek',
          providerName: 'DeepSeek',
          model: 'deepseek-reasoner',
          inputTokens: 50_000,
          outputTokens: 5_000,
          cacheReadTokens: 0,
          cacheCreateTokens: 0,
          totalTokens: 55_000,
          cacheHitRate: 0,
        },
        turnMoney: cny(0.6),
      },
    ] as unknown as ChatMessage[];

    const notice = buildQuotaSwitchNotice({
      messages,
      pluginEngines: [{ key: 'antigravity', name: 'Google Gemini' }],
      currentModelName: 'deepseek-reasoner',
      t: mockT,
    });

    expect(notice).toEqual({
      kind: 'fallback',
      summary: '来源不可用，已从 Google Gemini 回退至 DeepSeek',
      detail: '模型：Gemini 3.1 Pro → DeepSeek Reasoner',
    });

    const summary = buildProviderConsumptionSummary({
      messages,
      sessionUsage: taskOverview(usd(1.4), cny(0.6)),
      currentProviderId: 'deepseek',
      currentProviderName: 'DeepSeek',
      currentModelId: 'deepseek-reasoner',
      pluginEngines: [{ key: 'antigravity', name: 'Google Gemini' }],
      t: mockT,
    });

    expect(summary).not.toBeNull();
    expect(summary!.segments.map((s) => [s.role, s.label, s.tokensText])).toEqual([
      ['current', 'DeepSeek', '55.0k'],
      ['previous', 'Google Gemini', '85.0k'],
      ['earlier', 'Anthropic', '110.0k'],
    ]);
  });

  it('keeps the recovered sources when the ledger groups receipts that lack provider IDs', () => {
    const previousId = 'account-a';
    const currentId = 'account-b';
    const model = 'gpt-5';
    const conversation = (amount: number): UsageCostRow => ({
      category: 'conversation', model, money: usd(amount),
    });
    const messages: ChatMessage[] = [
      pricedReceiptMessage(conversation(1), 0),
      {
        clientId: 'switch-account',
        role: 'assistant',
        content: '',
        systemCardType: 'agent-switch',
        systemCardData: {
          fromAgentKind: 'pi', toAgentKind: 'pi', fromProviderId: previousId, toProviderId: currentId,
          fromModel: model, toModel: model, attribution: { by: 'manual' },
        },
      },
      pricedReceiptMessage(conversation(9), 1),
    ];
    const inputs = {
      messages,
      sessionUsage: taskOverview(usd(10)),
      currentProviderId: currentId,
      currentModelId: model,
      providers: [{ id: previousId, name: 'First account' }, { id: currentId, name: 'Second account' }],
      t: mockT,
    };
    const beforeLedger = buildProviderConsumptionSummary(inputs);
    expect(beforeLedger?.segments).toMatchObject([
      { label: 'Second account', costText: '$9.00', tokensText: '1.0k', sharePercent: 90 },
      { label: 'First account', costText: '$1.00', tokensText: '1.0k', sharePercent: 10 },
    ]);
    const grouped = groupUsageCostRows([conversation(1), conversation(9)]);
    expect(grouped).toHaveLength(1);
    expect(buildProviderConsumptionSummary({ ...inputs, costDetails: grouped })).toEqual(beforeLedger);

    const media: UsageCostRow = { category: 'additional', model: 'image-model', providerId: currentId, money: usd(2) };
    expect(buildProviderConsumptionSummary({
      ...inputs, costDetails: [...grouped, media], sessionUsage: taskOverview(usd(12)),
    })?.segments).toMatchObject([
      { label: 'Second account', costText: '$11.00', sharePercent: 92 },
      { label: 'First account', costText: '$1.00', sharePercent: 8 },
    ]);

    for (const outcome of [
      buildProviderConsumptionSummary({ ...inputs, costDetails: grouped, historyComplete: false }),
      buildProviderConsumptionSummary({
        ...inputs, costDetails: [conversation(11)], sessionUsage: taskOverview(usd(11)),
      }),
      buildProviderConsumptionSummary({
        ...inputs, costDetails: [{ ...grouped[0], providerId: currentId }],
      }),
    ]) {
      expect(outcome?.segments.some((segment) => segment.label === 'First account' && segment.costText !== null)).toBe(false);
    }
  });

  it('does not equate a default-route Claude switch with Anthropic billing', () => {
    const from = { agentKind: 'claude-code', providerId: null, model: 'claude-opus-4-6', agentDeviceId: null };
    const to = { agentKind: 'pi', providerId: 'deepseek', model: 'deepseek-reasoner', agentDeviceId: null };
    const messages: ChatMessage[] = [{
      clientId: 'switch-1',
      content: '',
      role: 'assistant',
      systemCardType: 'agent-switch',
      systemCardData: {
        fromAgentKind: 'cc',
        fromProviderId: null,
        fromModel: from.model,
        toAgentKind: 'pi',
        toProviderId: to.providerId,
        toModel: to.model,
      },
    }];
    const runtimeChange = { at: '2026-12-06T03:05:00.000Z', by: 'user' as const, reason: 'explicit', from, to };
    for (const input of [{ lastRouteChange: runtimeChange }, { messages }]) {
      expect(buildQuotaSwitchNotice({ ...input, t: mockT })).toMatchObject({
        summary: '已从 其他来源 切换至 DeepSeek',
      });
    }

    const tokenCounts = { outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0, cacheHitRate: null };
    const input = {
      messages: [
        {
          clientId: 'gateway-turn',
          content: '',
          role: 'assistant' as const,
          turnUsageDetails: { ...tokenCounts, inputTokens: 1_000, totalTokens: 1_000, model: from.model, providerId: 'xd' },
          turnMoney: usd(1),
        },
        {
          clientId: 'legacy-turn',
          content: '',
          role: 'assistant' as const,
          turnUsageDetails: { ...tokenCounts, inputTokens: 2_000, totalTokens: 2_000, model: from.model },
          turnMoney: usd(2),
        },
        ...messages,
      ],
      sessionUsage: taskOverview(usd(3)),
      currentProviderId: to.providerId,
      currentModelId: to.model,
      t: mockT,
    };
    expect(projectSessionQuotaUsage(input)).toEqual({ totalTokens: 3_000, cacheHitRate: 0, consumptionSummary: null });
    const usage = buildProviderConsumptionSummary({
      ...input,
      messages: [...input.messages, receiptMessage({ providerId: to.providerId, model: to.model }, 4)],
    });
    expect(usage?.segments).toMatchObject([
      { role: 'current', label: 'DeepSeek', pending: false },
      { role: 'previous', label: 'Cindy AI', costText: '$1.00' },
      { role: 'earlier', label: '其他来源', costText: '$2.00' },
    ]);
  });

  it('removes the task-wide breakdown when the visible ledger excludes cleared history', () => {
    const costDetails: UsageCostRow[] = [
      { category: 'conversation', providerId: 'openai', model: 'gpt-5', money: usd(11, 'actual-cost') },
      { category: 'conversation', providerId: 'deepseek', model: 'deepseek-reasoner', money: usd(1, 'actual-cost') },
    ];
    const lifetimeCost = usd(12, 'actual-cost');
    const initialProps: { clearedAt: string | null } = { clearedAt: null };
    const { result, rerender } = renderHook(
      ({ clearedAt }: { clearedAt: string | null }) => useSessionQuotaInsights({
        sessionId: 'task-with-two-providers',
        enabled: true,
        routingContext: { clearedAt },
        currentProviderId: 'deepseek',
        costDetails,
        sessionUsage: { actualMoney: lifetimeCost, estimatedValueMoney: null, totalMoney: lifetimeCost },
      }),
      { initialProps },
    );
    expect(result.current.consumptionSummary?.totalCostText).toBe('$12.00');
    expect(result.current.consumptionSummary?.segments).toHaveLength(2);
    rerender({ clearedAt: '2026-12-06T03:05:00.000Z' });
    expect(result.current.consumptionSummary).toBeNull();
  });

  it('handles Codex -> Pi coding plan switches with readable provider labels', () => {
    const notice = buildQuotaSwitchNotice({
      lastRouteChange: {
        at: '2026-12-06T03:10:00.000Z',
        by: 'fallback',
        reason: 'rate-limit',
        from: {
          agentKind: 'codex',
          providerId: 'openai',
          model: 'gpt-5.3-codex',
          agentDeviceId: null,
        },
        to: {
          agentKind: 'pi',
          providerId: 'kimi-coding',
          model: 'kimi-k2.5',
          agentDeviceId: null,
        },
      },
      t: mockT,
    });

    expect(notice).toEqual({
      kind: 'fallback',
      summary: '配额受限，已从 OpenAI 回退至 Kimi Coding',
      detail: '模型：GPT-5.3-CODEX → Kimi K2.5',
    });
  });
});

describe('QuotaHoverCard smart routing, switch notice & consumption rendering', () => {
  const nowMs = Date.UTC(2026, 11, 6, 3, 0, 0);

  it('renders standalone smart routing header, fallback notice, and provider breakdown', () => {
    render(
      <QuotaHoverCard
        nowMs={nowMs}
        account={{
          title: 'Google Gemini',
          windows: [
            {
              key: '5h',
              title: 'Gemini Models · 5 小时',
              showRemaining: true,
              window: { utilization: 14, resetsAt: nowMs / 1000 + 5280 },
            },
          ],
        }}
        routingInfo={{
          routeName: '编程主力',
          strategyLabel: '自动',
          autoSwitch: true,
          providerName: 'Google Gemini',
          modelName: 'Gemini 3.1 Pro',
        }}
        switchNotice={{
          kind: 'fallback',
          summary: '配额受限，已从 Anthropic 回退至 Google Gemini',
          detail: '模型：Claude Opus 4.6 → Gemini 3.1 Pro',
        }}
        consumptionSummary={{
          totalCostText: '$2.60',
          totalCostIsEstimate: true,
          totalTokensText: '440K',
          segments: [
            {
              key: 'cur',
              role: 'current',
              scope: 'provider',
              label: 'Google Gemini',
              sublabel: 'Gemini 3.1 Pro',
              costText: '$0.42',
              costIsEstimate: true,
              tokensText: '128K',
              sharePercent: 16,
            },
            {
              key: 'prev',
              role: 'previous',
              scope: 'provider',
              label: 'Anthropic',
              sublabel: 'Claude Opus 4.6',
              costText: '$2.18',
              tokensText: '312K',
              sharePercent: 84,
            },
          ],
        }}
      />,
    );

    const routingHeader = screen.getByTestId('quota-routing-header');
    expect(routingHeader.textContent).toContain('智能路由 · 编程主力');
    expect(routingHeader.textContent).toContain('Google Gemini');
    expect(routingHeader.textContent).toContain('自动');

    const switchNotice = screen.getByTestId('quota-switch-notice');
    expect(switchNotice.getAttribute('data-switch-kind')).toBe('fallback');
    expect(switchNotice.textContent).toContain('配额受限，已从 Anthropic 回退至 Google Gemini');

    const consumption = screen.getByTestId('quota-session-usage');
    expect(within(consumption).getByTestId('quota-consumption-bar')).toBeTruthy();
    expect(consumption.textContent).toContain('本任务总消耗');
    expect(consumption.textContent).toContain('$2.60');
    expect(within(consumption).getAllByText(mockT('usageCost.estimate'))).toHaveLength(2);
    expect(consumption.textContent).toContain('Google Gemini');
    expect(consumption.textContent).toContain('Anthropic');
    expect(consumption.textContent).toContain('$0.42');
    expect(consumption.textContent).toContain('$2.18');
  });

  it('renders smart route eyebrow in MixedBalanceHeader and shows chosen provider below', () => {
    render(
      <QuotaHoverCard
        nowMs={nowMs}
        header={
          <MixedBalanceHeader
            balance={{
              name: '编程主力',
              left: 74,
              resetSoon: [],
              usageCard: { windows: [] },
            }}
            t={mockT}
            nowMs={nowMs}
            isSmartRoute
            strategyLabel="剩得最多的先用"
          />
        }
        routingInfo={{
          routeName: '编程主力',
          strategyLabel: '剩得最多的先用',
          providerName: 'Google Gemini',
        }}
        account={{
          title: '正在用',
          identity: 'chris@gmail.com',
          windows: [],
        }}
      />,
    );

    expect(screen.getByTestId('mixed-balance-smart-route').textContent).toContain('智能路由');
    expect(screen.getByTestId('mixed-balance-smart-route').textContent).toContain('剩得最多的先用');
    expect(screen.getByTestId('quota-hover-card').textContent).toContain('当前选择');
    expect(screen.getByTestId('quota-hover-card').textContent).toContain('Google Gemini');
    expect(screen.getByTestId('quota-hover-card').textContent).toContain('chris@gmail.com');
  });

  it('omits popover-only routing header and switch notice in embedded variant', () => {
    render(
      <QuotaHoverCard
        variant="embedded"
        nowMs={nowMs}
        account={{
          title: 'Google Gemini',
          windows: [],
        }}
        routingInfo={{
          routeName: '编程主力',
          providerName: 'Google Gemini',
        }}
        switchNotice={{
          kind: 'fallback',
          summary: '配额受限，已从 Anthropic 回退至 Google Gemini',
        }}
      />,
    );

    expect(screen.queryByTestId('quota-routing-header')).toBeNull();
    expect(screen.queryByTestId('quota-switch-notice')).toBeNull();
  });
});
