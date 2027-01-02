import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMobileMakerTransport, type RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { captureRemoteInputStop } from '@/session/remoteInputStop';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import {
  buildMessageEditAttachments,
  commitMessageEditRewind,
  MESSAGE_EDIT_STOP_OPTIONS,
  mergeMessageEditDraft,
  messageEditErrorText,
} from '@/session/messageEdit';
import {
  composerDocumentProjectedText,
  composerDocumentQuotes,
  emptyComposerDocument,
  textComposerDocument,
  type ComposerDocument,
} from '@/session/composerDocument';

describe('commitMessageEditRewind', () => {
  afterEach(() => remoteSessionStore.clear());

  it('stops the running turn only at send time, waits it out and binds the latest-message guard', async () => {
    const running = Object.assign(new Error('turn still running'), { code: 'SESSION_RUNNING' });
    const rewindCommit = vi.fn()
      .mockRejectedValueOnce(running)
      .mockRejectedValueOnce(running)
      .mockResolvedValueOnce({ id: 's1' });
    const requestStop = vi.fn().mockResolvedValue({});

    await expect(commitMessageEditRewind({
      rewindCommit,
      requestStop,
      allowFileRestore: false,
      sleep: async () => undefined,
    })).resolves.toEqual({ id: 's1' });

    expect(requestStop).toHaveBeenCalledExactlyOnceWith();
    expect(rewindCommit).toHaveBeenCalledTimes(3);
    expect(rewindCommit).toHaveBeenLastCalledWith({ requireLatestUser: true, allowFileRestore: false });
  });

  it.each([false, true])('requests a paused queue and retries only if no pending input is visible (visible=%s)', async visible => {
    let pending = false;
    const invoke = vi.fn<RemoteInvoke>()
      .mockRejectedValueOnce(Object.assign(new Error('running'), { code: 'SESSION_RUNNING' }))
      .mockResolvedValueOnce({ sessionId: 's1', pendingQueue: [], queuePaused: false })
      .mockResolvedValueOnce({ id: 's1' });
    const maker = createMobileMakerTransport({ deviceId: 'device', invoke: invoke as RemoteInvoke });
    remoteSessionStore.applyRemotePush('device', 'maker:input:projection', {
      sessionId: 's1', pendingQueue: [], clearBoundaryMs: 100,
    }, 1);
    const requestStop = captureRemoteInputStop(maker.input, 'device', 's1', MESSAGE_EDIT_STOP_OPTIONS);
    const result = await commitMessageEditRewind({
      rewindCommit: opts => maker.rewindCommit('s1', 'A', opts),
      requestStop,
      hasPendingInput: () => pending,
      sleep: async () => { pending = visible; },
    });

    const rewind = ['device', 'maker:rewind:commit', ['s1', 'A', { requireLatestUser: true }]];
    expect(invoke.mock.calls).toEqual([
      rewind,
      ['device', 'maker:input:stop', ['s1', {
        keepQueue: true, pauseQueue: true, stopTrigger: 'edit-message', expectedClearBoundaryMs: 100, stopRequestId: expect.stringMatching(/^[a-f0-9]{8}$/),
      }]],
      ...(visible ? [] : [rewind]),
    ]);
    expect(result).toEqual(visible ? null : { id: 's1' });
  });

  it('keeps the retry limit when the single stop fails', async () => {
    const running = Object.assign(new Error('running'), { code: 'SESSION_RUNNING' });
    const rewindCommit = vi.fn().mockRejectedValue(running);
    const requestStop = vi.fn().mockRejectedValue(new Error('offline'));
    await expect(commitMessageEditRewind({
      rewindCommit, requestStop, attempts: 2, sleep: async () => undefined,
    })).rejects.toBe(running);
    expect(requestStop).toHaveBeenCalledTimes(1);
    expect(rewindCommit).toHaveBeenCalledTimes(3);
  });

  it('does not stop the turn when the edit was abandoned before the first rejection arrived', async () => {
    const running = Object.assign(new Error('running'), { code: 'SESSION_RUNNING' });
    const rewindCommit = vi.fn().mockRejectedValue(running);
    const requestStop = vi.fn();

    await expect(commitMessageEditRewind({
      rewindCommit, requestStop, stillCurrent: () => false, sleep: async () => undefined,
    })).rejects.toBe(running);
    expect(requestStop).not.toHaveBeenCalled();
    expect(rewindCommit).toHaveBeenCalledTimes(1);
  });

  it('does not retry once the host says the message is no longer the latest', async () => {
    const error = new Error('[REWIND_TARGET_NOT_LATEST] newer user message');
    const rewindCommit = vi.fn().mockRejectedValue(error);

    await expect(commitMessageEditRewind({ rewindCommit, sleep: async () => undefined })).rejects.toBe(error);
    expect(rewindCommit).toHaveBeenCalledTimes(1);
    expect(rewindCommit).toHaveBeenCalledWith({ requireLatestUser: true });
    expect(messageEditErrorText(error)).toBeTruthy();
  });

  it('stops retrying when the edit is abandoned while waiting for the stop', async () => {
    let current = true;
    const running = Object.assign(new Error('running'), { code: 'SESSION_RUNNING' });
    const rewindCommit = vi.fn().mockRejectedValue(running);

    await expect(commitMessageEditRewind({
      rewindCommit,
      stillCurrent: () => current,
      sleep: async () => { current = false; },
    })).rejects.toBe(running);
    expect(rewindCommit).toHaveBeenCalledTimes(1);
  });
});

describe('buildMessageEditAttachments', () => {
  it('resends the original host references instead of phone uploads', () => {
    expect(buildMessageEditAttachments([
      { kind: 'image', name: 'shot.png', uri: 'xdt-image://s1/shot.png', mimeType: 'image/png', previewable: false },
      { kind: 'image', name: 'pasted', uri: 'data:image/jpeg;base64,QUJD', mimeType: 'image/jpeg', previewable: true },
      { kind: 'file', name: 'spec.md', path: '/Users/me/repo/spec.md', previewable: false },
    ], 'edit:m1')).toEqual([
      expect.objectContaining({
        id: 'edit:m1:0', category: 'image', url: 'xdt-image://s1/shot.png', path: 'xdt-image://s1/shot.png',
      }),
      expect.objectContaining({
        id: 'edit:m1:1', category: 'image', base64: 'QUJD', path: 'clipboard://message-edit-2', ext: '.jpg',
      }),
      expect.objectContaining({ id: 'edit:m1:2', name: 'spec.md', path: '/Users/me/repo/spec.md', category: 'text' }),
    ]);
  });
});

describe('mergeMessageEditDraft', () => {
  const stash = textComposerDocument('原草稿');
  const replacement = textComposerDocument('改后的消息');
  const text = (doc: ComposerDocument) => composerDocumentProjectedText(doc);

  it('keeps one copy of the stashed draft when the left-behind send never cleared it', () => {
    expect(text(mergeMessageEditDraft({ stored: stash, stash, replacement: null }))).toBe('原草稿');
  });

  it('restores the stash after a send that did clear the store', () => {
    expect(text(mergeMessageEditDraft({ stored: emptyComposerDocument(), stash, replacement: null }))).toBe('原草稿');
  });

  it('keeps the unsent replacement ahead of the stash, once each', () => {
    expect(text(mergeMessageEditDraft({ stored: stash, stash, replacement }))).toBe('改后的消息\n\n原草稿');
  });

  it('does not repeat a blocked resend already saved before leaving the task', () => {
    const stored = textComposerDocument('改后的消息');
    expect(text(mergeMessageEditDraft({ stored, stash, replacement }))).toBe('改后的消息\n\n原草稿');
    expect(mergeMessageEditDraft({ stored, stash: emptyComposerDocument(), replacement })).toEqual(replacement);
  });

  it('keeps a distinct draft written while the edit was syncing', () => {
    const stored = textComposerDocument('后来写的草稿');
    expect(text(mergeMessageEditDraft({ stored, stash, replacement }))).toBe('改后的消息\n\n后来写的草稿\n\n原草稿');
  });

  it('deduplicates the same quote but keeps matching text from another file', () => {
    const quoted = (sourcePath: string): ComposerDocument => ({
      version: 1,
      nodes: [{ type: 'quote', quote: { text: '引用内容', sourcePath } }],
    });
    const merge = (stored: ComposerDocument) => composerDocumentQuotes(
      mergeMessageEditDraft({ stored, stash, replacement: quoted('a.ts') }),
    ).map(quote => quote.sourcePath);
    expect(merge(quoted('b.ts'))).toEqual(['a.ts', 'b.ts']);
    expect(merge(quoted('a.ts'))).toEqual(['a.ts']);
  });

  it('keeps a quote-only stash that has no projected text', () => {
    const quoteOnly: ComposerDocument = {
      version: 1,
      nodes: [{ type: 'quote', quote: { text: '引用内容' } } as ComposerDocument['nodes'][number]],
    };
    expect(mergeMessageEditDraft({ stored: null, stash: quoteOnly, replacement: null }).nodes).toHaveLength(1);
  });
});
