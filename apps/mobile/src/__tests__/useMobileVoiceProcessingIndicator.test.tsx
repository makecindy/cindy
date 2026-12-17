// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MobileVoiceState } from '@/session/mobileVoiceInput';
import { useMobileVoiceProcessingIndicator } from '@/session/useMobileVoiceProcessingIndicator';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let value: ReturnType<typeof useMobileVoiceProcessingIndicator>;
function Probe({ state, sending }: { state: MobileVoiceState; sending: boolean }) {
  value = useMobileVoiceProcessingIndicator(state, { sending });
  return null;
}
async function render(state: MobileVoiceState, sending = false) {
  await act(async () => root.render(createElement(Probe, { state, sending })));
}
beforeEach(() => {
  vi.useFakeTimers();
  root = createRoot(document.createElement('div'));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
});

it('keeps the stopping state for 150 ms before showing the processing spinner', async () => {
  await render('listening');
  expect(value).toEqual({ showProcessing: false, stopping: false });
  await render('submitting');
  expect(value).toEqual({ showProcessing: false, stopping: true });
  await act(async () => vi.advanceTimersByTimeAsync(149));
  expect(value.showProcessing).toBe(false);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(value).toEqual({ showProcessing: true, stopping: false });
  await render('refining');
  expect(value).toEqual({ showProcessing: true, stopping: false });
});

it('never shows the spinner when stop finishes within the delay, and re-arms per stop', async () => {
  await render('submitting');
  await act(async () => vi.advanceTimersByTimeAsync(100));
  await render('done');
  await act(async () => vi.advanceTimersByTimeAsync(500));
  expect(value).toEqual({ showProcessing: false, stopping: false });
  await render('submitting');
  expect(value).toEqual({ showProcessing: false, stopping: true });
});

it('leaves progress to send during transcription and restores standalone voice feedback after failure', async () => {
  await render('listening');
  await render('submitting', true);
  expect(value).toEqual({ showProcessing: false, stopping: false });
  await act(async () => vi.advanceTimersByTimeAsync(500));
  expect(value.showProcessing).toBe(false);
  await render('refining', true);
  expect(value.showProcessing).toBe(false);
  await render('error');
  await render('submitting');
  await act(async () => vi.advanceTimersByTimeAsync(150));
  expect(value.showProcessing).toBe(true);
});
