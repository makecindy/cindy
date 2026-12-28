// @vitest-environment jsdom

import { cleanup, render } from '@testing-library/react';
import { messageUsageCostRows } from '@cindy/maker-shared/usage-cost-details';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { QuotaHoverCard } from '@/components/status/QuotaHoverCard';
import { UsageCostDetails } from '@/components/status/UsageCostDetails';
import { buildClaudeUsageCard } from '@/components/status/usageCardModel';
import { findLatestTurnUsageSummary, toQuotaHoverCardTurnUsage } from '@/components/status/latestTurnUsage';
import { syncEstimatedValueCostsFromStoreSnapshot } from '@/hooks/useSessionEstimatedValue';
import i18n from '@/i18n';
import type { Message } from '@/lib/ccAgent.types';
import { mapServerMessages } from '@/lib/makerChatStore';
import { usdMoney } from '../../shared/regionalMoney';
import { isSessionSubscriptionEstimate, turnEstimateAmounts } from '../../shared/turnEstimateAmounts';

type Meta = Record<string, unknown>;
const tokens = { inputTokens: 200, outputTokens: 20, totalTokens: 220 };
const subscription = { ...tokens, billingSource: 'subscription' };
const row = (costUsd: number, extra: Meta = {}) => ({ model: 'gpt-5.5', costUsd, ...extra });

function show(metas: Meta[], { boundary = true, user = null }: { boundary?: boolean; user?: Meta | null } = {}) {
  const messages = mapServerMessages([
    ...(boundary ? [{ id: 'u', clientId: 'u', role: 'user', content: 'go', agentMeta: user }] : []),
    ...metas.map((agentMeta, index) => ({ id: `a${index}`, clientId: `a${index}`, role: 'assistant', content: 'done', agentMeta })),
  ].map((message, index) => ({
    sessionId: 's', toolUseId: null, createdAt: new Date(Date.UTC(2026, 5, 12, 0, 0, index)).toISOString(), ...message,
  })) as unknown as Message[]);
  const loaded = [...syncEstimatedValueCostsFromStoreSnapshot(new Map(), [], {
    messages, historyLoaded: true, hasMoreMessages: false,
  })?.costs.values() ?? []].flat();
  const stored = metas.flatMap(meta => turnEstimateAmounts(meta));
  const session = (estimatedAmounts: typeof loaded) => estimatedAmounts.length ? {
    costText: `$${estimatedAmounts.reduce((sum, money) => sum + money.amount, 0).toFixed(2)}`,
    costIsEstimate: true,
    costIsSubscriptionValue: isSessionSubscriptionEstimate({ estimatedAmounts }),
  } : null;
  const text = (node: React.ReactElement) => {
    const { container } = render(node);
    const value = container.textContent ?? '';
    cleanup();
    return value;
  };
  const turnUsage = toQuotaHoverCardTurnUsage(findLatestTurnUsageSummary(messages), i18n.t);
  return {
    messages,
    card: text(<QuotaHoverCard account={buildClaudeUsageCard(null, i18n.t)} turnUsage={turnUsage} sessionUsage={session(loaded)} />),
    storedCard: text(<QuotaHoverCard account={buildClaudeUsageCard(null, i18n.t)} turnUsage={null} sessionUsage={session(stored)} />),
    details: text(<UsageCostDetails rows={metas.flatMap(meta => messageUsageCostRows(meta, 'assistant'))} />),
  };
}

beforeAll(async () => { await i18n.changeLanguage('zh-CN'); });
afterEach(cleanup);

describe('labels for turns stored with only a dollar amount', () => {
  it.each([
    ['turn total', { turnCostUsd: 0.53, turnCostIsEstimate: true, turnUsageDetails: subscription }],
    ['per-model cost', { turnCostUsd: 0.53, turnCostIsEstimate: true,
      turnUsageDetails: { ...subscription, perModelCost: [row(0.53)] } }],
    ['per-model source', { turnCostUsd: 0.53, turnCostIsEstimate: true,
      turnUsageDetails: { ...tokens, perModelCost: [row(0.53, { billingSource: 'subscription' })] } }],
    ['stored round total', { turnCostUsd: 0.53, turnCostIsEstimate: true, userTurnCostUsd: 0.53,
      userTurnCostIsEstimate: true, turnUsageDetails: subscription }],
  ])('calls a subscription estimate a value everywhere (%s)', (_name, meta) => {
    const before = structuredClone(meta);
    for (const boundary of 'userTurnCostUsd' in meta ? [true] : [true, false]) {
      const view = show([meta], { boundary });
      expect(view.card).toContain('本轮 token 价值：$0.53');
      expect(view.card).toContain('本任务价值 $0.53');
      expect(view.storedCard).toContain('本任务价值 $0.53');
      expect(view.details).toContain('估算价值 $0.53');
    }
    expect(meta).toEqual(before);
  });

  it('keeps the value label across several subscription segments', () => {
    const segment = (cost: number, total?: number) => ({ turnCostUsd: cost, turnCostIsEstimate: true,
      ...(total ? { userTurnCostUsd: total, userTurnCostIsEstimate: true } : {}),
      turnUsageDetails: { ...subscription, perModelCost: [row(cost)] } });
    for (const total of [undefined, 3]) {
      const { card } = show([segment(1), segment(2, total)]);
      expect(card).toContain('本轮 token 价值：$3.00');
      expect(card).toContain('本任务价值 $3.00');
    }
  });

  it.each([
    ['both subscription', 'subscription', 'subscription', false, true],
    ['subscription then API', 'subscription', 'provider', false, false],
    ['API then subscription', 'provider', 'subscription', false, false],
    ['subscription then no source', 'subscription', undefined, false, false],
    ['no source then subscription', undefined, 'subscription', false, false],
    ['API then subscription with per-model cost', 'provider', 'subscription', true, false],
    ['no source then subscription with per-model cost', undefined, 'subscription', true, false],
    ['both subscription, one with per-model cost', 'subscription', 'subscription', true, true],
  ])('labels the round from each segment source (%s)', (_name, first, second, perModel, isValue) => {
    for (const total of [undefined, 3]) {
      const { card, storedCard } = show([
        { turnCostUsd: 1, turnCostIsEstimate: true, turnUsageDetails: { ...tokens, billingSource: first } },
        { turnCostUsd: 2, turnCostIsEstimate: true, ...(total ? { userTurnCostUsd: total, userTurnCostIsEstimate: true } : {}),
          turnUsageDetails: { ...tokens, billingSource: second, ...(perModel ? { perModelCost: [row(2)] } : {}) } },
      ]);
      expect(card).toContain(isValue ? '本轮 token 价值：$3.00' : '本轮估算费用：$3.00');
      expect(card).toContain(isValue ? '本任务价值 $3.00' : '本任务估算费用 $3.00');
      expect(storedCard).toContain(isValue ? '本任务价值 $3.00' : '本任务估算费用 $3.00');
    }
  });

  it.each([
    ['no round start', false, 'provider', 'subscription', true],
    ['no round start', false, 'subscription', 'provider', false],
    ['no recorded total', true, 'provider', 'subscription', true],
    ['no recorded total', true, 'subscription', 'provider', false],
    ['no recorded total', true, 'subscription', 'subscription', true],
  ])('judges only the last segment when only its amount is shown (%s, %s, %s then %s)', (_name, boundary, first, second, isValue) => {
    const messages = [
      ...(boundary ? [{ clientId: 'u', role: 'user', content: 'go' }] : []),
      ...[first, second].map((billingSource, index) => ({ clientId: `a${index}`, role: 'assistant', content: 'done',
        turnMoney: { ...usdMoney(index + 1), kind: 'value-estimate', approximate: true, estimateReasons: ['legacy-usd', ...(billingSource === 'subscription' ? ['subscription-value'] : [])] },
        turnUsageDetails: { ...tokens, billingSource } })),
    ] as unknown as Parameters<typeof findLatestTurnUsageSummary>[0];
    expect(toQuotaHoverCardTurnUsage(findLatestTurnUsageSummary(messages), i18n.t)).toMatchObject({
      costText: expect.stringContaining('2.00'), costIsEstimate: true, costIsSubscriptionValue: isValue,
    });
  });

  it.each([
    ['one loaded segment', 1, undefined, false],
    ['two loaded segments', 2, undefined, false],
    ['one loaded segment and a confirmed total', 1, ['reference-price', 'subscription-value'], true],
    ['two loaded segments and a confirmed total', 2, ['reference-price', 'subscription-value'], true],
  ])('relies on the round total when the start of the round is not loaded (%s)', (_name, loaded, estimateReasons, isValue) => {
    const segment = { turnCostUsd: 1, turnCostIsEstimate: true, turnUsageDetails: subscription };
    const { card } = show([...Array(loaded - 1).fill(segment), { ...segment, userTurnCostUsd: 3, userTurnCostIsEstimate: true,
      userTurnCost: { ...usdMoney(3), kind: 'value-estimate', approximate: true, estimateReasons } }], { boundary: false });
    expect(card).toContain(isValue ? '本轮 token 价值：$3.00' : '本轮估算费用：$3.00');
  });

  const chat = (role: string, extra: Meta = {}) => ({ clientId: role, role, content: 'x', ...extra });
  const estimate = (amount: number) => usdMoney(amount, 'value-estimate');
  const answer = (amount: number, billingSource: string, extra: Meta = {}) =>
    chat('assistant', { turnMoney: estimate(amount), turnUsageDetails: { ...tokens, billingSource }, ...extra });
  it.each([
    ['a charged segment', [chat('user'), answer(1, 'subscription', { turnMoney: usdMoney(1) })], false],
    ['a segment with only a separate charge', [chat('user'), answer(1, 'subscription', { turnMoney: undefined,
      turnUsageDetails: { ...subscription, actualAmounts: [usdMoney(1)] } }), answer(1, 'subscription')], false],
    ['an API segment before a steering message', [chat('user'), answer(1, 'provider'), chat('user', { delivery: 'steer' })], true],
    ['an API segment before an automatic resume', [chat('user'), answer(1, 'provider'), chat('user', { systemCardType: 'auto-resume' })], false],
    ['no recorded source or cost in the last segment', [chat('user')], false, { turnMoney: undefined }],
  ] as const)('checks every segment that the round total covers (%s)', (_name, before, isValue, last: Meta = {}) => {
    const messages = [...before, answer(2, 'subscription', { userTurnMoney: { ...estimate(3), estimateReasons: ['legacy-usd'] }, ...last })];
    expect(toQuotaHoverCardTurnUsage(findLatestTurnUsageSummary(messages as never), i18n.t))
      .toMatchObject({ costText: expect.stringContaining('3.00'), costIsEstimate: true, costIsSubscriptionValue: isValue });
  });

  it('does not guess about a recorded round total whose start is not loaded', () => {
    const { card } = show([{ turnCostUsd: 1, turnCostIsEstimate: true, userTurnCostUsd: 3,
      userTurnCostIsEstimate: true, turnUsageDetails: subscription }], { boundary: false });
    expect(card).toContain('本轮估算费用：$3.00');
  });

  it.each(['provider', 'unknown', undefined])('does not claim a subscription for source %s', billingSource => {
    const { card, details } = show([{ turnCostUsd: 0.53, turnCostIsEstimate: true,
      turnUsageDetails: { ...tokens, billingSource, perModelCost: [row(0.53)] } }]);
    expect(card).toContain('本轮估算费用：$0.53');
    expect(card).toContain('本任务估算费用 $0.53');
    expect(details).toContain('估算费用 $0.53');
    expect(card + details).not.toContain('价值');
  });

  it.each([false, undefined])('keeps metered turns as charges when the estimate flag is %s', turnCostIsEstimate => {
    const view = show([{ turnCostUsd: 0.53, turnCostIsEstimate,
      turnUsageDetails: { ...tokens, billingSource: 'provider', perModelCost: [row(0.53)] } }]);
    expect(view.card).toContain('本轮消耗：$0.53');
    expect(view.details).toContain('按量费用 $0.53');
    expect(view.card + view.storedCard + view.details).not.toMatch(/估算|价值/);
    expect(view.messages.at(-1)).toMatchObject({
      turnMoney: { kind: 'actual-cost', approximate: false }, userTurnMoney: { kind: 'actual-cost', approximate: false },
      turnUsageDetails: { perModelCost: [{ money: { kind: 'actual-cost', approximate: false } }] },
    });
  });

  it.each([[true, false], [false, true]])('does not turn a mixed round into a value (estimates %s, %s)', (first, second) => {
    const segment = (cost: number, estimate: boolean) => ({ turnCostUsd: cost, turnCostIsEstimate: estimate,
      turnUsageDetails: { ...tokens, billingSource: estimate ? 'subscription' : 'provider', perModelCost: [row(cost)] } });
    for (const total of [undefined, 3]) {
      const view = show([segment(1, first), { ...segment(2, second),
        ...(total ? { userTurnCostUsd: total, userTurnCostIsEstimate: true } : {}) }]);
      expect(view.card).toContain('本轮估算费用：$3.00');
      expect(view.card).not.toContain('token 价值');
      expect(view.messages.at(-1)?.userTurnMoney).toMatchObject({ amount: 3, kind: 'actual-cost' });
    }
  });

  it.each([
    ['media costs on the user message', { mediaCosts: [usdMoney(0.75)] }, 1.75],
    ['a recorded total above the visible segments', null, 3],
  ])('does not call a recorded round total a value with %s', (_name, user, total) => {
    const view = show([{ turnCostUsd: 1, turnCostIsEstimate: true, userTurnCostUsd: total,
      userTurnCostIsEstimate: true, turnUsageDetails: subscription }], { user });
    expect(view.card).toContain(`本轮估算费用：$${total.toFixed(2)}`);
    expect(view.messages.at(-1)?.userTurnMoney).toMatchObject({ amount: total, kind: 'actual-cost' });
  });

  it('keeps recorded charges and media costs beside a legacy estimate', () => {
    const image = usdMoney(0.22);
    const view = show([{ turnCostUsd: 0.53, turnCostIsEstimate: true, turnUsageDetails: { ...subscription,
      additionalCosts: [image], perModelCost: [row(0.53), { model: 'metered', billingSource: 'provider', money: usdMoney(0.4) }] } }]);
    expect(view.card).toContain('本轮估算费用：');
    expect(view.card).not.toContain('价值');
    expect(view.messages.at(-1)?.turnUsageDetails).toMatchObject({ additionalCosts: [image], perModelCost: [
      { model: 'gpt-5.5', money: { kind: 'value-estimate' } }, { model: 'metered', money: { kind: 'actual-cost', amount: 0.4 } },
    ] });
  });
});
