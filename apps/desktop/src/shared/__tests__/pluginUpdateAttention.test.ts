import { describe, expect, it, vi } from 'vitest';
import {
  automaticUpdateRequiresConsent,
  dropMismatchedConsentHold,
  pluginUpdateAttentionBatchKey,
  shouldShowPluginUpdateAttention,
  visibleAttentionHolds,
  type PluginUpdateAttentionHold,
} from '../pluginUpdateAttention';

const hold: PluginUpdateAttentionHold = {
  source: 'server',
  pluginId: 'plugin-a',
  releaseKey: 'release-2',
  contentKey: 'release-2',
};

describe('plugin update attention', () => {
  it('marks only a hold whose release and content both match', () => {
    expect(automaticUpdateRequiresConsent(
      { releaseKey: 'release-2', contentKey: 'digest-a' },
      'release-2',
      'digest-a',
    )).toBe(true);
    expect(automaticUpdateRequiresConsent(
      { releaseKey: 'release-2', contentKey: 'digest-a' },
      'release-2',
      'digest-b',
    )).toBe(false);
    expect(automaticUpdateRequiresConsent(undefined, 'release-2', 'digest-a')).toBe(false);
  });

  it('does not show a retained catalog entry when there is no actual hold', () => {
    expect(shouldShowPluginUpdateAttention({
      holds: [],
      dismissedBatchKey: null,
      sameOwner: true,
      installedTab: false,
      secondaryOrSidebarWindow: false,
    })).toBe(false);
  });

  it('hides the same batch after dismiss and shows a changed batch', () => {
    const batch = pluginUpdateAttentionBatchKey([hold]);
    const visible = {
      holds: [hold],
      dismissedBatchKey: null,
      sameOwner: true,
      installedTab: false,
      secondaryOrSidebarWindow: false,
    };
    expect(shouldShowPluginUpdateAttention(visible)).toBe(true);
    expect(shouldShowPluginUpdateAttention({ ...visible, dismissedBatchKey: batch })).toBe(false);
    expect(shouldShowPluginUpdateAttention({
      ...visible,
      dismissedBatchKey: batch,
      holds: [{ ...hold, contentKey: 'release-3', releaseKey: 'release-3' }],
    })).toBe(true);
  });

  it('hides after an account or generation change, on the installed tab, and in secondary windows', () => {
    const visible = {
      holds: [hold],
      dismissedBatchKey: null,
      sameOwner: true,
      installedTab: false,
      secondaryOrSidebarWindow: false,
    };
    expect(shouldShowPluginUpdateAttention({ ...visible, sameOwner: false })).toBe(false);
    expect(shouldShowPluginUpdateAttention({ ...visible, installedTab: true })).toBe(false);
    expect(shouldShowPluginUpdateAttention({ ...visible, secondaryOrSidebarWindow: true })).toBe(false);
  });

  it('notifies when a mismatched hold is deleted', () => {
    const holds = new Map([['key', { releaseKey: 'release-2', contentKey: 'old' }]]);
    const notify = vi.fn();
    expect(dropMismatchedConsentHold(holds, 'key', 'release-2', 'next', notify)).toBe(false);
    expect(notify).toHaveBeenCalledOnce();
    expect(holds.size).toBe(0);
  });

  it('drops holds whose source is unavailable', () => {
    const custom = {
      source: 'custom' as const,
      pluginId: 'custom:Unreachable%20Plugins/weather',
      releaseKey: 'release-2',
      contentKey: 'digest',
    };
    expect(visibleAttentionHolds([hold, custom], {
      server: true,
      customSourceNames: ['Unreachable Plugins'],
    })).toEqual([]);
  });

  it('does not notify when the hold still matches', () => {
    const holds = new Map([['key', { releaseKey: 'release-2', contentKey: 'same' }]]);
    const notify = vi.fn();
    expect(dropMismatchedConsentHold(holds, 'key', 'release-2', 'same', notify)).toBe(true);
    expect(notify).not.toHaveBeenCalled();
    expect(holds.size).toBe(1);
  });
});
