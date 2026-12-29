/** @vitest-environment jsdom */

import type { TFunction } from 'i18next';
import type { ComposerDraft } from '@/lib/composerDraftStore';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getDraft: vi.fn(), saveDraft: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/composerDraftStore', () => ({ getDraft: mocks.getDraft, saveDraft: mocks.saveDraft }));
vi.mock('@/lib/toast', () => ({ toast: { success: mocks.success, error: mocks.error } }));

import { GHOST_MEDIA_HANDOVER_MIME } from '../../../shared/ghost';
import { attachGhostMediaToSession, getGhostMediaHandoverFromDataTransfer } from '../ghostMediaHandover';

const uri = 'cindy-ghost://helper/preview/' + 'a'.repeat(64) + '.png';
const translate = ((key: string) => key) as TFunction;

function transfer(entries: Record<string, string>): DataTransfer {
  return { types: Object.keys(entries), getData: (type: string) => entries[type] ?? '' } as unknown as DataTransfer;
}

describe('Ghost media handover', () => {
  afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); });

  it('uses the opaque source token, not a self-reported instance', async () => {
    const source = getGhostMediaHandoverFromDataTransfer(transfer({
      'text/uri-list': uri,
      [GHOST_MEDIA_HANDOVER_MIME]: JSON.stringify({ uri, sourceToken: 'opaque-source', instanceId: 'helper' }),
    }));
    expect(source).toEqual({ uri, sourceToken: 'opaque-source' });
    const resolvePanelMedia = vi.fn().mockResolvedValue({ kind: 'video', absPath: '/blobs/video.mp4', name: 'video.mp4', ext: '.mp4', size: 42, mimeType: 'video/mp4' });
    const cacheMediaForSession = vi.fn();
    vi.stubGlobal('electronAPI', { ghosts: { resolvePanelMedia }, cacheMediaForSession });
    await attachGhostMediaToSession(source!, 'session', translate);
    expect(resolvePanelMedia).toHaveBeenCalledExactlyOnceWith(uri, 'attach', undefined, 'opaque-source');
    expect(cacheMediaForSession).not.toHaveBeenCalled();
    expect(mocks.saveDraft).toHaveBeenCalledWith('session', expect.objectContaining({
      attachments: [expect.objectContaining({ category: 'file', path: '/blobs/video.mp4' })],
    }), { preserveRemoteOptimisticRecovery: true });
  });

  it('retains the old root API and the image cache attachment path', async () => {
    const source = getGhostMediaHandoverFromDataTransfer(transfer({ 'text/uri-list': '# comment' + String.fromCharCode(10) + uri }));
    expect(source).toEqual({ uri, sourceToken: '' });
    const resolvePanelMedia = vi.fn().mockResolvedValue({ url: 'cindy-media://blobs/image.png' });
    const cacheMediaForSession = vi.fn().mockResolvedValue({ name: 'image.png', ext: '.png', size: 42, mimeType: 'image/png', url: 'cindy-media://cache/image.png' });
    vi.stubGlobal('electronAPI', { ghosts: { resolvePanelMedia }, cacheMediaForSession });
    await attachGhostMediaToSession(uri, 'session', translate);
    expect(resolvePanelMedia).toHaveBeenCalledExactlyOnceWith(uri);
    expect(cacheMediaForSession).toHaveBeenCalledExactlyOnceWith({ url: 'cindy-media://blobs/image.png', sessionId: 'session' });
    expect(mocks.saveDraft).toHaveBeenCalledWith('session', expect.objectContaining({
      attachments: [expect.objectContaining({ category: 'image', url: 'cindy-media://cache/image.png' })],
    }), { preserveRemoteOptimisticRecovery: true });
  });

  it.each(['broken-json', '{}', JSON.stringify({ sourceToken: 42 }), JSON.stringify({ sourceToken: '' })])('does not downgrade malformed Cindy MIME %s to a legacy URI', async (payload) => {
    const source = getGhostMediaHandoverFromDataTransfer(transfer({ 'text/uri-list': uri, [GHOST_MEDIA_HANDOVER_MIME]: payload }));
    expect(source?.sourceToken).toBe('');
    const resolvePanelMedia = vi.fn().mockRejectedValue(new Error('NOT_FOUND'));
    vi.stubGlobal('electronAPI', { ghosts: { resolvePanelMedia } });
    await attachGhostMediaToSession(source!, 'session', translate);
    expect(resolvePanelMedia).toHaveBeenCalledExactlyOnceWith(uri, 'attach', undefined, '');
    expect(mocks.saveDraft).not.toHaveBeenCalled();
    expect(mocks.error).toHaveBeenCalledOnce();
  });

  it('ignores unrelated drops and retains plain text fallback', () => {
    expect(getGhostMediaHandoverFromDataTransfer(transfer({ 'text/plain': 'hello' }))).toBeNull();
    expect(getGhostMediaHandoverFromDataTransfer(transfer({ 'text/plain': uri }))).toEqual({ uri, sourceToken: '' });
  });

  it('does not treat a deleted source MIME as a legacy root attachment request', async () => {
    const source = getGhostMediaHandoverFromDataTransfer(transfer({ 'text/uri-list': uri }));
    const resolvePanelMedia = vi.fn().mockRejectedValue(new Error('NOT_FOUND'));
    vi.stubGlobal('electronAPI', { ghosts: { resolvePanelMedia } });
    await attachGhostMediaToSession(source!, 'session', translate);
    expect(resolvePanelMedia).toHaveBeenCalledExactlyOnceWith(uri, 'attach', undefined, '');
    expect(mocks.saveDraft).not.toHaveBeenCalled();
  });

  it.each(['replaced', 'cancelled'])('uses the latest draft when a quote is %s during video resolution', async action => {
    const original = { messageId: 'first', sequence: 1, authorKind: 'bot' as const, authorName: 'Aster',
      excerpt: 'First', attachmentCount: 0, attachmentName: null };
    const latest = action === 'replaced' ? { ...original, messageId: 'second' } : undefined;
    let draft: ComposerDraft = { text: null, attachments: [], botGroupQuote: original, botGroupTopicTitle: 'First' };
    mocks.getDraft.mockImplementationOnce(() => draft);
    const resolvePanelMedia = vi.fn().mockResolvedValue({
      kind: 'video', absPath: '/blobs/clip.mp4', name: 'clip.mp4', ext: '.mp4', size: 42, mimeType: 'video/mp4',
    });
    vi.stubGlobal('electronAPI', { ghosts: { resolvePanelMedia } });

    const pending = attachGhostMediaToSession({ uri, sourceToken: 'tok' }, 'thread-a', translate);
    draft = { ...draft, botGroupQuote: latest, botGroupTopicTitle: 'Updated' };
    await pending;

    expect(mocks.getDraft).toHaveBeenCalledExactlyOnceWith('thread-a');
    expect(mocks.saveDraft).toHaveBeenCalledExactlyOnceWith('thread-a', expect.objectContaining({
      text: null, botGroupTopicTitle: 'Updated', attachments: [expect.objectContaining({ name: 'clip.mp4' })],
    }), { preserveRemoteOptimisticRecovery: true });
    expect(mocks.saveDraft.mock.calls[0]![1].botGroupQuote).toBe(latest);
  });

  it('discards late resolved video without modifying draft or showing toast when target became stale', async () => {
    let active = true;
    let resolveMedia!: (value: unknown) => void;
    const resolvePanelMedia = vi.fn(() => new Promise((resolve) => { resolveMedia = resolve; }));
    vi.stubGlobal('electronAPI', { ghosts: { resolvePanelMedia } });

    const pending = attachGhostMediaToSession({ uri, sourceToken: 'tok' }, 'thread-a', translate, {
      isCurrent: () => active,
    });
    active = false;
    resolveMedia({ kind: 'video', absPath: '/blobs/clip.mp4', name: 'clip.mp4', ext: '.mp4', size: 42, mimeType: 'video/mp4' });
    await pending;

    expect(mocks.saveDraft).not.toHaveBeenCalled();
    expect(mocks.success).not.toHaveBeenCalled();
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it('discards late cached image and cleans up cache when target became stale during cacheMediaForSession', async () => {
    let active = true;
    let resolveCache!: (value: unknown) => void;
    const resolvePanelMedia = vi.fn().mockResolvedValue({ url: 'cindy-media://blobs/pic.png' });
    const cacheMediaForSession = vi.fn(() => new Promise((resolve) => { resolveCache = resolve; }));
    const cleanupCachedImages = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('electronAPI', {
      ghosts: { resolvePanelMedia },
      cacheMediaForSession,
      cleanupCachedImages,
    });

    const pending = attachGhostMediaToSession({ uri, sourceToken: 'tok' }, 'thread-a', translate, {
      isCurrent: () => active,
    });
    await vi.waitFor(() => expect(cacheMediaForSession).toHaveBeenCalledOnce());
    active = false;
    resolveCache({ name: 'pic.png', ext: '.png', size: 42, mimeType: 'image/png', url: 'xdt-image://cache/pic.png' });
    await pending;

    expect(mocks.saveDraft).not.toHaveBeenCalled();
    expect(mocks.success).not.toHaveBeenCalled();
    expect(cleanupCachedImages).toHaveBeenCalledWith(['xdt-image://cache/pic.png']);
  });

  it('invokes onBeforeCommit after saving video and image drafts', async () => {
    const order: string[] = [];
    mocks.saveDraft.mockImplementation(() => { order.push('saveDraft'); });
    const resolvePanelMedia = vi.fn().mockResolvedValueOnce({
      kind: 'video',
      absPath: '/blobs/video.mp4',
      name: 'video.mp4',
      ext: '.mp4',
      size: 42,
      mimeType: 'video/mp4',
    }).mockResolvedValueOnce({ url: 'cindy-media://blobs/image.png' });
    const cacheMediaForSession = vi.fn().mockResolvedValue({
      name: 'image.png',
      ext: '.png',
      size: 42,
      mimeType: 'image/png',
      url: 'cindy-media://cache/image.png',
    });
    vi.stubGlobal('electronAPI', { ghosts: { resolvePanelMedia }, cacheMediaForSession });

    await attachGhostMediaToSession({ uri, sourceToken: 'tok' }, 'thread-a', translate, {
      onBeforeCommit: () => { order.push('onBeforeCommit'); },
    });
    await attachGhostMediaToSession({ uri, sourceToken: 'tok' }, 'thread-a', translate, {
      onBeforeCommit: () => { order.push('onBeforeCommit'); },
    });

    expect(order).toEqual(['saveDraft', 'onBeforeCommit', 'saveDraft', 'onBeforeCommit']);
  });
});
