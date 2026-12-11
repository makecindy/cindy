import { describe, expect, it } from 'vitest';
import {
  resolveSendScopeReason,
  sendScopeReasonI18nKey,
  type SendScopeProbe,
} from '../sendScopeGuard';

const VALID: SendScopeProbe = {
  aborted: false,
  boundaryPending: false,
  ownerDataOwnerId: 'owner-x',
  ownerGeneration: 1,
  currentDataOwnerId: 'owner-x',
  currentGeneration: 1,
  senderDestroyed: false,
  frameMissing: false,
  frameDetached: false,
  frameIsMainFrame: true,
  windowMissing: false,
  windowDestroyed: false,
};

describe('send scope guard', () => {
  it('accepts a scope that is still current', () => {
    expect(resolveSendScopeReason(VALID)).toBeNull();
  });

  it('names the condition that fired', () => {
    expect(resolveSendScopeReason({ ...VALID, aborted: true })).toBe('aborted');
    expect(resolveSendScopeReason({ ...VALID, boundaryPending: true })).toBe('boundary-pending');
    expect(resolveSendScopeReason({ ...VALID, ownerDataOwnerId: null })).toBe('owner-unset');
    expect(resolveSendScopeReason({ ...VALID, currentDataOwnerId: 'owner-y' })).toBe('owner-changed');
    expect(resolveSendScopeReason({ ...VALID, currentGeneration: 2 })).toBe('generation-changed');
    expect(resolveSendScopeReason({ ...VALID, senderDestroyed: true })).toBe('sender-destroyed');
    expect(resolveSendScopeReason({ ...VALID, frameMissing: true })).toBe('frame-missing');
    expect(resolveSendScopeReason({ ...VALID, frameDetached: true })).toBe('frame-detached');
    expect(resolveSendScopeReason({ ...VALID, frameIsMainFrame: false })).toBe('frame-changed');
    expect(resolveSendScopeReason({ ...VALID, windowMissing: true })).toBe('window-missing');
    expect(resolveSendScopeReason({ ...VALID, windowDestroyed: true })).toBe('window-destroyed');
  });

  it('reports the first condition that fired', () => {
    expect(resolveSendScopeReason({
      ...VALID,
      aborted: true,
      boundaryPending: true,
      currentDataOwnerId: 'owner-y',
      senderDestroyed: true,
    })).toBe('aborted');
  });

  it('maps every reason to a localized message key without blaming an attachment', () => {
    const reasons = [
      'aborted', 'boundary-pending', 'owner-unset', 'owner-changed', 'generation-changed',
      'sender-destroyed', 'frame-missing', 'frame-detached', 'frame-changed', 'window-missing', 'window-destroyed',
    ] as const;
    for (const reason of reasons) {
      expect(sendScopeReasonI18nKey(reason)).toMatch(/^deviceLinkSendScope\./);
    }
    expect(sendScopeReasonI18nKey('aborted')).toBe('deviceLinkSendScope.cancelled');
    for (const reason of ['owner-changed', 'window-destroyed'] as const) {
      expect(sendScopeReasonI18nKey(reason)).toBe('deviceLinkSendScope.invalid');
    }
  });
});
