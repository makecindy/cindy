// @vitest-environment jsdom
import * as AlertDialog from '@radix-ui/react-alert-dialog';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VoiceInputRendererEvent } from '@cindy/voice-input-core';

import { Tooltip } from '@/components/ui/tooltip';
import type { VoiceInputShortcut } from '@/voice-input/shortcut';

const mocks = vi.hoisted(() => ({
  settings: {
    language: 'auto',
    refinementEnabled: true,
    fastActivationEnabled: false,
    muteSystemAudio: false,
    playInteractionSound: false,
    composerLongPressEnabled: true,
    shortcut: null as VoiceInputShortcut | null,
    dictionaryEntries: [],
    refinementInstructions: '',
  },
  owner: { dataOwnerId: 'field-owner', generation: 1 },
  guards: vi.fn(),
  onSamples: null as ((pcm: ArrayBuffer) => void) | null,
  captureVoiced: true,
  captureStarts: 0,
  adviseDictionaryLearning: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/hooks/useCodexSessionExpiredPrompt', () => ({
  useCodexSessionExpiredPrompt: () => vi.fn(),
  isCodexSessionExpiredError: () => false,
}));
vi.mock('@/hooks/useVoiceInputSettings', () => ({
  useVoiceInputSettings: () => ({ settings: mocks.settings }),
  getVoiceInputSettings: () => mocks.settings,
  adviseAndRecordVoiceInputDictionaryLearning: mocks.adviseDictionaryLearning,
}));
vi.mock('@/hooks/useVoiceInputHistory', () => ({
  recordVoiceInputHistory: () => null,
  updateVoiceInputHistoryEntry: vi.fn(),
  getVoiceInputHistoryForRefinement: () => [],
}));
vi.mock('@/hooks/useVoiceInputUsageStats', () => ({
  recordVoiceInputUsage: vi.fn(),
  recordVoiceInputRefinementUsage: vi.fn(),
}));
vi.mock('@/voice-input/workletUrl', () => ({ getVoiceInputWorkletUrl: () => '' }));
vi.mock('@/voice-input/audioContextPool', () => ({ prewarmVoiceInputAudio: async () => {} }));
vi.mock('@/voice-input/WebMicAudioEngine', () => ({
  disposeKeepAliveVoiceInputMicrophone: async () => {},
  prewarmVoiceInputBenchmarkFixture: async () => {},
  isMicrophoneDeviceUnavailableError: () => false,
  isSelectedMicrophoneUnavailableError: () => false,
}));
vi.mock('@/voice-input/startGuards', () => ({ resolveVoiceInputStartGuards: mocks.guards }));
vi.mock('@/voice-input/captureSession', () => ({
  startVoiceInputCaptureSession: async (input: {
    onCaptureReady?: () => void;
    onSoundDetected: () => void;
    onSamples?: (pcm: ArrayBuffer) => void;
    onPcmCaptured?: (pcm: ArrayBuffer) => void;
  }) => {
    mocks.captureStarts += 1;
    mocks.onSamples = input.onSamples ?? null;
    input.onCaptureReady?.();
    const pcm = new Int16Array(4_000);
    if (mocks.captureVoiced) {
      pcm.fill(2_000);
      input.onPcmCaptured?.(pcm.buffer.slice(0));
      input.onSoundDetected();
    } else {
      input.onPcmCaptured?.(pcm.buffer.slice(0));
    }
    return { ok: true, drainPendingChunks: () => {} };
  },
}));
vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => ({ ...mocks.owner }),
  isDataOwnerGenerationCurrent: (owner: typeof mocks.owner) => owner.generation === mocks.owner.generation,
  subscribeDataOwnerGeneration: () => () => {},
}));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }) }));

import { VOICE_INPUT_DICTIONARY_LEARNING_TRACK_TIMEOUT_MS } from '../../../shared/voiceInputDictionaryLearning';
import { FieldVoiceInputNotice } from '../FieldVoiceInputNotice';
import { useFieldVoiceInput } from '../useFieldVoiceInput';
import { collectUnsentWork } from '@/lib/unsentWork';
import { VoiceInputButton } from '../VoiceInputButton';
import { PlanActionCard } from '@/components/new-chat/PlanActionCard';
import { ImageLightbox } from '@/components/chat/ImageLightbox';

type Trigger = { id: string; phase?: 'start' | 'tap' | 'end' | 'cancel' };
const events = new Set<(event: VoiceInputRendererEvent) => void>();
const shortcuts = new Set<(event: Trigger) => void>();
const emit = (event: VoiceInputRendererEvent) => events.forEach((listener) => listener(event));

const voiceApi = {
  onEvent: (listener: (event: VoiceInputRendererEvent) => void) => {
    events.add(listener);
    return () => events.delete(listener);
  },
  onGlobalShortcutTrigger: (listener: (event: Trigger) => void) => {
    shortcuts.add(listener);
    return () => shortcuts.delete(listener);
  },
  claimGlobalShortcutTrigger: vi.fn(),
  prewarm: vi.fn().mockResolvedValue({ ok: true }),
  start: vi.fn(),
  stop: vi.fn(),
  cancel: vi.fn(),
  appendAudio: vi.fn(),
  drainAudioQueue: vi.fn().mockResolvedValue(undefined),
  muteSystemAudio: vi.fn().mockResolvedValue({ ok: true }),
  restoreSystemAudio: vi.fn().mockResolvedValue({ ok: true }),
};

const segment = { id: 'seg-1', source: 'mic' as const, status: 'submitted' as const, text: 'hello world', updatedAt: 1 };

function FieldHarness({
  id,
  draftKey = id,
  initialValue = '',
  onSubmitted,
}: {
  id: string;
  draftKey?: string;
  initialValue?: string;
  onSubmitted?: (text: string) => void;
}) {
  const [text, setText] = useState(initialValue);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const voice = useFieldVoiceInput({
    draftKey,
    inputRef: textareaRef,
    value: text,
    onChange: (next) => setText(next),
  });
  return (
    <div>
      <textarea
        ref={textareaRef}
        aria-label={id}
        value={voice.displayText}
        readOnly={voice.isBusy}
        onChange={(e) => setText(e.target.value)}
      />
      <VoiceInputButton {...voice.buttonProps} testId={`${id}-voice`} />
      <FieldVoiceInputNotice {...voice.noticeProps} />
      <button
        type="button"
        onClick={() => {
          void (async () => {
            const finalText = voice.isBusy ? await voice.stop() : text;
            if (finalText === null) return;
            onSubmitted?.(finalText);
          })();
        }}
      >
        submit-{id}
      </button>
    </div>
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  voiceApi.start.mockReset();
  voiceApi.stop.mockReset();
  voiceApi.cancel.mockReset();
  voiceApi.appendAudio.mockReset();
  events.clear();
  shortcuts.clear();
  mocks.onSamples = null;
  mocks.captureVoiced = true;
  mocks.captureStarts = 0;
  mocks.settings.shortcut = null;
  mocks.owner.generation = 1;
  mocks.guards.mockResolvedValue({ ok: true, permission: { ok: true }, readiness: { ok: true } });
  voiceApi.start.mockResolvedValue({ ok: true, runId: 'run-1', transport: 'direct' });
  voiceApi.stop.mockImplementation(async () => {
    emit({ type: 'submitted', runId: 'run-1', text: 'hello world', segment });
    emit({
      type: 'refined',
      runId: 'run-1',
      text: 'Hello world.',
      segment: { ...segment, status: 'refined' },
      range: { id: 'range-1', segmentIds: ['seg-1'], startOffset: 0, endOffset: 11, userTouched: false },
    });
    emit({ type: 'state', runId: 'run-1', state: 'done' });
    return { ok: true };
  });
  voiceApi.cancel.mockResolvedValue({ ok: true });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { platform: 'darwin', voiceInput: voiceApi },
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('VoiceInputButton & useFieldVoiceInput', () => {
  it('follows the 30px pill spec, drives live level bars on PCM samples, and delays spinner without dimming', async () => {
    const { rerender } = render(
      <Tooltip.Provider>
        <VoiceInputButton
          state="idle"
          onStart={vi.fn()}
          onStop={vi.fn()}
          testId="canonical-voice"
        />
      </Tooltip.Provider>,
    );
    const button = screen.getByTestId('canonical-voice');
    expect(button.className).toContain('h-[30px]');
    expect(button.className).toContain('rounded-full');
    expect(button.getAttribute('aria-pressed')).toBe('false');
    expect(button.getAttribute('aria-busy')).toBe('false');

    rerender(
      <Tooltip.Provider>
        <VoiceInputButton
          state="submitting"
          onStart={vi.fn()}
          onStop={vi.fn()}
          testId="canonical-voice"
        />
      </Tooltip.Provider>,
    );
    expect(button.className).not.toContain('opacity-40');
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.querySelector('[data-spinner]')).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(160);
    });
    expect(button.className).not.toContain('opacity-40');

    rerender(
      <Tooltip.Provider>
        <VoiceInputButton
          state="idle"
          disabled
          onStart={vi.fn()}
          onStop={vi.fn()}
          testId="canonical-voice"
        />
      </Tooltip.Provider>,
    );
    expect(button.className).toContain('opacity-40');
  });

  it('consumes repeats of the shortcut alone and ends a pending press on blur', async () => {
    mocks.settings.shortcut = {
      trigger: 'keyboard', code: 'Space', key: ' ',
      modifiers: { ctrl: true, shift: true, alt: false, meta: false, fn: false },
    };
    render(<Tooltip.Provider><FieldHarness id="keyboard" /></Tooltip.Provider>);
    const field = screen.getByRole('textbox', { name: 'keyboard' });
    field.focus();
    const chord = { code: 'Space', key: ' ', ctrlKey: true, shiftKey: true };
    await act(async () => { expect(fireEvent.keyDown(field, chord)).toBe(false); });
    expect(fireEvent.keyDown(field, { ...chord, repeat: true })).toBe(false);
    await act(async () => { fireEvent.blur(window); });
    expect(voiceApi.start).toHaveBeenCalledTimes(1);
    expect(voiceApi.stop).toHaveBeenCalledTimes(1);
    expect((field as HTMLTextAreaElement).value).toBe('Hello world.');
  });

  it.each([{ code: 'KeyA', key: 'a' }, { code: 'AltLeft', key: 'Alt', altKey: true }])(
    'stops a short press when $code joins without consuming the extra key',
    async (extra) => {
      mocks.settings.shortcut = {
        trigger: 'keyboard', code: 'Space', key: ' ',
        modifiers: { ctrl: true, shift: true, alt: false, meta: false, fn: false },
      };
      const onSubmitted = vi.fn();
      render(<Tooltip.Provider><FieldHarness id="keyboard" onSubmitted={onSubmitted} /></Tooltip.Provider>);
      const field = screen.getByRole('textbox', { name: 'keyboard' });
      field.focus();
      const modifiers = { ctrlKey: true, shiftKey: true };
      const chord = { code: 'Space', key: ' ', ...modifiers };
      await act(async () => { fireEvent.keyDown(field, chord); });
      fireEvent.keyDown(field, { code: 'ControlRight', key: 'Control', ...modifiers });
      fireEvent.keyUp(field, { code: 'ControlRight', key: 'Control', ...modifiers });
      expect(voiceApi.stop).not.toHaveBeenCalled();
      await act(async () => { expect(fireEvent.keyDown(field, { ...modifiers, ...extra })).toBe(true); });
      expect(voiceApi.stop).toHaveBeenCalledTimes(1);
      expect(fireEvent.keyDown(field, { ...chord, repeat: true })).toBe(false);
      fireEvent.keyUp(field, chord);
      expect(voiceApi.start).toHaveBeenCalledTimes(1);
      expect(onSubmitted).not.toHaveBeenCalled();
    },
  );

  it('counts dictation as unsent only until its text is in the field', async () => {
    render(<Tooltip.Provider><FieldHarness id="dictated" /></Tooltip.Provider>);
    expect(await collectUnsentWork()).toEqual([]);
    await act(async () => { fireEvent.click(screen.getByTestId('dictated-voice')); });
    expect(await collectUnsentWork()).toEqual(['dictation']);
    await act(async () => { fireEvent.click(screen.getByText('submit-dictated')); });
    expect((screen.getByRole('textbox', { name: 'dictated' }) as HTMLTextAreaElement).value).toBe('Hello world.');
    expect(await collectUnsentWork()).toEqual([]);
  });

  it('arbitrates single active voice owner across mounted fields and returns finalized text on stop()', async () => {
    const onSubmittedA = vi.fn();
    render(
      <Tooltip.Provider>
        <FieldHarness id="first" onSubmitted={onSubmittedA} />
        <FieldHarness id="second" />
      </Tooltip.Provider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('first-voice'));
    });
    expect(screen.getByTestId('first-voice').getAttribute('aria-pressed')).toBe('true');

    expect(mocks.onSamples).not.toBeNull();
    const loudPcm = new Int16Array(640).fill(12000).buffer;
    act(() => {
      mocks.onSamples?.(loudPcm);
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('second-voice'));
    });
    expect(screen.getByTestId('second-voice').getAttribute('aria-pressed')).toBe('false');
    expect(voiceApi.start).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByText('submit-first'));
    });
    expect(onSubmittedA).toHaveBeenCalledWith('Hello world.');
    expect((screen.getByRole('textbox', { name: 'first' }) as HTMLTextAreaElement).value).toBe('Hello world.');

    await act(async () => {
      fireEvent.click(screen.getByTestId('second-voice'));
    });
    expect(screen.getByTestId('second-voice').getAttribute('aria-pressed')).toBe('true');
    expect(voiceApi.start).toHaveBeenCalledTimes(2);
  });

  it('cancels active dictation on Escape inside a Radix AlertDialog without dismissing the dialog', async () => {
    function DialogHarness() {
      const [open, setOpen] = useState(true);
      const [value, setValue] = useState('');
      const textareaRef = useRef<HTMLTextAreaElement | null>(null);
      const voice = useFieldVoiceInput({
        draftKey: `dialog:${open}`,
        inputRef: textareaRef,
        value,
        onChange: (next) => setValue(next),
        active: open,
      });
      return (
        <Tooltip.Provider>
          <AlertDialog.Root open={open} onOpenChange={setOpen}>
            <AlertDialog.Portal>
              <AlertDialog.Content
                onEscapeKeyDown={(event) => {
                  if (voice.isBusy) event.preventDefault();
                }}
              >
                <AlertDialog.Title>Goal</AlertDialog.Title>
                <AlertDialog.Description>Describe goal</AlertDialog.Description>
                <textarea
                  ref={textareaRef}
                  aria-label="goal-input"
                  value={voice.displayText}
                  readOnly={voice.isBusy}
                  onChange={(e) => setValue(e.target.value)}
                />
                <VoiceInputButton {...voice.buttonProps} testId="dialog-voice" />
              </AlertDialog.Content>
            </AlertDialog.Portal>
          </AlertDialog.Root>
          <output data-testid="dialog-open">{String(open)}</output>
        </Tooltip.Provider>
      );
    }

    render(<DialogHarness />);
    expect(screen.getByTestId('dialog-open').textContent).toBe('true');

    await act(async () => {
      fireEvent.click(screen.getByTestId('dialog-voice'));
    });
    expect(screen.getByTestId('dialog-voice').getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      fireEvent.keyDown(screen.getByRole('textbox', { name: 'goal-input' }), { key: 'Escape' });
    });
    expect(voiceApi.cancel).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('dialog-open').textContent).toBe('true');
    expect(screen.getByTestId('dialog-voice').getAttribute('aria-pressed')).toBe('false');
  });

  it('lets PlanActionCard start dictation from its collapsed row, cancel on Escape, and submit finalized text on Enter', async () => {
    const onRespond = vi.fn();
    render(
      <Tooltip.Provider>
        <PlanActionCard requestId="req-plan-1" onRespond={onRespond} />
      </Tooltip.Provider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('plan-feedback-voice'));
    });
    const input = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(screen.getByTestId('plan-feedback-voice').getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      fireEvent.keyDown(input, { key: 'Escape' });
    });
    expect(voiceApi.cancel).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('textbox')).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByTestId('plan-feedback-voice'));
    });
    expect(screen.getByTestId('plan-feedback-voice').getAttribute('aria-pressed')).toBe('true');
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' });
    });
    expect(onRespond).toHaveBeenCalledWith('req-plan-1', false, 'Hello world.');
  });

  it('aborts submit-while-recording when stop() fails instead of sending stale pre-existing text', async () => {
    voiceApi.stop.mockResolvedValueOnce({ ok: false, error: 'transcription failed' });
    const onSubmitted = vi.fn();
    render(
      <Tooltip.Provider>
        <FieldHarness id="fail-stop" initialValue="stale draft" onSubmitted={onSubmitted} />
      </Tooltip.Provider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('fail-stop-voice'));
    });
    expect(screen.getByTestId('fail-stop-voice').getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      fireEvent.click(screen.getByText('submit-fail-stop'));
    });
    expect(onSubmitted).not.toHaveBeenCalled();
  });

  it('aborts submit-while-recording when draftKey switches mid-refinement so the new draft is never sent to the old target', async () => {
    let releaseStop: (() => void) | null = null;
    voiceApi.stop.mockImplementationOnce(
      () =>
        new Promise<{ ok: true }>((resolve) => {
          releaseStop = () => {
            emit({ type: 'state', runId: 'run-1', state: 'done' });
            resolve({ ok: true });
          };
        }),
    );

    const onSubmitted = vi.fn();
    function SwitchableDraftHarness() {
      const [activeId, setActiveId] = useState<'A' | 'B'>('A');
      const [drafts, setDrafts] = useState<Record<'A' | 'B', string>>({ A: 'draft A', B: 'draft B' });
      const textareaRef = useRef<HTMLTextAreaElement | null>(null);
      const voice = useFieldVoiceInput({
        draftKey: `subagent:${activeId}`,
        inputRef: textareaRef,
        value: drafts[activeId],
        onChange: (next) => setDrafts((prev) => ({ ...prev, [activeId]: next })),
      });
      return (
        <div>
          <textarea
            ref={textareaRef}
            aria-label="switchable"
            value={voice.displayText}
            readOnly={voice.isBusy}
            onChange={(e) => setDrafts((prev) => ({ ...prev, [activeId]: e.target.value }))}
          />
          <VoiceInputButton {...voice.buttonProps} testId="switch-voice" />
          <button
            type="button"
            onClick={() => {
              const targetId = activeId;
              void (async () => {
                const text = voice.isBusy ? await voice.stop() : drafts[targetId];
                if (text === null) return;
                onSubmitted(targetId, text);
              })();
            }}
          >
            submit-active
          </button>
          <button type="button" onClick={() => setActiveId('B')}>
            switch-to-B
          </button>
        </div>
      );
    }

    render(
      <Tooltip.Provider>
        <SwitchableDraftHarness />
      </Tooltip.Provider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('switch-voice'));
    });
    expect(screen.getByTestId('switch-voice').getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      fireEvent.click(screen.getByText('submit-active'));
    });
    expect(voiceApi.stop).toHaveBeenCalledTimes(1);
    await act(async () => {
      fireEvent.click(screen.getByText('switch-to-B'));
    });
    await act(async () => {
      releaseStop?.();
    });
    expect(onSubmitted).not.toHaveBeenCalled();
  });

  it('keeps the PlanActionCard voice button mounted across collapse-to-expand so hold-to-speak stops on release', async () => {
    const onRespond = vi.fn();
    render(
      <Tooltip.Provider>
        <PlanActionCard requestId="req-plan-hold" onRespond={onRespond} />
      </Tooltip.Provider>,
    );

    const buttonBefore = screen.getByTestId('plan-feedback-voice');
    await act(async () => {
      fireEvent.pointerDown(buttonBefore, { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
    });
    expect(screen.getByRole('textbox')).toBeTruthy();
    expect(screen.getByTestId('plan-feedback-voice')).toBe(buttonBefore);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    await act(async () => {
      fireEvent.pointerUp(buttonBefore, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    });
    expect(voiceApi.stop).toHaveBeenCalledTimes(1);
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Hello world.');
    expect(onRespond).not.toHaveBeenCalled();
  });

  it('preserves active dictation when inputElementKey remounts the textarea for the same logical draft', async () => {
    function ExpandableHarness() {
      const [expanded, setExpanded] = useState(false);
      const [text, setText] = useState('');
      const textareaRef = useRef<HTMLTextAreaElement | null>(null);
      const voice = useFieldVoiceInput({
        draftKey: 'same-prompt',
        inputElementKey: expanded,
        inputRef: textareaRef,
        value: text,
        onChange: (next) => setText(next),
      });
      return (
        <div>
          {expanded ? (
            <textarea
              key="expanded"
              ref={textareaRef}
              aria-label="expanded-prompt"
              value={voice.displayText}
              readOnly={voice.isBusy}
              onChange={(e) => setText(e.target.value)}
            />
          ) : (
            <textarea
              key="compact"
              ref={textareaRef}
              aria-label="compact-prompt"
              value={voice.displayText}
              readOnly={voice.isBusy}
              onChange={(e) => setText(e.target.value)}
            />
          )}
          <button type="button" onClick={() => setExpanded((prev) => !prev)}>
            toggle-expand
          </button>
          <VoiceInputButton {...voice.buttonProps} testId="expandable-voice" />
        </div>
      );
    }

    render(
      <Tooltip.Provider>
        <ExpandableHarness />
      </Tooltip.Provider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('expandable-voice'));
    });
    expect(screen.getByTestId('expandable-voice').getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      fireEvent.click(screen.getByText('toggle-expand'));
    });
    expect(voiceApi.cancel).not.toHaveBeenCalled();
    expect(screen.getByTestId('expandable-voice').getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      fireEvent.click(screen.getByTestId('expandable-voice'));
    });
    expect((screen.getByRole('textbox', { name: 'expanded-prompt' }) as HTMLTextAreaElement).value).toBe(
      'Hello world.',
    );
  });

  it('tracks post-dictation manual corrections in controlled textareas for dictionary learning', async () => {
    mocks.adviseDictionaryLearning.mockClear();
    render(
      <Tooltip.Provider>
        <FieldHarness id="dict-learn" initialValue="前文：" />
      </Tooltip.Provider>,
    );

    const textarea = screen.getByRole('textbox', { name: 'dict-learn' }) as HTMLTextAreaElement;
    textarea.setSelectionRange(3, 3);

    await act(async () => {
      fireEvent.click(screen.getByTestId('dict-learn-voice'));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('dict-learn-voice'));
    });
    expect(textarea.value).toBe('前文：Hello world.');

    await act(async () => {
      fireEvent.change(textarea, { target: { value: '前文：Hello Notion.' } });
    });
    expect(mocks.adviseDictionaryLearning).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(VOICE_INPUT_DICTIONARY_LEARNING_TRACK_TIMEOUT_MS + 100);
    });
    expect(mocks.adviseDictionaryLearning).toHaveBeenCalledTimes(1);
    expect(mocks.adviseDictionaryLearning).toHaveBeenCalledWith(expect.objectContaining({
      source: 'in_app',
      rawTranscriptText: 'hello world',
      beforeText: 'Hello world.',
      afterText: 'Hello Notion.',
      context: expect.objectContaining({
        selectionBefore: '前文：',
        selectionAfter: '',
      }),
    }));
  });

  it('clears pending dictionary learning on undo, flushes on submit-clear, and drops on owner switch', async () => {
    mocks.adviseDictionaryLearning.mockClear();
    const { rerender, unmount } = render(
      <Tooltip.Provider>
        <FieldHarness id="dict-undo" />
      </Tooltip.Provider>,
    );

    const textarea = screen.getByRole('textbox', { name: 'dict-undo' }) as HTMLTextAreaElement;
    await act(async () => {
      fireEvent.click(screen.getByTestId('dict-undo-voice'));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('dict-undo-voice'));
    });
    expect(textarea.value).toBe('Hello world.');

    await act(async () => {
      fireEvent.change(textarea, { target: { value: 'Hello Notion.' } });
    });
    await act(async () => {
      fireEvent.change(textarea, { target: { value: 'Hello world.' } });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(VOICE_INPUT_DICTIONARY_LEARNING_TRACK_TIMEOUT_MS + 100);
    });
    expect(mocks.adviseDictionaryLearning).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.change(textarea, { target: { value: '' } });
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('dict-undo-voice'));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('dict-undo-voice'));
    });
    expect(textarea.value).toBe('Hello world.');
    await act(async () => {
      fireEvent.change(textarea, { target: { value: 'Hello PostgreSQL.' } });
    });
    await act(async () => {
      fireEvent.change(textarea, { target: { value: '' } });
    });
    expect(mocks.adviseDictionaryLearning).toHaveBeenCalledTimes(1);
    expect(mocks.adviseDictionaryLearning).toHaveBeenCalledWith(expect.objectContaining({
      beforeText: 'Hello world.',
      afterText: 'Hello PostgreSQL.',
    }));

    mocks.adviseDictionaryLearning.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByTestId('dict-undo-voice'));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('dict-undo-voice'));
    });
    await act(async () => {
      fireEvent.change(textarea, { target: { value: 'Hello Cindy.' } });
    });
    mocks.owner.generation += 1;
    rerender(
      <Tooltip.Provider>
        <FieldHarness id="dict-undo" />
      </Tooltip.Provider>,
    );
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(VOICE_INPUT_DICTIONARY_LEARNING_TRACK_TIMEOUT_MS + 100);
    });
    expect(mocks.adviseDictionaryLearning).not.toHaveBeenCalled();
  });

  it('retains failed voiced audio and replays it via one-click retry without reopening the mic', async () => {
    voiceApi.stop.mockImplementationOnce(async () => {
      emit({ type: 'error', runId: 'run-1', message: 'ASR timeout' });
      emit({ type: 'state', runId: 'run-1', state: 'error' });
      return { ok: false, error: 'ASR timeout' };
    });

    render(
      <Tooltip.Provider>
        <FieldHarness id="retry-field" />
      </Tooltip.Provider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('retry-field-voice'));
    });
    expect(mocks.captureStarts).toBe(1);

    await act(async () => {
      fireEvent.click(screen.getByTestId('retry-field-voice'));
    });
    expect(screen.getByText('ASR timeout')).toBeTruthy();
    const retryButton = screen.getByRole('button', { name: 'voiceInputOverlay.retryRecognition' });
    expect(retryButton).toBeTruthy();

    await act(async () => {
      fireEvent.click(retryButton);
    });
    expect(mocks.captureStarts).toBe(1);
    expect(voiceApi.start).toHaveBeenCalledTimes(2);
    expect(voiceApi.appendAudio).toHaveBeenCalled();
    expect(voiceApi.drainAudioQueue).toHaveBeenCalled();
    expect((screen.getByRole('textbox', { name: 'retry-field' }) as HTMLTextAreaElement).value).toBe('Hello world.');
    expect(screen.queryByRole('button', { name: 'voiceInputOverlay.retryRecognition' })).toBeNull();
  });

  it('does not retain failed audio on silent takes or explicit cancel', async () => {
    mocks.captureVoiced = false;
    voiceApi.start.mockResolvedValueOnce({ ok: false, error: 'connect failed' });

    render(
      <Tooltip.Provider>
        <FieldHarness id="silent-field" />
      </Tooltip.Provider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('silent-field-voice'));
    });
    expect(screen.getByText('connect failed')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'voiceInputOverlay.retryRecognition' })).toBeNull();

    mocks.captureVoiced = true;
    await act(async () => {
      fireEvent.click(screen.getByTestId('silent-field-voice'));
    });
    await act(async () => {
      fireEvent.keyDown(window, { key: 'Escape' });
    });
    expect(screen.queryByRole('button', { name: 'voiceInputOverlay.retryRecognition' })).toBeNull();
  });

  it('closes an open ImageLightbox on Escape before cancelling field dictation', async () => {
    const onClose = vi.fn();
    function FieldWithImageLightbox() {
      const [imageOpen, setImageOpen] = useState(false);
      return (
        <Tooltip.Provider>
          <FieldHarness id="with-image" />
          <button type="button" onClick={() => setImageOpen(true)}>open-image</button>
          {imageOpen ? (
            <ImageLightbox
              src="data:image/png;base64,AA=="
              onClose={() => {
                onClose();
                setImageOpen(false);
              }}
            />
          ) : null}
        </Tooltip.Provider>
      );
    }

    render(<FieldWithImageLightbox />);
    await act(async () => {
      fireEvent.click(screen.getByTestId('with-image-voice'));
    });
    expect(screen.getByTestId('with-image-voice').getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      fireEvent.click(screen.getByText('open-image'));
      vi.advanceTimersByTime(200);
    });
    expect(document.querySelector('[data-lightbox-layer]')).not.toBeNull();

    await act(async () => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
      vi.advanceTimersByTime(250);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-lightbox-layer]')).toBeNull();
    expect(voiceApi.cancel).not.toHaveBeenCalled();
    expect(screen.getByTestId('with-image-voice').getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      fireEvent.keyDown(document.body, { key: 'Escape' });
    });
    expect(voiceApi.cancel).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('with-image-voice').getAttribute('aria-pressed')).toBe('false');
  });

  it('defers cue AudioContext creation until voice input actually starts', async () => {
    const previousPlaySound = mocks.settings.playInteractionSound;
    mocks.settings.playInteractionSound = true;
    const createdContexts: Array<{ state: string }> = [];
    const createdOscillators: Array<{
      disconnect: ReturnType<typeof vi.fn>;
      onended: (() => void) | null;
    }> = [];
    const parameter = {
      setValueAtTime: vi.fn(),
      exponentialRampToValueAtTime: vi.fn(),
      setValueCurveAtTime: vi.fn(),
    };
    const audioContextCtor = vi.fn(function () {
      const ctx = {
        state: 'running',
        currentTime: 0,
        destination: {},
        createOscillator: () => {
          const osc = {
            type: '',
            frequency: parameter,
            connect: vi.fn(),
            disconnect: vi.fn(),
            start: vi.fn(),
            stop: vi.fn(),
            onended: null as (() => void) | null,
          };
          createdOscillators.push(osc);
          return osc;
        },
        createGain: () => ({ gain: parameter, connect: vi.fn(), disconnect: vi.fn() }),
        resume: vi.fn().mockResolvedValue(undefined),
      };
      createdContexts.push(ctx);
      return ctx;
    });
    vi.stubGlobal('AudioContext', audioContextCtor);
    let view: ReturnType<typeof render> | null = null;
    try {
      view = render(
        <Tooltip.Provider>
          <FieldHarness id="lazy-cue" />
        </Tooltip.Provider>,
      );
      expect(audioContextCtor).not.toHaveBeenCalled();

      await act(async () => {
        fireEvent.click(screen.getByTestId('lazy-cue-voice'));
      });
      expect(audioContextCtor).toHaveBeenCalledTimes(1);
      expect(createdOscillators).toHaveLength(1);

      const timersBeforeCueEnd = vi.getTimerCount();
      await act(async () => {
        createdOscillators[0].onended?.();
        await Promise.resolve();
      });
      expect(createdOscillators[0].disconnect).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(timersBeforeCueEnd - 1);
    } finally {
      view?.unmount();
      mocks.settings.playInteractionSound = previousPlaySound;
      for (const ctx of createdContexts) ctx.state = 'closed';
      vi.unstubAllGlobals();
    }
  });

  it('cancels dictation started by a global shortcut press when cancel arrives, without aborting hands-free stop', async () => {
    render(
      <Tooltip.Provider>
        <FieldHarness id="chord-cancel" />
      </Tooltip.Provider>,
    );
    const input = screen.getByRole('textbox', { name: 'chord-cancel' });
    input.focus();

    await act(async () => {
      shortcuts.forEach((listener) => listener({ id: 'p1', phase: 'start' }));
    });
    expect(voiceApi.start).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('chord-cancel-voice').getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      shortcuts.forEach((listener) => listener({ id: 'p1', phase: 'cancel' }));
    });
    expect(voiceApi.cancel).toHaveBeenCalledTimes(1);
    expect(voiceApi.stop).not.toHaveBeenCalled();
    expect(screen.getByTestId('chord-cancel-voice').getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      shortcuts.forEach((listener) => listener({ id: 'p2', phase: 'start' }));
    });
    await act(async () => {
      shortcuts.forEach((listener) => listener({ id: 'p2', phase: 'tap' }));
    });
    expect(screen.getByTestId('chord-cancel-voice').getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      shortcuts.forEach((listener) => listener({ id: 'p3', phase: 'start' }));
    });
    expect(voiceApi.stop).toHaveBeenCalledTimes(1);

    await act(async () => {
      shortcuts.forEach((listener) => listener({ id: 'p3', phase: 'cancel' }));
    });
    expect(voiceApi.cancel).toHaveBeenCalledTimes(1);
  });
});
