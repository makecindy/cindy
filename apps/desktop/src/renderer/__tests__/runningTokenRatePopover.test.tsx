// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { TurnGenerationTrace } from '@/components/status/TurnGenerationTrace';
import {
  RunningTokenRatePopover,
  useRunningTokenRateHistory,
} from '@/features/cc-agent/RunningTokenRatePopover';
import {
  clearRateHistoryCache,
  emptyRateHistory,
} from '@/features/cc-agent/lib/runningTokenRateHistory';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { rate?: string }) =>
      key === 'chat.runningStatus.tokenRate' ? `${options?.rate} tok/s` : key,
  }),
}));
afterEach(cleanup);

it('keeps the panel reading after it stops being live for the status bar, including after remount', () => {
  vi.useFakeTimers();
  try {
    clearRateHistoryCache();
    function Probe({ tokens }: { tokens: number }) {
      const history = useRunningTokenRateHistory({ sessionKey: 'freshness', startedAt: 1,
        outputTokens: tokens, generationDurationMs: tokens * 10, generationReliable: true });
      return <div data-testid="rate">{history.latestRate ?? 'waiting'}:{history.samples.length}:{history.latestRateFresh ? 'live' : 'old'}</div>;
    }
    const view = render(<Probe tokens={0} />);
    view.rerender(<Probe tokens={100} />);
    expect(screen.getByTestId('rate').textContent).toBe('100:1:live');
    act(() => vi.advanceTimersByTime(59_999));
    expect(screen.getByTestId('rate').textContent).toBe('100:1:live');
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByTestId('rate').textContent).toBe('100:1:old');
    view.unmount();
    const again = render(<Probe tokens={100} />);
    expect(screen.getByTestId('rate').textContent).toBe('100:1:old');
    again.rerender(<Probe tokens={200} />);
    expect(screen.getByTestId('rate').textContent).toBe('100:2:live');
    again.unmount();
  } finally { clearRateHistoryCache(); vi.useRealTimers(); }
});

it('shows the observed peak as soon as one exists, without waiting for a chart sample', () => {
  const props = {
    elapsedText: '1s',
    rate: null,
    rateText: null,
    averageRate: null,
    outputTokens: 0,
  };
  const peak = () => screen.getByText('chat.runningStatus.observedPeak').nextElementSibling;
  const { rerender } = render(
    <RunningTokenRatePopover {...props} history={emptyRateHistory(1)} />,
  );
  fireEvent.click(screen.getByRole('button'));
  expect(peak()?.textContent).toBe('—');

  rerender(
    <RunningTokenRatePopover
      {...props}
      history={{ ...emptyRateHistory(1), peak: 120 }}
    />,
  );
  expect(screen.getByRole('img').querySelectorAll('path')).toHaveLength(1);
  expect(peak()?.textContent).toBe('120 tok/s');
});

it('keeps pinned history while its trigger falls back to tokens or elapsed-only', () => {
  const props = {
    elapsedText: '10s',
    rate: '100',
    rateText: '100 tok/s',
    averageRate: '100',
    outputTokens: 1000,
    history: {
      startedAt: 1,
      baseline: null,
      lastReport: null,
      peak: 100,
      latestRate: 100,
      samples: [{ durationMs: 1000, outputTokens: 100, rate: 100 }],
    },
  };
  const { rerender } = render(<RunningTokenRatePopover {...props} />);
  const trigger = screen.getByRole('button');
  fireEvent.click(trigger);
  const dialog = screen.getByRole('dialog');
  rerender(
    <RunningTokenRatePopover
      {...props}
      rate={null}
      averageRate={null}
      rateText="1.2k tok"
      isTokenCount
    />,
  );
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(trigger.textContent).toContain('1.2k tok');
  expect(trigger.getAttribute('aria-label')).not.toContain('currentRate');
  const image = screen.getByRole('img');
  const chart = image.parentElement!;
  const rect = vi.spyOn(chart, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 120, 48));
  try {
    expect(image.querySelector('circle')).toBeNull();
    fireEvent.pointerMove(chart, { clientX: 110, clientY: 12 });
    expect(screen.getByTestId('trace-readout').textContent).toContain('0:01');
    expect(image.querySelectorAll('circle')).toHaveLength(1);
    fireEvent.pointerLeave(chart);
    expect(image.querySelector('circle')).toBeNull();
  } finally { rect.mockRestore(); }
  rerender(<RunningTokenRatePopover {...props} rateText={null} />);
  expect(trigger.textContent).toBe('10s');
  expect(screen.getByRole('dialog')).toBe(dialog);
  rerender(<RunningTokenRatePopover {...props} />);
  expect(trigger.textContent).toContain('100 tok/s');
  expect(screen.getByRole('dialog')).toBe(dialog);
});

it('pins the card on click and dismisses with Escape, returning focus to the speed', async () => {
  render(
    <RunningTokenRatePopover
      elapsedText="10s"
      rate="100"
      rateText="100 tok/s"
      averageRate="110"
      outputTokens={1000}
      history={{
        startedAt: 1,
        baseline: { durationMs: 10000, outputTokens: 1000 },
        lastReport: { durationMs: 10000, outputTokens: 1000 },
        peak: 120,
        latestRate: 100,
        samples: [
          { durationMs: 1000, outputTokens: 120, rate: 120 },
          { durationMs: 10000, outputTokens: 1000, rate: 100 },
        ],
      }}
    />,
  );
  const trigger = screen.getByRole('button');
  const elapsed = screen.getByText('10s');
  expect(elapsed.closest('button')).toBe(trigger);
  fireEvent.pointerMove(elapsed, { pointerType: 'mouse' });
  await screen.findByRole('tooltip');
  fireEvent.click(elapsed);
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(screen.getByRole('img').querySelectorAll('path')).toHaveLength(3);
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});

it.each(['Escape', 'close'] as const)(
  'clears hover after pinned dismissal via %s and allows a fresh hover',
  async (dismissal) => {
    render(
      <RunningTokenRatePopover
        elapsedText="10s"
        rate="100"
        rateText="100 tok/s"
        averageRate="110"
        outputTokens={1000}
        history={{
          startedAt: 1,
          baseline: null,
          lastReport: null,
          peak: 100,
          latestRate: null,
          samples: [],
        }}
      />,
    );
    const trigger = screen.getByRole('button');
    fireEvent.pointerMove(trigger, { pointerType: 'mouse' });
    await screen.findByRole('tooltip');
    fireEvent.click(trigger);
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.pointerLeave(trigger);
    fireEvent.pointerMove(trigger, { pointerType: 'mouse' });
    // real-wait: the popover dismissal uses the production 550ms hover grace period.
    await act(() => new Promise((resolve) => setTimeout(resolve, 550)));
    expect(screen.queryByRole('tooltip')).toBeNull();
    if (dismissal === 'Escape') {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    } else {
      fireEvent.click(screen.getByRole('button', { name: 'titleBar.close' }));
    }
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(screen.getByRole('button')).toBe(trigger);
    fireEvent.pointerLeave(trigger);
    fireEvent.pointerEnter(trigger);
    fireEvent.pointerMove(trigger, { pointerType: 'mouse' });
    await screen.findByRole('tooltip');
  },
);

it('keeps the pinned card across turns while awaiting a fresh rate', async () => {
  function Harness({
    startedAt,
    outputTokens,
    generationDurationMs,
  }: {
    startedAt: number | null;
    outputTokens: number;
    generationDurationMs: number;
  }) {
    const history = useRunningTokenRateHistory({
      sessionKey: null,
      startedAt,
      outputTokens,
      generationDurationMs,
      generationReliable: true,
    });
    return (
      <RunningTokenRatePopover
        elapsedText="10s"
        rate={history.latestRate === null ? null : String(history.latestRate)}
        rateText="speed"
        averageRate="75"
        outputTokens={outputTokens}
        history={history}
      />
    );
  }
  const { rerender } = render(<Harness startedAt={1} outputTokens={0} generationDurationMs={0} />);
  rerender(<Harness startedAt={1} outputTokens={100} generationDurationMs={1000} />);
  const trigger = screen.getByRole('button');
  fireEvent.click(trigger);
  const dialog = screen.getByRole('dialog');
  rerender(<Harness startedAt={null} outputTokens={150} generationDurationMs={2000} />);
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(screen.getByRole('button', { name: /speed/ })).toBe(trigger);
  expect(dialog.textContent).toContain('50');
  expect(screen.getByRole('img').querySelectorAll('path')).toHaveLength(3);
  rerender(<Harness startedAt={2} outputTokens={0} generationDurationMs={0} />);
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(screen.getByRole('img').querySelectorAll('path')).toHaveLength(1);
  expect(screen.getByRole('dialog').textContent).toContain('—');
  rerender(<Harness startedAt={2} outputTokens={20} generationDurationMs={500} />);
  expect(screen.getByRole('dialog').textContent).toContain('—');
  rerender(<Harness startedAt={2} outputTokens={40} generationDurationMs={1000} />);
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(screen.getByRole('dialog').textContent).toContain('40');
  expect(screen.getByRole('img').querySelectorAll('path').length).toBeLessThan(3);
});

it('keeps a clicked panel open through outside clicks and focus changes, and closes from the trigger', async () => {
  const onPinnedChange = vi.fn();
  render(
    <>
      <input aria-label="composer" />
      <RunningTokenRatePopover
        elapsedText="10s"
        rate="100"
        rateText="100 tok/s"
        averageRate="110"
        outputTokens={1000}
        history={{
          startedAt: 1,
          baseline: null,
          lastReport: null,
          peak: 0,
          latestRate: null,
          samples: [],
        }}
        onPinnedChange={onPinnedChange}
      />
    </>,
  );
  const trigger = screen.getByRole('button');
  fireEvent.click(trigger);
  expect(onPinnedChange).toHaveBeenLastCalledWith(true);
  const dialog = screen.getByRole('dialog');
  const composer = screen.getByRole('textbox');
  fireEvent.pointerDown(composer);
  fireEvent.pointerUp(composer);
  fireEvent.click(composer);
  act(() => composer.focus());
  expect(document.activeElement).toBe(composer);
  expect(screen.getByRole('dialog')).toBe(dialog);
  fireEvent.click(trigger);
  fireEvent.pointerLeave(trigger);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.queryByRole('tooltip')).toBeNull();
  expect(onPinnedChange).toHaveBeenLastCalledWith(false);
});

it('restores speed history from the per-session cache after remounting', () => {
  clearRateHistoryCache();
  function Harness({
    sessionKey,
    startedAt,
    outputTokens,
    generationDurationMs,
  }: {
    sessionKey: string | null;
    startedAt: number | null;
    outputTokens: number;
    generationDurationMs: number;
  }) {
    const history = useRunningTokenRateHistory({
      sessionKey,
      startedAt,
      outputTokens,
      generationDurationMs,
      generationReliable: true,
    });
    return (
      <RunningTokenRatePopover
        elapsedText="10s"
        rate={history.latestRate === null ? null : String(history.latestRate)}
        rateText="speed"
        averageRate={null}
        outputTokens={outputTokens}
        history={history}
      />
    );
  }
  const first = render(
    <Harness sessionKey="cache-a" startedAt={1} outputTokens={0} generationDurationMs={0} />,
  );
  first.rerender(
    <Harness sessionKey="cache-a" startedAt={1} outputTokens={100} generationDurationMs={1000} />,
  );
  first.rerender(
    <Harness sessionKey="cache-a" startedAt={1} outputTokens={150} generationDurationMs={2000} />,
  );
  first.unmount();

  const second = render(
    <Harness sessionKey="cache-a" startedAt={1} outputTokens={200} generationDurationMs={3000} />,
  );
  fireEvent.click(screen.getByRole('button'));
  expect(screen.getByRole('img').querySelectorAll('path')).toHaveLength(3);
  expect(screen.getByRole('dialog').textContent).toContain('50');
  second.unmount();

  render(<Harness sessionKey="cache-b" startedAt={1} outputTokens={0} generationDurationMs={0} />);
  fireEvent.click(screen.getByRole('button'));
  expect(screen.getByRole('img').querySelectorAll('path')).toHaveLength(1);
  expect(screen.getByRole('dialog').textContent).toContain('—');
});

it.each([
  [500, 10000],
  [50, 500],
  [50, 10000],
  [500, 500],
])(
  'preserves the last measured rate on idle restore with %i tokens / %i ms',
  (outputTokens, generationDurationMs) => {
    clearRateHistoryCache();
    function Harness({
      sessionKey,
      startedAt,
      outputTokens,
      generationDurationMs,
    }: {
      sessionKey: string | null;
      startedAt: number | null;
      outputTokens: number;
      generationDurationMs: number;
    }) {
      const history = useRunningTokenRateHistory({
        sessionKey,
        startedAt,
        outputTokens,
        generationDurationMs,
        generationReliable: true,
      });
      return (
        <RunningTokenRatePopover
          elapsedText="10s"
          rate={history.latestRate === null ? null : String(history.latestRate)}
          rateText="speed"
          averageRate={null}
          outputTokens={outputTokens}
          history={history}
        />
      );
    }
    const first = render(
      <Harness sessionKey="idle-a" startedAt={1} outputTokens={0} generationDurationMs={0} />,
    );
    first.rerender(
      <Harness sessionKey="idle-a" startedAt={1} outputTokens={100} generationDurationMs={1000} />,
    );
    first.unmount();

    render(
      <Harness
        sessionKey="idle-a"
        startedAt={null}
        outputTokens={outputTokens}
        generationDurationMs={generationDurationMs}
      />,
    );
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByRole('img').querySelectorAll('path')).toHaveLength(1);
    expect(screen.getByRole('dialog').textContent).not.toContain('44.4');
    expect(screen.getByText('100', { selector: 'span' })).toBeTruthy();
  },
);

it('draws reasoning per finished request under the speed curve, and nothing when none was reported', () => {
  const props = { elapsedText: '10s', rate: '100', rateText: '100 tok/s', averageRate: '100', outputTokens: 1000 };
  const history = {
    ...emptyRateHistory(1),
    peak: 100,
    latestRate: 100,
    samples: [
      { durationMs: 1000, outputTokens: 100, rate: 100 },
      { durationMs: 9000, outputTokens: 900, rate: 100 },
    ],
  };
  const strokes = () => screen.getByRole('img').querySelectorAll('[data-testid="thinking-stroke"]');
  const view = render(<RunningTokenRatePopover {...props} history={{ ...history, marks: [
    { durationMs: 2000, thinkingTokens: null, requests: 1 },
    { durationMs: 5000, thinkingTokens: null, requests: 1 },
  ], markStartedAt: 1 }} />);
  fireEvent.click(screen.getByRole('button'));
  expect(strokes()).toHaveLength(0);
  expect(screen.queryByText('chat.runningStatus.thinkingShare')).toBeNull();

  view.rerender(<RunningTokenRatePopover {...props} history={{ ...history, marks: [
    { durationMs: 2000, thinkingTokens: 4096, requests: 1 },
    { durationMs: 5000, thinkingTokens: 0, requests: 1 },
    { durationMs: 9400, thinkingTokens: 516, requests: 1 },
  ], markStartedAt: 1, turnThinkingTokens: 4612, turnThinkingOutputTokens: 10_000 }} />);
  expect(strokes()).toHaveLength(3);
  const lengths = [...strokes()].map((stroke) => {
    const [, from, to] = /M[\d.]+ ([\d.]+)V([\d.]+)/.exec(stroke.getAttribute('d') ?? '') ?? [];
    return Number(to) - Number(from);
  });
  expect(lengths[0]).toBeGreaterThan(lengths[2]);
  expect(lengths[2]).toBeGreaterThan(lengths[1]);
  expect(lengths[1]).toBeGreaterThan(0);
  expect(screen.getByText('chat.runningStatus.thinkingShare').nextElementSibling?.textContent).toBe('46%');
});

it('sums a finished turn up in one line, with or without a reported reasoning split', () => {
  const trace = {
    durationMs: 28_000,
    requests: 5,
    speed: [[1000, 40], [14_000, 60], [27_000, 50]] as Array<[number, number]>,
    marks: [[200, 300, 1], [600, 216, 1], [14_000, -1, 1], [20_000, 0, 1], [28_000, 4096, 1]] as Array<[number, number, number]>,
    reportedOutputTokens: 9_000,
  };
  const caption = () => [...(screen.getByTestId('turn-generation-trace').lastElementChild?.children ?? [])]
    .map((part) => part.textContent);
  const view = render(<TurnGenerationTrace trace={trace} />);
  expect(screen.getByRole('img').querySelectorAll('[data-testid="thinking-stroke"]')).toHaveLength(3);
  expect(caption()).toEqual(['usageDetails.traceThinkingShare', 'usageDetails.traceRequests']);
  view.rerender(<TurnGenerationTrace trace={{
    ...trace, marks: trace.marks.map(([at, , requests]) => [at, -1, requests]), reportedOutputTokens: 0,
  }} />);
  expect(screen.getByRole('img').querySelectorAll('[data-testid="thinking-stroke"]')).toHaveLength(0);
  expect(caption()).toEqual(['usageDetails.traceRequests']);
  view.rerender(<TurnGenerationTrace trace={{
    ...trace,
    marks: trace.marks.map(([at, , requests]) => [at, -1, requests]),
    reportedOutputTokens: 3_096,
    reportedThinkingTokens: 2_793,
  }} />);
  expect(screen.getByRole('img').querySelectorAll('[data-testid="thinking-stroke"]')).toHaveLength(0);
  expect(caption()).toEqual(['usageDetails.traceThinkingShare', 'usageDetails.traceRequests']);
  view.rerender(<TurnGenerationTrace trace={{
    durationMs: 0, requests: 2, speed: [], marks: [[0, -1, 1]],
    reportedOutputTokens: 3_096, reportedThinkingTokens: 2_793,
  }} />);
  expect(screen.queryByRole('img')).toBeNull();
  expect(caption()).toEqual(['usageDetails.traceThinkingShare', 'usageDetails.traceRequests']);
});

it('says what is at the picked moment, and mentions reasoning only where there was some', () => {
  const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockReturnValue({ left: 0, top: 100, width: 288, height: 74, right: 288, bottom: 174, x: 0, y: 100, toJSON: () => ({}) });
  try {
    render(<TurnGenerationTrace trace={{
      durationMs: 28_000,
      requests: 3,
      speed: [[1000, 40], [14_000, 60], [27_000, 50]],
      marks: [[200, 300, 1], [14_200, 0, 1], [28_000, 4096, 1]],
      reportedOutputTokens: 9_000,
    }} />);
    const chart = screen.getByRole('img').parentElement!;
    const readout = () => screen.queryByTestId('trace-readout');
    const lines = () => [...(readout()?.children ?? [])].map((line) => line.textContent);
    expect(readout()).toBeNull();
    fireEvent.pointerMove(chart, { clientX: 6, clientY: 120 });
    expect(lines()).toEqual(['usageDetails.performanceRateLine0:01', 'usageDetails.traceThinkingTokens']);
    expect(screen.getByTestId('trace-pick')).toBeTruthy();
    fireEvent.pointerMove(chart, { clientX: 144, clientY: 120 });
    expect(lines()).toHaveLength(1);
    fireEvent.pointerMove(chart, { clientX: 72, clientY: 120 });
    expect(lines()).toHaveLength(1);
    for (const event of ['scroll', 'resize', 'blur']) {
      fireEvent.pointerMove(chart, { clientX: 72, clientY: 120 });
      expect(readout()).not.toBeNull();
      fireEvent(window, new Event(event));
      expect(readout()).toBeNull();
    }
    fireEvent.pointerMove(chart, { clientX: 72, clientY: 120 });
    fireEvent.pointerLeave(chart);
    expect(readout()).toBeNull();
    expect(screen.queryByTestId('trace-pick')).toBeNull();
  } finally { rect.mockRestore(); }
});


it('reads the single settled point in a running speed popover', () => {
  const { container } = render(<RunningTokenRatePopover elapsedText="42s" rate="41.4"
    rateText="41.4 tok/s" averageRate="41.4" outputTokens={1740}
    history={{ ...emptyRateHistory(1), samples: [{ durationMs: 42_000, rate: 41.4, kind: 'request' }] }} />);
  fireEvent.click(container.querySelector('button')!);
  const chart = screen.getByRole('img').parentElement!;
  const rect = vi.spyOn(chart, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 120, 48));
  try {
    fireEvent.pointerDown(chart, { clientX: 110, clientY: 12 });
    expect(screen.getByTestId('trace-readout').textContent).toContain('41.4 tok/s0:42');
  } finally { rect.mockRestore(); }
});
