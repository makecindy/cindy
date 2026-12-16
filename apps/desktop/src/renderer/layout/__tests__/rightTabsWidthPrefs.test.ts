// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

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
    window.localStorage.clear();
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
});
