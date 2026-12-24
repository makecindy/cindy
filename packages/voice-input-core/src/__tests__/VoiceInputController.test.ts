import { afterEach, describe, expect, it, vi } from 'vitest';

import { VoiceInputController } from '../VoiceInputController.js';
import { VoiceTimelineLogger } from '../VoiceTimelineLogger.js';
import type { AudioGate } from '../SpeakerGate.js';
import type {
  AsrEvent,
  AudioTrace,
  AsrProvider,
  EditableRange,
  SpeechSegment,
  VoiceInputDraftSource,
  VoiceInputState,
  VoiceTimelineEvent,
  RefinementResult,
} from '../types.js';

class FakeAsrProvider implements AsrProvider {
  private callback: (event: AsrEvent) => void = () => {};
  public appended = 0;
  public flush: () => Promise<void> = async () => {};
  public recover?: () => Promise<void>;
  public rotateSession?: () => Promise<void>;

  async start(): Promise<void> {
    this.callback({ type: 'connected', at: Date.now() });
  }

  public stopHook: () => Promise<void> = async () => {};

  async stop(): Promise<void> {
    await this.stopHook();
    this.callback({ type: 'disconnected', at: Date.now() });
  }

  appendAudio(chunk: ArrayBuffer): void {
    void chunk;
    this.appended += 1;
  }

  flushAudio(): Promise<void> {
    return this.flush();
  }

  onEvent(callback: (event: AsrEvent) => void): void {
    this.callback = callback;
  }

  emit(event: AsrEvent): void {
    this.callback(event);
  }
}

function acceptSubmission(text: string, segment: SpeechSegment): EditableRange {
  return {
    id: `range-${segment.id}`,
    segmentIds: [segment.id],
    startOffset: 0,
    endOffset: text.length,
    userTouched: false,
  };
}

function pcmChunk(amplitude: number): ArrayBuffer {
  const samples = new Int16Array(160);
  samples.fill(amplitude);
  return samples.buffer;
}

describe('VoiceInputController', () => {
  afterEach(() => vi.useRealTimers());

  it('finishes with the submitted original when refinement makes no progress', async () => {
    vi.useFakeTimers();
    const asr = new FakeAsrProvider();
    const submitted = vi.fn(acceptSubmission);
    const applyRefinement = vi.fn(() => true);
    const preview = vi.fn();
    let finish!: (result: RefinementResult) => void;
    let partial!: (text: string) => void;
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger(),
      refiner: { refine: (input) => {
        partial = input.onPartial!;
        return new Promise((resolve) => { finish = resolve; });
      } },
      callbacks: { onDraftChanged: () => {}, onSubmitted: submitted, applyRefinement, onRefinementPreview: preview },
    });
    await controller.start();
    asr.emit({ type: 'stable', text: 'Original words', at: Date.now() });
    await controller.stop();
    expect(controller.currentState).toBe('refining');
    await vi.advanceTimersByTimeAsync(8_000);
    expect(controller.currentState).toBe('done');
    expect(submitted).toHaveBeenCalledTimes(1);
    expect(submitted.mock.calls[0][0]).toBe('Original words');
    partial('Late preview');
    finish({ accepted: true, basedOnText: 'Original words', refinedText: 'Late replacement', sourceSegmentIds: [], elapsedMs: 9_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(preview).not.toHaveBeenCalled();
    expect(applyRefinement).not.toHaveBeenCalled();
    expect(controller.currentState).toBe('done');
  });

  it.each(['accepted', 'unchanged', 'failed', 'cancelled', 'restarted'] as const)('hands over a refinement that outlives the stop deadline (%s)', async (outcome) => {
    vi.useFakeTimers();
    const asr = new FakeAsrProvider();
    const applyRefinement = vi.fn(() => true);
    const onRefinementOverdue = vi.fn<(refinedText: Promise<string | undefined>) => void>();
    let finish!: (result: RefinementResult) => void;
    let fail!: (error: Error) => void;
    const controller = new VoiceInputController({
      asr, logger: new VoiceTimelineLogger(),
      refiner: { refine: () => new Promise((resolve, reject) => { finish = resolve; fail = reject; }) },
      callbacks: { onDraftChanged: () => {}, onSubmitted: acceptSubmission, applyRefinement, onRefinementOverdue },
    });
    await controller.start();
    asr.emit({ type: 'stable', text: 'Original words', at: Date.now() });
    await controller.stop({ refinementDeadlineMs: 2_000 });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(controller.currentState).toBe('refining');
    expect(onRefinementOverdue).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(controller.currentState).toBe('done');
    expect(onRefinementOverdue).toHaveBeenCalledOnce();
    if (outcome === 'cancelled') await controller.cancel();
    if (outcome === 'restarted') await controller.start();
    if (outcome === 'failed') fail(new Error('refiner offline'));
    else finish({ accepted: outcome !== 'unchanged', basedOnText: 'Original words', refinedText: 'Polished words', sourceSegmentIds: [], elapsedMs: 2_500 });
    await expect(onRefinementOverdue.mock.calls[0]![0]).resolves.toBe(outcome === 'accepted' ? 'Polished words' : undefined);
    expect(applyRefinement).not.toHaveBeenCalled();
    await controller.cancel();
  });

  it.each(['accepted', 'failed'] as const)('settles a refinement that answers before the stop deadline itself (%s)', async (outcome) => {
    vi.useFakeTimers();
    const asr = new FakeAsrProvider();
    const applyRefinement = vi.fn(() => true);
    const onRefinementOverdue = vi.fn();
    let finish!: (result: RefinementResult) => void;
    let fail!: (error: Error) => void;
    const controller = new VoiceInputController({
      asr, logger: new VoiceTimelineLogger(),
      refiner: { refine: () => new Promise((resolve, reject) => { finish = resolve; fail = reject; }) },
      callbacks: { onDraftChanged: () => {}, onSubmitted: acceptSubmission, applyRefinement, onRefinementOverdue },
    });
    await controller.start();
    asr.emit({ type: 'stable', text: 'Original words', at: Date.now() });
    await controller.stop({ refinementDeadlineMs: 2_000 });
    await vi.advanceTimersByTimeAsync(1_999);
    if (outcome === 'failed') fail(new Error('refiner offline'));
    else finish({ accepted: true, basedOnText: 'Original words', refinedText: 'Polished words', sourceSegmentIds: [], elapsedMs: 1_999 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(controller.currentState).toBe('done');
    expect(applyRefinement).toHaveBeenCalledTimes(outcome === 'accepted' ? 1 : 0);
    expect(onRefinementOverdue).not.toHaveBeenCalled();
  });

  it.each([false, true])('extends the refinement wait only for changed text (repeated: %s)', async (repeated) => {
    vi.useFakeTimers();
    const asr = new FakeAsrProvider();
    const applied = vi.fn(() => true);
    let finish!: (result: RefinementResult) => void;
    let partial!: (text: string) => void;
    const controller = new VoiceInputController({
      asr, logger: new VoiceTimelineLogger(),
      refiner: { refine: (input) => {
        partial = input.onPartial!;
        return new Promise((resolve) => { finish = resolve; });
      } },
      callbacks: { onDraftChanged: () => {}, onSubmitted: acceptSubmission, applyRefinement: applied },
    });
    await controller.start();
    asr.emit({ type: 'stable', text: 'Original words', at: Date.now() });
    await controller.stop();
    for (let i = 1; i <= 3; i++) {
      await vi.advanceTimersByTimeAsync(4_000);
      partial(repeated ? 'Same preview' : `Growing preview ${i}`);
    }
    expect(controller.currentState).toBe(repeated ? 'done' : 'refining');
    finish({ accepted: true, basedOnText: 'Original words', refinedText: 'Finished words', sourceSegmentIds: [], elapsedMs: 12_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(applied).toHaveBeenCalledTimes(repeated ? 0 : 1);
    expect(controller.currentState).toBe('done');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears the pending refinement wait on cancellation and isolates the next run', async () => {
    vi.useFakeTimers();
    const asr = new FakeAsrProvider();
    const preview = vi.fn();
    const applied = vi.fn(() => true);
    let finish!: (result: RefinementResult) => void;
    let partial!: (text: string) => void;
    const controller = new VoiceInputController({
      asr, logger: new VoiceTimelineLogger(),
      refiner: { refine: (input) => {
        partial = input.onPartial!;
        return new Promise((resolve) => { finish = resolve; });
      } },
      callbacks: { onDraftChanged: () => {}, onSubmitted: acceptSubmission, onRefinementPreview: preview, applyRefinement: applied },
    });
    await controller.start();
    asr.emit({ type: 'stable', text: 'Old words', at: Date.now() });
    await controller.stop();
    await controller.cancel();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    await controller.start();
    partial('Late preview');
    finish({ accepted: true, basedOnText: 'Old words', refinedText: 'Late words', sourceSegmentIds: [], elapsedMs: 9_000 });
    await vi.advanceTimersByTimeAsync(8_000);
    expect(controller.currentState).toBe('listening');
    expect(preview).not.toHaveBeenCalled();
    expect(applied).not.toHaveBeenCalled();
    await controller.cancel();
  });

  it.each([false, true])('keeps edits made during pending refinement (timeout: %s)', async (timeout) => {
    vi.useFakeTimers();
    const asr = new FakeAsrProvider();
    let editorText = '';
    let userEdited = false;
    let finish!: (result: RefinementResult) => void;
    let partial!: (text: string) => void;
    const submitted = vi.fn((text: string, segment: SpeechSegment) => {
      editorText = text;
      return acceptSubmission(text, segment);
    });
    const preview = vi.fn((text: string) => { editorText = text; });
    const applied = vi.fn((_range: EditableRange, text: string) => { editorText = text; return true; });
    const controller = new VoiceInputController({
      asr, logger: new VoiceTimelineLogger(),
      refiner: { refine: (input) => {
        partial = input.onPartial!;
        return new Promise((resolve) => { finish = resolve; });
      } },
      callbacks: {
        onDraftChanged: () => {}, onSubmitted: submitted,
        isRangeUserTouched: () => userEdited, onRefinementPreview: preview, applyRefinement: applied,
      },
    });
    await controller.start();
    asr.emit({ type: 'stable', text: 'Original words', at: Date.now() });
    await controller.stop();
    editorText = 'The user edited these words';
    userEdited = true;
    partial('Unwanted model preview');
    await vi.advanceTimersByTimeAsync(timeout ? 8_000 : 1_000);
    finish({ accepted: true, basedOnText: 'Original words', refinedText: 'Unwanted model result', sourceSegmentIds: [], elapsedMs: 1_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(editorText).toBe('The user edited these words');
    expect(submitted).toHaveBeenCalledTimes(1);
    expect(preview).not.toHaveBeenCalled();
    expect(applied).not.toHaveBeenCalled();
    expect(controller.currentState).toBe('done');
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['silent', 'partial', 'opted_out', 'provider_error'] as const)('does not replay a recording when %s', async (scenario) => {
    const asr = new FakeAsrProvider();
    asr.recover = vi.fn(async () => {});
    if (scenario === 'provider_error') {
      asr.flush = async () => asr.emit({ type: 'error', message: 'permission denied', at: Date.now() });
    }
    const submitted = vi.fn(acceptSubmission);
    const controller = new VoiceInputController({
      asr, retryEmptyTranscript: scenario !== 'opted_out', stableWaitMs: 0,
      logger: new VoiceTimelineLogger(),
      callbacks: { onDraftChanged: () => {}, onSubmitted: submitted },
    });
    await controller.start();
    controller.appendAudio(pcmChunk(scenario === 'silent' ? 0 : 1000));
    if (scenario === 'partial') asr.emit({ type: 'partial', text: 'Already recognized', at: Date.now() });
    await controller.stop();
    expect(asr.recover).not.toHaveBeenCalled();
    expect(submitted).toHaveBeenCalledTimes(scenario === 'partial' ? 1 : 0);
    expect(controller.currentState).toBe(['silent', 'partial'].includes(scenario) ? 'done' : 'error');
  });

  it.each([true, false])('replays an audible empty recording once (recovered text: %s)', async (returnsText) => {
    const asr = new FakeAsrProvider();
    const submitted = vi.fn(acceptSubmission);
    const onError = vi.fn();
    const events: VoiceTimelineEvent[] = [];
    asr.recover = vi.fn(async () => {
      if (returnsText) asr.emit({ type: 'stable', text: 'Recovered words', at: Date.now() });
    });
    const flush = vi.spyOn(asr, 'flushAudio');
    const controller = new VoiceInputController({
      asr, retryEmptyTranscript: true, stableWaitMs: 0,
      logger: new VoiceTimelineLogger((event) => events.push(event)),
      callbacks: { onDraftChanged: () => {}, onSubmitted: submitted, onError },
    });
    await controller.start();
    controller.appendAudio(pcmChunk(1000));
    await controller.stop();
    expect(asr.recover).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalledTimes(2);
    expect(events).toContainEqual(expect.objectContaining({ type: 'asr_recovery_attempted', trigger: 'empty_transcript' }));
    if (returnsText) {
      expect(submitted).toHaveBeenCalledTimes(1);
      expect(submitted.mock.calls[0][0]).toBe('Recovered words');
      expect(onError).not.toHaveBeenCalled();
      expect(controller.currentState).toBe('done');
    } else {
      expect(submitted).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledWith(expect.any(String), 'empty_transcript', { transcriptKept: false });
      expect(events).toContainEqual(expect.objectContaining({ type: 'error', code: 'empty_transcript' }));
    }
  });

  it.each([false, true])('ignores an empty-result retry settling after cancellation and restart (reject: %s)', async (rejects) => {
    vi.useFakeTimers();
    let settle!: () => void;
    const asr = new FakeAsrProvider();
    asr.recover = () => new Promise<void>((resolve, reject) => {
      settle = () => rejects ? reject(new Error('old recovery failed')) : resolve();
    });
    const flush = vi.spyOn(asr, 'flushAudio');
    const stop = vi.spyOn(asr, 'stop');
    const onError = vi.fn();
    const submitted = vi.fn(acceptSubmission);
    const controller = new VoiceInputController({
      asr, retryEmptyTranscript: true, stableWaitMs: 0,
      logger: new VoiceTimelineLogger(),
      callbacks: { onDraftChanged: () => {}, onSubmitted: submitted, onError },
    });
    await controller.start();
    controller.appendAudio(pcmChunk(1000));
    const stopping = controller.stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(settle).toBeTypeOf('function');
    await controller.cancel();
    await controller.start();
    settle();
    await stopping;
    expect(flush).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(submitted).not.toHaveBeenCalled();
    expect(controller.currentState).toBe('listening');
    await controller.cancel();
  });

  it('does not flush or stop a new run after cancellation during gate finish', async () => {
    let release!: () => void;
    const asr = new FakeAsrProvider();
    const flush = vi.spyOn(asr, 'flushAudio');
    const stop = vi.spyOn(asr, 'stop');
    const controller = new VoiceInputController({
      asr,
      audioGate: {
        begin: () => {}, push: () => {}, abort: () => {},
        finish: () => new Promise<void>((resolve) => { release = resolve; }),
      },
      logger: new VoiceTimelineLogger(),
      stableWaitMs: 0,
      callbacks: { onDraftChanged: () => {}, onSubmitted: () => undefined },
    });
    await controller.start();
    const stopping = controller.stop();
    await controller.cancel();
    await controller.start();
    release();
    await stopping;
    expect(flush).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(controller.currentState).toBe('listening');
    await controller.cancel();
  });

  it('starts without a global crypto implementation', async () => {
    const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: undefined,
    });
    try {
      const asr = new FakeAsrProvider();
      const controller = new VoiceInputController({
        asr,
        logger: new VoiceTimelineLogger(),
        callbacks: {
          onDraftChanged: () => {},
          onSubmitted: () => undefined,
        },
      });

      const runId = await controller.start();
      await controller.cancel();

      expect(runId).toMatch(/^voice-/);
    } finally {
      if (originalCrypto) {
        Object.defineProperty(globalThis, 'crypto', originalCrypto);
      } else {
        delete (globalThis as { crypto?: unknown }).crypto;
      }
    }
  });

  it('submits the latest partial when stop does not receive stable text', async () => {
    const asr = new FakeAsrProvider();
    const submitted: SpeechSegment[] = [];
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger(),
      stableWaitMs: 0,
      callbacks: {
        onDraftChanged: () => {},
        onSubmitted: (text, segment) => {
          void text;
          submitted.push(segment);
          return undefined;
        },
      },
    });

    await controller.start();
    asr.emit({ type: 'partial', text: 'hello world', at: Date.now() });
    await controller.stop();

    expect(submitted.map((segment) => segment.text)).toEqual(['hello world']);
  });

  it('marks partial and stable draft updates separately', async () => {
    const asr = new FakeAsrProvider();
    const drafts: Array<{ text: string; source: VoiceInputDraftSource }> = [];
    const timeline: VoiceTimelineEvent[] = [];
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger((event) => timeline.push(event)),
      stableWaitMs: 0,
      callbacks: {
        onDraftChanged: (text, _segment, source) => {
          drafts.push({ text, source });
        },
        onSubmitted: () => undefined,
      },
    });

    await controller.start();
    asr.emit({ type: 'partial', text: 'hello world', at: Date.now() });
    asr.emit({ type: 'stable', text: 'hello world', at: Date.now() });

    expect(drafts).toEqual([
      { text: 'hello world', source: 'partial' },
      { text: 'hello world', source: 'stable' },
    ]);
    expect(timeline).toContainEqual(expect.objectContaining({
      type: 'draft_changed',
      reason: 'asr_partial',
      source: 'partial',
    }));
    expect(timeline).toContainEqual(expect.objectContaining({
      type: 'draft_changed',
      reason: 'asr_stable',
      source: 'stable',
    }));
  });

  it('awaits flush before choosing stable text', async () => {
    const asr = new FakeAsrProvider();
    const submitted: SpeechSegment[] = [];
    const states: VoiceInputState[] = [];
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger(),
      stableWaitMs: 0,
      callbacks: {
        onStateChanged: (state) => states.push(state),
        onDraftChanged: () => {},
        onSubmitted: (text, segment) => {
          void text;
          submitted.push(segment);
          return undefined;
        },
      },
    });
    asr.flush = async () => {
      asr.emit({ type: 'stable', text: 'stable result', at: Date.now() });
    };

    await controller.start();
    asr.emit({ type: 'partial', text: 'partial result', at: Date.now() });
    await controller.stop();

    expect(submitted.map((segment) => segment.text)).toEqual(['stable result']);
    expect(states).toContain('submitting');
    expect(states.at(-1)).toBe('done');
  });

  it('uses partial text received while submitting as a stop fallback', async () => {
    const asr = new FakeAsrProvider();
    const submitted: SpeechSegment[] = [];
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger(),
      stableWaitMs: 0,
      callbacks: {
        onDraftChanged: () => {},
        onSubmitted: (text, segment) => {
          void text;
          submitted.push(segment);
          return undefined;
        },
      },
    });
    asr.flush = async () => {
      asr.emit({ type: 'partial', text: 'hello world tail', at: Date.now() });
    };

    await controller.start();
    asr.emit({ type: 'partial', text: 'hello world', at: Date.now() });
    await controller.stop();

    expect(submitted.map((segment) => segment.text)).toEqual(['hello world tail']);
  });

  it('silently completes when the user did not produce speech', async () => {
    const asr = new FakeAsrProvider();
    const states: VoiceInputState[] = [];
    const outcomes: string[] = [];
    const errors: string[] = [];
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger(),
      stableWaitMs: 0,
      callbacks: {
        onStateChanged: (state, outcome) => {
          states.push(state);
          if (outcome) outcomes.push(outcome);
        },
        onDraftChanged: () => {},
        onSubmitted: () => undefined,
        onError: (message) => errors.push(message),
      },
    });

    await controller.start();
    controller.appendAudio(pcmChunk(0), {
      capturedAt: 0,
      convertedAt: 0,
      chunkIndex: 0,
      sampleRate: 16_000,
      durationMs: 10,
    });
    await controller.stop();

    expect(controller.currentState).toBe('done');
    expect(states.at(-1)).toBe('done');
    expect(outcomes.at(-1)).toBe('no_speech');
    expect(errors).toEqual([]);
  });

  it('treats a run the audio gate fully muted as no speech', async () => {
    const asr = new FakeAsrProvider();
    const outcomes: string[] = [];
    const errors: string[] = [];
    let emit: ((chunk: ArrayBuffer, trace?: AudioTrace) => void) | null = null;
    const held: Array<{ chunk: ArrayBuffer; trace?: AudioTrace }> = [];
    const audioGate: AudioGate = {
      begin: (next) => {
        emit = next;
      },
      push: (chunk, trace) => {
        held.push({ chunk: new Int16Array(chunk.byteLength / 2).buffer, trace });
      },
      finish: async () => {
        held.splice(0).forEach(({ chunk, trace }) => emit?.(chunk, trace));
      },
      abort: () => {
        held.length = 0;
      },
    };
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger(),
      stableWaitMs: 0,
      audioGate,
      callbacks: {
        onStateChanged: (_state, outcome) => {
          if (outcome) outcomes.push(outcome);
        },
        onDraftChanged: () => {},
        onSubmitted: () => undefined,
        onError: (message) => errors.push(message),
      },
    });

    await controller.start();
    controller.appendAudio(pcmChunk(1_000), {
      capturedAt: 0,
      convertedAt: 0,
      chunkIndex: 0,
      sampleRate: 16_000,
      durationMs: 10,
    });
    expect(asr.appended).toBe(0);
    await controller.stop();

    expect(asr.appended).toBe(1);
    expect(controller.currentState).toBe('done');
    expect(outcomes.at(-1)).toBe('no_speech');
    expect(errors).toEqual([]);
  });

  it('surfaces an error when speech was detected but the transcript is empty', async () => {
    const asr = new FakeAsrProvider();
    const states: VoiceInputState[] = [];
    const errors: Array<{ message: string; code?: string }> = [];
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger(),
      stableWaitMs: 0,
      callbacks: {
        onStateChanged: (state) => states.push(state),
        onDraftChanged: () => {},
        onSubmitted: () => undefined,
        onError: (message, code) => errors.push({ message, code }),
      },
    });

    await controller.start();
    controller.appendAudio(pcmChunk(1_000), {
      capturedAt: 0,
      convertedAt: 0,
      chunkIndex: 0,
      sampleRate: 16_000,
      durationMs: 10,
    });
    await controller.stop();

    expect(controller.currentState).toBe('error');
    expect(states.at(-1)).toBe('error');
    expect(errors).toEqual([{
      message: 'Voice input detected speech but returned no transcript. Please try again.',
      code: 'empty_transcript',
    }]);
  });

  it('keeps the transcript recognized before a fatal transport drop', async () => {
    const asr = new FakeAsrProvider();
    const submitted: string[] = [];
    const errors: Array<{ message: string; code?: string; kept?: boolean }> = [];
    const timeline: VoiceTimelineEvent[] = [];
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger((event) => timeline.push(event)),
      callbacks: {
        onDraftChanged: () => {},
        onSubmitted: (text, segment) => {
          submitted.push(text);
          return acceptSubmission(text, segment);
        },
        onError: (message, code, details) => errors.push({ message, code, kept: details?.transcriptKept }),
      },
    });

    await controller.start();
    asr.emit({ type: 'partial', text: 'half a sentence', at: Date.now() });
    asr.emit({ type: 'disconnected', at: Date.now() });

    expect(submitted).toEqual(['half a sentence']);
    expect(errors).toEqual([{
      message: 'Voice input connection was interrupted. Please try again.',
      code: 'connection_interrupted',
      kept: true,
    }]);
    expect(controller.currentState).toBe('error');
    expect(timeline).toContainEqual(expect.objectContaining({
      type: 'transcript_salvaged',
      text: 'half a sentence',
      source: 'partial',
    }));
  });

  it('hands the transcript to the host before the terminal error state', async () => {
    const asr = new FakeAsrProvider();
    const calls: string[] = [];
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger(),
      callbacks: {
        onStateChanged: (state) => calls.push(`state:${state}`),
        onDraftChanged: () => {},
        onSubmitted: (text, segment) => {
          calls.push('submitted');
          return acceptSubmission(text, segment);
        },
        onError: () => calls.push('error'),
      },
    });

    await controller.start();
    asr.emit({ type: 'stable', text: 'ordering matters', at: Date.now() });
    asr.emit({ type: 'disconnected', at: Date.now() });

    expect(calls).toEqual(['state:listening', 'submitted', 'state:error', 'error']);
  });

  it('keeps the transcript when stop-time flush fails', async () => {
    const asr = new FakeAsrProvider();
    asr.flush = async () => {
      throw new Error('socket closed');
    };
    const submitted: string[] = [];
    const errors: Array<{ message: string; code?: string; kept?: boolean }> = [];
    const timeline: VoiceTimelineEvent[] = [];
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger((event) => timeline.push(event)),
      callbacks: {
        onDraftChanged: () => {},
        onSubmitted: (text, segment) => {
          submitted.push(text);
          return acceptSubmission(text, segment);
        },
        onError: (message, code, details) => errors.push({ message, code, kept: details?.transcriptKept }),
      },
    });

    await controller.start();
    asr.emit({ type: 'stable', text: 'kept text', at: Date.now() });
    await controller.stop();

    expect(submitted).toEqual(['kept text']);
    expect(errors).toEqual([{ message: 'socket closed', code: undefined, kept: true }]);
    expect(timeline).toContainEqual(expect.objectContaining({
      type: 'transcript_salvaged',
      text: 'kept text',
      source: 'stable',
    }));
  });

  it('does not submit twice when recovery rejects after stop already submitted', async () => {
    const asr = new FakeAsrProvider();
    let rejectRecover: ((error: Error) => void) | undefined;
    asr.recover = () => new Promise<void>((_resolve, reject) => {
      rejectRecover = reject;
    });
    const submitted: string[] = [];
    const errors: Array<{ message: string; code?: string; kept?: boolean }> = [];
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger(),
      stableWaitMs: 0,
      refiner: {
        refine: () => new Promise<RefinementResult>(() => {}),
      },
      callbacks: {
        onDraftChanged: () => {},
        onSubmitted: (text, segment) => {
          submitted.push(text);
          return {
            id: 'range-1',
            segmentIds: [segment.id],
            startOffset: 0,
            endOffset: text.length,
            userTouched: false,
          };
        },
        onError: (message, code, details) => errors.push({ message, code, kept: details?.transcriptKept }),
      },
    });

    await controller.start();
    asr.emit({ type: 'partial', text: 'one submission only', at: Date.now() });
    asr.emit({ type: 'disconnected', at: Date.now() });
    await controller.stop();

    expect(controller.currentState).toBe('refining');
    expect(submitted).toEqual(['one submission only']);

    rejectRecover?.(new Error('network down'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(submitted).toEqual(['one submission only']);
    expect(errors).toEqual([{
      message: 'Voice input stopped receiving recognition. Please try again.',
      code: 'recognition_stalled',
      kept: true,
    }]);
  });

  it('salvages the newest transcript when a partial follows a stable', async () => {
    const asr = new FakeAsrProvider();
    const submitted: string[] = [];
    const timeline: VoiceTimelineEvent[] = [];
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger((event) => timeline.push(event)),
      callbacks: {
        onDraftChanged: () => {},
        onSubmitted: (text, segment) => {
          submitted.push(text);
          return acceptSubmission(text, segment);
        },
      },
    });

    await controller.start();
    asr.emit({ type: 'stable', text: 'first sentence.', at: Date.now() });
    asr.emit({ type: 'partial', text: 'first sentence. second sen', at: Date.now() });
    asr.emit({ type: 'disconnected', at: Date.now() });

    expect(submitted).toEqual(['first sentence. second sen']);
    expect(timeline).toContainEqual(expect.objectContaining({
      type: 'transcript_salvaged',
      source: 'partial',
    }));
  });

  it('does not resubmit when a failure lands while stop is flushing', async () => {
    const asr = new FakeAsrProvider();
    let rejectRecover: ((error: Error) => void) | undefined;
    asr.recover = () => new Promise<void>((_resolve, reject) => {
      rejectRecover = reject;
    });
    let releaseFlush: (() => void) | undefined;
    asr.flush = () => new Promise<void>((resolve) => {
      releaseFlush = resolve;
    });
    const submitted: string[] = [];
    const errors: Array<{ message: string; code?: string; kept?: boolean }> = [];
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger(),
      stableWaitMs: 0,
      callbacks: {
        onDraftChanged: () => {},
        onSubmitted: (text, segment) => {
          submitted.push(text);
          return acceptSubmission(text, segment);
        },
        onError: (message, code, details) => errors.push({ message, code, kept: details?.transcriptKept }),
      },
    });

    await controller.start();
    asr.emit({ type: 'partial', text: 'only once', at: Date.now() });
    asr.emit({ type: 'disconnected', at: Date.now() });

    const stopPromise = controller.stop();
    await Promise.resolve();

    rejectRecover?.(new Error('network down'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(submitted).toEqual(['only once']);
    expect(controller.currentState).toBe('error');

    releaseFlush?.();
    await stopPromise;

    expect(submitted).toEqual(['only once']);
    expect(controller.currentState).toBe('error');
    expect(errors).toEqual([{
      message: 'Voice input stopped receiving recognition. Please try again.',
      code: 'recognition_stalled',
      kept: true,
    }]);
  });

  it('does not resubmit when a failure lands while the provider is stopping', async () => {
    const asr = new FakeAsrProvider();
    let rejectRecover: ((error: Error) => void) | undefined;
    asr.recover = () => new Promise<void>((_resolve, reject) => {
      rejectRecover = reject;
    });
    let releaseStop: (() => void) | undefined;
    asr.stopHook = () => new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    const submitted: string[] = [];
    const errors: Array<{ message: string; code?: string; kept?: boolean }> = [];
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger(),
      stableWaitMs: 0,
      callbacks: {
        onDraftChanged: () => {},
        onSubmitted: (text, segment) => {
          submitted.push(text);
          return acceptSubmission(text, segment);
        },
        onError: (message, code, details) => errors.push({ message, code, kept: details?.transcriptKept }),
      },
    });

    await controller.start();
    asr.emit({ type: 'partial', text: 'only once', at: Date.now() });
    asr.emit({ type: 'disconnected', at: Date.now() });

    const stopPromise = controller.stop();
    await new Promise((resolve) => setTimeout(resolve, 0));

    rejectRecover?.(new Error('network down'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(submitted).toEqual(['only once']);
    expect(controller.currentState).toBe('error');

    releaseStop?.();
    await stopPromise;

    expect(submitted).toEqual(['only once']);
    expect(controller.currentState).toBe('error');
  });

  it('does not strand the run when the host throws on submit', async () => {
    const asr = new FakeAsrProvider();
    const errors: Array<{ message: string; code?: string; kept?: boolean }> = [];
    let submitAttempts = 0;
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger(),
      stableWaitMs: 0,
      callbacks: {
        onDraftChanged: () => {},
        onSubmitted: () => {
          submitAttempts += 1;
          throw new Error('editor is gone');
        },
        onError: (message, code, details) => errors.push({ message, code, kept: details?.transcriptKept }),
      },
    });

    await controller.start();
    asr.emit({ type: 'partial', text: 'nowhere to go', at: Date.now() });
    await expect(controller.stop()).resolves.toBeUndefined();

    expect(controller.currentState).toBe('error');
    expect(errors).toEqual([{ message: 'editor is gone', code: undefined, kept: false }]);
    expect(submitAttempts).toBe(1);
    await expect(controller.start()).resolves.toMatch(/./);
  });

  it('does not claim retention when the host refuses the salvaged text', async () => {
    const asr = new FakeAsrProvider();
    const timeline: VoiceTimelineEvent[] = [];
    const errors: Array<{ message: string; code?: string; kept?: boolean }> = [];
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger((event) => timeline.push(event)),
      callbacks: {
        onDraftChanged: () => {},
        onSubmitted: () => undefined,
        onError: (message, code, details) => errors.push({ message, code, kept: details?.transcriptKept }),
      },
    });

    await controller.start();
    asr.emit({ type: 'partial', text: 'never lands', at: Date.now() });
    asr.emit({ type: 'disconnected', at: Date.now() });

    expect(errors).toEqual([{
      message: 'Voice input connection was interrupted. Please try again.',
      code: 'connection_interrupted',
      kept: false,
    }]);
    expect(timeline).toContainEqual(expect.objectContaining({
      type: 'transcript_salvaged',
      accepted: false,
    }));
  });

  it('logs an interrupted stop as cancelled when the user cancelled', async () => {
    const asr = new FakeAsrProvider();
    const stopResolvers: Array<() => void> = [];
    asr.stopHook = () => new Promise<void>((resolve) => {
      stopResolvers.push(resolve);
    });
    const timeline: VoiceTimelineEvent[] = [];
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger((event) => timeline.push(event)),
      stableWaitMs: 0,
      refiner: {
        refine: () => new Promise<RefinementResult>(() => {}),
      },
      callbacks: {
        onDraftChanged: () => {},
        onSubmitted: (text, segment) => ({
          id: 'range-1',
          segmentIds: [segment.id],
          startOffset: 0,
          endOffset: text.length,
          userTouched: false,
        }),
      },
    });

    await controller.start();
    asr.emit({ type: 'partial', text: 'abandoned', at: Date.now() });
    const stopPromise = controller.stop();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const cancelPromise = controller.cancel();
    stopResolvers.splice(0).forEach((resolve) => resolve());
    await cancelPromise;
    stopResolvers.splice(0).forEach((resolve) => resolve());
    await stopPromise;

    expect(timeline).toContainEqual(expect.objectContaining({
      type: 'refine_discarded',
      reason: 'cancelled',
    }));
    expect(timeline).not.toContainEqual(expect.objectContaining({
      type: 'refine_discarded',
      reason: 'run_failed',
    }));
  });

  it('does not let a late refinement overwrite a failed run', async () => {
    const asr = new FakeAsrProvider();
    let rejectRecover: ((error: Error) => void) | undefined;
    asr.recover = () => new Promise<void>((_resolve, reject) => {
      rejectRecover = reject;
    });
    let resolveRefine: ((result: RefinementResult) => void) | undefined;
    const applied: string[] = [];
    const states: VoiceInputState[] = [];
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger(),
      stableWaitMs: 0,
      refiner: {
        refine: () => new Promise<RefinementResult>((resolve) => {
          resolveRefine = resolve;
        }),
      },
      callbacks: {
        onStateChanged: (state) => states.push(state),
        onDraftChanged: () => {},
        onSubmitted: (text, segment) => ({
          id: 'range-1',
          segmentIds: [segment.id],
          startOffset: 0,
          endOffset: text.length,
          userTouched: false,
        }),
        applyRefinement: (_range, refinedText) => {
          applied.push(refinedText);
          return true;
        },
        onError: () => {},
      },
    });

    await controller.start();
    asr.emit({ type: 'partial', text: 'text under refinement', at: Date.now() });
    asr.emit({ type: 'disconnected', at: Date.now() });
    await controller.stop();
    expect(controller.currentState).toBe('refining');

    rejectRecover?.(new Error('network down'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(controller.currentState).toBe('error');

    resolveRefine?.({
      accepted: true,
      sourceSegmentIds: ['segment-1'],
      basedOnText: 'text under refinement',
      refinedText: 'Text under refinement.',
      elapsedMs: 1,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(applied).toEqual([]);
    expect(controller.currentState).toBe('error');
    expect(states.at(-1)).toBe('error');
  });

  it('reports the original failure cause alongside the retention flag', async () => {
    const asr = new FakeAsrProvider();
    const errors: Array<{ message: string; code?: string; kept?: boolean }> = [];
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger(),
      callbacks: {
        onDraftChanged: () => {},
        onSubmitted: acceptSubmission,
        onError: (message, code, details) => errors.push({ message, code, kept: details?.transcriptKept }),
      },
    });

    await controller.start();
    asr.emit({ type: 'partial', text: 'said something', at: Date.now() });
    asr.emit({ type: 'error', message: 'Voice credential expired.', at: Date.now() });

    expect(errors).toEqual([{ message: 'Voice credential expired.', code: undefined, kept: true }]);
  });

  it('ignores stop-time ASR errors after transcript text is available', async () => {
    const asr = new FakeAsrProvider();
    const errors: string[] = [];
    const applied: string[] = [];
    const timeline: VoiceTimelineEvent[] = [];
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger((event) => timeline.push(event)),
      stableWaitMs: 0,
      refiner: {
        async refine(input) {
          return {
            accepted: true,
            sourceSegmentIds: input.segmentIds,
            basedOnText: input.text,
            refinedText: 'Hello world.',
            elapsedMs: 1,
          };
        },
      },
      callbacks: {
        onDraftChanged: () => {},
        onError: (message) => errors.push(message),
        onSubmitted: (_text, segment) => ({
          id: 'range-1',
          segmentIds: [segment.id],
          startOffset: 0,
          endOffset: segment.text.length,
          userTouched: false,
        }),
        applyRefinement: (_range, refinedText) => {
          applied.push(refinedText);
          return true;
        },
      },
    });
    asr.flush = async () => {
      asr.emit({ type: 'error', message: 'commit failed after stop', at: Date.now() });
    };

    await controller.start();
    asr.emit({ type: 'partial', text: 'hello world', at: Date.now() });
    await controller.stop();
    await Promise.resolve();

    expect(errors).toEqual([]);
    expect(applied).toEqual(['Hello world.']);
    expect(controller.currentState).toBe('done');
    expect(timeline).toContainEqual(expect.objectContaining({
      type: 'asr_stop_error_ignored',
      textChars: 'hello world'.length,
    }));
  });

  it('ignores late ASR errors after submission while refinement is in flight', async () => {
    const asr = new FakeAsrProvider();
    const errors: string[] = [];
    const applied: string[] = [];
    const timeline: VoiceTimelineEvent[] = [];
    let resolveRefinement!: (result: RefinementResult) => void;
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger((event) => timeline.push(event)),
      stableWaitMs: 0,
      refiner: {
        refine: () => new Promise<RefinementResult>((resolve) => {
          resolveRefinement = resolve;
        }),
      },
      callbacks: {
        onDraftChanged: () => {},
        onError: (message) => errors.push(message),
        onSubmitted: (_text, segment) => ({
          id: 'range-1',
          segmentIds: [segment.id],
          startOffset: 0,
          endOffset: segment.text.length,
          userTouched: false,
        }),
        applyRefinement: (_range, refinedText) => {
          applied.push(refinedText);
          return true;
        },
      },
    });

    await controller.start();
    asr.emit({ type: 'partial', text: 'hello world', at: Date.now() });
    await controller.stop();

    expect(controller.currentState).toBe('refining');
    asr.emit({ type: 'error', message: 'late commit failed after submitted', at: Date.now() });
    expect(errors).toEqual([]);
    expect(controller.currentState).toBe('refining');

    resolveRefinement({
      accepted: true,
      sourceSegmentIds: [],
      basedOnText: 'hello world',
      refinedText: 'Hello world.',
      elapsedMs: 1,
    });

    await vi.waitFor(() => expect(applied).toEqual(['Hello world.']));
    expect(controller.currentState).toBe('done');
    expect(timeline).toContainEqual(expect.objectContaining({
      type: 'asr_stop_error_ignored',
      textChars: 'hello world'.length,
    }));
  });

  it('surfaces unexpected ASR disconnects while listening', async () => {
    const asr = new FakeAsrProvider();
    const states: VoiceInputState[] = [];
    const errors: string[] = [];
    const timeline: VoiceTimelineEvent[] = [];
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger((event) => timeline.push(event)),
      callbacks: {
        onStateChanged: (state) => states.push(state),
        onDraftChanged: () => {},
        onSubmitted: () => undefined,
        onError: (message) => errors.push(message),
      },
    });

    await controller.start();
    asr.emit({ type: 'disconnected', at: Date.now() });

    expect(states.at(-1)).toBe('error');
    expect(errors).toEqual(['Voice input connection was interrupted. Please try again.']);
    expect(timeline).toContainEqual(expect.objectContaining({
      type: 'error',
      message: 'Voice input connection was interrupted. Please try again.',
    }));
  });

  it('does not surface provider disconnects caused by cancel', async () => {
    const asr = new FakeAsrProvider();
    const states: VoiceInputState[] = [];
    const errors: string[] = [];
    const timeline: VoiceTimelineEvent[] = [];
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger((event) => timeline.push(event)),
      callbacks: {
        onStateChanged: (state) => states.push(state),
        onDraftChanged: () => {},
        onSubmitted: () => undefined,
        onError: (message) => errors.push(message),
      },
    });

    await controller.start();
    await controller.cancel();

    expect(controller.currentState).toBe('done');
    expect(states.at(-1)).toBe('done');
    expect(errors).toEqual([]);
    expect(timeline).toContainEqual(expect.objectContaining({ type: 'cancelled' }));
    expect(timeline).not.toContainEqual(expect.objectContaining({ type: 'error' }));
  });

  it('runs optional refinement after submitted text', async () => {
    const asr = new FakeAsrProvider();
    const applied: string[] = [];
    const states: VoiceInputState[] = [];
    const range: EditableRange = {
      id: 'range-1',
      segmentIds: ['placeholder'],
      startOffset: 0,
      endOffset: 5,
      userTouched: false,
    };
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger(),
      stableWaitMs: 0,
      refiner: {
        async refine(input) {
          return {
            accepted: true,
            sourceSegmentIds: input.segmentIds,
            basedOnText: input.text,
            refinedText: 'Hello world.',
            elapsedMs: 1,
          };
        },
      },
      callbacks: {
        onStateChanged: (state) => states.push(state),
        onDraftChanged: () => {},
        onSubmitted: (_text, segment) => ({
          ...range,
          segmentIds: [segment.id],
        }),
        applyRefinement: (_range, refinedText) => {
          applied.push(refinedText);
          return true;
        },
      },
    });

    await controller.start();
    asr.emit({ type: 'partial', text: 'hello world', at: Date.now() });
    await controller.stop();

    expect(states).toContain('refining');
    expect(applied).toEqual(['Hello world.']);
    expect(states.at(-1)).toBe('done');
  });

  it('starts refinement while stop-time ASR finalization is still pending', async () => {
    const asr = new FakeAsrProvider();
    const applied: string[] = [];
    let resolveFlush: (() => void) | undefined;
    let refineCalls = 0;
    asr.flush = async () => {
      await new Promise<void>((resolve) => {
        resolveFlush = resolve;
      });
      asr.emit({ type: 'stable', text: 'hello world', at: Date.now() });
    };

    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger(),
      stableWaitMs: 0,
      refiner: {
        async refine(input) {
          refineCalls += 1;
          return {
            accepted: true,
            sourceSegmentIds: input.segmentIds,
            basedOnText: input.text,
            refinedText: 'Hello world.',
            elapsedMs: 1,
          };
        },
      },
      callbacks: {
        onStateChanged: () => {},
        onDraftChanged: () => {},
        onSubmitted: (_text, segment) => ({
          id: 'range-1',
          segmentIds: [segment.id],
          startOffset: 0,
          endOffset: segment.text.length,
          userTouched: false,
        }),
        applyRefinement: (_range, refinedText) => {
          applied.push(refinedText);
          return true;
        },
      },
    });

    await controller.start();
    asr.emit({ type: 'partial', text: 'hello world', at: Date.now() });
    const stopPromise = controller.stop();
    await Promise.resolve();

    expect(refineCalls).toBe(1);
    expect(applied).toEqual([]);

    resolveFlush?.();
    await stopPromise;
    await Promise.resolve();

    expect(refineCalls).toBe(1);
    expect(applied).toEqual(['Hello world.']);
  });

  it('attempts recover instead of failing on disconnect when provider supports it', async () => {
    const asr = new FakeAsrProvider();
    let recoverCalls = 0;
    asr.recover = async () => {
      recoverCalls += 1;
    };
    const states: VoiceInputState[] = [];
    const errors: string[] = [];
    const timeline: VoiceTimelineEvent[] = [];
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger((event) => timeline.push(event)),
      callbacks: {
        onStateChanged: (state) => states.push(state),
        onDraftChanged: () => {},
        onSubmitted: () => undefined,
        onError: (message) => errors.push(message),
      },
    });

    await controller.start();
    asr.emit({ type: 'disconnected', at: Date.now() });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(recoverCalls).toBe(1);
    expect(errors).toEqual([]);
    expect(states).not.toContain('error');
    expect(timeline).toContainEqual(expect.objectContaining({
      type: 'asr_recovery_attempted',
      trigger: 'disconnected',
      attempt: 1,
    }));
    expect(timeline).toContainEqual(expect.objectContaining({ type: 'asr_recovery_succeeded' }));
  });

  it('does not recover from a partial stall while the transport stays connected', async () => {
    vi.useFakeTimers();
    try {
      const asr = new FakeAsrProvider();
      let recoverCalls = 0;
      asr.recover = async () => {
        recoverCalls += 1;
      };
      const timeline: VoiceTimelineEvent[] = [];
      const controller = new VoiceInputController({
        asr,
        logger: new VoiceTimelineLogger((event) => timeline.push(event)),
        stableWaitMs: 0,
        callbacks: {
          onDraftChanged: () => {},
          onSubmitted: () => undefined,
        },
      });

      await controller.start();
      const voicedChunk = new Int16Array(320).fill(1_000).buffer;
      for (let i = 0; i < 60; i += 1) {
        controller.appendAudio(voicedChunk, {
          capturedAt: Date.now(),
          convertedAt: Date.now(),
          chunkIndex: i,
          sampleRate: 16_000,
          durationMs: 40,
        });
      }

      await vi.advanceTimersByTimeAsync(5_000);

      expect(recoverCalls).toBe(0);
      expect(controller.currentState).toBe('listening');
      expect(timeline).toContainEqual(expect.objectContaining({ type: 'asr_stall_warning' }));
      expect(timeline).not.toContainEqual(expect.objectContaining({ type: 'asr_recovery_attempted' }));

      const stopPromise = controller.stop();
      await vi.advanceTimersByTimeAsync(0);
      await stopPromise;
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps network recover attempts per run', async () => {
    const asr = new FakeAsrProvider();
    let recoverCalls = 0;
    asr.recover = async () => {
      recoverCalls += 1;
    };
    const errors: string[] = [];
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger(),
      callbacks: {
        onDraftChanged: () => {},
        onSubmitted: () => undefined,
        onError: (message) => errors.push(message),
      },
    });

    await controller.start();
    for (let i = 0; i < 3; i += 1) {
      asr.emit({ type: 'disconnected', at: Date.now() });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    asr.emit({ type: 'disconnected', at: Date.now() });

    expect(recoverCalls).toBe(3);
    expect(controller.currentState).toBe('error');
    expect(errors).toEqual(['Voice input connection was interrupted. Please try again.']);
  });

  it('falls through to fail when recover throws after disconnect', async () => {
    const asr = new FakeAsrProvider();
    asr.recover = async () => {
      throw new Error('network down');
    };
    const states: VoiceInputState[] = [];
    const errors: string[] = [];
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger(),
      callbacks: {
        onStateChanged: (state) => states.push(state),
        onDraftChanged: () => {},
        onSubmitted: () => undefined,
        onError: (message) => errors.push(message),
      },
    });

    await controller.start();
    asr.emit({ type: 'disconnected', at: Date.now() });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(states.at(-1)).toBe('error');
    expect(errors.length).toBe(1);
  });

  it('ignores stale refinement results after a new run starts', async () => {
    const asr = new FakeAsrProvider();
    const applied: string[] = [];
    const states: VoiceInputState[] = [];
    let resolveRefine: ((result: RefinementResult) => void) | undefined;

    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger(),
      stableWaitMs: 0,
      refiner: {
        async refine() {
          return await new Promise<RefinementResult>((resolve) => {
            resolveRefine = resolve;
          });
        },
      },
      callbacks: {
        onStateChanged: (state) => states.push(state),
        onDraftChanged: () => {},
        onSubmitted: (_text, segment) => ({
          id: 'range-1',
          segmentIds: [segment.id],
          startOffset: 0,
          endOffset: segment.text.length,
          userTouched: false,
        }),
        applyRefinement: (_range, refinedText) => {
          applied.push(refinedText);
          return true;
        },
      },
    });

    await controller.start();
    asr.emit({ type: 'partial', text: 'old run', at: Date.now() });
    await controller.stop();
    expect(controller.currentState).toBe('refining');

    await controller.cancel();
    await controller.start();
    expect(controller.currentState).toBe('listening');

    resolveRefine?.({
      accepted: true,
      sourceSegmentIds: ['old-segment'],
      basedOnText: 'old run',
      refinedText: 'Old run.',
      elapsedMs: 1,
    });
    await Promise.resolve();

    expect(applied).toEqual([]);
    expect(controller.currentState).toBe('listening');
    expect(states.at(-1)).toBe('listening');
  });

  it('proactively rotates long sessions across multiple cycles without consuming network recovery budget', async () => {
    vi.useFakeTimers();
    try {
      const asr = new FakeAsrProvider();
      let rotateCalls = 0;
      let recoverCalls = 0;
      asr.rotateSession = async () => {
        rotateCalls += 1;
      };
      asr.recover = async () => {
        recoverCalls += 1;
      };
      const timeline: VoiceTimelineEvent[] = [];
      const controller = new VoiceInputController({
        asr,
        logger: new VoiceTimelineLogger((event) => timeline.push(event)),
        sessionRotation: {
          softRotateAfterMs: 30_000,
          hardRotateAfterMs: 35_000,
          pauseQuietMs: 1_000,
        },
        callbacks: {
          onDraftChanged: () => {},
          onSubmitted: acceptSubmission,
        },
      });

      await controller.start();
      for (let cycle = 1; cycle <= 4; cycle += 1) {
        await vi.advanceTimersByTimeAsync(32_000);
        expect(rotateCalls).toBe(cycle);
      }
      expect(recoverCalls).toBe(0);
      expect(controller.currentState).toBe('listening');
      expect(timeline.filter((event) => event.type === 'asr_session_rotation_succeeded')).toHaveLength(4);

      await controller.cancel();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps dictation alive and backs off when a soft proactive rotation fails transiently', async () => {
    vi.useFakeTimers();
    try {
      const asr = new FakeAsrProvider();
      let attempts = 0;
      asr.rotateSession = async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('transient gateway timeout');
      };
      const errors: string[] = [];
      const timeline: VoiceTimelineEvent[] = [];
      const controller = new VoiceInputController({
        asr,
        logger: new VoiceTimelineLogger((event) => timeline.push(event)),
        sessionRotation: {
          softRotateAfterMs: 30_000,
          hardRotateAfterMs: 38_000,
          pauseQuietMs: 1_000,
        },
        callbacks: {
          onDraftChanged: () => {},
          onSubmitted: acceptSubmission,
          onError: (message) => errors.push(message),
        },
      });

      await controller.start();
      await vi.advanceTimersByTimeAsync(32_000);
      expect(attempts).toBe(1);
      expect(controller.currentState).toBe('listening');
      expect(errors).toEqual([]);
      expect(timeline).toContainEqual(expect.objectContaining({
        type: 'asr_session_rotation_failed',
      }));

      await vi.advanceTimersByTimeAsync(7_000);
      expect(attempts).toBe(2);
      expect(timeline).toContainEqual(expect.objectContaining({
        type: 'asr_session_rotation_succeeded',
      }));
      await controller.cancel();
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers when the active connection is lost during a failed rotation', async () => {
    vi.useFakeTimers();
    try {
      const asr = new FakeAsrProvider();
      const recover = vi.fn(async () => {});
      asr.recover = recover;
      asr.rotateSession = async () => {
        asr.emit({ type: 'disconnected', at: Date.now() });
        throw new Error('replacement connection failed');
      };
      const controller = new VoiceInputController({
        asr,
        logger: new VoiceTimelineLogger(() => {}),
        sessionRotation: { softRotateAfterMs: 1_000, hardRotateAfterMs: 2_000, pauseQuietMs: 0 },
        callbacks: { onDraftChanged: () => {}, onSubmitted: acceptSubmission },
      });
      await controller.start();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(recover).toHaveBeenCalledTimes(1);
      expect(controller.currentState).toBe('listening');
      await controller.cancel();
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits until asr.start resolves before emitting asr_stall_warning', async () => {
    vi.useFakeTimers();
    try {
      let releaseStart!: () => void;
      const asr = new FakeAsrProvider();
      asr.start = async () => {
        await new Promise<void>((resolve) => {
          releaseStart = resolve;
        });
      };
      const timeline: VoiceTimelineEvent[] = [];
      const controller = new VoiceInputController({
        asr,
        logger: new VoiceTimelineLogger((event) => timeline.push(event)),
        stableWaitMs: 0,
        callbacks: { onDraftChanged: () => {}, onSubmitted: () => undefined },
      });

      const starting = controller.start();
      const voicedChunk = new Int16Array(320).fill(1_000).buffer;
      for (let i = 0; i < 60; i += 1) {
        controller.appendAudio(voicedChunk, {
          capturedAt: Date.now(),
          convertedAt: Date.now(),
          chunkIndex: i,
          sampleRate: 16_000,
          durationMs: 40,
        });
      }
      await vi.advanceTimersByTimeAsync(5_000);
      expect(timeline).not.toContainEqual(expect.objectContaining({ type: 'asr_stall_warning' }));

      releaseStart();
      await starting;
      await vi.advanceTimersByTimeAsync(3_500);
      expect(timeline).not.toContainEqual(expect.objectContaining({ type: 'asr_stall_warning' }));

      await vi.advanceTimersByTimeAsync(1_000);
      expect(timeline).toContainEqual(expect.objectContaining({ type: 'asr_stall_warning' }));
      await controller.cancel();
    } finally {
      vi.useRealTimers();
    }
  });

  it('deduplicates repeated cancel calls on the same run', async () => {
    const asr = new FakeAsrProvider();
    const stopSpy = vi.spyOn(asr, 'stop');
    const timeline: VoiceTimelineEvent[] = [];
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger((event) => timeline.push(event)),
      callbacks: { onDraftChanged: () => {}, onSubmitted: () => undefined },
    });

    await controller.start();
    await controller.cancel();
    await controller.cancel();

    expect(timeline.filter((event) => event.type === 'cancelled')).toHaveLength(1);
    expect(stopSpy).toHaveBeenCalledTimes(1);
  });

  it('bounds flush, skips empty-transcript recovery, and settles cancelled on interrupted stop without text', async () => {
    vi.useFakeTimers();
    try {
      const asr = new FakeAsrProvider();
      asr.flush = () => new Promise<void>(() => undefined);
      asr.recover = vi.fn(async () => undefined);
      const stopSpy = vi.spyOn(asr, 'stop');
      const onError = vi.fn();
      const states: Array<{ state: string; outcome?: string }> = [];
      const controller = new VoiceInputController({
        asr,
        retryEmptyTranscript: true,
        stableWaitMs: 500,
        logger: new VoiceTimelineLogger(),
        callbacks: {
          onDraftChanged: () => {},
          onSubmitted: () => undefined,
          onError,
          onStateChanged: (state, outcome) => states.push({ state, outcome }),
        },
      });

      await controller.start();
      controller.appendAudio(pcmChunk(1_200), {
        capturedAt: 1,
        convertedAt: 2,
        chunkIndex: 0,
        sampleRate: 16_000,
        durationMs: 40,
      });

      let settled = false;
      const stopping = controller.stop({
        flushTimeoutMs: 250,
        stableWaitMs: 50,
        refinementDeadlineMs: 0,
        interrupted: true,
      }).then(() => { settled = true; });

      await vi.advanceTimersByTimeAsync(249);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(51);
      expect(settled).toBe(true);
      await stopping;
      expect(asr.recover).not.toHaveBeenCalled();
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(onError).not.toHaveBeenCalled();
      expect(states.at(-1)).toEqual({ state: 'done', outcome: 'cancelled' });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves recognized text on interrupted stop without running refinement', async () => {
    vi.useFakeTimers();
    try {
      const asr = new FakeAsrProvider();
      asr.flush = () => new Promise<void>(() => undefined);
      asr.recover = vi.fn(async () => undefined);
      const refine = vi.fn();
      const submitted = vi.fn(acceptSubmission);
      const controller = new VoiceInputController({
        asr,
        refiner: { refine },
        retryEmptyTranscript: true,
        logger: new VoiceTimelineLogger(),
        callbacks: { onDraftChanged: () => {}, onSubmitted: submitted },
      });

      await controller.start();
      controller.appendAudio(pcmChunk(1_200), {
        capturedAt: 1,
        convertedAt: 2,
        chunkIndex: 0,
        sampleRate: 16_000,
        durationMs: 40,
      });
      asr.emit({ type: 'partial', text: 'already heard', at: Date.now() });

      const stopping = controller.stop({
        flushTimeoutMs: 250,
        stableWaitMs: 50,
        refinementDeadlineMs: 0,
        interrupted: true,
      });
      await vi.advanceTimersByTimeAsync(300);
      await stopping;

      expect(submitted).toHaveBeenCalledTimes(1);
      expect(submitted.mock.calls[0]?.[0]).toBe('already heard');
      expect(refine).not.toHaveBeenCalled();
      expect(asr.recover).not.toHaveBeenCalled();
      expect(controller.currentState).toBe('done');
    } finally {
      vi.useRealTimers();
    }
  });

  it('tracks cumulative voiced audio duration across ASR signals and resets per run', async () => {
    const asr = new FakeAsrProvider();
    const controller = new VoiceInputController({
      asr,
      logger: new VoiceTimelineLogger(),
      callbacks: { onDraftChanged: () => {}, onSubmitted: acceptSubmission },
    });

    await controller.start();
    controller.appendAudio(pcmChunk(1_200), {
      capturedAt: 1,
      convertedAt: 2,
      chunkIndex: 0,
      sampleRate: 16_000,
      durationMs: 40,
    });
    asr.emit({ type: 'partial', text: 'hi', at: Date.now() });
    controller.appendAudio(pcmChunk(0), {
      capturedAt: 41,
      convertedAt: 42,
      chunkIndex: 1,
      sampleRate: 16_000,
      durationMs: 40,
    });
    controller.appendAudio(pcmChunk(1_200), {
      capturedAt: 81,
      convertedAt: 82,
      chunkIndex: 2,
      sampleRate: 16_000,
      durationMs: 60,
    });
    expect(controller.totalVoicedMs).toBe(100);
    await controller.cancel();

    await controller.start();
    expect(controller.totalVoicedMs).toBe(0);
    await controller.cancel();
  });
});
