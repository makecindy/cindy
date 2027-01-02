// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const display = vi.hoisted(() => ({ snapshot: null as unknown }));

vi.mock('@/components/chat/ChatDisplaySnapshotContext', () => ({ useChatDisplaySnapshot: () => display.snapshot }));
vi.mock('@/lib/makerTransport', () => ({ estimatedSessionValueFor: async () => ({ entries: [] }) }));

import { useSessionEstimatedAmounts } from '@/hooks/useSessionEstimatedValue';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const costed = {
  historyLoaded: true,
  hasMoreMessages: false,
  chatRealtime: false,
  messages: [{
    clientId: 'a1', role: 'assistant', content: 'ok', createdAt: new Date(0).toISOString(),
    turnMoney: { amount: 3, currency: 'USD', approximate: true, kind: 'value-estimate', estimateReasons: ['subscription-value'] },
    turnCostIsEstimate: true,
  }],
};
const emptied = { historyLoaded: true, hasMoreMessages: false, chatRealtime: false, messages: [] };

beforeEach(() => { setDataOwnerGeneration('estimated-empty-owner'); });
afterEach(() => { setDataOwnerGeneration(null); });

it('shows no stored amount after a session reopens with an authoritative empty transcript', () => {
  display.snapshot = costed;
  const first = renderHook(() => useSessionEstimatedAmounts('empty-transcript-session', true));
  expect(first.result.current.map(money => money.amount)).toEqual([3]);
  first.unmount();

  display.snapshot = emptied;
  const reopened = renderHook(() => useSessionEstimatedAmounts('empty-transcript-session', true));
  expect(reopened.result.current).toEqual([]);
  reopened.unmount();

  const again = renderHook(() => useSessionEstimatedAmounts('empty-transcript-session', true));
  expect(again.result.current).toEqual([]);
});
