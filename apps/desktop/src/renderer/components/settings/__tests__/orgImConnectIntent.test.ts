import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  __testing as dataOwnerTesting,
  getDataOwnerGeneration,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import type { ProviderBindingView, ProviderHookView } from '../../../../shared/hookControlIpc';
import {
  ORG_IM_CONNECT_INTENT_TTL_MS,
  clearOrgImConnectIntent,
  hasOrgImConnectIntent,
  nextOrgImConnectStep,
  requestOrgImConnect,
  subscribeOrgImConnectIntent,
} from '../orgImConnectIntent';

function binding(overrides: Partial<ProviderBindingView> = {}): ProviderBindingView {
  return {
    provider: 'wecom',
    state: 'none',
    attemptId: null,
    bindingId: null,
    principalId: null,
    principalName: null,
    scopeId: null,
    scopeName: null,
    connectUrl: null,
    bindCode: null,
    expiresAt: null,
    reason: null,
    remediationUrl: null,
    actions: [],
    ...overrides,
  } as ProviderBindingView;
}

function view(overrides: Partial<ProviderHookView> = {}) {
  return {
    enabled: true,
    url: 'wss://feishu-hook-dev.cindy.com.cn/wecom',
    status: 'connected',
    available: true,
    capabilityPending: false,
    binding: null,
    ...overrides,
  } as Pick<ProviderHookView, 'enabled' | 'url' | 'status' | 'available' | 'capabilityPending' | 'binding'>;
}

describe('org IM connect intent', () => {
  afterEach(() => {
    clearOrgImConnectIntent('wecom');
    clearOrgImConnectIntent('dingtalk');
    dataOwnerTesting.reset();
  });

  it('is one-shot, expires after the TTL and notifies subscribers', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeOrgImConnectIntent(listener);
    expect(hasOrgImConnectIntent('wecom', 1_000)).toBe(false);
    requestOrgImConnect('wecom', 1_000);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(hasOrgImConnectIntent('wecom', 1_000 + ORG_IM_CONNECT_INTENT_TTL_MS - 1)).toBe(true);
    expect(hasOrgImConnectIntent('wecom', 1_000 + ORG_IM_CONNECT_INTENT_TTL_MS)).toBe(false);
    expect(hasOrgImConnectIntent('wecom', 1_000)).toBe(false);
    requestOrgImConnect('wecom', 5_000);
    clearOrgImConnectIntent('wecom');
    expect(hasOrgImConnectIntent('wecom', 5_000)).toBe(false);
    unsubscribe();
    requestOrgImConnect('wecom', 6_000);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('keeps the WeCom and DingTalk intents apart', () => {
    requestOrgImConnect('dingtalk', 1_000);
    expect(hasOrgImConnectIntent('dingtalk', 1_000)).toBe(true);
    expect(hasOrgImConnectIntent('wecom', 1_000)).toBe(false);
    clearOrgImConnectIntent('wecom');
    expect(hasOrgImConnectIntent('dingtalk', 1_000)).toBe(true);
    clearOrgImConnectIntent('dingtalk');
    expect(hasOrgImConnectIntent('dingtalk', 1_000)).toBe(false);
  });

  it.each(['wecom', 'dingtalk'] as const)('scopes %s pending intents to the data owner generation and invalidates on owner switches or rollbacks', (provider) => {
    const listener = vi.fn();
    const unsubscribe = subscribeOrgImConnectIntent(listener);
    try {
      setDataOwnerGeneration('owner-a', 1);
      const ownerA = getDataOwnerGeneration();
      expect(listener).not.toHaveBeenCalled();

      requestOrgImConnect(provider, 1_000);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(hasOrgImConnectIntent(provider, 1_000)).toBe(true);

      setDataOwnerGeneration('owner-b', 2);
      const ownerB = getDataOwnerGeneration();
      expect(listener).toHaveBeenCalledTimes(2);
      expect(hasOrgImConnectIntent(provider, 1_000)).toBe(false);

      requestOrgImConnect(provider, 1_000, ownerA);
      expect(listener).toHaveBeenCalledTimes(2);
      expect(hasOrgImConnectIntent(provider, 1_000)).toBe(false);

      requestOrgImConnect(provider, 1_000, ownerB);
      expect(listener).toHaveBeenCalledTimes(3);
      clearOrgImConnectIntent(provider, ownerA);
      expect(hasOrgImConnectIntent(provider, 1_000)).toBe(true);

      setDataOwnerGeneration(null, 3);
      setDataOwnerGeneration('owner-b', 2);
      expect(hasOrgImConnectIntent(provider, 1_000)).toBe(false);
      requestOrgImConnect(provider, 1_000, ownerB);
      expect(hasOrgImConnectIntent(provider, 1_000)).toBe(false);

      requestOrgImConnect(provider, 2_000);
      dataOwnerTesting.reset();
      expect(hasOrgImConnectIntent(provider, 2_000)).toBe(false);
    } finally {
      unsubscribe();
    }
  });
});

describe('nextOrgImConnectStep', () => {
  it('does nothing when the account is already linked or waits for confirmation in WeCom', () => {
    expect(nextOrgImConnectStep(view({ binding: binding({ state: 'confirmed', actions: ['revoke'] }) }))).toBe('done');
    expect(nextOrgImConnectStep(view({ binding: binding({ state: 'awaiting_confirmation' }) }))).toBe('done');
  });

  it('turns the switch on first, unless no WeCom endpoint is configured', () => {
    expect(nextOrgImConnectStep(view({ enabled: false, status: 'disabled' }))).toBe('enable');
    expect(nextOrgImConnectStep(view({ enabled: false, url: '' }))).toBe('done');
  });

  it('waits for the connection and server capability before starting', () => {
    expect(nextOrgImConnectStep(view({ status: 'connecting', available: false }))).toBe('wait');
    expect(nextOrgImConnectStep(view({ capabilityPending: true }))).toBe('wait');
    expect(nextOrgImConnectStep(view({ available: false }))).toBe('done');
  });

  it('starts a link when unlinked or when the last attempt can be retried', () => {
    expect(nextOrgImConnectStep(view())).toBe('start');
    expect(nextOrgImConnectStep(view({ binding: binding({ state: 'expired', actions: ['retry'] }) }))).toBe('start');
    expect(nextOrgImConnectStep(view({ binding: binding({ state: 'failed', actions: [] }) }))).toBe('done');
  });

  it('copies the code once the link code has arrived', () => {
    expect(nextOrgImConnectStep(view({ binding: binding({ state: 'pending' }) }))).toBe('wait');
    expect(nextOrgImConnectStep(view({ binding: binding({ state: 'pending', bindCode: 'ABCD-EFGH' }) }))).toBe('copy');
  });
});
