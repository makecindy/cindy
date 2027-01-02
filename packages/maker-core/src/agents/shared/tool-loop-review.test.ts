import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Logger } from '../../interfaces/logger.js';
import { ToolLoopGuard, type ToolLoopGuardVerdict } from './loop-guard.js';
import {
  ToolLoopMonitor,
  type HardToolLoopVerdict,
  type ToolLoopReviewBudget,
  type ToolLoopReviewDecision,
  type ToolLoopReviewer,
} from './tool-loop-review.js';

const logger: Logger = {
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
  child() { return logger; },
};

afterEach(() => {
  vi.useRealTimers();
});

function setup(reviewer?: ToolLoopReviewer, reviewBudget?: ToolLoopReviewBudget) {
  vi.useFakeTimers();
  const stops: HardToolLoopVerdict[] = [];
  const monitor = new ToolLoopMonitor(new ToolLoopGuard(), {
    reviewer,
    reviewBudget,
    context: () => ({ sessionId: 's1', agentKind: 'codex', model: 'm1' }),
    onReviewedStop: (verdict) => stops.push(verdict),
    logger,
  });
  let n = 0;
  const repeat = (varyOutput = false): ToolLoopGuardVerdict => {
    const id = String(n++);
    monitor.onToolUse(id, 'read', { path: 'same.ts' });
    return monitor.onToolResult(id, varyOutput ? `changed ${id}` : 'unchanged');
  };
  const repeatTimes = (times: number, varyOutput = false): ToolLoopGuardVerdict[] =>
    Array.from({ length: times }, () => repeat(varyOutput));
  return { monitor, stops, repeat, repeatTimes };
}

function deferredReviewer() {
  const pending: Array<{ resolve: (decision: ToolLoopReviewDecision) => void; signal: AbortSignal }> = [];
  const reviewer = vi.fn<ToolLoopReviewer>((_request, { signal }) =>
    new Promise((resolve) => pending.push({ resolve, signal })));
  return { reviewer, pending };
}

describe('ToolLoopMonitor', () => {
  it.each([
    ['continue', 'reviewer', 'continue'], ['stop', 'reviewer', 'stop'],
    ['no_candidate', 'no_candidate', 'stop'], ['request_failed', 'request_failed', 'stop'],
    ['unparseable', 'unparseable', 'stop'], ['pending', 'timeout', 'stop'],
    ['none', 'no_reviewer', 'stop'], ['spent', 'budget_exhausted', 'stop'],
  ] as const)('settles repeated schema rejections with %s', async (result, outcome, decision) => {
    const info = vi.spyOn(logger, 'info');
    const reviewer: ToolLoopReviewer = async () => {
      if (result === 'pending') return new Promise(() => {});
      if (result === 'request_failed') throw new Error('offline');
      if (result === 'none' || result === 'spent') throw new Error('unexpected review');
      return result;
    };
    try {
      const t = setup(result === 'none' ? undefined : reviewer, { used: result === 'spent' ? 3 : 0 });
      const receipt = JSON.stringify({ ok: false, errorCode: 'INVALID_ARGS',
        data: { validation_errors: [{ path: ['id'] }], schema: 'x'.repeat(5_000) } });
      let last: ToolLoopGuardVerdict = { kind: 'ok' };
      for (let i = 1; i <= 4; i++) {
        t.monitor.onToolUse(String(i), 'mcp__cindy_scheduler__call_tool', { name: 'schedule_get' });
        last = t.monitor.onToolResult(String(i), receipt, true);
        if (i < 4) expect(last.kind).toBe('ok');
      }
      await vi.advanceTimersByTimeAsync(20_000);
      const event = result === 'none' || result === 'spent' ? 'tool loop review skipped' : 'tool loop review settled';
      expect(info).toHaveBeenCalledWith(event, expect.objectContaining({
        decision, outcome, reason: 'consecutive', count: 4,
      }));
      expect(last.kind === 'hard' || t.stops.length === 1).toBe(decision === 'stop');
    } finally {
      info.mockRestore();
    }
  });

  it('allows repeated transient scheduler errors when no model is available', async () => {
    const reviewer = vi.fn<ToolLoopReviewer>(async () => 'no_candidate');
    const t = setup(reviewer);
    for (let i = 0; i < 24; i++) {
      t.monitor.onToolUse(String(i), 'mcp__cindy_scheduler__call_tool', { name: 'schedule_get', args: { id: 'job' } });
      expect(t.monitor.onToolResult(String(i), '{"ok":false,"errorCode":"DEVICE_OFFLINE"}', true).kind).toBe('ok');
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(reviewer).toHaveBeenCalledOnce();
    expect(t.stops).toHaveLength(0);
  });

  it.each([
    ['read', { path: 'missing.ts' }, 'ENOENT: no such file or directory', 'continue', 'reviewer', 'continue'],
    ['read', { path: 'missing.ts' }, 'ENOENT: no such file or directory', 'stop', 'reviewer', 'stop'],
    ['read', { path: 'missing.ts' }, 'ENOENT: no such file or directory', 'no_candidate', 'no_candidate', 'stop'],
    ['read', { path: 'missing.ts' }, 'ENOENT: no such file or directory', 'request_failed', 'request_failed', 'stop'],
    ['read', { path: 'missing.ts' }, 'ENOENT: no such file or directory', 'unparseable', 'unparseable', 'stop'],
    ['read', { path: 'missing.ts' }, 'ENOENT: no such file or directory', 'pending', 'timeout', 'stop'],
    ['read', { path: 'missing.ts' }, 'ENOENT: no such file or directory', 'none', 'no_reviewer', 'stop'],
    ['read', { path: 'missing.ts' }, 'ENOENT: no such file or directory', 'spent', 'budget_exhausted', 'stop'],
    ['mcp__other__call_tool', { id: 'x' }, '{"ok":false,"error":"permission denied"}', 'no_candidate', 'no_candidate', 'stop'],
    ['mcp__other__call_tool', { id: 'x' }, '{"ok":false,"error":"permission denied"}', 'none', 'no_reviewer', 'stop'],
  ] as const)('settles repeated identical errors for %s with %s', async (toolName, input, output, result, outcome, decision) => {
    const info = vi.spyOn(logger, 'info');
    const reviewer = vi.fn<ToolLoopReviewer>(async () => {
      if (result === 'pending') return new Promise(() => {});
      if (result === 'request_failed') throw new Error('offline');
      if (result === 'none' || result === 'spent') throw new Error('unexpected review');
      return result;
    });
    try {
      const t = setup(result === 'none' ? undefined : reviewer, { used: result === 'spent' ? 3 : 0 });
      let last: ToolLoopGuardVerdict = { kind: 'ok' };
      for (let i = 1; i <= 4; i++) {
        t.monitor.onToolUse(String(i), toolName, input);
        last = t.monitor.onToolResult(String(i), output, true);
        if (i < 4) expect(last.kind).toBe('ok');
      }
      await vi.advanceTimersByTimeAsync(20_000);
      const event = result === 'none' || result === 'spent' ? 'tool loop review skipped' : 'tool loop review settled';
      expect(info).toHaveBeenCalledWith(event, expect.objectContaining({
        decision, outcome, reason: 'consecutive', count: 4, toolName,
      }));
      if (result === 'none' || result === 'spent') {
        expect(last).toMatchObject({ kind: 'hard', reason: 'consecutive', count: 4, toolName, final: false });
        expect(t.stops).toHaveLength(0);
      } else {
        expect(last.kind).toBe('ok');
        expect(t.stops.length).toBe(decision === 'stop' ? 1 : 0);
      }
      if (decision === 'continue') {
        for (let i = 5; i <= 24; i++) {
          t.monitor.onToolUse(String(i), toolName, input);
          expect(t.monitor.onToolResult(String(i), output, true).kind).toBe('ok');
        }
        expect(reviewer).toHaveBeenCalledTimes(1);
        t.monitor.onToolUse('25', toolName, input);
        expect(t.monitor.onToolResult('25', output, true).kind).toBe('ok');
        expect(reviewer).toHaveBeenCalledTimes(2);
      } else if (result === 'no_candidate' || result === 'request_failed' || result === 'unparseable' || result === 'pending') {
        t.monitor.onToolUse('5', toolName, input);
        expect(t.monitor.onToolResult('5', output, true).kind).toBe('ok');
        expect(reviewer).toHaveBeenCalledTimes(2);
      }
    } finally {
      info.mockRestore();
    }
  });

  it('allows varying error outputs when no model is available', async () => {
    const reviewer = vi.fn<ToolLoopReviewer>(async () => 'no_candidate');
    const t = setup(reviewer);
    for (let i = 0; i < 24; i++) {
      t.monitor.onToolUse(String(i), 'mcp__other__call_tool', { id: 'x' });
      expect(t.monitor.onToolResult(String(i), `error ${i}`, true).kind).toBe('ok');
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(reviewer).toHaveBeenCalledOnce();
    expect(t.stops).toHaveLength(0);
  });

  it('restarts an in-flight review when identical calls flip between ok and error streaks', async () => {
    const { reviewer, pending } = deferredReviewer();
    const t = setup(reviewer);
    for (let i = 0; i < 4; i++) {
      t.monitor.onToolUse(`ok-${i}`, 'read', { path: 'flaky.ts' });
      expect(t.monitor.onToolResult(`ok-${i}`, 'same output', false).kind).toBe('ok');
    }
    expect(reviewer).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 3; i++) {
      t.monitor.onToolUse(`err-${i}`, 'read', { path: 'flaky.ts' });
      expect(t.monitor.onToolResult(`err-${i}`, 'same output', true).kind).toBe('ok');
      expect(pending[0]?.signal.aborted).toBe(false);
    }
    t.monitor.onToolUse('err-3', 'read', { path: 'flaky.ts' });
    expect(t.monitor.onToolResult('err-3', 'same output', true).kind).toBe('ok');
    expect(pending[0]?.signal.aborted).toBe(true);
    expect(reviewer).toHaveBeenCalledTimes(2);
    pending[1]?.resolve('no_candidate' as ToolLoopReviewDecision);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.stops).toHaveLength(1);

    const reverse = deferredReviewer();
    const t2 = setup(reverse.reviewer);
    for (let i = 0; i < 4; i++) {
      t2.monitor.onToolUse(`err-${i}`, 'read', { path: 'flaky.ts' });
      expect(t2.monitor.onToolResult(`err-${i}`, 'same output', true).kind).toBe('ok');
    }
    expect(reverse.reviewer).toHaveBeenCalledTimes(1);
    t2.monitor.onToolUse('ok-0', 'read', { path: 'flaky.ts' });
    expect(t2.monitor.onToolResult('ok-0', 'same output', false).kind).toBe('ok');
    expect(reverse.pending[0]?.signal.aborted).toBe(true);
    expect(reverse.reviewer).toHaveBeenCalledTimes(2);
    reverse.pending[1]?.resolve('no_candidate' as ToolLoopReviewDecision);
    await vi.advanceTimersByTimeAsync(0);
    expect(t2.stops).toHaveLength(0);
  });

  it('allows suspicion without a reviewer but retains the final limit', () => {
    const t = setup();
    const verdicts = t.repeatTimes(30);
    expect(verdicts.slice(0, 29).every((verdict) => verdict.kind === 'ok')).toBe(true);
    expect(verdicts[29]).toMatchObject({ kind: 'hard', count: 30, final: true });
  });

  it('keeps running during review and grants a grace window on continue', async () => {
    const { reviewer, pending } = deferredReviewer();
    const t = setup(reviewer);
    expect(t.repeatTimes(6).every((verdict) => verdict.kind === 'ok')).toBe(true);
    expect(reviewer).toHaveBeenCalledTimes(1);
    expect(reviewer.mock.calls[0]?.[0]).toMatchObject({
      sessionId: 's1', agentKind: 'codex', model: 'm1',
      verdict: { reason: 'consecutive', count: 4, toolName: 'read' },
    });
    expect(reviewer.mock.calls[0]?.[0].evidence).toHaveLength(4);

    pending[0]?.resolve('continue');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.stops).toEqual([]);
    expect(t.repeatTimes(20).every((verdict) => verdict.kind === 'ok')).toBe(true);
    expect(reviewer).toHaveBeenCalledTimes(1);
    t.repeat();
    expect(reviewer).toHaveBeenCalledTimes(2);
  });

  it('reports a reviewed stop through onReviewedStop', async () => {
    const { reviewer, pending } = deferredReviewer();
    const t = setup(reviewer);
    t.repeatTimes(4);
    pending[0]?.resolve('stop');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.stops).toEqual([expect.objectContaining({ reason: 'consecutive', count: 4 })]);
  });

  it('allows reviewer failure and timeout, with grace and no late stop', async () => {
    const failing = setup(vi.fn<ToolLoopReviewer>(async () => { throw new Error('no model'); }));
    failing.repeatTimes(4);
    await vi.advanceTimersByTimeAsync(0);
    expect(failing.stops).toHaveLength(0);
    expect(failing.repeatTimes(20).every((v) => v.kind === 'ok')).toBe(true);

    const { reviewer, pending } = deferredReviewer();
    const slow = setup(reviewer);
    slow.repeatTimes(4);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(slow.stops).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(slow.stops).toHaveLength(0);
    expect(pending[0]?.signal.aborted).toBe(true);
    pending[0]?.resolve('stop');
    await vi.advanceTimersByTimeAsync(0);
    expect(slow.stops).toHaveLength(0);
    expect(slow.repeatTimes(20).every((v) => v.kind === 'ok')).toBe(true);
  });

  it('returns final verdicts immediately and discards the in-flight review', async () => {
    const { reviewer, pending } = deferredReviewer();
    const t = setup(reviewer);
    const verdicts = t.repeatTimes(30);
    expect(verdicts.slice(0, 29).every((verdict) => verdict.kind === 'ok')).toBe(true);
    expect(verdicts[29]).toMatchObject({ kind: 'hard', count: 30, final: true });
    expect(pending[0]?.signal.aborted).toBe(true);
    pending[0]?.resolve('stop');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.stops).toEqual([]);
  });

  it('discards a pending review once the flagged pattern is broken', async () => {
    const { reviewer, pending } = deferredReviewer();
    const t = setup(reviewer);
    t.repeatTimes(4);
    t.monitor.onToolUse('wait', 'TaskOutput', { task_id: 'x' });
    t.monitor.onToolResult('wait', 'running');
    expect(pending[0]?.signal.aborted).toBe(false);
    t.monitor.onToolUse('edit', 'Edit', { file_path: 'a.ts', old_string: 'a', new_string: 'b' });
    expect(t.monitor.onToolResult('edit', 'updated').kind).toBe('ok');
    expect(pending[0]?.signal.aborted).toBe(true);
    pending[0]?.resolve('stop');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.stops).toEqual([]);
  });

  it('keeps a pending review when a burst repeat is ignored', async () => {
    vi.useFakeTimers();
    const { reviewer, pending } = deferredReviewer();
    const stops: HardToolLoopVerdict[] = [];
    const monitor = new ToolLoopMonitor(new ToolLoopGuard({ burstRepeatGapMs: 2_000 }), {
      reviewer, context: () => ({ sessionId: 's1', agentKind: 'codex', model: 'm1' }),
      onReviewedStop: (verdict) => stops.push(verdict), logger,
    });
    for (let i = 0; i < 12; i++) {
      vi.advanceTimersByTime(3_000);
      monitor.onToolUse(`r${i}`, 'read', { path: 'same.ts' });
      expect(monitor.onToolResult(`r${i}`, `changed ${i}`).kind).toBe('ok');
    }
    expect(reviewer).toHaveBeenCalledTimes(1);
    monitor.onToolUse('burst', 'read', { path: 'same.ts' });
    expect(monitor.onToolResult('burst', 'changed again').kind).toBe('ok');
    expect(pending[0]?.signal.aborted).toBe(false);
    pending[0]?.resolve('stop');
    await vi.advanceTimersByTimeAsync(0);
    expect(stops).toHaveLength(1);
  });

  it('discards a pending review once a different call replaces the flagged pattern', async () => {
    const { reviewer, pending } = deferredReviewer();
    const t = setup(reviewer);
    t.repeatTimes(12, true);
    expect(reviewer).toHaveBeenCalledTimes(1);
    t.monitor.onToolUse('edit', 'Edit', { file_path: 'a.ts', old_string: 'a', new_string: 'b' });
    t.monitor.onToolResult('edit', 'updated');
    expect(pending[0]?.signal.aborted).toBe(true);
    pending[0]?.resolve('stop');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.stops).toEqual([]);
    expect(reviewer).toHaveBeenCalledTimes(2);
  });

  it('discards a settled review while a replacement call is still in flight', async () => {
    const { reviewer, pending } = deferredReviewer();
    const t = setup(reviewer);
    t.repeatTimes(4);
    t.monitor.onToolUse('build', 'exec', { cmd: 'pnpm build' });
    pending[0]?.resolve('stop');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.stops).toEqual([]);
  });

  it('applies a settled review when in-flight calls belong to the reviewed pattern', async () => {
    const { reviewer, pending } = deferredReviewer();
    const t = setup(reviewer);
    t.repeatTimes(4);
    t.monitor.onToolUse('again', 'read', {});
    t.monitor.onToolUse('again', 'read', { path: 'same.ts' });
    t.monitor.onToolUse('wait', 'TaskOutput', { task_id: 'x' });
    expect(pending[0]?.signal.aborted).toBe(false);
    pending[0]?.resolve('stop');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.stops).toHaveLength(1);
  });

  it('ignores review results after dispose or a new turn', async () => {
    const { reviewer, pending } = deferredReviewer();
    const t = setup(reviewer);
    t.repeatTimes(4);
    t.monitor.dispose();
    pending[0]?.resolve('stop');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.stops).toEqual([]);

    t.monitor.resetTurn();
    t.repeatTimes(4);
    t.monitor.resetTurn();
    pending[1]?.resolve('stop');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.stops).toEqual([]);
  });

  it('stops reviewing after three reviews in one turn', async () => {
    const reviewer = vi.fn<ToolLoopReviewer>(async () => 'continue');
    const t = setup(reviewer);
    for (let review = 0; review < 3; review++) {
      t.repeatTimes(review === 0 ? 12 : 21, true);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(reviewer).toHaveBeenCalledTimes(3);
    const verdicts = t.repeatTimes(21, true);
    expect(verdicts.slice(0, 20).every((verdict) => verdict.kind === 'ok')).toBe(true);
    expect(verdicts[20]).toEqual({ kind: 'ok' });
    expect(reviewer).toHaveBeenCalledTimes(3);
  });

  it('waits for the last allowed review instead of cancelling it at the limit', async () => {
    const { reviewer, pending } = deferredReviewer();
    const t = setup(reviewer);
    t.repeatTimes(12, true);
    for (let review = 0; review < 2; review++) {
      pending[review]?.resolve('continue');
      await vi.advanceTimersByTimeAsync(0);
      t.repeatTimes(21, true);
    }
    expect(reviewer).toHaveBeenCalledTimes(3);
    expect(t.repeatTimes(5, true).every((verdict) => verdict.kind === 'ok')).toBe(true);
    expect(pending[2]?.signal.aborted).toBe(false);
    pending[2]?.resolve('continue');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.stops).toEqual([]);
  });

  it('shares one review budget across monitors of the same turn', async () => {
    const reviewer = vi.fn<ToolLoopReviewer>(async () => 'continue');
    const budget: ToolLoopReviewBudget = { used: 0 };
    const first = setup(reviewer, budget);
    const second = setup(reviewer, budget);
    first.repeatTimes(12, true);
    await vi.advanceTimersByTimeAsync(0);
    second.repeatTimes(12, true);
    await vi.advanceTimersByTimeAsync(0);
    first.repeatTimes(21, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(reviewer).toHaveBeenCalledTimes(3);
    const verdicts = second.repeatTimes(21, true);
    expect(verdicts[20]).toEqual({ kind: 'ok' });
    expect(reviewer).toHaveBeenCalledTimes(3);
  });

  it('captures the latest streamed explanation with bounded evidence and clears it on a new turn', async () => {
    const reviewer = vi.fn<ToolLoopReviewer>(async () => 'continue');
    const t = setup(reviewer);
    t.monitor.onAssistantText('Old plan.');
    t.repeat();
    t.monitor.onAssistantText('The animation ');
    t.monitor.onAssistantText('is still changing.\n');
    t.monitor.onAssistantText('x'.repeat(5_000));
    t.repeatTimes(3);
    const explanation = reviewer.mock.calls[0]![0].assistantExplanation!;
    expect(explanation).toMatch(/^The animation is still changing\.\n…\(/);
    expect(explanation).not.toContain('Old plan.');
    expect(explanation.length).toBeLessThan(100);
    await vi.advanceTimersByTimeAsync(0);
    t.monitor.resetTurn();
    t.repeatTimes(4);
    expect(reviewer.mock.calls[1]?.[0].assistantExplanation).toBe('');
  });
});
