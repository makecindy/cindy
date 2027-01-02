import { describe, expect, it, vi } from 'vitest';
import {
  finishRelayOfferRead,
  handleRelayOfferFailure,
  RelayOperationExpired,
  rethrowExpiredRelayOperation,
} from '../relayAccountPreferencesCore.js';

describe('relay account preference operations', () => {
  it('records a publish failure only while the original owner is current', () => {
    const record = vi.fn();
    const assertOwner = vi.fn();
    const failure = new Error('offline');
    handleRelayOfferFailure(new RelayOperationExpired(), assertOwner, record);
    expect(assertOwner).not.toHaveBeenCalled();
    assertOwner.mockImplementationOnce(() => { throw new Error('device operation retired'); });
    handleRelayOfferFailure(failure, assertOwner, record);
    expect(record).not.toHaveBeenCalled();
    handleRelayOfferFailure(failure, assertOwner, record);
    expect(record).toHaveBeenCalledOnce();
  });

  it('clears only its own read and leaves a replacement or a reset alone', () => {
    const first = Promise.resolve();
    const next = Promise.resolve();
    expect(finishRelayOfferRead(next, first)).toBe(next);
    expect(finishRelayOfferRead(null, first)).toBeNull();
    expect(finishRelayOfferRead(next, next)).toBeNull();
  });

  it('stops polling on expiry and keeps ordinary read failures retryable', () => {
    const expired = new RelayOperationExpired();
    expect(() => rethrowExpiredRelayOperation(expired)).toThrow(expired);
    expect(() => rethrowExpiredRelayOperation(new Error('offline'))).not.toThrow();
  });
});
