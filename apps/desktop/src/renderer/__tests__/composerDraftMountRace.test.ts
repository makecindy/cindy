import { describe, it, expect, beforeEach } from 'vitest';
import type { JSONContent } from '@tiptap/core';

import {
  saveDraft,
  getDraft,
  clearDraft,
} from '@/lib/composerDraftStore';

const EMPTY_TIPTAP_DOC: JSONContent = {
  type: 'doc',
  content: [{ type: 'paragraph' }],
};

function makeTextDoc(text: string): JSONContent {
  return {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  };
}

function simulateOnUpdate(args: {
  storageKey: string | undefined;
  editorJson: JSONContent;
  isRestoring: boolean;
  hasHydrated: boolean;
}): boolean {
  if (args.isRestoring) return false;
  if (!args.hasHydrated) return false;
  const sk = args.storageKey;
  if (!sk) return false;
  const existing = getDraft(sk);
  saveDraft(sk, {
    text: args.editorJson,
    attachments: existing?.attachments ?? [],
  }, { silent: true });
  return true;
}

function simulateHydrationEffect(): { hydrated: boolean } {
  return { hydrated: true };
}

function simulateUnmountSnapshot(args: {
  storageKey: string | undefined;
  editorJson: JSONContent;
  editorIsEmpty: boolean;
}): boolean {
  const sk = args.storageKey;
  if (!sk) return false;
  const existing = getDraft(sk);
  if (args.editorIsEmpty && !existing) return false;
  saveDraft(sk, {
    text: args.editorJson,
    attachments: existing?.attachments ?? [],
  }, { silent: true });
  return true;
}

beforeEach(() => {
  clearDraft('LEAD-A');
  clearDraft('NORMAL-B');
  clearDraft('SETTINGS-A');
});

describe('composer draft mount-race (issue #40)', () => {
  it('修复后:Tiptap mount 初始 onUpdate 不能覆盖 store 里已有的草稿', () => {
    saveDraft('NORMAL-B', { text: makeTextDoc('hello'), attachments: [] });
    expect(getDraft('NORMAL-B')?.text).toEqual(makeTextDoc('hello'));

    let hasHydrated = false;
    const wroteOnInit = simulateOnUpdate({
      storageKey: 'NORMAL-B',
      editorJson: EMPTY_TIPTAP_DOC,
      isRestoring: false,
      hasHydrated,
    });
    expect(wroteOnInit).toBe(false);

    const { hydrated } = simulateHydrationEffect();
    hasHydrated = hydrated;
    expect(hasHydrated).toBe(true);

    expect(getDraft('NORMAL-B')?.text).toEqual(makeTextDoc('hello'));
  });

  it('反例守底:如果没有 hasHydrated 守卫,store 会被 mount 时空 doc 抹掉', () => {
    saveDraft('NORMAL-B', { text: makeTextDoc('hello'), attachments: [] });

    const wrote = simulateOnUpdate({
      storageKey: 'NORMAL-B',
      editorJson: EMPTY_TIPTAP_DOC,
      isRestoring: false,
      hasHydrated: true,
    });
    expect(wrote).toBe(true);

    expect(getDraft('NORMAL-B')?.text).toEqual(EMPTY_TIPTAP_DOC);
  });

  it('hydration 跑完后,用户真实按键能正常落盘 (避免修复过度)', () => {
    saveDraft('NORMAL-B', { text: makeTextDoc('hello'), attachments: [] });

    let hasHydrated = false;
    simulateOnUpdate({
      storageKey: 'NORMAL-B',
      editorJson: EMPTY_TIPTAP_DOC,
      isRestoring: false,
      hasHydrated,
    });
    hasHydrated = simulateHydrationEffect().hydrated;

    const wrote = simulateOnUpdate({
      storageKey: 'NORMAL-B',
      editorJson: makeTextDoc('hello!'),
      isRestoring: false,
      hasHydrated,
    });
    expect(wrote).toBe(true);
    expect(getDraft('NORMAL-B')?.text).toEqual(makeTextDoc('hello!'));
  });

  it('cross-session 切换:LEAD-A → NORMAL-B,B 的 store 不会被 A 的残留 editor 内容污染', () => {
    saveDraft('LEAD-A', { text: makeTextDoc('lead-text'), attachments: [] });
    saveDraft('NORMAL-B', { text: makeTextDoc('normal-text'), attachments: [] });

    let hasHydrated = false;
    const wroteOnInit = simulateOnUpdate({
      storageKey: 'NORMAL-B',
      editorJson: EMPTY_TIPTAP_DOC,
      isRestoring: false,
      hasHydrated,
    });
    expect(wroteOnInit).toBe(false);

    hasHydrated = simulateHydrationEffect().hydrated;

    expect(getDraft('LEAD-A')?.text).toEqual(makeTextDoc('lead-text'));
    expect(getDraft('NORMAL-B')?.text).toEqual(makeTextDoc('normal-text'));
  });

  it('切到 Settings 卸载 ChatInput 时,cleanup 会补写最后一版 editor 内容', () => {
    expect(getDraft('SETTINGS-A')).toBeUndefined();

    const wrote = simulateUnmountSnapshot({
      storageKey: 'SETTINGS-A',
      editorJson: makeTextDoc('settings draft'),
      editorIsEmpty: false,
    });

    expect(wrote).toBe(true);
    expect(getDraft('SETTINGS-A')?.text).toEqual(makeTextDoc('settings draft'));
  });
});
