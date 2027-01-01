import { describe, expect, it } from 'vitest';
import {
  COMPOSER_DRAFT_ATTACHMENT_PREUPLOAD_MAX_BYTES,
  COMPOSER_DRAFT_CHANGED_CHANNEL,
  COMPOSER_DRAFT_GET_CHANNEL,
  COMPOSER_DRAFT_LIST_CHANNEL,
  COMPOSER_DRAFT_MAX_TEXT_BYTES,
  COMPOSER_DRAFT_MUTATE_CHANNEL,
  COMPOSER_DRAFT_MUTATE_TIMEOUT_MS,
  COMPOSER_DRAFT_NEW_SESSION_KEY,
  COMPOSER_DRAFT_UNSUPPORTED_PEER_TTL_MS,
  INVOKE_TIMEOUT_OVERRIDES_MS,
  PUSH_FORWARD_ALLOWLIST,
  REMOTE_INVOKE_ALLOWLIST,
  createComposerDraftUnsupportedPeers,
  isValidComposerDraftBlobUrl,
  isValidComposerDraftSessionKey,
  parseComposerDraftChangedEvent,
  parseComposerDraftGetResult,
  parseComposerDraftMutateResult,
  parseComposerDraftMutation,
  parseComposerDraftRecord,
  shouldPreuploadComposerDraftAttachment,
  topicForPush,
} from '../index.js';

const VALID_BLOB = `cindy-media://blobs/${'a'.repeat(64)}.png`;

describe('composerDraft protocol', () => {
  it('registers invoke, push, timeout, and sessions topic routing', () => {
    expect(REMOTE_INVOKE_ALLOWLIST.has(COMPOSER_DRAFT_GET_CHANNEL)).toBe(true);
    expect(REMOTE_INVOKE_ALLOWLIST.has(COMPOSER_DRAFT_LIST_CHANNEL)).toBe(true);
    expect(REMOTE_INVOKE_ALLOWLIST.has(COMPOSER_DRAFT_MUTATE_CHANNEL)).toBe(true);
    expect(PUSH_FORWARD_ALLOWLIST.has(COMPOSER_DRAFT_CHANGED_CHANNEL)).toBe(true);
    expect(INVOKE_TIMEOUT_OVERRIDES_MS[COMPOSER_DRAFT_MUTATE_CHANNEL]).toBe(
      COMPOSER_DRAFT_MUTATE_TIMEOUT_MS,
    );
    expect(
      topicForPush(COMPOSER_DRAFT_CHANGED_CHANNEL, {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'setText',
        draft: null,
        revision: 1,
        updatedAt: 1000,
      }),
    ).toBe('sessions');
  });

  it('validates session keys and blob urls strictly', () => {
    expect(isValidComposerDraftSessionKey('__new__')).toBe(true);
    expect(isValidComposerDraftSessionKey('session-abc-123')).toBe(true);
    expect(isValidComposerDraftSessionKey('')).toBe(false);
    expect(isValidComposerDraftSessionKey('bot-group:123')).toBe(false);
    expect(isValidComposerDraftSessionKey('__internal')).toBe(false);
    expect(isValidComposerDraftSessionKey('bad\nkey')).toBe(false);
    expect(isValidComposerDraftBlobUrl(VALID_BLOB)).toBe(true);
    expect(isValidComposerDraftBlobUrl('cindy-media://blobs/short.png')).toBe(false);
    expect(isValidComposerDraftBlobUrl('file:///etc/passwd')).toBe(false);
  });

  it('applies preupload size policy for images vs non-image files', () => {
    expect(
      shouldPreuploadComposerDraftAttachment('image', COMPOSER_DRAFT_ATTACHMENT_PREUPLOAD_MAX_BYTES * 2),
    ).toBe(true);
    expect(
      shouldPreuploadComposerDraftAttachment('pdf', COMPOSER_DRAFT_ATTACHMENT_PREUPLOAD_MAX_BYTES),
    ).toBe(true);
    expect(
      shouldPreuploadComposerDraftAttachment('video', COMPOSER_DRAFT_ATTACHMENT_PREUPLOAD_MAX_BYTES + 1),
    ).toBe(false);
    expect(shouldPreuploadComposerDraftAttachment('file', -1)).toBe(false);
  });

  it('parses setText, addAttachment, removeAttachment, clear, and importLegacy mutations', () => {
    const setText = parseComposerDraftMutation({
      op: 'setText',
      sessionKey: '__new__',
      text: 'hello world',
      richDoc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello world' }] }] },
      baseRevision: 3,
      updatedAt: 1000,
      sourceDeviceId: 'dev-1',
    });
    expect(setText).toEqual({
      op: 'setText',
      sessionKey: '__new__',
      text: 'hello world',
      richDoc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello world' }] }] },
      baseRevision: 3,
      updatedAt: 1000,
      sourceDeviceId: 'dev-1',
    });

    const oversized = parseComposerDraftMutation({
      op: 'setText',
      sessionKey: '__new__',
      text: 'x'.repeat(COMPOSER_DRAFT_MAX_TEXT_BYTES / 2 + 1),
    });
    expect(oversized).toBeNull();

    const addAtt = parseComposerDraftMutation({
      op: 'addAttachment',
      sessionKey: 'sess-1',
      attachment: {
        id: 'att-1',
        name: 'shot.png',
        mimeType: 'image/png',
        size: 1234,
        ext: '.png',
        category: 'image',
        mediaUrl: VALID_BLOB,
      },
    });
    expect(addAtt?.op).toBe('addAttachment');

    const badAtt = parseComposerDraftMutation({
      op: 'addAttachment',
      sessionKey: 'sess-1',
      attachment: {
        id: 'att-1',
        name: 'shot.png',
        mimeType: 'image/png',
        size: 1234,
        ext: '.png',
        category: 'image',
      },
    });
    expect(badAtt).toBeNull();

    const removeAtt = parseComposerDraftMutation({
      op: 'removeAttachment',
      sessionKey: 'sess-1',
      attachmentId: 'att-1',
    });
    expect(removeAtt).toEqual({
      op: 'removeAttachment',
      sessionKey: 'sess-1',
      attachmentId: 'att-1',
    });

    const cleared = parseComposerDraftMutation({
      op: 'clear',
      sessionKey: '__new__',
      reason: 'sent',
      baseRevision: 5,
      updatedAt: 2000,
    });
    expect(cleared).toEqual({
      op: 'clear',
      sessionKey: '__new__',
      reason: 'sent',
      baseRevision: 5,
      updatedAt: 2000,
    });

    const legacy = parseComposerDraftMutation({
      op: 'importLegacy',
      entries: [
        { sessionKey: '__new__', text: 'old', updatedAt: 100 },
        { sessionKey: 'bad:key', text: 'skip', updatedAt: 100 },
      ],
    });
    expect(legacy).toEqual({
      op: 'importLegacy',
      entries: [{ sessionKey: '__new__', text: 'old', updatedAt: 100 }],
    });
  });

  it('round-trips records, get/mutate results, and changed events', () => {
    const draft = parseComposerDraftRecord({
      sessionKey: 'sess-1',
      text: 'hi',
      attachments: [
        {
          id: 'att-1',
          name: 'img.png',
          mimeType: 'image/png',
          size: 500,
          ext: '.png',
          category: 'image',
          mediaUrl: VALID_BLOB,
          cacheUrlShared: true,
          addedAt: 123,
        },
        {
          id: 'att-2',
          name: 'deploy.sh',
          mimeType: 'text/plain',
          size: 32,
          ext: '.sh',
          category: 'file',
          stagedPath: '/tmp/chat-attachment-cache/owner-a/abc.bin',
          stagedPathShared: true,
          cacheUrlShared: false,
          addedAt: 124,
        },
      ],
      revision: 4,
      updatedAt: 456,
    });
    expect(draft?.attachments).toHaveLength(2);
    expect(draft?.attachments[0]?.cacheUrlShared).toBe(true);
    expect(draft?.attachments[0]?.stagedPathShared).toBeUndefined();
    expect(draft?.attachments[1]?.stagedPathShared).toBe(true);
    expect(draft?.attachments[1]?.cacheUrlShared).toBeUndefined();
    expect(
      parseComposerDraftGetResult({ sessionKey: 'sess-1', draft, revision: 4, clearedAt: 100 }),
    ).toEqual({ sessionKey: 'sess-1', draft, revision: 4, clearedAt: 100 });
    expect(
      parseComposerDraftMutateResult({ applied: true, draft, revision: 4 }),
    ).toEqual({ applied: true, draft, revision: 4 });
    expect(
      parseComposerDraftChangedEvent({
        sessionKey: 'sess-1',
        op: 'addAttachment',
        draft,
        revision: 4,
        updatedAt: 456,
      }),
    ).toEqual({
      sessionKey: 'sess-1',
      op: 'addAttachment',
      draft,
      revision: 4,
      updatedAt: 456,
    });
  });

  it('round-trips image annotation strokes, crop marks, and image size while stripping invalid or non-image annotations', () => {
    const strokes = [
      { points: [{ x: 0.1, y: 0.2 }, { x: 0.4, y: 0.5 }] },
      { kind: 'text' as const, ink: 'blue' as const, size: 2 as const, text: 'mask', points: [{ x: 0.3, y: 0.3 }] },
      { kind: 'crop' as const, points: [{ x: 0.1, y: 0.1 }, { x: 0.8, y: 0.8 }] },
    ];
    const imageSize = { width: 1200, height: 800 };
    const mutation = parseComposerDraftMutation({
      op: 'addAttachment',
      sessionKey: 'sess-annot',
      attachment: {
        id: 'att-img',
        name: 'shot.png',
        mimeType: 'image/png',
        size: 1024,
        ext: '.png',
        category: 'image',
        mediaUrl: VALID_BLOB,
        annotationStrokes: [
          { kind: 'pen', ink: 'red', size: 1, points: [{ x: 0.1, y: 0.2 }, { x: 0.4, y: 0.5 }] },
          strokes[1],
          strokes[2],
        ],
        annotationImageSize: imageSize,
      },
    });
    expect(mutation).toMatchObject({
      op: 'addAttachment',
      attachment: {
        id: 'att-img',
        annotationStrokes: strokes,
        annotationImageSize: imageSize,
      },
    });

    const record = parseComposerDraftRecord({
      sessionKey: 'sess-annot',
      text: '',
      attachments: [
        {
          id: 'att-img',
          name: 'shot.png',
          mimeType: 'image/png',
          size: 1024,
          ext: '.png',
          category: 'image',
          mediaUrl: VALID_BLOB,
          annotationStrokes: strokes,
          annotationImageSize: imageSize,
          addedAt: 1000,
        },
        {
          id: 'att-pdf',
          name: 'doc.pdf',
          mimeType: 'application/pdf',
          size: 2048,
          ext: '.pdf',
          category: 'pdf',
          stagedPath: '/tmp/doc.pdf',
          annotationStrokes: strokes,
          annotationImageSize: imageSize,
          addedAt: 1001,
        },
        {
          id: 'att-bad-marks',
          name: 'shot2.png',
          mimeType: 'image/png',
          size: 512,
          ext: '.png',
          category: 'image',
          mediaUrl: VALID_BLOB,
          annotationStrokes: [{ kind: 'future-kind', points: [{ x: 0, y: 0 }] }],
          annotationImageSize: { width: -1, height: 0 },
          addedAt: 1002,
        },
      ],
      revision: 1,
      updatedAt: 1002,
    });
    expect(record?.attachments).toHaveLength(3);
    expect(record?.attachments[0]?.annotationStrokes).toEqual(strokes);
    expect(record?.attachments[0]?.annotationImageSize).toEqual(imageSize);
    expect(record?.attachments[1]?.annotationStrokes).toBeUndefined();
    expect(record?.attachments[1]?.annotationImageSize).toBeUndefined();
    expect(record?.attachments[2]?.annotationStrokes).toBeUndefined();
    expect(record?.attachments[2]?.annotationImageSize).toBeUndefined();
  });
});

describe('composer draft unsupported peer verdicts', () => {
  it('keeps a legacy peer verdict only within its TTL and peer epoch', () => {
    let now = 1_000;
    const peers = createComposerDraftUnsupportedPeers(() => now);
    peers.add('legacy-mac', 3);

    expect(peers.has('legacy-mac', 3)).toBe(true);
    now += COMPOSER_DRAFT_UNSUPPORTED_PEER_TTL_MS - 1;
    expect(peers.has('legacy-mac', 3)).toBe(true);
    expect(peers.has('legacy-mac', 4)).toBe(false);
    expect(peers.has('legacy-mac', 3)).toBe(false);

    peers.add('legacy-mac', 4);
    now += COMPOSER_DRAFT_UNSUPPORTED_PEER_TTL_MS;
    expect(peers.has('legacy-mac', 4)).toBe(false);
  });

  it('treats a verdict from the future as expired after a clock rollback', () => {
    let now = 50_000;
    const peers = createComposerDraftUnsupportedPeers(() => now);
    peers.add('legacy-mac');
    now = 10_000;
    expect(peers.has('legacy-mac')).toBe(false);
  });

  it('stays bounded by evicting the oldest verdicts first', () => {
    const peers = createComposerDraftUnsupportedPeers(() => 0);
    for (let index = 0; index < 300; index += 1) peers.add(`peer-${index}`);

    expect(peers.has('peer-0')).toBe(false);
    expect(peers.has('peer-43')).toBe(false);
    expect(peers.has('peer-44')).toBe(true);
    expect(peers.has('peer-299')).toBe(true);
  });

  it('parses optional browserComments on draft records and setBrowserComments mutations', () => {
    const blobUrl = `cindy-media://blobs/${'f'.repeat(64)}.png`;
    const sampleComment = {
      id: 'bc-1',
      sourcePageId: 'page-instance',
      markerNumber: 1,
      pageUrl: 'https://example.com/app',
      target: {
        kind: 'element' as const,
        point: { x: 100, y: 200 },
        viewport: { width: 1440, height: 900 },
        region: null,
        selectedText: null,
        immediate: false,
        targetTag: 'button',
        targetLabel: 'Submit',
        targetRole: 'button',
        targetSelector: '#submit',
        targetPath: 'html > body > button',
        nearbyText: 'Form',
        themeVariant: 'dark' as const,
        designBaseline: {
          styles: { color: 'rgb(0, 0, 0)' },
          editableText: 'Submit',
          provenance: { color: '.btn' },
        },
        markerNumber: 1,
      },
      comment: 'increase contrast',
      screenshot: {
        id: 'shot-1',
        name: 'browser-comment-1.png',
        mimeType: 'image/png',
        size: 1024,
        ext: '.png',
        category: 'image' as const,
        mediaUrl: blobUrl,
        base64: 'IGNORED_INLINE_DATA',
        addedAt: 1000,
      },
      styleChanges: [{ property: 'color', previousValue: 'rgb(0, 0, 0)', value: '#ffffff' }],
    };

    const parsedMutation = parseComposerDraftMutation({
      op: 'setBrowserComments',
      sessionKey: 'sess-bc',
      browserComments: [sampleComment],
      baseRevision: 1,
      updatedAt: 2000,
    });
    expect(parsedMutation).toMatchObject({
      op: 'setBrowserComments',
      sessionKey: 'sess-bc',
      baseRevision: 1,
      updatedAt: 2000,
    });
    if (parsedMutation?.op === 'setBrowserComments') {
      expect(parsedMutation.browserComments).toHaveLength(1);
      expect(parsedMutation.browserComments[0]?.sourcePageId).toBe('page-instance');
      expect(parsedMutation.browserComments[0]?.screenshot.mediaUrl).toBe(blobUrl);
      expect('base64' in parsedMutation.browserComments[0]!.screenshot).toBe(false);
    }

    const emptyMutation = parseComposerDraftMutation({
      op: 'setBrowserComments',
      sessionKey: 'sess-bc',
      browserComments: [],
    });
    expect(emptyMutation).toEqual({
      op: 'setBrowserComments',
      sessionKey: 'sess-bc',
      browserComments: [],
    });

    const recordWithNonBlobUrl = parseComposerDraftRecord({
      sessionKey: 'sess-bc',
      text: 'hello',
      attachments: [],
      browserComments: [
        {
          ...sampleComment,
          screenshot: {
            ...sampleComment.screenshot,
            mediaUrl: 'data:image/png;base64,AAAA',
          },
        },
      ],
      revision: 2,
      updatedAt: 3000,
    });
    expect(recordWithNonBlobUrl?.browserComments?.[0]?.sourcePageId).toBe('page-instance');
    expect(recordWithNonBlobUrl?.browserComments?.[0]?.screenshot.mediaUrl).toBeUndefined();

    const legacyRecord = parseComposerDraftRecord({
      sessionKey: 'sess-legacy',
      text: 'legacy',
      attachments: [],
      revision: 1,
      updatedAt: 1000,
    });
    expect(legacyRecord?.browserComments).toBeUndefined();

    expect(
      parseComposerDraftMutation({
        op: 'setBrowserComments',
        sessionKey: 'sess-bc',
        browserComments: [{ ...sampleComment, comment: 'x'.repeat(300_000) }],
      }),
    ).toBeNull();
  });
});
