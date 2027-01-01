import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '@cindy/maker-core';
import { beginScheduledGroupOutput, projectScheduledGroupOutput, beginQuietScheduledOutput, projectQuietScheduledOutput } from '../silent-output.js';

describe('quiet scheduled presentation boundary', () => {
  it.each(['codex', 'claude-code', 'pi'] as const)('preserves %s terminal accounting, errors and interactions', (source) => {
    const close = beginQuietScheduledOutput('check', 'run');
    const origin = { kind: 'scheduler' as const, scheduleId: 'check', scheduleName: 'Check', runId: 'run' };
    const done: AgentEvent = { type: 'done', source, turnOrigin: origin, data: { result: 'No changes', finalText: 'No changes', usage: { outputTokens: 7 } } };
    try {
      expect(projectQuietScheduledOutput(done)?.data).toEqual({ result: '', finalText: '', usage: { outputTokens: 7 } });
      expect(done.data).toMatchObject({ result: 'No changes' });
      for (const type of ['error', 'interaction', 'status'] as AgentEvent['type'][]) {
        const event: AgentEvent = { type, source, turnOrigin: origin, data: { message: 'Requires attention' } };
        expect(projectQuietScheduledOutput(event)).toBe(event);
      }
      const unrelated: AgentEvent = { type: 'text', source, turnOrigin: { ...origin, runId: 'other' }, data: { text: 'User reply' } };
      expect(projectQuietScheduledOutput(unrelated)).toBe(unrelated);
    } finally { close(); }
    expect(projectQuietScheduledOutput(done)).toBe(done);
  });
});

it('releases ambiguous prefixes, leaves ordinary replies and errors intact, and scopes silence to one run', () => {
  const turnOrigin = { kind: 'scheduler' as const, scheduleId: 'check', scheduleName: 'Check', runId: 'group' };
  const close = beginScheduledGroupOutput('check', 'group');
  const seen: AgentEvent[] = [];
  const project = (event: AgentEvent) => projectScheduledGroupOutput(event, pending => seen.push(pending));
  const text = (value: string): AgentEvent => ({ type: 'text', turnOrigin, data: { text: value } });
  const marker = text('NO_REPLY');
  try {
    expect(project(marker)).toBeNull();
    expect(project(text(' is documented'))?.data).toEqual({ text: 'NO_REPLY is documented' });
    expect(project(text('NO_REPLY'))?.data).toEqual({ text: 'NO_REPLY' });
    project({ type: 'tool_use', turnOrigin, data: {} });
    expect(project(text('N'))).toBeNull();
    const failure: AgentEvent = { type: 'error', turnOrigin, data: { message: 'CI failed' } };
    expect(project(failure)).toBe(failure);
    expect(seen).toEqual([text('N')]);
    for (const event of [
      { ...marker, turnOrigin: undefined },
      { ...marker, turnOrigin: { ...turnOrigin, runId: 'different' } },
      { ...marker, turnScope: 'background' as const },
      { ...marker, data: { text: 'NO_REPLY', phase: 'commentary' } },
      text('`NO_REPLY`'),
      { ...marker, type: 'done' as const, data: { result: 'NO_REPLY', status: 'failed' } },
    ]) expect(project(event)).toBe(event);
  } finally { close(); }
  expect(project(marker)).toBe(marker);
});
