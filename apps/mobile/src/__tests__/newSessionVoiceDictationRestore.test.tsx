// @vitest-environment jsdom
import { act, createElement, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { DEFAULT_NEW_SESSION_DRAFT, type NewSessionDraft } from '@/session/newSession';
import {
  NEW_SESSION_VOICE_DICTATION_SCOPE,
  applyNewSessionVoiceDictation,
  useNewSessionVoiceDictationMarks,
} from '@/session/useNewSessionVoiceDictation';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; });

interface Harness {
  draft: NewSessionDraft;
  marked(): boolean;
  setFirstMessage(text: string): void;
  restore(saved: NewSessionDraft): void;
}

function mount(restoredOnMount: NewSessionDraft | null): Harness {
  const harness = {} as Harness;
  function Page() {
    const [draft, setDraft] = useState<NewSessionDraft>({ ...DEFAULT_NEW_SESSION_DRAFT, firstMessage: '' });
    const { marks, noteRestoredFirstMessage } = useNewSessionVoiceDictationMarks(draft.firstMessage);
    const restore = (saved: NewSessionDraft) => {
      setDraft(saved);
      noteRestoredFirstMessage(saved);
    };
    useEffect(() => {
      if (restoredOnMount) restore(restoredOnMount);
    }, []);
    harness.draft = draft;
    harness.marked = () => marks.has(NEW_SESSION_VOICE_DICTATION_SCOPE);
    harness.setFirstMessage = (text) => setDraft((current) => ({ ...current, firstMessage: text }));
    harness.restore = restore;
    return null;
  }
  root = createRoot(document.createElement('div'));
  act(() => root!.render(createElement(Page)));
  return harness;
}

const failedDraft = (voiceDictation: boolean): NewSessionDraft => ({
  ...DEFAULT_NEW_SESSION_DRAFT,
  firstMessage: 'ios F voice first message',
  ...(voiceDictation ? { voiceDictation: true as const } : {}),
});

describe('new-task voice dictation marker after a failed creation', () => {
  it('re-marks a restored dictated first message so the resend carries voiceDictation', () => {
    const page = mount(failedDraft(true));
    expect(page.draft.firstMessage).toBe('ios F voice first message');
    expect(page.marked()).toBe(true);
    expect(applyNewSessionVoiceDictation(page.draft, page.marked()).voiceDictation).toBe(true);

    act(() => page.setFirstMessage('ios F voice first message, edited'));
    expect(page.marked()).toBe(true);
    act(() => page.setFirstMessage(''));
    expect(page.marked()).toBe(false);
    act(() => page.setFirstMessage('typed again'));
    expect(page.marked()).toBe(false);
    expect('voiceDictation' in applyNewSessionVoiceDictation(page.draft, page.marked())).toBe(false);
  });

  it('keeps a restored typed first message unmarked and drops an older marker', () => {
    const page = mount(failedDraft(false));
    expect(page.marked()).toBe(false);
    expect('voiceDictation' in applyNewSessionVoiceDictation(page.draft, page.marked())).toBe(false);

    act(() => page.restore(failedDraft(true)));
    expect(page.marked()).toBe(true);
    act(() => page.restore({ ...failedDraft(false), firstMessage: 'another typed message' }));
    expect(page.marked()).toBe(false);
  });

  it('marks a restore even when the composer already shows the same text', () => {
    const page = mount(null);
    act(() => page.setFirstMessage('ios F voice first message'));
    expect(page.marked()).toBe(false);
    act(() => page.restore(failedDraft(true)));
    expect(page.marked()).toBe(true);
  });
});
