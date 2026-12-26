// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

import {
  cancelComposerSubmitRequest,
  getPendingComposerSubmitAttachmentUrls,
  insertSessionLinkIntoComposer,
  peekComposerSubmitRequest,
  requestComposerSubmit,
  subscribeComposerSubmitRequest,
  subscribeSessionLinkInsert,
  takeComposerSubmitRequest,
} from '@/lib/composerActionsBus';

const submission = (storageKey: string, url: string) => ({
  storageKey,
  payload: {
    text: 'Translate this screenshot',
    attachments: [{ id: url, name: 'shot.png', path: url, ext: '.png', size: 1, category: 'image' as const, url, mimeType: 'image/png' }],
  },
  onUnsent: vi.fn(),
});

describe('composerActionsBus', () => {
  it.each(['same-owner', 'other-owner'])('drops queued submission after %s changes generation', change => {
    const previous = getDataOwnerGeneration();
    try {
      setDataOwnerGeneration('owner-a', 1);
      const request = submission('owner-draft', 'image:private');
      requestComposerSubmit(request);
      setDataOwnerGeneration(change === 'same-owner' ? 'owner-a' : 'owner-b', 2);
      expect(peekComposerSubmitRequest('owner-draft')).toBeNull();
      expect(takeComposerSubmitRequest('owner-draft')).toBeNull();
      expect(request.onUnsent).toHaveBeenCalledTimes(1);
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
      const sent = submission('draft-a', 'cindy-media://blobs/a.png');
      requestComposerSubmit(sent);
      expect(getPendingComposerSubmitAttachmentUrls()).toEqual(['cindy-media://blobs/a.png']);
      const handler = vi.fn();
      const unsubscribe = subscribeComposerSubmitRequest('draft-a', handler);
      await Promise.resolve();
      expect(handler).toHaveBeenCalledTimes(1);

      expect(takeComposerSubmitRequest('draft-a')?.payload).toBe(sent.payload);
      expect(takeComposerSubmitRequest('draft-a')).toBeNull();
      unsubscribe();

      const expired = submission('draft-a', 'cindy-media://blobs/b.png');
      requestComposerSubmit(expired, 1000);
      vi.advanceTimersByTime(1001);
      expect(expired.onUnsent).toHaveBeenCalledTimes(1);
      expect(getPendingComposerSubmitAttachmentUrls()).toEqual([]);
      expect(peekComposerSubmitRequest('draft-a')).toBeNull();

      const replaced = submission('draft-a', 'cindy-media://blobs/c.png');
      const cancelled = submission('draft-a', 'cindy-media://blobs/d.png');
      requestComposerSubmit(replaced);
      requestComposerSubmit(cancelled);
      expect(replaced.onUnsent).toHaveBeenCalledTimes(1);
      cancelComposerSubmitRequest('draft-a');
      vi.advanceTimersByTime(60_000);
      expect(cancelled.onUnsent).toHaveBeenCalledTimes(1);
      expect(sent.onUnsent).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
