// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { Schema } from '@tiptap/pm/model';
import { history, undo as pmUndo } from '@tiptap/pm/history';
import { EditorState, TextSelection, type Transaction } from '@tiptap/pm/state';
import type { VoiceInputRendererEvent } from '@cindy/voice-input-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  debug: vi.fn(),
  advise: vi.fn(),
  promptExpired: vi.fn(),
  translate: (key: string) => key,
  settings: { language: 'auto', refinementEnabled: true, autoDictionaryEnabled: true },
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: mocks.translate }) }));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: mocks.debug, info: vi.fn(), warn: vi.fn() }),
}));
vi.mock('@/lib/toast', () => ({ toast: { warning: vi.fn(), error: vi.fn() } }));
vi.mock('@/hooks/useCodexSessionExpiredPrompt', () => ({
  useCodexSessionExpiredPrompt: () => mocks.promptExpired,
  isCodexSessionExpiredError: () => false,
}));
vi.mock('@/hooks/useVoiceInputSettings', () => ({
  useVoiceInputSettings: () => ({ settings: mocks.settings }),
  adviseAndRecordVoiceInputDictionaryLearning: mocks.advise,
}));
vi.mock('@/hooks/useVoiceInputHistory', () => ({
  recordVoiceInputHistory: () => null,
  updateVoiceInputHistoryEntry: vi.fn(),
}));
vi.mock('@/hooks/useVoiceInputUsageStats', () => ({
  recordVoiceInputUsage: vi.fn(),
  recordVoiceInputRefinementUsage: vi.fn(),
}));
vi.mock('../workletUrl', () => ({ getVoiceInputWorkletUrl: () => '' }));
vi.mock('../eventScope', () => ({
  dispatchVoiceInputEvent: (
    event: VoiceInputRendererEvent,
    _getOwnedRunId: unknown,
    _pendingStart: unknown,
    handleEvent: (event: VoiceInputRendererEvent) => void,
  ) => handleEvent(event),
}));

import { useVoiceInput } from '../useVoiceInput';
import { createVoiceInputDraftPlugin } from '@/components/new-chat/VoiceInputDraftDecoration';

const baseline = '使用 Cloud Code。';
const schema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'text*' },
    text: {},
  },
});

function mountDictation(rawTranscriptText?: string) {
  let onEvent!: (event: VoiceInputRendererEvent) => void;
  vi.stubGlobal('electronAPI', {
    voiceInput: {
      onEvent: (listener: typeof onEvent) => {
        onEvent = listener;
        return vi.fn();
      },
      cancel: vi.fn().mockResolvedValue({ ok: true }),
    },
  });
  const draftPlugin = createVoiceInputDraftPlugin();
  let state = EditorState.create({
    doc: schema.node('doc', null, [schema.node('paragraph')]),
    plugins: [draftPlugin],
  });
  state = state.apply(
    state.tr.setMeta('voiceInputDraftDecoration', {
      text: baseline,
      source: 'stable',
      from: 1,
      to: 1,
      anchorLocked: true,
      caretState: 'processing',
    }),
  );
  const listeners = new Set<(payload: { transaction: Transaction }) => void>();
  const visibleTexts: string[] = [];
  const dispatch = (transaction: Transaction) => {
    state = state.apply(transaction);
    visibleTexts.push(state.doc.textContent + (draftPlugin.getState(state)?.text ?? ''));
    listeners.forEach((listener) => listener({ transaction }));
  };
  const editor = {
    get state() {
      return state;
    },
    view: {
      get state() {
        return state;
      },
      dispatch,
    },
    isDestroyed: false,
    commands: { focus: vi.fn() },
    on: (_event: string, listener: (payload: { transaction: Transaction }) => void) =>
      listeners.add(listener),
    off: (_event: string, listener: (payload: { transaction: Transaction }) => void) =>
      listeners.delete(listener),
  } as unknown as Editor;
  const hook = renderHook(() => useVoiceInput(editor, true));
  act(() =>
    onEvent({
      type: 'submitted',
      runId: 'run',
      text: baseline,
      segment: {
        id: 'segment',
        source: 'mic',
        status: 'submitted',
        text: baseline,
        basedOnText: rawTranscriptText,
        updatedAt: Date.now(),
      },
    }),
  );
  expect(state.doc.textContent).toBe(baseline);

  return {
    visibleTexts,
    text: () => state.doc.textContent,
    acceptRefinement() {
      state = state.apply(
        state.tr.setMeta('voiceInputDraftDecoration', {
          text: baseline,
          source: 'refinement',
          from: 1,
          to: baseline.length + 1,
          anchorLocked: true,
          caretState: 'processing',
        }),
      );
      act(() =>
        onEvent({
          type: 'refined',
          runId: 'run',
          text: baseline,
          segment: {
            id: 'segment',
            source: 'mic',
            status: 'refined',
            text: baseline,
            updatedAt: Date.now(),
          },
          range: {
            id: 'range',
            segmentIds: ['segment'],
            startOffset: 0,
            endOffset: baseline.length,
            userTouched: false,
          },
        }),
      );
    },
    unmount: hook.unmount,
    correct(replacement = 'Claude') {
      const transaction = state.tr.insertText(replacement, 4, 9);
      const undo = transaction.steps[0].invert(transaction.docs[0]);
      act(() => dispatch(transaction));
      return () => {
        act(() => dispatch(state.tr.step(undo)));
        expect(state.doc.textContent).toBe(baseline);
      };
    },
    clear() {
      act(() => dispatch(state.tr.delete(1, state.doc.content.size - 1)));
    },
    type(text: string) {
      act(() => dispatch(state.tr.insertText(text)));
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.advise.mockReset();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('in-app dictionary learning after undo', () => {
  it('keeps manual edits during late refinement and leaves both texts out of debug logs', () => {
    mocks.debug.mockClear();
    const dictation = mountDictation();
    dictation.correct('PersonalEdit');
    const edited = dictation.text();
    expect(edited).toContain('PersonalEdit');
    dictation.acceptRefinement();
    expect(dictation.text()).toBe(edited);
    const logs = JSON.stringify(mocks.debug.mock.calls);
    expect(logs).not.toContain(baseline);
    expect(logs).not.toContain('PersonalEdit');
    dictation.unmount();
  });

  it('keeps text-target dictionary learning clean after restoring raw ASR, then learns a real edit', () => {
    let onEvent!: (event: VoiceInputRendererEvent) => void;
    vi.stubGlobal('electronAPI', { voiceInput: {
      onEvent: (listener: typeof onEvent) => { onEvent = listener; return vi.fn(); },
      cancel: vi.fn().mockResolvedValue({ ok: true }),
    } });
    let text = '前文：';
    const textTarget = {
      getText: () => text,
      getSelection: () => ({ from: text.length, to: text.length }),
      replace: (range: { from: number; to: number }, replacement: string) => {
        text = text.slice(0, range.from) + replacement + text.slice(range.to);
        return { start: range.from, end: range.from + replacement.length };
      },
      focus: vi.fn(),
    };
    const hook = renderHook(() => useVoiceInput(null, true, undefined, { textTarget }));
    const raw = '使用 cloud code';
    const refined = '使用 Cloud Code。';
    act(() => onEvent({
      type: 'submitted', runId: 'run-field-undo', text: refined,
      segment: {
        id: 'segment-field-undo', source: 'mic', status: 'submitted', text: refined,
        basedOnText: raw, updatedAt: Date.now(),
      },
    }));
    expect(text).toBe('前文：' + refined);

    act(() => expect(hook.result.current.handleUndoKeyDown(new KeyboardEvent('keydown', {
      key: 'z', metaKey: true, cancelable: true,
    }))).toBe(true));
    expect(text).toBe('前文：' + raw);
    act(() => hook.result.current.inspectTextTargetValue(text));
    act(() => vi.advanceTimersByTime(15_000));
    expect(mocks.advise).not.toHaveBeenCalled();

    text = '前文：使用 Codex Code。';
    act(() => hook.result.current.inspectTextTargetValue(text));
    act(() => vi.advanceTimersByTime(15_000));
    expect(mocks.advise).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      source: 'in_app',
      rawTranscriptText: raw,
      beforeText: raw,
      afterText: '使用 Codex Code。',
    }));
    hook.unmount();
  });

  it('keeps pre-refined text visible on confirmation and retains the raw source for learning', () => {
    const raw = '呃使用 cloud code。';
    const dictation = mountDictation(raw);
    dictation.acceptRefinement();
    expect(dictation.visibleTexts.length).toBeGreaterThan(0);
    expect(dictation.visibleTexts.every((text) => text === baseline)).toBe(true);
    dictation.correct('Codex');
    act(() => vi.advanceTimersByTime(15_000));
    expect(mocks.advise).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        beforeText: baseline,
        rawTranscriptText: raw,
        afterText: '使用 Codex Code。',
      }),
    );
    dictation.unmount();
  });
  describe.each(['unchanged', 'undone correction'] as const)('clearing %s dictation', (source) => {
    it.each(['clear', 'unmount', 'timeout'] as const)(
      'does not learn unrelated new input on %s',
      (finish) => {
        const dictation = mountDictation();
        if (source === 'undone correction') dictation.correct()();
        dictation.clear();
        dictation.type('明天再讨论这个问题。');
        if (finish === 'timeout') act(() => vi.advanceTimersByTime(15_000));
        else dictation[finish]();
        expect(mocks.advise).not.toHaveBeenCalled();
        dictation.unmount();
        act(() => vi.advanceTimersByTime(15_000));
        expect(mocks.advise).not.toHaveBeenCalled();
      },
    );
  });

  it.each(['clear', 'unmount'] as const)('discards an undone correction before %s', (finish) => {
    const dictation = mountDictation();
    const undo = dictation.correct();
    expect(mocks.advise).not.toHaveBeenCalled();
    undo();
    dictation[finish]();
    act(() => vi.advanceTimersByTime(15_000));
    expect(mocks.advise).not.toHaveBeenCalled();
  });

  it('does not learn an undone correction when its old timeout elapses', () => {
    const dictation = mountDictation();
    const undo = dictation.correct();
    undo();
    act(() => vi.advanceTimersByTime(15_000));
    expect(mocks.advise).not.toHaveBeenCalled();
    dictation.unmount();
    expect(mocks.advise).not.toHaveBeenCalled();
  });

  it.each(['clear', 'unmount', 'timeout'] as const)(
    'learns a fresh correction after undo on %s',
    (finish) => {
      const dictation = mountDictation();
      const undo = dictation.correct();
      undo();
      dictation.correct('Codex');
      if (finish === 'timeout') act(() => vi.advanceTimersByTime(15_000));
      else dictation[finish]();
      expect(mocks.advise).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          beforeText: baseline,
          rawTranscriptText: baseline,
          afterText: '使用 Codex Code。',
        }),
      );
      dictation.unmount();
      act(() => vi.advanceTimersByTime(15_000));
      expect(mocks.advise).toHaveBeenCalledTimes(1);
    },
  );

  it('splits post-stop refinement into its own ProseMirror undo step without dirty dictionary learning', () => {
    let onEvent!: (event: VoiceInputRendererEvent) => void;
    vi.stubGlobal('electronAPI', {
      voiceInput: {
        onEvent: (listener: typeof onEvent) => {
          onEvent = listener;
          return vi.fn();
        },
        cancel: vi.fn().mockResolvedValue({ ok: true }),
      },
    });
    const draftPlugin = createVoiceInputDraftPlugin();
    let state = EditorState.create({
      doc: schema.node('doc', null, [schema.node('paragraph')]),
      plugins: [history(), draftPlugin],
    });
    const listeners = new Set<(payload: { transaction: Transaction }) => void>();
    const dispatch = (transaction: Transaction) => {
      state = state.apply(transaction);
      listeners.forEach((listener) => listener({ transaction }));
    };
    const editor = {
      get state() {
        return state;
      },
      view: {
        get state() {
          return state;
        },
        dispatch,
      },
      isDestroyed: false,
      commands: { focus: vi.fn() },
      on: (_event: string, listener: (payload: { transaction: Transaction }) => void) =>
        listeners.add(listener),
      off: (_event: string, listener: (payload: { transaction: Transaction }) => void) =>
        listeners.delete(listener),
    } as unknown as Editor;

    const hook = renderHook(() => useVoiceInput(editor, true));
    const raw = '呃使用 cloud code';
    const refined = '使用 Cloud Code。';
    act(() => {
      onEvent({
        type: 'submitted',
        runId: 'run-undo',
        text: raw,
        segment: { id: 'seg-1', source: 'mic', status: 'submitted', text: raw, updatedAt: Date.now() },
      });
    });
    expect(state.doc.textContent).toBe(raw);

    act(() => {
      onEvent({
        type: 'refined',
        runId: 'run-undo',
        text: refined,
        segment: { id: 'seg-1', source: 'mic', status: 'refined', text: refined, updatedAt: Date.now() },
        range: { id: 'range-1', segmentIds: ['seg-1'], startOffset: 0, endOffset: raw.length, userTouched: false },
      });
    });
    expect(state.doc.textContent).toBe(refined);

    act(() => {
      expect(pmUndo(state, dispatch)).toBe(true);
    });
    expect(state.doc.textContent).toBe(raw);
    act(() => vi.advanceTimersByTime(15_000));
    expect(mocks.advise).not.toHaveBeenCalled();

    act(() => {
      expect(pmUndo(state, dispatch)).toBe(true);
    });
    expect(state.doc.textContent).toBe('');
    hook.unmount();
  });

  it('supports two-step Cmd/Ctrl+Z on pre-refined pause confirmation via handleUndoKeyDown', () => {
    let onEvent!: (event: VoiceInputRendererEvent) => void;
    vi.stubGlobal('electronAPI', {
      voiceInput: {
        onEvent: (listener: typeof onEvent) => {
          onEvent = listener;
          return vi.fn();
        },
        cancel: vi.fn().mockResolvedValue({ ok: true }),
      },
    });
    const draftPlugin = createVoiceInputDraftPlugin();
    let state = EditorState.create({
      doc: schema.node('doc', null, [schema.node('paragraph')]),
      plugins: [history(), draftPlugin],
    });
    const listeners = new Set<(payload: { transaction: Transaction }) => void>();
    const dispatch = (transaction: Transaction) => {
      state = state.apply(transaction);
      listeners.forEach((listener) => listener({ transaction }));
    };
    const editor = {
      get state() {
        return state;
      },
      view: {
        get state() {
          return state;
        },
        dispatch,
      },
      isDestroyed: false,
      commands: { focus: vi.fn() },
      on: (_event: string, listener: (payload: { transaction: Transaction }) => void) =>
        listeners.add(listener),
      off: (_event: string, listener: (payload: { transaction: Transaction }) => void) =>
        listeners.delete(listener),
    } as unknown as Editor;

    const hook = renderHook(() => useVoiceInput(editor, true));
    const raw = '呃使用 cloud code。';
    const refined = '使用 Cloud Code。';
    act(() => {
      onEvent({
        type: 'submitted',
        runId: 'run-pre',
        text: refined,
        segment: {
          id: 'seg-pre',
          source: 'mic',
          status: 'submitted',
          text: refined,
          basedOnText: raw,
          updatedAt: Date.now(),
        },
      });
    });
    expect(state.doc.textContent).toBe(refined);
    expect(hook.result.current.canUndoRefinement).toBe(true);

    const undoEvent = new KeyboardEvent('keydown', {
      key: 'z',
      metaKey: true,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      cancelable: true,
    });
    const preventDefault = vi.spyOn(undoEvent, 'preventDefault');
    let handled = false;
    act(() => {
      handled = hook.result.current.handleUndoKeyDown(undoEvent);
    });
    expect(handled).toBe(true);
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(undoEvent.defaultPrevented).toBe(true);
    expect(state.doc.textContent).toBe(raw);
    act(() => vi.advanceTimersByTime(15_000));
    expect(mocks.advise).not.toHaveBeenCalled();

    act(() => {
      expect(pmUndo(state, dispatch)).toBe(true);
    });
    expect(state.doc.textContent).toBe('');
    hook.unmount();
  });

  it('restores selected editor text after undoing a pre-refined dictation twice', () => {
    let onEvent!: (event: VoiceInputRendererEvent) => void;
    vi.stubGlobal('electronAPI', { voiceInput: {
      onEvent: (listener: typeof onEvent) => { onEvent = listener; return vi.fn(); },
      cancel: vi.fn().mockResolvedValue({ ok: true }),
    } });
    const draftPlugin = createVoiceInputDraftPlugin();
    let state = EditorState.create({
      doc: schema.node('doc', null, [schema.node('paragraph', null, [schema.text('旧内容')])]),
      plugins: [history(), draftPlugin],
    });
    state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 1, 4)));
    const listeners = new Set<(payload: { transaction: Transaction }) => void>();
    const dispatch = (transaction: Transaction) => {
      state = state.apply(transaction);
      listeners.forEach((listener) => listener({ transaction }));
    };
    const editor = {
      get state() { return state; },
      view: { get state() { return state; }, dispatch },
      isDestroyed: false,
      commands: { focus: vi.fn() },
      on: (_event: string, listener: (payload: { transaction: Transaction }) => void) => listeners.add(listener),
      off: (_event: string, listener: (payload: { transaction: Transaction }) => void) => listeners.delete(listener),
    } as unknown as Editor;
    const hook = renderHook(() => useVoiceInput(editor, true));
    act(() => onEvent({
      type: 'submitted', runId: 'run-replace', text: '润色文本',
      segment: {
        id: 'seg-replace', source: 'mic', status: 'submitted', text: '润色文本',
        basedOnText: '识别原文', updatedAt: Date.now(),
      },
    }));
    expect(state.doc.textContent).toBe('润色文本');
    act(() => expect(hook.result.current.handleUndoKeyDown(new KeyboardEvent('keydown', {
      key: 'z',
      metaKey: true,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      cancelable: true,
    }))).toBe(true));
    expect(state.doc.textContent).toBe('识别原文');
    act(() => expect(pmUndo(state, dispatch)).toBe(true));
    expect(state.doc.textContent).toBe('旧内容');
    hook.unmount();
  });
});
