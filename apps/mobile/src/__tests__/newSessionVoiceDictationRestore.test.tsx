// @vitest-environment jsdom
import { act, createElement, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_NEW_SESSION_DRAFT, type NewSessionDraft } from '@/session/newSession';
import { createNewSessionDraftTextStore } from '@/session/newSessionDraftTextStore';
import { patchNewSessionDraft, restoreNewSessionDraft, setNewSessionFirstMessage } from '@/session/newSessionForm';
import {
  NEW_SESSION_VOICE_DICTATION_SCOPE,
  applyNewSessionVoiceDictation,
  useNewSessionVoiceDictationMarks,
  useNewSessionVoiceDictationStoreMarks,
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

describe('new-session draft text store isolation', () => {
  it('isolates typing and selection changes from the parent draft state while preserving recovery and dictation marks', () => {
    let parentRenders = 0;
    let childRenders = 0;
    let latestChildText = '';
    let latestChildSelection = { start: 0, end: 0 };
    const editRecoveredDraft = vi.fn();
    let api!: {
      type(text: string): void;
      patchTextOnly(text: string): void;
      patchWithSkill(text: string): void;
      select(start: number, end: number): void;
      restore(saved: NewSessionDraft): void;
      marked(): boolean;
      currentDraft(): NewSessionDraft;
      currentFirstMessage(): string;
    };

    function SubscribedComposer({ store }: { store: ReturnType<typeof createNewSessionDraftTextStore> }) {
      childRenders += 1;
      const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
      latestChildText = snapshot.text;
      latestChildSelection = snapshot.selection;
      return null;
    }

    function ParentScreen() {
      parentRenders += 1;
      const [draft, setDraft] = useState<NewSessionDraft>({ ...DEFAULT_NEW_SESSION_DRAFT, firstMessage: '' });
      const [store] = useState(() => createNewSessionDraftTextStore(draft.firstMessage));
      const firstMessageRef = useRef(draft.firstMessage);
      const firstMessageSelectionRef = useRef({ start: 0, end: 0 });
      const creatingRef = useRef(false);
      const voiceDictionaryLearningTrackerRef = useRef(null);
      const { marks, noteRestoredFirstMessage } = useNewSessionVoiceDictationStoreMarks(store);
      const editTarget = {
        firstMessageRef,
        creatingRef,
        editRecoveredDraft,
        voiceDictionaryLearningTrackerRef,
        setFirstMessage: store.setText,
        setDraft,
      };
      api = {
        type: (text) => setNewSessionFirstMessage(editTarget, text),
        patchTextOnly: (text) => patchNewSessionDraft(editTarget, { firstMessage: text }),
        patchWithSkill: (text) => patchNewSessionDraft(editTarget, {
          firstMessage: text,
          selectedSkill: { name: 'review', invocation: 'review', context: 'dev:pi:' },
        }),
        select: (start, end) => store.setSelection({ start, end }),
        restore: (saved) => {
          restoreNewSessionDraft(
            {
              userTouchedWorkspaceRef: { current: false },
              userTouchedRuntimeRef: { current: false },
              appliedPermissionMemoryRef: { current: false },
              runtimeActionSeqRef: { current: 0 },
              firstMessageRef,
              firstMessageSelectionRef,
              attachmentsRef: { current: [] },
              prePlanPermissionModeRef: { current: null },
              setRemoteAgentChoice: () => {},
              setPluginEngineChoice: () => {},
              setFirstMessage: store.setText,
              setFirstMessageSelection: store.setSelection,
              setAttachments: () => {},
              setPlanModeDraftOn: () => {},
              setDraft,
            },
            saved,
            [],
          );
          noteRestoredFirstMessage(saved);
        },
        marked: () => marks.has(NEW_SESSION_VOICE_DICTATION_SCOPE),
        currentDraft: () => draft,
        currentFirstMessage: () => firstMessageRef.current,
      };
      return createElement(SubscribedComposer, { store });
    }

    root = createRoot(document.createElement('div'));
    act(() => root!.render(createElement(ParentScreen)));
    expect(parentRenders).toBe(1);
    expect(childRenders).toBe(1);

    act(() => {
      api.type('h');
      api.type('he');
      api.type('hello');
      api.select(2, 5);
      api.patchTextOnly('hello world');
    });
    expect(parentRenders).toBe(1);
    expect(childRenders).toBeGreaterThan(1);
    expect(latestChildText).toBe('hello world');
    expect(latestChildSelection).toEqual({ start: 2, end: 5 });
    expect(api.currentFirstMessage()).toBe('hello world');
    expect(editRecoveredDraft).toHaveBeenLastCalledWith({ firstMessage: 'hello world', selectedSkill: undefined });

    act(() => api.patchWithSkill('/review check'));
    expect(parentRenders).toBe(2);
    expect(latestChildText).toBe('/review check');
    expect(api.currentDraft().selectedSkill?.name).toBe('review');

    act(() => api.restore(failedDraft(true)));
    expect(api.marked()).toBe(true);
    expect(latestChildText).toBe('ios F voice first message');
    const rendersAfterRestore = parentRenders;

    act(() => api.type('ios F voice first message, edited'));
    expect(parentRenders).toBe(rendersAfterRestore);
    expect(api.marked()).toBe(true);

    act(() => api.type(''));
    expect(parentRenders).toBe(rendersAfterRestore);
    expect(api.marked()).toBe(false);
  });
});

it('keeps text-only consumers still on selection changes but updates them on edits and restores', () => {
  const store = createNewSessionDraftTextStore('hello');
  const rendered: string[] = [];
  function TextOnly() {
    const text = useSyncExternalStore(store.subscribe, store.getText);
    rendered.push(text);
    return null;
  }
  root = createRoot(document.createElement('div'));
  act(() => root!.render(createElement(TextOnly)));
  act(() => store.setSelection({ start: 0, end: 3 }));
  act(() => store.setTextAndSelection('hello', { start: 3, end: 3 }));
  expect(rendered).toEqual(['hello']);
  expect(store.getSnapshot().selection).toEqual({ start: 3, end: 3 });
  act(() => store.setText('hey'));
  act(() => store.setTextAndSelection('restored', { start: 8, end: 8 }));
  expect(rendered).toEqual(['hello', 'hey', 'restored']);
});
