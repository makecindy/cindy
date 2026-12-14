import { describe, expect, it } from 'vitest';

import { parsePiSubagentProgress } from '../subagent-progress.js';

function payload(extra: Record<string, unknown> = {}): unknown {
  return { details: { __cindySubagent: 1, taskId: 'sa-1', status: 'running', ...extra } };
}

describe('parsePiSubagentProgress', () => {
  it('maps a progress notify onto the shared agent task card fields', () => {
    expect(
      parsePiSubagentProgress(
        payload({
          agentName: 'scout',
          task: 'survey the auth flow',
          model: 'claude-haiku-4-5',
          totalTokens: 12_345,
          toolUses: 7,
          durationMs: 4_200,
        }),
      ),
    ).toEqual({
      update: {
        provider: 'pi',
        taskId: 'sa-1',
        parentToolUseId: 'sa-1',
        status: 'running',
        subagentObservation: {
          kind: 'progress',
          logicalSubagentId: 'sa-1',
          parentToolUseId: 'sa-1',
        },
        title: 'scout',
        description: 'survey the auth flow',
        model: 'claude-haiku-4-5',
        usage: { totalTokens: 12_345, toolUses: 7, durationMs: 4_200 },
      },
    });
  });

  it('carries terminal states and the final summary', () => {
    for (const status of ['completed', 'failed', 'stopped'] as const) {
      const update = parsePiSubagentProgress(payload({ status, summary: 'found 3 call sites' }));
      expect(update?.update.status).toBe(status);
      expect(update?.update.summary).toBe('found 3 call sites');
    }
  });

  it('ignores partial results that are not marked cindy subagent progress', () => {
    expect(parsePiSubagentProgress({ content: [{ type: 'text', text: 'Working...' }] })).toBeNull();
    expect(parsePiSubagentProgress({ details: { taskId: 'sa-1', status: 'running' } })).toBeNull();
    expect(parsePiSubagentProgress({ details: { __cindySubagent: '1', taskId: 'sa-1' } })).toBeNull();
    expect(parsePiSubagentProgress(undefined)).toBeNull();
    expect(parsePiSubagentProgress('running')).toBeNull();
    expect(parsePiSubagentProgress({ details: [{ __cindySubagent: 1 }] })).toBeNull();
  });

  it('requires a taskId — an unlinkable update cannot address a card', () => {
    expect(parsePiSubagentProgress({ details: { __cindySubagent: 1, status: 'running' } })).toBeNull();
    expect(parsePiSubagentProgress(payload({ taskId: '   ' }))).toBeNull();
  });

  it('never invents a terminal state for an unknown status', () => {
    expect(parsePiSubagentProgress(payload({ status: 'bogus' }))?.update.status).toBe('running');
    expect(parsePiSubagentProgress(payload({ status: undefined }))?.update.status).toBe('running');
  });

  it('drops malformed usage numbers instead of surfacing them', () => {
    const update = parsePiSubagentProgress(
      payload({ totalTokens: -5, toolUses: Number.NaN, durationMs: 'soon' }),
    );
    expect(update?.update.usage).toBeUndefined();
  });

  it('keeps partial usage when only some counters are known', () => {
    expect(parsePiSubagentProgress(payload({ toolUses: 2 }))?.update.usage).toEqual({ toolUses: 2 });
  });

  it('never rewrites taskId — a truncated id would stop matching the same card', () => {
    const longId = 'sa-' + 'x'.repeat(500);
    const update = parsePiSubagentProgress(payload({ taskId: longId }));
    expect(update?.update.taskId).toBe(longId);
    expect(update?.update.parentToolUseId).toBe(longId);
    expect(update?.update.taskId).not.toContain('…');
    expect(parsePiSubagentProgress(payload({ taskId: '  sa-9  ' }))?.update.taskId).toBe('sa-9');
  });

  it('surfaces the delegated usage components so the parent turn can account for them', () => {
    const progress = parsePiSubagentProgress(
      payload({ usage: { input: 100, output: 20, cacheRead: 5, cacheWrite: 2, cost: 0.0125 } }),
    );
    expect(progress?.delegatedUsage).toEqual({ input: 100, output: 20, cacheRead: 5, cacheWrite: 2, cost: 0.0125 });
  });

  it('drops an all-zero or malformed delegated usage payload', () => {
    expect(parsePiSubagentProgress(payload({ usage: { input: 0, output: 0 } }))?.delegatedUsage).toBeUndefined();
    expect(parsePiSubagentProgress(payload({ usage: 'nope' }))?.delegatedUsage).toBeUndefined();
    expect(parsePiSubagentProgress(payload())?.delegatedUsage).toBeUndefined();
    expect(
      parsePiSubagentProgress(payload({ usage: { input: Number.NaN, output: -3, cost: 1 } }))?.delegatedUsage,
    ).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 1 });
  });

  it('truncates long text so a chatty subagent cannot flood the event stream', () => {
    const update = parsePiSubagentProgress(payload({ task: 'x'.repeat(5_000) }));
    expect(update?.update.description?.length).toBe(2_000);
    expect(update?.update.description?.endsWith('…')).toBe(true);
  });
});
