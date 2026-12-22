import { describe, expect, it, vi } from 'vitest';
import {
  automaticUpdateRequiresConsent,
  dropMismatchedConsentHold,
  ignoredUpdateAttentionStorageKey,
  mergeIgnoredPluginUpdateAttentionBatch,
  pluginUpdateAttentionBatchKey,
  shouldShowPluginUpdateAttention,
  type PluginUpdateAttentionHold,
} from '../pluginUpdateAttention';

const hold: PluginUpdateAttentionHold = {
  source: 'server',
  pluginId: 'plugin-a',
  releaseKey: 'release-2',
  contentKey: 'release-2',
};

const secondHold: PluginUpdateAttentionHold = {
  source: 'server',
  pluginId: 'plugin-b',
  releaseKey: 'release-1',
  contentKey: 'release-1',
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

  it('scopes ignored attention storage keys by auth mode and data owner', () => {
    expect(ignoredUpdateAttentionStorageKey('local', 'owner-1'))
      .toBe('cindy.pluginUpdates.ignoredAttention.local.owner-1');
    expect(ignoredUpdateAttentionStorageKey('cloud', 'owner-1'))
      .toBe('cindy.pluginUpdates.ignoredAttention.cloud.owner-1');
    expect(ignoredUpdateAttentionStorageKey('signed-out', null))
      .toBe('cindy.pluginUpdates.ignoredAttention.signed-out.anonymous');
  });

  it('does not show a retained catalog entry when there is no actual hold', () => {
    expect(shouldShowPluginUpdateAttention({
      holds: [],
      ignoredBatchKey: null,
      sameOwner: true,
      secondaryOrSidebarWindow: false,
    })).toBe(false);
  });

  it('hides ignored holds including subsets and shows when any new hold appears', () => {
    const pairBatch = pluginUpdateAttentionBatchKey([hold, secondHold]);
    const visible = {
      holds: [hold, secondHold],
      ignoredBatchKey: null,
      sameOwner: true,
      secondaryOrSidebarWindow: false,
    };
    expect(shouldShowPluginUpdateAttention(visible)).toBe(true);
    expect(shouldShowPluginUpdateAttention({ ...visible, ignoredBatchKey: pairBatch })).toBe(false);
    expect(shouldShowPluginUpdateAttention({
      ...visible,
      holds: [secondHold],
      ignoredBatchKey: pairBatch,
    })).toBe(false);
    expect(shouldShowPluginUpdateAttention({
      ...visible,
      ignoredBatchKey: pairBatch,
      holds: [{ ...hold, contentKey: 'release-3', releaseKey: 'release-3' }, secondHold],
    })).toBe(true);
    expect(shouldShowPluginUpdateAttention({
      ...visible,
      ignoredBatchKey: pluginUpdateAttentionBatchKey([hold]),
      holds: [hold, secondHold],
    })).toBe(true);
  });

  it('hides after an account or generation change and in secondary or sidebar windows', () => {
    const visible = {
      holds: [hold],
      ignoredBatchKey: null,
      sameOwner: true,
      secondaryOrSidebarWindow: false,
    };
    expect(shouldShowPluginUpdateAttention({ ...visible, sameOwner: false })).toBe(false);
    expect(shouldShowPluginUpdateAttention({ ...visible, secondaryOrSidebarWindow: true })).toBe(false);
  });

  it('notifies when a mismatched hold is deleted', () => {
    const holds = new Map([['key', { releaseKey: 'release-2', contentKey: 'old' }]]);
    const notify = vi.fn();
    expect(dropMismatchedConsentHold(holds, 'key', 'release-2', 'next', notify)).toBe(false);
    expect(notify).toHaveBeenCalledOnce();
    expect(holds.size).toBe(0);
  });

  it('suppresses only unavailable holds and keeps their dismissal keys stable', () => {
    const offline = { ...hold, sourceUnavailable: true };
    const input = { ignoredBatchKey: null, sameOwner: true, secondaryOrSidebarWindow: false };
    expect(shouldShowPluginUpdateAttention({ ...input, holds: [offline] })).toBe(false);
    expect(shouldShowPluginUpdateAttention({ ...input, holds: [offline, secondHold] })).toBe(true);
    const ignoredBatchKey = mergeIgnoredPluginUpdateAttentionBatch(null, [offline, secondHold]);
    expect(shouldShowPluginUpdateAttention({ ...input, ignoredBatchKey, holds: [hold, secondHold] })).toBe(false);
    expect(shouldShowPluginUpdateAttention({ ...input, holds: [hold] })).toBe(true);
  });

  it('does not notify when the hold still matches', () => {
    const holds = new Map([['key', { releaseKey: 'release-2', contentKey: 'same' }]]);
    const notify = vi.fn();
    expect(dropMismatchedConsentHold(holds, 'key', 'release-2', 'same', notify)).toBe(true);
    expect(notify).not.toHaveBeenCalled();
    expect(holds.size).toBe(1);
  });

  it('keeps previously dismissed versions when a stale window dismisses an older round', () => {
    const firstBatch = mergeIgnoredPluginUpdateAttentionBatch(null, [hold]);
    const secondBatch = mergeIgnoredPluginUpdateAttentionBatch(firstBatch, [secondHold]);
    expect(shouldShowPluginUpdateAttention({
      holds: [hold, secondHold],
      ignoredBatchKey: secondBatch,
      sameOwner: true,
      secondaryOrSidebarWindow: false,
    })).toBe(false);

    const holdNextRelease: PluginUpdateAttentionHold = {
      ...hold,
      releaseKey: 'release-3',
      contentKey: 'release-3',
    };
    expect(shouldShowPluginUpdateAttention({
      holds: [holdNextRelease, secondHold],
      ignoredBatchKey: secondBatch,
      sameOwner: true,
      secondaryOrSidebarWindow: false,
    })).toBe(true);

    const thirdBatch = mergeIgnoredPluginUpdateAttentionBatch(pluginUpdateAttentionBatchKey([holdNextRelease, secondHold]), [hold]);
    expect(thirdBatch).toBe(pluginUpdateAttentionBatchKey([hold, holdNextRelease, secondHold]));
    expect(mergeIgnoredPluginUpdateAttentionBatch(thirdBatch, [])).toBe('');
  });
});
