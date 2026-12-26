import { describe, expect, it } from 'vitest';
import { isSameAcpModelRoute } from '../modelRoute';

describe('isSameAcpModelRoute', () => {
  const current = {
    agentKind: 'acp',
    providerId: 'acp-plugin:fixture:engine',
    agentDeviceId: null,
    accountId: 'account-A',
  };

  it('does not match a different account on the same engine and device', () => {
    expect(isSameAcpModelRoute(current, { ...current, accountId: 'account-B' })).toBe(false);
  });

  it('matches the same account on the same engine and device', () => {
    expect(isSameAcpModelRoute(current, { ...current })).toBe(true);
  });

  it('keeps an unscoped target route compatible with any current account', () => {
    expect(isSameAcpModelRoute(current, { ...current, accountId: undefined })).toBe(true);
    expect(isSameAcpModelRoute({ ...current, accountId: undefined }, { ...current, accountId: null })).toBe(true);
    expect(isSameAcpModelRoute({ ...current, accountId: undefined }, { ...current, accountId: undefined })).toBe(true);
  });

  it('requires the current route to identify a target account', () => {
    expect(isSameAcpModelRoute({ ...current, accountId: undefined }, { ...current, accountId: 'account-A' })).toBe(false);
    expect(isSameAcpModelRoute({ ...current, accountId: null }, { ...current, accountId: 'account-A' })).toBe(false);
  });

  it('still rejects a different engine or device', () => {
    expect(isSameAcpModelRoute(current, { ...current, providerId: 'acp-plugin:fixture:other' })).toBe(false);
    expect(isSameAcpModelRoute(current, { ...current, agentDeviceId: 'remote' })).toBe(false);
  });
});
