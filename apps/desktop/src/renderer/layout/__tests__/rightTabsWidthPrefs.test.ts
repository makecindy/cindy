// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RSB_PREFERRED_WIDTH_KEY_PREFIX } from '@/lib/sessionLayoutPrefs';
import {
  clearAllRightTabsPreferredWidths,
  readRightTabsPreferredWidth,
  resolveRightTabsWidthScope,
  subscribeRightTabsPreferredWidths,
  writeRightTabsPreferredWidth,
} from '../rightTabsWidthPrefs';

describe('rightTabsWidthPrefs', () => {
  beforeEach(() => {
    clearAllRightTabsPreferredWidths();
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearAllRightTabsPreferredWidths();
  });

  it('resolves group before partner and falls back to default', () => {
    expect(resolveRightTabsWidthScope({ isGroupSession: true, isPartnerSession: true })).toBe('group');
    expect(resolveRightTabsWidthScope({ isGroupSession: false, isPartnerSession: true })).toBe('partner');
    expect(resolveRightTabsWidthScope({})).toBe('default');
  });

  it('stores and isolates partner and group preferred widths while ignoring default scope', () => {
    expect(writeRightTabsPreferredWidth('default', 480)).toBe(false);
    expect(readRightTabsPreferredWidth('default')).toBeUndefined();

    expect(writeRightTabsPreferredWidth('partner', 359.6)).toBe(true);
    expect(writeRightTabsPreferredWidth('group', 540.2)).toBe(true);

    expect(readRightTabsPreferredWidth('partner')).toBe(360);
    expect(readRightTabsPreferredWidth('group')).toBe(540);
    expect(window.localStorage.getItem(`${RSB_PREFERRED_WIDTH_KEY_PREFIX}partner`)).toBe('360');
    expect(window.localStorage.getItem(`${RSB_PREFERRED_WIDTH_KEY_PREFIX}group`)).toBe('540');
    expect(window.localStorage.getItem(`${RSB_PREFERRED_WIDTH_KEY_PREFIX}default`)).toBeNull();
  });

  it('rejects out-of-range or corrupted widths', () => {
    expect(writeRightTabsPreferredWidth('partner', 119)).toBe(false);
    expect(writeRightTabsPreferredWidth('partner', 16001)).toBe(false);
    expect(writeRightTabsPreferredWidth('partner', Number.NaN)).toBe(false);

    window.localStorage.setItem(`${RSB_PREFERRED_WIDTH_KEY_PREFIX}partner`, 'not-a-number');
    expect(readRightTabsPreferredWidth('partner')).toBeUndefined();

    window.localStorage.setItem(`${RSB_PREFERRED_WIDTH_KEY_PREFIX}group`, '90');
    expect(readRightTabsPreferredWidth('group')).toBeUndefined();
  });

  it('notifies subscribers on writes, clears, and relevant storage events', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeRightTabsPreferredWidths(listener);

    expect(writeRightTabsPreferredWidth('partner', 380)).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    expect(writeRightTabsPreferredWidth('partner', 380)).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated-key' }));
    expect(listener).toHaveBeenCalledTimes(1);

    window.dispatchEvent(
      new StorageEvent('storage', { key: `${RSB_PREFERRED_WIDTH_KEY_PREFIX}group`, newValue: '520' }),
    );
    expect(listener).toHaveBeenCalledTimes(2);

    clearAllRightTabsPreferredWidths();
    expect(readRightTabsPreferredWidth('partner')).toBeUndefined();
    expect(readRightTabsPreferredWidth('group')).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(3);

    clearAllRightTabsPreferredWidths();
    expect(listener).toHaveBeenCalledTimes(3);

    unsubscribe();
    writeRightTabsPreferredWidth('group', 500);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('retains in-memory width on write failure, throttles repeated read errors, and clears remaining buckets', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const listener = vi.fn();
    const unsubscribe = subscribeRightTabsPreferredWidths(listener);

    const writeErr = new Error('quota exceeded');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw writeErr;
    });
    expect(writeRightTabsPreferredWidth('partner', 380)).toBe(false);
    expect(readRightTabsPreferredWidth('partner')).toBe(380);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('[layout.rightTabsWidthPrefs]'),
      'write right-tabs preferred width failed',
      expect.objectContaining({ scope: 'partner', width: 380, err: writeErr }),
    );

    window.localStorage.setItem(`${RSB_PREFERRED_WIDTH_KEY_PREFIX}partner`, '410');
    window.dispatchEvent(
      new StorageEvent('storage', { key: `${RSB_PREFERRED_WIDTH_KEY_PREFIX}partner`, newValue: '410' }),
    );
    expect(readRightTabsPreferredWidth('partner')).toBe(410);
    unsubscribe();

    clearAllRightTabsPreferredWidths();
    warnSpy.mockClear();
    const readErr = new Error('storage read blocked');
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw readErr;
    });
    expect(readRightTabsPreferredWidth('partner')).toBeUndefined();
    expect(readRightTabsPreferredWidth('partner')).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('[layout.rightTabsWidthPrefs]'),
      'read right-tabs preferred width failed',
      expect.objectContaining({ scope: 'partner', err: readErr }),
    );

    getItemSpy.mockRestore();
    expect(readRightTabsPreferredWidth('partner')).toBeUndefined();

    warnSpy.mockClear();
    const readErrAfterRecovery = new Error('storage read blocked again');
    vi.spyOn(Storage.prototype, 'getItem').mockImplementationOnce(() => {
      throw readErrAfterRecovery;
    });
    expect(readRightTabsPreferredWidth('partner')).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(1);

    warnSpy.mockClear();
    expect(writeRightTabsPreferredWidth('partner', 360)).toBe(true);
    expect(writeRightTabsPreferredWidth('group', 540)).toBe(true);

    const removeErr = new Error('remove blocked');
    const originalRemove = Storage.prototype.removeItem;
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (
      this: Storage,
      key: string,
    ) {
      if (key === `${RSB_PREFERRED_WIDTH_KEY_PREFIX}partner`) {
        throw removeErr;
      }
      return originalRemove.call(this, key);
    });

    clearAllRightTabsPreferredWidths();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('[layout.rightTabsWidthPrefs]'),
      'clear right-tabs preferred width failed',
      expect.objectContaining({ scope: 'partner', err: removeErr }),
    );
    expect(readRightTabsPreferredWidth('partner')).toBe(360);
    expect(readRightTabsPreferredWidth('group')).toBeUndefined();
  });
});
