import { afterEach, describe, expect, it } from 'vitest';

import {
  discardDraft,
  getDraft,
  hasComposerVoiceDictation,
  plainTextToTiptapDoc,
  saveDraft,
} from '@/lib/composerDraftStore';

import {
  applyRefinementToSerializedText,
  applyVoiceResultToSerializedText,
  armDetachedVoiceDraftPersist,
  clearArmedDetachedVoiceDraft,
  editorOwnsSourceDraft,
  hasArmedDetachedVoiceDraft,
  mergeDetachedVoiceTextIntoDocument,
  resolveSourceOwnedComposerExtras,
  settleArmedDetachedVoiceDraft,
  voiceLocksCurrentComposer,
} from '../composerSendOwnership';

describe('editorOwnsSourceDraft', () => {
  it('is true while the reused editor still holds the source session document', () => {
    expect(
      editorOwnsSourceDraft({
        editorDestroyed: false,
        editorStorageKey: 'session-a',
        sourceStorageKey: 'session-a',
      }),
    ).toBe(true);
  });

  it('is false after restoreNextDraft has swapped the editor to another session', () => {
    expect(
      editorOwnsSourceDraft({
        editorDestroyed: false,
        editorStorageKey: 'session-b',
        sourceStorageKey: 'session-a',
      }),
    ).toBe(false);
  });

  it('is false when the editor has been destroyed', () => {
    expect(
      editorOwnsSourceDraft({
        editorDestroyed: true,
        editorStorageKey: 'session-a',
        sourceStorageKey: 'session-a',
      }),
    ).toBe(false);
  });

  it('treats a matching undefined key as still owned (draft composer before a session id exists)', () => {
    expect(
      editorOwnsSourceDraft({
        editorDestroyed: false,
        editorStorageKey: undefined,
        sourceStorageKey: undefined,
      }),
    ).toBe(true);
  });
});

describe('voiceLocksCurrentComposer', () => {
  it('locks only the session that started the in-flight voice run', () => {
    expect(
      voiceLocksCurrentComposer({
        isBusy: true,
        ownerStorageKey: 'session-a',
        currentStorageKey: 'session-a',
      }),
    ).toBe(true);
    expect(
      voiceLocksCurrentComposer({
        isBusy: true,
        ownerStorageKey: 'session-a',
        currentStorageKey: 'session-b',
      }),
    ).toBe(false);
  });

  it('does not lock after voice has settled', () => {
    expect(
      voiceLocksCurrentComposer({
        isBusy: false,
        ownerStorageKey: 'session-a',
        currentStorageKey: 'session-a',
      }),
    ).toBe(false);
  });
});

describe('applyRefinementToSerializedText', () => {
  it('replaces the last matching ASR span with the refined text', () => {
    expect(
      applyRefinementToSerializedText('prefix ASR draft ASR draft', 'ASR draft', 'Asr draft.'),
    ).toBe('prefix ASR draft Asr draft.');
  });

  it('leaves the payload unchanged when the ASR span is missing or identical', () => {
    expect(applyRefinementToSerializedText('hello', 'ASR', 'Hello.')).toBe('hello');
    expect(applyRefinementToSerializedText('hello', 'hello', 'hello')).toBe('hello');
    expect(applyRefinementToSerializedText('hello', '', 'Hello.')).toBe('hello');
  });
});

describe('applyVoiceResultToSerializedText', () => {
  it('appends submitted or refined text when the freeze happened before ASR landed', () => {
    expect(applyVoiceResultToSerializedText('typed prefix', 'asr draft', '')).toBe(
      'typed prefix\nasr draft',
    );
    expect(applyVoiceResultToSerializedText('typed prefix', 'asr draft', 'Asr draft.')).toBe(
      'typed prefix\nAsr draft.',
    );
  });

  it('replaces a submitted span that already made it into the freeze', () => {
    expect(applyVoiceResultToSerializedText('typed asr draft', 'asr draft', 'Asr draft.')).toBe(
      'typed Asr draft.',
    );
  });
});

describe('resolveSourceOwnedComposerExtras', () => {
  it('keeps live extras while the editor still belongs to the source session', () => {
    expect(
      resolveSourceOwnedComposerExtras({
        editorOwnsSource: true,
        liveAttachments: ['live-file'],
        liveComments: ['live-comment'],
        sourceAttachments: ['source-file'],
        sourceComments: ['source-comment'],
      }),
    ).toEqual({
      attachments: ['live-file'],
      comments: ['live-comment'],
    });
  });

  it('does not send the next session extras after restoreNextDraft', () => {
    expect(
      resolveSourceOwnedComposerExtras({
        editorOwnsSource: false,
        liveAttachments: ['session-b-file'],
        liveComments: ['session-b-comment'],
        sourceAttachments: ['session-a-file'],
        sourceComments: ['session-a-comment'],
      }),
    ).toEqual({
      attachments: ['session-a-file'],
      comments: ['session-a-comment'],
    });
  });
});

describe('mergeDetachedVoiceTextIntoDocument', () => {
  it('becomes the document when the source draft is empty or whitespace-only', () => {
    const expected = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello world.' }] }],
    };
    expect(mergeDetachedVoiceTextIntoDocument(null, '', 'Hello world.')).toEqual(expected);
    expect(
      mergeDetachedVoiceTextIntoDocument(
        { type: 'doc', content: [{ type: 'paragraph' }] },
        '',
        'Hello world.',
      ),
    ).toEqual(expected);
    expect(
      mergeDetachedVoiceTextIntoDocument(
        {
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [{ type: 'text', text: '  \t\u3000' }, { type: 'hardBreak' }],
            },
          ],
        },
        '',
        'Hello world.',
      ),
    ).toEqual(expected);
  });

  it('preserves chip-only drafts across file, pasted text, quote, and command nodes', () => {
    const cases = [
      {
        type: 'mentionChip',
        attrs: { kind: 'file', label: 'contract.docx', path: 'docs/contract.docx' },
      },
      {
        type: 'pastedTextChip',
        attrs: { text: 'long pasted content', display: '粘贴的文本(1800 字)' },
      },
      {
        type: 'composerQuote',
        attrs: { text: 'quoted snippet', sourcePath: 'src/app.ts', startLine: 1, endLine: 4 },
      },
      {
        type: 'commandChip',
        attrs: { name: 'review' },
      },
    ];

    for (const chip of cases) {
      const chipDoc = {
        type: 'doc',
        content: [{ type: 'paragraph', content: [chip] }],
      };
      expect(mergeDetachedVoiceTextIntoDocument(chipDoc, '', 'Summarize key points.')).toEqual({
        type: 'doc',
        content: [
          { type: 'paragraph', content: [chip] },
          { type: 'paragraph', content: [{ type: 'text', text: 'Summarize key points.' }] },
        ],
      });
    }
  });

  it('preserves chips when the draft only contains whitespace alongside chip nodes', () => {
    const fileChip = {
      type: 'mentionChip',
      attrs: { kind: 'file', label: 'spec.md', path: 'docs/spec.md' },
    };
    const pastedChip = {
      type: 'pastedTextChip',
      attrs: { text: 'a\nb\nc', display: '粘贴的文本(3 行)' },
    };
    const chipParagraph = {
      type: 'paragraph',
      content: [
        { type: 'text', text: '   ' },
        fileChip,
        { type: 'text', text: '\t\u3000' },
        pastedChip,
      ],
    };
    const whitespaceWithChips = {
      type: 'doc',
      content: [chipParagraph],
    };

    expect(mergeDetachedVoiceTextIntoDocument(whitespaceWithChips, '', 'Check both.')).toEqual({
      type: 'doc',
      content: [
        chipParagraph,
        { type: 'paragraph', content: [{ type: 'text', text: 'Check both.' }] },
      ],
    });
  });

  it('preserves an empty structured list block when merging detached voice text', () => {
    const emptyList = {
      type: 'bulletList',
      content: [{ type: 'listItem', content: [{ type: 'paragraph' }] }],
    };
    const emptyListDoc = {
      type: 'doc',
      content: [emptyList],
    };

    expect(mergeDetachedVoiceTextIntoDocument(emptyListDoc, '', 'Follow up item.')).toEqual({
      type: 'doc',
      content: [
        emptyList,
        { type: 'paragraph', content: [{ type: 'text', text: 'Follow up item.' }] },
      ],
    });
  });

  it('does not overwrite a paragraph containing both a chip and previousVoiceText', () => {
    const fileChip = {
      type: 'mentionChip',
      attrs: { kind: 'file', label: 'contract.docx', path: 'docs/contract.docx' },
    };
    const paragraphWithChip = {
      type: 'paragraph',
      content: [fileChip, { type: 'text', text: 'asr draft' }],
    };
    const sameParagraph = {
      type: 'doc',
      content: [paragraphWithChip],
    };

    expect(mergeDetachedVoiceTextIntoDocument(sameParagraph, 'asr draft', 'Asr draft.')).toEqual({
      type: 'doc',
      content: [
        paragraphWithChip,
        { type: 'paragraph', content: [{ type: 'text', text: 'Asr draft.' }] },
      ],
    });
  });

  it('replaces a trailing pure voice block while keeping earlier chip paragraphs intact', () => {
    const fileChip = {
      type: 'mentionChip',
      attrs: { kind: 'file', label: 'contract.docx', path: 'docs/contract.docx' },
    };
    const chipOnly = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [fileChip] }],
    };
    const withListening = mergeDetachedVoiceTextIntoDocument(chipOnly, '', 'asr draft');
    expect(mergeDetachedVoiceTextIntoDocument(withListening, 'asr draft', 'Asr draft.')).toEqual({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [fileChip] },
        { type: 'paragraph', content: [{ type: 'text', text: 'Asr draft.' }] },
      ],
    });
  });

  it('replaces a previously appended listening draft with the refined text', () => {
    const typed = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'typed' }] }],
    };
    const withListening = mergeDetachedVoiceTextIntoDocument(typed, '', 'asr draft');
    expect(mergeDetachedVoiceTextIntoDocument(withListening, 'asr draft', 'Asr draft.')).toEqual({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'typed' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'Asr draft.' }] },
      ],
    });
  });
});

describe('detached voice draft persist across unmount', () => {
  afterEach(() => {
    clearArmedDetachedVoiceDraft();
    discardDraft('__new_maker_draft__');
  });

  it('writes the listening draft immediately and upgrades it on settle', () => {
    armDetachedVoiceDraftPersist('__new_maker_draft__', 'asr draft');
    expect(getDraft('__new_maker_draft__')?.text).toEqual({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'asr draft' }] }],
    });
    settleArmedDetachedVoiceDraft('Asr draft.');
    expect(getDraft('__new_maker_draft__')?.text).toEqual({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Asr draft.' }] }],
    });
    expect(hasArmedDetachedVoiceDraft()).toBe(false);
  });

  it('preserves the built-in creator identity when detached voice text settles', () => {
    const intent = { name: 'cindy-plugin-creator', commandName: 'cindy-plugin-creator' };
    saveDraft('__new_maker_draft__', {
      text: plainTextToTiptapDoc('/cindy-plugin-creator Make a plugin'),
      attachments: [], builtInSkillIntent: intent,
    });
    armDetachedVoiceDraftPersist('__new_maker_draft__', 'asr draft');
    settleArmedDetachedVoiceDraft('Add a panel.');
    expect(getDraft('__new_maker_draft__')?.builtInSkillIntent).toEqual(intent);
    expect(getDraft('__new_maker_draft__')?.text).toEqual(
      plainTextToTiptapDoc('/cindy-plugin-creator Make a plugin\nAdd a panel.'),
    );
  });

  it('marks the source draft as dictated only when voice text actually lands', () => {
    armDetachedVoiceDraftPersist('__new_maker_draft__', '');
    settleArmedDetachedVoiceDraft('');
    expect(hasComposerVoiceDictation('__new_maker_draft__')).toBe(false);
    armDetachedVoiceDraftPersist('__new_maker_draft__', 'asr draft');
    expect(hasComposerVoiceDictation('__new_maker_draft__')).toBe(true);
    discardDraft('__new_maker_draft__');
    expect(hasComposerVoiceDictation('__new_maker_draft__')).toBe(false);
  });

  it('preserves chip-only drafts when detached voice text arms and settles', () => {
    const fileChip = {
      type: 'mentionChip',
      attrs: { kind: 'file', label: 'contract.docx', path: 'docs/contract.docx' },
    };
    const pastedChip = {
      type: 'pastedTextChip',
      attrs: { text: 'full contract text', display: '粘贴的文本(1800 字)' },
    };
    const chipOnlyDoc = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [fileChip, pastedChip] }],
    };
    saveDraft('__new_maker_draft__', {
      text: chipOnlyDoc,
      attachments: [],
    });
    armDetachedVoiceDraftPersist('__new_maker_draft__', 'asr draft');
    settleArmedDetachedVoiceDraft('Summarize key points.');
    expect(getDraft('__new_maker_draft__')?.text).toEqual({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [fileChip, pastedChip] },
        { type: 'paragraph', content: [{ type: 'text', text: 'Summarize key points.' }] },
      ],
    });
  });

  it('does not let another composer key settle the armed persist', () => {
    armDetachedVoiceDraftPersist('__new_maker_draft__', 'asr draft');
    expect(hasArmedDetachedVoiceDraft('session-b')).toBe(false);
    expect(hasArmedDetachedVoiceDraft('__new_maker_draft__')).toBe(true);
  });
});
