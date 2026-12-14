import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { JSONContent } from '@tiptap/core';

import { createComposerDraftSaveScheduler } from '@/lib/composerDraftSaveScheduler';
import { getDraft, saveDraft } from '@/lib/composerDraftStore';

const chatInputSource = readFileSync(
  resolve(__dirname, '..', '..', 'components', 'new-chat', 'ChatInput.tsx'),
  'utf8',
).replace(/\r\n?/g, '\n');

describe('ChatInput scheduled draft-save session-switch guard', () => {
  it('pins the production guard in onUpdate so this regression test cannot silently drift from ChatInput.tsx', () => {
    const scheduledSaveBlock = extractBetween(
      chatInputSource,
      'const sk = storageKeyForDraftRef.current;',
      '      });\n      scheduleCaretScroll(ed);',
    );

    expect(scheduledSaveBlock).toContain('draftSaveSchedulerRef.current?.schedule(() => {');
    expect(scheduledSaveBlock).toContain('if (storageKeyForDraftRef.current !== sk) return;');
    expect(scheduledSaveBlock).toContain('text: ed.getJSON(),');
    const scheduleCallbackStart = scheduledSaveBlock.indexOf(
      'draftSaveSchedulerRef.current?.schedule(() => {',
    );
    const callbackBody = scheduledSaveBlock.slice(scheduleCallbackStart);
    expect(callbackBody.indexOf('storageKeyForDraftRef.current !== sk')).toBeLessThan(
      callbackBody.indexOf('ed.getJSON()'),
    );
  });

  it('does not corrupt the old session draft when the debounce timer fires after a session switch completed mid-flight (voice-input stop/refine/send race)', () => {
    const timers: Array<() => void> = [];
    const scheduler = createComposerDraftSaveScheduler({
      setTimer: (callback) => {
        timers.push(callback);
        return timers.length;
      },
      clearTimer: () => undefined,
    });

    const oldKey = 'session-switch-guard-old';
    const newKey = 'session-switch-guard-new';
    const oldFinalDoc: JSONContent = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'old session final text' }] }],
    };
    const newSessionDoc: JSONContent = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'next session draft' }] }],
    };

    const editorDoc = { current: oldFinalDoc };
    const storageKeyForDraftRef = { current: oldKey as string | undefined };

    saveDraft(oldKey, { text: oldFinalDoc, attachments: [], quotes: [], browserComments: [] });
    saveDraft(newKey, { text: newSessionDoc, attachments: [], quotes: [], browserComments: [] });

    const sk = storageKeyForDraftRef.current;
    expect(sk).toBe(oldKey);
    scheduler.schedule(() => {
      if (storageKeyForDraftRef.current !== sk) return;
      const existing = getDraft(sk!);
      saveDraft(
        sk!,
        {
          text: editorDoc.current,
          attachments: existing?.attachments ?? [],
          quotes: existing?.quotes ?? [],
          browserComments: existing?.browserComments ?? [],
        },
        { silent: true },
      );
    });
    expect(timers).toHaveLength(1);

    editorDoc.current = newSessionDoc;
    storageKeyForDraftRef.current = newKey;

    timers[0]?.();

    expect(getDraft(oldKey)?.text).toEqual(oldFinalDoc);
    expect(getDraft(newKey)?.text).toEqual(newSessionDoc);
  });

  it('still saves normally when the debounce timer fires before any session switch', () => {
    const timers: Array<() => void> = [];
    const scheduler = createComposerDraftSaveScheduler({
      setTimer: (callback) => {
        timers.push(callback);
        return timers.length;
      },
      clearTimer: () => undefined,
    });

    const key = 'session-switch-guard-no-race';
    const typedDoc: JSONContent = {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'typed while still on this session' }] },
      ],
    };
    const editorDoc = { current: typedDoc };
    const storageKeyForDraftRef = { current: key as string | undefined };

    const sk = storageKeyForDraftRef.current;
    scheduler.schedule(() => {
      if (storageKeyForDraftRef.current !== sk) return;
      const existing = getDraft(sk!);
      saveDraft(
        sk!,
        {
          text: editorDoc.current,
          attachments: existing?.attachments ?? [],
          quotes: existing?.quotes ?? [],
          browserComments: existing?.browserComments ?? [],
        },
        { silent: true },
      );
    });
    timers[0]?.();

    expect(getDraft(key)?.text).toEqual(typedDoc);
  });
});

function extractBetween(source: string, startNeedle: string, endNeedle: string): string {
  const start = source.indexOf(startNeedle);
  const end = source.indexOf(endNeedle, start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}
