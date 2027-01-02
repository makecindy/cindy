// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ts from 'typescript';
import type { TokenSpeedSnapshot } from '@cindy/maker-shared/usage-format';
import { afterEach, expect, it, vi } from 'vitest';
import { formatSessionDuration } from '@/lib/sessionDurationFormat';
import { useAllBackgroundWorkStalled } from '@/hooks/useAllBackgroundWorkStalled';
import { useInViewport } from '@/hooks/useInViewport';
import { Tip } from '@/components/ui/tooltip';
import { RunningTokenCount } from '@/features/cc-agent/RunningTokenCount';
import {
  RunningTokenRatePopover,
  useRunningTokenRateHistory,
} from '@/features/cc-agent/RunningTokenRatePopover';
import {
  formatRecentOutputTokenRate,
  formatRunningTokenCount,
  resolveRunningUsageMeta,
} from '@/features/cc-agent/lib/runningTokenUsage';

vi.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string, values?: { rate?: string; tokens?: string }) =>
    [key, values?.rate ?? values?.tokens].filter(Boolean).join(' '),
}) }));

const source = readFileSync(
  resolve(__dirname, '../features/cc-agent/CCAgentSessionView.tsx'),
  'utf8',
);
const ast = ts.createSourceFile(
  'view.tsx',
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);
const component = ast.statements.find(
  (node) => ts.isFunctionDeclaration(node) && node.name?.text === 'RunningStatusBar',
);
const centerGroup = ast.statements.find(
  (node) => ts.isFunctionDeclaration(node) && node.name?.text === 'ComposerCenterGroup',
);
if (!component || !centerGroup) throw new Error('RunningStatusBar components not found');
const compiled = ts.transpileModule([centerGroup, component].map(node => node.getText(ast).replace(/^export\s+/, '')).join('\n'), {
  compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
}).outputText;
const Icon = () => null;
const deps = {
  React,
  useCallback,
  useEffect,
  useRef,
  useState,
  useTranslation: () => ({ t: (key: string) => key }),
  useReducedMotion: vi.fn(() => true),
  useInViewport,
  useAllBackgroundWorkStalled,
  BackgroundCommandsPopover: ({ children }: { children: React.ReactNode }) => children,
  useRunningIndicatorPreference: () => ({ style: 'sparkle', setStyle: () => {} }),
  RunningIndicator: ({ reducedMotion }: { reducedMotion: boolean }) => <i data-indicator-still={String(reducedMotion)} />,
  useIndicatorAccent: () => undefined,
  runningTextClass: () => undefined,
  RunningText: ({ text }: { text: string }) => text,
  resolveRunningIndicatorPhase: () => 'thinking',
  RunningTokenCount,
  Tip,
  localizeAgentStatus: (status: string) => status,
  cn: (...classes: unknown[]) => classes.filter(Boolean).join(' '),
  Check: Icon,
  Activity: Icon,
  Layers: Icon,
  CircleDashed: () => React.createElement('span', { 'data-testid': 'status-queued-icon' }),
  Sparkles: () => React.createElement('span', { 'data-testid': 'status-working-icon' }),
  Spinner: Icon,
  Square: Icon,
  ArrowDown: Icon,
  STATUS_BAR_FADE_MS: 400,
  RunningTokenRatePopover,
  useRunningTokenRateHistory,
  useTurnElapsed: vi.fn<() => number | null>(() => 1000),
  formatRecentOutputTokenRate,
  formatRunningTokenCount,
  resolveRunningUsageMeta,
  formatSessionDuration,
};
const RunningStatusBar = new Function(
  'deps',
  `const {${Object.keys(deps).join(',')}} = deps; ${compiled}; return RunningStatusBar;`,
)(deps) as React.ComponentType<{
  visible: boolean;
  suppressContent?: boolean;
  suppressDone?: boolean;
  viewVisible?: boolean;
  preparing?: boolean;
  queuedWaiting?: boolean;
  backgroundTasksRunning?: boolean;
  onStopBackgroundTasks?: () => void;
  rightLeadingSlot?: React.ReactNode;
  centeredSlot?: React.ReactNode;
  composerHeaderRef?: React.Ref<HTMLDivElement>;
  status: string;
  reconnectStatus?: string | null;
  startedAt: number;
  agentKind?: string | null;
  tokenUsage: number;
  outputTokens: number;
  generationDurationMs: number;
  generationReliable?: boolean;
  tokenSpeed?: TokenSpeedSnapshot;
}>;

afterEach(cleanup);

it('hides the lingering completion status on error and keeps success feedback after retry', () => {
  const props = { status: 'Thinking', startedAt: 1, tokenUsage: 0, outputTokens: 0, generationDurationMs: 0 };
  const { rerender } = render(<RunningStatusBar {...props} visible />);
  rerender(<RunningStatusBar {...props} visible={false} status="Done" suppressDone />);
  expect(screen.queryByText('Done')).toBeNull();
  rerender(<RunningStatusBar {...props} visible />);
  rerender(<RunningStatusBar {...props} visible={false} status="Done" />);
  expect(screen.getByText('Done')).toBeTruthy();
});

it('keeps the running icon still while the session view is not visible', () => {
  deps.useReducedMotion.mockReturnValue(false);
  const props = {
    visible: true, status: 'Thinking', startedAt: 1, tokenUsage: 1,
    outputTokens: 0, generationDurationMs: 0,
  };
  const { container, rerender } = render(<RunningStatusBar {...props} />);
  const still = () => container.querySelector('[data-indicator-still]')!.getAttribute('data-indicator-still');
  const textClass = () => container.querySelector('[data-running-status-text]')!.className;
  expect(still()).toBe('false');
  expect(textClass()).toContain('status-bar-shimmer');
  rerender(<RunningStatusBar {...props} viewVisible={false} />);
  expect(still()).toBe('true');
  expect(textClass()).not.toContain('status-bar-shimmer');
});

it('keeps the running icon still when the status row leaves the viewport', () => {
  deps.useReducedMotion.mockReturnValue(false);
  let report: (entries: Array<{ isIntersecting: boolean }>) => void = () => {};
  vi.stubGlobal('IntersectionObserver', class {
    constructor(cb: typeof report) { report = cb; }
    observe() {}
    disconnect() {}
  });
  try {
    const props = {
      visible: true, status: 'Thinking', startedAt: 1, tokenUsage: 1,
      outputTokens: 0, generationDurationMs: 0,
    };
    const { container } = render(<RunningStatusBar {...props} />);
    const still = () => container.querySelector('[data-indicator-still]')!.getAttribute('data-indicator-still');
    expect(still()).toBe('false');
    act(() => report([{ isIntersecting: false }]));
    expect(still()).toBe('true');
    act(() => report([{ isIntersecting: true }]));
    expect(still()).toBe('false');
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(['reduced motion', 'reconnect', 'queued input'] as const)(
  'restarts the status shimmer without replaying an old cycle after %s',
  (interruption) => {
    deps.useReducedMotion.mockReturnValue(false);
    try {
      const props = {
        visible: true, status: 'Thinking', startedAt: 1, tokenUsage: 1,
        outputTokens: 0, generationDurationMs: 0,
      };
      const { container, rerender } = render(<RunningStatusBar {...props} />);
      const statusLabel = () => container.querySelector('[data-running-status-text]')!;
      const playing = statusLabel();
      const updated = { ...props, tokenUsage: 2 };
      rerender(<RunningStatusBar {...updated} />);
      expect(statusLabel()).toBe(playing);

      deps.useReducedMotion.mockReturnValue(interruption === 'reduced motion');
      rerender(<RunningStatusBar {...updated}
        reconnectStatus={interruption === 'reconnect' ? 'Reconnecting' : null}
        queuedWaiting={interruption === 'queued input'} />);
      expect(statusLabel()).toBe(playing);

      deps.useReducedMotion.mockReturnValue(false);
      rerender(<RunningStatusBar {...updated} />);
      const restarted = statusLabel();
      expect(restarted).not.toBe(playing);
      fireEvent.animationEnd(restarted);
      expect(statusLabel()).toBe(restarted);
    } finally {
      deps.useReducedMotion.mockReturnValue(true);
    }
  },
);

it('shows the queued reason and hides the previous turn metrics while the queue waits', () => {
  const props = {
    visible: true, preparing: true, queuedWaiting: true, status: '排队中',
    startedAt: 1, tokenUsage: 1234, outputTokens: 1234, generationDurationMs: 1000,
  };
  const { container } = render(<RunningStatusBar {...props} />);
  expect(screen.getByText('排队中')).toBeTruthy();
  expect(container.querySelector('[data-running-status-meta]')).toBeNull();
  expect(screen.getByTestId('status-queued-icon')).toBeTruthy();
  expect(screen.queryByTestId('status-working-icon')).toBeNull();
});

it('keeps the composer anchor and centered controls mounted while runtime content appears and disappears', () => {
  const anchor = React.createRef<HTMLDivElement>();
  const props = { visible: false, status: 'Done', startedAt: 1, tokenUsage: 0,
    outputTokens: 0, generationDurationMs: 0, composerHeaderRef: anchor,
    centeredSlot: <button>Plan control</button> };
  const { container, rerender } = render(<RunningStatusBar {...props} />);
  const mounted = anchor.current;
  expect(mounted?.isConnected).toBe(true);
  expect(screen.getByRole('button', { name: 'Plan control' })).toBeTruthy();
  expect(container.querySelector('[data-running-status-label]')).toBeNull();
  rerender(<RunningStatusBar {...props} visible status="Running" />);
  expect(anchor.current).toBe(mounted);
  expect(container.querySelector('[data-running-status-label]')?.textContent).toBe('Running');
  rerender(<RunningStatusBar {...props} suppressContent />);
  expect(anchor.current).toBe(mounted);
  expect(screen.getAllByRole('button', { name: 'Plan control' })).toHaveLength(1);
  expect(container.querySelector('[data-running-status-label]')).toBeNull();
  expect(container.querySelector('[data-running-status-meta]')).toBeNull();
  rerender(<RunningStatusBar {...props} suppressContent centeredSlot={null} composerHeaderRef={undefined} />);
  expect(container.firstChild).toBeNull();
});

it('keeps background stop available during remote preparation without displaying old metrics', () => {
  const stop = vi.fn();
  const props = { visible: true, preparing: true, status: 'Waiting for remote response',
    startedAt: 1, tokenUsage: 1234, outputTokens: 1234, generationDurationMs: 1000 };
  const { container, rerender } = render(<RunningStatusBar {...props} />);
  expect(container.querySelector('[data-running-status-meta]')).toBeNull();
  rerender(<RunningStatusBar {...props} backgroundTasksRunning onStopBackgroundTasks={stop} />);
  fireEvent.click(screen.getByRole('button', { name: 'chat.backgroundActivity.stopAll' }));
  expect(stop).toHaveBeenCalledOnce();
  expect(container.querySelector('[data-running-status-meta]')?.textContent).not.toContain('1234');
  expect(screen.queryByRole('dialog')).toBeNull();
});

it.each([false, true])('reconnect hides stale speed and pinned history, then waits for fresh samples (pinned=%s)', (pinned) => {
  const props = {
    visible: true, status: 'Generating...', startedAt: 1, tokenUsage: 1000,
    outputTokens: 0, generationDurationMs: 0, generationReliable: true,
  };
  const { container, rerender } = render(<RunningStatusBar {...props} />);
  const measured = { ...props, outputTokens: 465, generationDurationMs: 10000 };
  rerender(<RunningStatusBar {...measured} />);
  const trigger = () => container.querySelector('[data-running-status-meta] button');
  expect(trigger()?.textContent).toContain('chat.runningStatus.tokenRate');
  if (pinned) {
    fireEvent.click(trigger()!);
    expect(screen.getByRole('dialog').textContent).toContain('46.5');
  }

  rerender(<RunningStatusBar {...measured} reconnectStatus="Reconnecting 1/5" />);
  expect(screen.getByText('Reconnecting 1/5')).toBeTruthy();
  expect(screen.queryByText('Generating...')).toBeNull();
  expect(trigger()).toBeNull();
  expect(container.querySelector('[data-running-status-meta]')?.textContent).not.toContain('token');
  expect(screen.queryByRole('dialog')).toBeNull();

  rerender(<RunningStatusBar {...measured} reconnectStatus="Reconnecting 2/5" />);
  expect(screen.getByText('Reconnecting 2/5')).toBeTruthy();
  expect(trigger()).toBeNull();

  rerender(<RunningStatusBar {...measured} />);
  expect(screen.getByText('Generating...')).toBeTruthy();
  expect(trigger()).not.toBeNull();
  expect(trigger()?.textContent).not.toContain('chat.runningStatus.waitingSample');
  expect(trigger()?.textContent).not.toContain('chat.runningStatus.tokenRate');
  expect(screen.queryByRole('dialog')).toBeNull();
  rerender(<RunningStatusBar {...measured} outputTokens={515} generationDurationMs={11000} />);
  expect(trigger()?.textContent).toContain('chat.runningStatus.tokenRate');
  fireEvent.click(trigger()!);
  expect(screen.getByRole('dialog').textContent).toContain('50');
});

it('reconnect hides token fallback for harnesses without reliable generation timing', () => {
  const { container } = render(<RunningStatusBar
    visible status="Generating..." reconnectStatus="Reconnecting" startedAt={1}
    tokenUsage={1000} outputTokens={465} generationDurationMs={0} generationReliable={false}
  />);
  expect(screen.getByText('Reconnecting')).toBeTruthy();
  expect(container.querySelector('[data-running-status-meta]')?.textContent).not.toContain('token');
});

it('opens measured zero history and restores fallback across reliability and turn changes', () => {
  const props = {
    visible: true,
    status: 'Thinking',
    startedAt: 1,
    tokenUsage: 100,
    outputTokens: 0,
    generationDurationMs: 1000,
    generationReliable: true,
  };
  const { container, rerender } = render(<RunningStatusBar {...props} />);
  const trigger = () => container.querySelector('[data-running-status-meta] button');
  expect(trigger()).toBeNull();
  rerender(<RunningStatusBar {...props} generationDurationMs={2000} />);
  expect(trigger()).not.toBeNull();
  fireEvent.click(trigger()!);
  expect(screen.getByRole('dialog').textContent).not.toContain('—');
  fireEvent.click(screen.getByRole('button', { name: 'titleBar.close' }));
  rerender(<RunningStatusBar {...props} generationDurationMs={2000} generationReliable={false} />);
  expect(trigger()).toBeNull();
  rerender(<RunningStatusBar {...props} startedAt={2} />);
  expect(trigger()).toBeNull();
  rerender(<RunningStatusBar {...props} startedAt={2} generationDurationMs={2000} />);
  expect(trigger()).not.toBeNull();
});

it('shows the last measurement in the panel during tool execution and request warm-up', () => {
  const speed = { rate: 85, average: 100, tokens: 500, elapsedMs: 5_000, streaming: true, peak: 1750 };
  const props = {
    visible: true,
    status: 'Running bash…',
    startedAt: 1,
    tokenUsage: 500,
    outputTokens: 500,
    generationDurationMs: 5_000,
    generationReliable: true,
    tokenSpeed: speed,
  };
  const { container, rerender } = render(<RunningStatusBar {...props} />);
  const trigger = () => container.querySelector('[data-running-status-meta] button');
  fireEvent.click(trigger()!);
  expect(screen.getByRole('dialog')).toBeTruthy();
  const currentRate = () => screen.getByText('chat.runningStatus.currentRate').nextElementSibling;
  const value = (label: string) => screen.getByText(label).nextElementSibling;
  expect(currentRate()?.textContent).toContain('85');
  rerender(
    <RunningStatusBar {...props} tokenSpeed={{ ...speed, streaming: false, rate: speed.average, totalOutputTokens: 5_300 }} />,
  );
  expect(trigger()?.textContent).not.toContain('tokenRate');
  expect(currentRate()?.textContent).toContain('85');
  expect(value('chat.runningStatus.averageRate')?.textContent).toContain('100');
  expect(value('chat.runningStatus.outputTotal')?.textContent).toContain('5.3k');
  expect(value('chat.runningStatus.observedPeak')?.textContent).not.toContain('—');

  rerender(<RunningStatusBar {...props} tokenSpeed={{ ...speed, rate: 0 }} />);
  expect(trigger()?.textContent).not.toContain('tokenRate');
  expect(currentRate()?.textContent).toContain('85');

  rerender(<RunningStatusBar {...props} tokenSpeed={{ ...speed, rate: 100 }} />);
  expect(currentRate()?.textContent).toContain('100');
  const latest = { rate: 41.4, atMs: 5_000, kind: 'request' as const, measuredAt: Date.now() };
  rerender(<RunningStatusBar {...props} tokenSpeed={{ ...speed, streaming: false,
    measurement: { average: 37, latest } }} />);
  expect(trigger()?.textContent).toContain('chat.runningStatus.tokenRate');
  expect(trigger()?.textContent).not.toContain('recentTokenRate');
  expect(screen.getByText('chat.runningStatus.lastRequestRate', { selector: 'div' }).nextElementSibling?.textContent).toContain('41.4');
  expect(value('chat.runningStatus.averageRate')?.textContent).toContain('37');
});

it.each([true, false])(
  'plan review preserves the collapsed indicator and suppresses a pinned panel (running=%s)',
  (visible) => {
    const props = {
      visible: true,
      status: 'Thinking',
      startedAt: Date.now(),
      tokenUsage: 100,
      outputTokens: 100,
      generationDurationMs: 1000,
    };
    const indicator = <button aria-label="Controlled session">Device</button>;
    const { container, rerender } = render(
      <RunningStatusBar {...props} rightLeadingSlot={indicator} />,
    );
    fireEvent.click(container.querySelector('[data-running-status-meta] button')!);
    expect(screen.getByRole('button', { name: 'titleBar.close' })).toBeTruthy();

    rerender(
      <RunningStatusBar
        {...props}
        visible={visible}
        suppressContent
        rightLeadingSlot={indicator}
      />,
    );
    expect(screen.getByRole('button', { name: 'Controlled session' })).toBeTruthy();
    expect(container.querySelector('[data-running-status-meta]')).toBeNull();
    expect(screen.queryByRole('button', { name: 'titleBar.close' })).toBeNull();

    rerender(<RunningStatusBar {...props} visible={visible} suppressContent />);
    expect(container.childElementCount).toBe(0);
  },
);

it.each([
  ['commands still working', 2, 1, false, 'chat.backgroundActivity.bashWorkStatus', true],
  ['only long-lived services left', 2, 0, false, 'chat.backgroundActivity.bashServiceStatus', false],
  ['a plugin engine still working after its answer', 0, 0, true, 'chat.backgroundActivity.pluginEngineStatus', true],
] as const)('background commands: %s', (_label, total, working, pluginEngine, statusKey, shimmers) => {
  const Bar = RunningStatusBar as React.ComponentType<Record<string, unknown>>;
  const { container } = render(<Bar
    visible status="Done" startedAt={1} tokenUsage={0} outputTokens={0} generationDurationMs={0}
    backgroundTasksRunning backgroundBashOnlyCount={total} backgroundBashWorkCount={working}
    backgroundPluginEngine={pluginEngine}
  />);
  expect(screen.getByText(statusKey)).toBeTruthy();
  expect(container.querySelector('.status-bar-shimmer') !== null).toBe(shimmers);
});

it.each([
  ['all work commands are silent', { a: 300_000, b: 300_000 }, true],
  ['one command still prints', { a: 300_000, b: 1_000 }, false],
])('possibly stuck status: %s', async (_label, ages: Record<string, number>, stalled) => {
  const readTail = vi.fn(async (_sessionId: string, taskId: string) => (
    { ok: true as const, text: '', size: 0, ageMs: ages[taskId], truncated: false }
  ));
  const previousApi = window.electronAPI;
  window.electronAPI = { ...previousApi, maker: { ...previousApi?.maker, readBackgroundTaskOutputTail: readTail } } as never;
  try {
    const Bar = RunningStatusBar as React.ComponentType<Record<string, unknown>>;
    const { container } = render(<Bar
      visible status="Done" startedAt={1} tokenUsage={0} outputTokens={0} generationDurationMs={0}
      backgroundTasksRunning backgroundBashOnlyCount={3} backgroundBashWorkCount={2}
      backgroundCommands={{ sessionId: 's', tasks: [{ taskId: 'a' }, { taskId: 'b' }, { taskId: 'dev', service: true }] }}
    />);
    await waitFor(() => expect(readTail).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(stalled ? 'chat.backgroundActivity.bashStalledStatus' : 'chat.backgroundActivity.bashWorkStatus')).toBeTruthy();
    expect(container.querySelector('.status-bar-shimmer') !== null).toBe(!stalled);
  } finally {
    window.electronAPI = previousApi;
  }
});

it('shows streamed token count while tokenSpeed is warming up with rate 0', () => {
  const { container, rerender } = render(
    <RunningStatusBar
      visible
      status="Generating..."
      startedAt={1}
      tokenUsage={0}
      outputTokens={0}
      generationDurationMs={0}
      generationReliable
      tokenSpeed={{ rate: 0, average: 60, tokens: 120, elapsedMs: 2_000, streaming: true }}
    />,
  );
  const trigger = () => container.querySelector('[data-running-status-meta] button');
  expect(trigger()?.textContent).toContain('chat.runningStatus.tokenCount');
  expect(trigger()?.textContent).not.toContain('chat.runningStatus.tokenRate');

  rerender(
    <RunningStatusBar
      visible
      status="Generating..."
      startedAt={1}
      tokenUsage={0}
      outputTokens={0}
      generationDurationMs={0}
      generationReliable
      tokenSpeed={{ rate: 85, average: 70, tokens: 210, elapsedMs: 3_000, streaming: true, peak: 85 }}
    />,
  );
  expect(trigger()?.textContent).toContain('chat.runningStatus.tokenRate');

  rerender(
    <RunningStatusBar
      visible
      status="Generating..."
      startedAt={1}
      tokenUsage={0}
      outputTokens={0}
      generationDurationMs={0}
      generationReliable
      tokenSpeed={{ rate: 0, average: 70, tokens: 230, elapsedMs: 3_400, streaming: true, peak: 85 }}
    />,
  );
  expect(trigger()?.textContent).toContain('chat.runningStatus.tokenCount');
  expect(trigger()?.textContent).not.toContain('chat.runningStatus.tokenRate');
});

it('explains the Claude turn total without applying that scope to other engines', () => {
  const props = {
    visible: true, status: 'Thinking', startedAt: 1, tokenUsage: 915800,
    outputTokens: 100, generationDurationMs: 0, generationReliable: false,
  };
  const { container, rerender } = render(<RunningStatusBar {...props} agentKind="cc" />);
  const badge = () => container.querySelector('[data-running-status-meta] [aria-description]');
  expect(badge()?.textContent).toContain('915.8k');
  expect(badge()?.getAttribute('aria-description')).toBe('chat.runningStatus.claudeTokenCountHint');
  expect(badge()?.getAttribute('tabindex')).toBe('0');
  for (const agentKind of ['codex', 'pi', 'acp', null]) {
    rerender(<RunningStatusBar {...props} agentKind={agentKind} />);
    expect(badge()).toBeNull();
    expect(container.textContent).toContain('915.8k');
  }
});

it('explains a confirmed Claude count in the speed panel but never an output-only estimate or a rate', () => {
  const props = {
    visible: true, status: 'Generating...', startedAt: 1, agentKind: 'cc',
    tokenUsage: 915800, outputTokens: 100, generationDurationMs: 2000,
    tokenSpeed: { rate: 0, average: 60, tokens: 120, elapsedMs: 2000, streaming: true },
  };
  const { container, rerender } = render(<RunningStatusBar {...props} />);
  const trigger = () => container.querySelector('[data-running-status-meta] button')!;
  const hint = 'chat.runningStatus.claudeTokenCountHint';
  expect(trigger().textContent).toContain('915.8k');
  expect(trigger().getAttribute('aria-description')).toBe(hint);
  fireEvent.click(trigger());
  expect(screen.getByRole('dialog').textContent).toContain('chat.runningStatus.tokenCount');
  expect(screen.getByRole('dialog').textContent).toContain(hint);
  rerender(<RunningStatusBar {...props} tokenUsage={0} />);
  expect(trigger().getAttribute('aria-description')).toBeNull();
  expect(screen.getByRole('dialog').textContent).not.toContain(hint);
  rerender(<RunningStatusBar {...props} tokenSpeed={{ ...props.tokenSpeed, tokens: 240, rate: 80, elapsedMs: 3000 }} />);
  expect(trigger().textContent).toContain('chat.runningStatus.tokenRate');
  expect(trigger().getAttribute('aria-description')).toBeNull();
  expect(screen.getByRole('dialog').textContent).not.toContain(hint);
});

it('shows tokens alone until the executing device supplies elapsed time', () => {
  deps.useTurnElapsed.mockReturnValue(null);
  try {
    const { container } = render(<RunningStatusBar visible status="Thinking" startedAt={1}
      tokenUsage={1000} outputTokens={100} generationDurationMs={5000} />);
    const meta = container.querySelector('[data-running-status-meta]')!;
    expect(meta.textContent).toContain('tokenCount');
    expect(meta.textContent).not.toMatch(/·|0s/);
  } finally {
    deps.useTurnElapsed.mockReturnValue(1000);
  }
});
