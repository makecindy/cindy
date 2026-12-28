import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  rewindCommit: vi.fn(),
  listMessagesFor: vi.fn(async () => [{ role: 'user', clientId: 'msg-203' }]),
  sendMessage: vi.fn(),
  dropMessagesFromClientId: vi.fn(),
  getSnapshot: vi.fn(() => ({ pendingQueue: [], messages: [] })),
  emitPatch: vi.fn(),
}));

vi.mock('@/lib/sessionService', () => ({
  rewindCommit: mocks.rewindCommit,
}));
vi.mock('@/lib/makerTransport', () => ({
  listMessagesFor: mocks.listMessagesFor,
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    sendMessage: mocks.sendMessage,
    dropMessagesFromClientId: mocks.dropMessagesFromClientId,
    getSnapshot: mocks.getSnapshot,
  },
}));
vi.mock('@/lib/sessionsBus', () => ({
  emitPatch: mocks.emitPatch,
}));

import {
  clearDraft,
  discardDraft,
  getDraft,
  hasComposerVoiceDictation,
  markComposerVoiceDictation,
  plainTextToTiptapDoc,
  registerDraftFlush,
  saveDraft,
  setComposerDraftOwner,
  subscribeDraft,
} from '@/lib/composerDraftStore';
import { commitEditAndResend } from '@/lib/editLastUserMessage';
import type { Session } from '@/lib/ccAgent.types';
import type { AttachedFile } from '@/lib/fileTypes';

const SESSION_ID = 'sess-203';
const CLIENT_ID = 'msg-203';

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: SESSION_ID,
    model: 'claude-sonnet-4-6',
    effort: 'high',
    permissionMode: 'default',
    workingDir: '/repo',
    sdkSessionId: 'sdk-203',
    updatedAt: '2026-12-26T00:00:00.000Z',
    userSendAt: '2026-12-26T00:00:00.000Z',
    ...overrides,
  } as Session;
}

function makeFile(id: string, name: string, filePath: string): AttachedFile {
  return {
    id,
    name,
    path: filePath,
    ext: '.txt',
    size: 12,
    mimeType: 'text/plain',
    category: 'text',
  };
}

function makeAnnotatedRewindImage(name: string, strokeCount: number) {
  return {
    url: `xdt-image://cache/out-${name}.png`,
    mimeType: 'image/png',
    originalName: `${name}.png`,
    annotationSourceUrl: 'xdt-image://cache/source.png',
    annotationStrokes: [
      {
        points: Array.from({ length: strokeCount }, (_, index) => ({ x: index / 10, y: index / 10 })),
      },
    ],
  };
}

function draftTextString(sessionId: string): string {
  return JSON.stringify(getDraft(sessionId)?.text ?? null);
}

describe('commitEditAndResend real composerDraftStore fallback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setComposerDraftOwner('owner-a');
    clearDraft(SESSION_ID);
    mocks.rewindCommit.mockResolvedValue(makeSession());
    mocks.listMessagesFor.mockResolvedValue([{ role: 'user', clientId: CLIENT_ID }]);
    mocks.getSnapshot.mockReturnValue({ pendingQueue: [], messages: [] });
    mocks.sendMessage.mockResolvedValue(false);
  });

  afterEach(() => {
    setComposerDraftOwner('owner-a');
    clearDraft(SESSION_ID);
    setComposerDraftOwner('owner-b');
    clearDraft(SESSION_ID);
    setComposerDraftOwner(null);
  });

  it('merges edited message into existing draft without losing text, attachments, metadata, or voice dictation', async () => {
    const existingAttachment = makeFile('att-existing', 'existing.txt', '/repo/existing.txt');
    saveDraft(SESSION_ID, {
      text: plainTextToTiptapDoc('existing draft line'),
      attachments: [existingAttachment],
      pendingGhostId: 'ghost-1',
      permissionModeOverride: 'plan',
      browserComments: [
        {
          id: 'comment-1',
          comment: 'keep note',
          pageUrl: 'https://example.com',
          pageTitle: 'Example',
          selector: '#app',
          screenshot: { url: 'xdt-image://cache/shot.png', mimeType: 'image/png' },
        } as never,
      ],
    });
    markComposerVoiceDictation(SESSION_ID);

    const sent = await commitEditAndResend({
      sessionId: SESSION_ID,
      clientId: CLIENT_ID,
      text: 'edited resend text',
      files: [{ name: 'edited.txt', path: '/repo/edited.txt' }],
      fallbackWorkingDir: '/repo',
    });

    expect(sent).toBe(false);
    const merged = getDraft(SESSION_ID);
    expect(merged).toBeDefined();
    expect(draftTextString(SESSION_ID)).toContain('existing draft line');
    expect(draftTextString(SESSION_ID)).toContain('edited resend text');
    expect(draftTextString(SESSION_ID).indexOf('existing draft line')).toBeLessThan(
      draftTextString(SESSION_ID).indexOf('edited resend text'),
    );
    expect(merged?.attachments.map((file) => file.name)).toEqual(['existing.txt', 'edited.txt']);
    expect(merged?.pendingGhostId).toBe('ghost-1');
    expect(merged?.permissionModeOverride).toBe('plan');
    expect(merged?.browserComments).toHaveLength(1);
    expect(hasComposerVoiceDictation(SESSION_ID)).toBe(true);
  });

  it('preserves existing attachment-only draft when resend falls back to draft', async () => {
    const existingAttachment = makeFile('att-only', 'keep.pdf', '/repo/keep.pdf');
    saveDraft(SESSION_ID, {
      text: null,
      attachments: [existingAttachment],
    });

    const sent = await commitEditAndResend({
      sessionId: SESSION_ID,
      clientId: CLIENT_ID,
      text: 'edited prompt',
      files: [{ name: 'edited.txt', path: '/repo/edited.txt' }],
      fallbackWorkingDir: '/repo',
    });

    expect(sent).toBe(false);
    const merged = getDraft(SESSION_ID);
    expect(draftTextString(SESSION_ID)).toContain('edited prompt');
    expect(merged?.attachments.map((file) => file.name)).toEqual(['keep.pdf', 'edited.txt']);
  });

  it('flushes live composer edits written during async rewind before merging fallback draft', async () => {
    let liveEditorText = '';
    const unregister = registerDraftFlush(SESSION_ID, () => {
      if (!liveEditorText) return;
      saveDraft(SESSION_ID, {
        text: plainTextToTiptapDoc(liveEditorText),
        attachments: [],
      });
    });

    mocks.rewindCommit.mockImplementationOnce(async () => {
      liveEditorText = 'typed while rewinding';
      return makeSession();
    });

    try {
      const sent = await commitEditAndResend({
        sessionId: SESSION_ID,
        clientId: CLIENT_ID,
        text: 'edited body',
        fallbackWorkingDir: '/repo',
      });

      expect(sent).toBe(false);
      expect(draftTextString(SESSION_ID)).toContain('typed while rewinding');
      expect(draftTextString(SESSION_ID)).toContain('edited body');
    } finally {
      unregister();
    }
  });

  it('restores edited message into empty draft and clears stale voice dictation marker', async () => {
    clearDraft(SESSION_ID);
    markComposerVoiceDictation(SESSION_ID);

    const sent = await commitEditAndResend({
      sessionId: SESSION_ID,
      clientId: CLIENT_ID,
      text: 'edited only',
      files: [{ name: 'edit.txt', path: '/repo/edit.txt' }],
      fallbackWorkingDir: '/repo',
    });

    expect(sent).toBe(false);
    expect(draftTextString(SESSION_ID)).toContain('edited only');
    expect(getDraft(SESSION_ID)?.attachments.map((file) => file.name)).toEqual(['edit.txt']);
    expect(hasComposerVoiceDictation(SESSION_ID)).toBe(false);
  });

  it('deduplicates identical text and matching attachments during fallback merge', async () => {
    saveDraft(SESSION_ID, {
      text: plainTextToTiptapDoc('same edited body'),
      attachments: [makeFile('att-same', 'same.txt', '/repo/same.txt')],
    });

    const sent = await commitEditAndResend({
      sessionId: SESSION_ID,
      clientId: CLIENT_ID,
      text: 'same edited body',
      files: [{ name: 'same.txt', path: '/repo/same.txt' }],
      fallbackWorkingDir: '/repo',
    });

    expect(sent).toBe(false);
    const merged = getDraft(SESSION_ID);
    expect(draftTextString(SESSION_ID).match(/same edited body/g)).toHaveLength(1);
    expect(merged?.attachments).toHaveLength(1);
  });

  it('does not resurrect a draft discarded during rewind or send', async () => {
    saveDraft(SESSION_ID, {
      text: plainTextToTiptapDoc('soon deleted'),
      attachments: [],
    });

    mocks.sendMessage.mockImplementationOnce(async () => {
      discardDraft(SESSION_ID, { reason: 'deleted' });
      return false;
    });

    const sent = await commitEditAndResend({
      sessionId: SESSION_ID,
      clientId: CLIENT_ID,
      text: 'must not resurrect',
      fallbackWorkingDir: '/repo',
    });

    expect(sent).toBe(false);
    expect(getDraft(SESSION_ID)).toBeUndefined();
  });

  it('scopes fallback save to the original account owner when account switches mid-flight', async () => {
    saveDraft(SESSION_ID, {
      text: plainTextToTiptapDoc('owner-a draft'),
      attachments: [],
    });
    setComposerDraftOwner('owner-b');
    saveDraft(SESSION_ID, {
      text: plainTextToTiptapDoc('owner-b untouched'),
      attachments: [],
    });
    const ownerBListener = vi.fn();
    const unsubB = subscribeDraft(SESSION_ID, ownerBListener);
    setComposerDraftOwner('owner-a');

    mocks.sendMessage.mockImplementationOnce(async () => {
      setComposerDraftOwner('owner-b');
      return false;
    });

    try {
      const sent = await commitEditAndResend({
        sessionId: SESSION_ID,
        clientId: CLIENT_ID,
        text: 'owner-a edited',
        fallbackWorkingDir: '/repo',
      });

      expect(sent).toBe(false);
      expect(draftTextString(SESSION_ID)).toContain('owner-b untouched');
      expect(draftTextString(SESSION_ID)).not.toContain('owner-a edited');
      expect(ownerBListener).not.toHaveBeenCalled();

      setComposerDraftOwner('owner-a');
      expect(draftTextString(SESSION_ID)).toContain('owner-a draft');
      expect(draftTextString(SESSION_ID)).toContain('owner-a edited');
    } finally {
      unsubB();
    }
  });

  it('preserves literalText in empty fallback draft and clears it when merged with different existing text', async () => {
    clearDraft(SESSION_ID);
    const emptySent = await commitEditAndResend({
      sessionId: SESSION_ID,
      clientId: CLIENT_ID,
      text: '/compact explain this command',
      fallbackWorkingDir: '/repo',
      literalText: true,
      slashCommandRanges: [],
    });
    expect(emptySent).toBe(false);
    expect(getDraft(SESSION_ID)?.literalText).toBe(true);

    saveDraft(SESSION_ID, {
      text: plainTextToTiptapDoc('existing draft line'),
      attachments: [],
    });
    const mergedSent = await commitEditAndResend({
      sessionId: SESSION_ID,
      clientId: CLIENT_ID,
      text: '/compact explain this command',
      fallbackWorkingDir: '/repo',
      literalText: true,
      slashCommandRanges: [],
    });
    expect(mergedSent).toBe(false);
    expect(getDraft(SESSION_ID)?.literalText).toBeUndefined();
  });

  it('leaves existing draft untouched when resend succeeds or rewind throws', async () => {
    saveDraft(SESSION_ID, {
      text: plainTextToTiptapDoc('existing untouched'),
      attachments: [],
    });
    markComposerVoiceDictation(SESSION_ID);

    mocks.sendMessage.mockResolvedValueOnce(true);
    await expect(
      commitEditAndResend({
        sessionId: SESSION_ID,
        clientId: CLIENT_ID,
        text: 'sent ok',
        fallbackWorkingDir: '/repo',
      }),
    ).resolves.toBe(true);
    expect(draftTextString(SESSION_ID)).toContain('existing untouched');
    expect(draftTextString(SESSION_ID)).not.toContain('sent ok');
    expect(hasComposerVoiceDictation(SESSION_ID)).toBe(true);

    mocks.rewindCommit.mockRejectedValueOnce(new Error('rewind failed'));
    await expect(
      commitEditAndResend({
        sessionId: SESSION_ID,
        clientId: CLIENT_ID,
        text: 'not rewound',
        fallbackWorkingDir: '/repo',
      }),
    ).rejects.toThrow('rewind failed');
    expect(draftTextString(SESSION_ID)).toContain('existing untouched');
    expect(draftTextString(SESSION_ID)).not.toContain('not rewound');
    expect(hasComposerVoiceDictation(SESSION_ID)).toBe(true);
  });

  it('keeps two different annotations of the same source image when the draft already has attachments', async () => {
    saveDraft(SESSION_ID, {
      text: null,
      attachments: [makeFile('att-keep', 'keep.txt', '/repo/keep.txt')],
    });

    const sent = await commitEditAndResend({
      sessionId: SESSION_ID,
      clientId: CLIENT_ID,
      text: 'two annotated versions',
      images: [
        makeAnnotatedRewindImage('first', 1),
        makeAnnotatedRewindImage('second', 2),
      ],
      fallbackWorkingDir: '/repo',
    });

    expect(sent).toBe(false);
    const attachments = getDraft(SESSION_ID)?.attachments ?? [];
    expect(attachments).toHaveLength(3);
    expect(attachments.map((file) => file.annotationStrokes?.[0]?.points.length)).toEqual([undefined, 1, 2]);
  });

  it('keeps only one annotated copy when the source image and annotations are identical', async () => {
    saveDraft(SESSION_ID, {
      text: null,
      attachments: [makeFile('att-keep', 'keep.txt', '/repo/keep.txt')],
    });

    const sent = await commitEditAndResend({
      sessionId: SESSION_ID,
      clientId: CLIENT_ID,
      text: 'same annotated version twice',
      images: [
        makeAnnotatedRewindImage('same', 1),
        makeAnnotatedRewindImage('same', 1),
      ],
      fallbackWorkingDir: '/repo',
    });

    expect(sent).toBe(false);
    const attachments = getDraft(SESSION_ID)?.attachments ?? [];
    expect(attachments).toHaveLength(2);
    expect(attachments.map((file) => file.annotationStrokes?.length)).toEqual([undefined, 1]);
  });

  it('keeps distinct restored base64 images sharing sequential rewind paths while deduplicating identical ones', async () => {
    const first = await commitEditAndResend({
      sessionId: SESSION_ID,
      clientId: CLIENT_ID,
      text: 'first image edit',
      images: [{ mimeType: 'image/png', base64: 'image-base64-a' }],
      fallbackWorkingDir: '/repo',
    });
    expect(first).toBe(false);
    expect(getDraft(SESSION_ID)?.attachments.map((file) => file.base64)).toEqual(['image-base64-a']);

    const second = await commitEditAndResend({
      sessionId: SESSION_ID,
      clientId: CLIENT_ID,
      text: 'second image edit',
      images: [{ mimeType: 'image/png', base64: 'image-base64-b' }],
      fallbackWorkingDir: '/repo',
    });
    expect(second).toBe(false);
    expect(getDraft(SESSION_ID)?.attachments.map((file) => file.base64)).toEqual([
      'image-base64-a',
      'image-base64-b',
    ]);

    const third = await commitEditAndResend({
      sessionId: SESSION_ID,
      clientId: CLIENT_ID,
      text: 'repeat first image edit',
      images: [{ mimeType: 'image/png', base64: 'image-base64-a' }],
      fallbackWorkingDir: '/repo',
    });
    expect(third).toBe(false);
    expect(getDraft(SESSION_ID)?.attachments.map((file) => file.base64)).toEqual([
      'image-base64-a',
      'image-base64-b',
    ]);
  });
});
