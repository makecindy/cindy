import { describe, expect, it, vi } from 'vitest';
import { notifyLocalProvidersChanged, onLocalProvidersChanged } from '../localProviderChanges.js';

describe('telling that the providers of this computer may have changed', () => {
  it('reaches everyone who asked, also when one of them fails, and nobody who left', () => {
    const failing = vi.fn(() => { throw new Error('nope'); });
    const other = vi.fn();
    const offFailing = onLocalProvidersChanged(failing);
    const offOther = onLocalProvidersChanged(other);
    expect(() => notifyLocalProvidersChanged()).not.toThrow();
    expect([failing.mock.calls.length, other.mock.calls.length]).toEqual([1, 1]);

    offOther();
    notifyLocalProvidersChanged();
    expect([failing.mock.calls.length, other.mock.calls.length]).toEqual([2, 1]);
    offFailing();
    notifyLocalProvidersChanged();
    expect([failing.mock.calls.length, other.mock.calls.length]).toEqual([2, 1]);
  });
});
