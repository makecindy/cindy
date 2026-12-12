// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

import {
  insertSessionLinkIntoComposer,
  peekComposerSubmitRequest,
  requestComposerSubmit,
  subscribeComposerSubmitRequest,
  subscribeSessionLinkInsert,
  takeComposerSubmitRequest,
} from '@/lib/composerActionsBus';

describe('composerActionsBus', () => {
  it.each(['same-owner', 'other-owner'])('drops queued submission after %s changes generation', change => {
    const previous = getDataOwnerGeneration();
    try {
      setDataOwnerGeneration('owner-a', 1);
      requestComposerSubmit({ storageKey: 'owner-draft', attachmentUrl: 'image:private' });
      setDataOwnerGeneration(change === 'same-owner' ? 'owner-a' : 'owner-b', 2);
      expect(peekComposerSubmitRequest('owner-draft')).toBeNull();
      expect(takeComposerSubmitRequest('owner-draft')).toBeNull();
    } finally { setDataOwnerGeneration(previous.dataOwnerId, previous.generation); }
  });
  it('delivers session-link insert requests and supports unsubscribe', () => {
    const handler = vi.fn();
    const unsubscribe = subscribeSessionLinkInsert(handler);
    const detail = {
      targetSessionId: 'session-a',
      href: 'cindy://session/session-a?message=message-a',
    };

    insertSessionLinkIntoComposer(detail);
    expect(handler).toHaveBeenCalledWith(detail);

    unsubscribe();
    insertSessionLinkIntoComposer(detail);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('keeps a submit request for a composer that mounts later, sends it once, and expires it', async () => {
    vi.useFakeTimers();
    try {
      requestComposerSubmit({ storageKey: 'draft-a', attachmentUrl: 'cindy-media://blobs/a.png' });
      const handler = vi.fn();
      const unsubscribe = subscribeComposerSubmitRequest('draft-a', handler);
      await Promise.resolve();
      expect(handler).toHaveBeenCalledTimes(1);

      expect(takeComposerSubmitRequest('draft-a')?.attachmentUrl).toBe('cindy-media://blobs/a.png');
      expect(takeComposerSubmitRequest('draft-a')).toBeNull();
      unsubscribe();

      requestComposerSubmit({ storageKey: 'draft-a', attachmentUrl: 'cindy-media://blobs/b.png' }, 1000);
      vi.advanceTimersByTime(1001);
      expect(peekComposerSubmitRequest('draft-a')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
