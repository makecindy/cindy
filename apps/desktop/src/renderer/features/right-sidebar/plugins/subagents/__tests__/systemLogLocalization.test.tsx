// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SubagentTranscriptEntry } from '@cindy/maker-shared/subagent-workspace';

const STRINGS: Record<string, string> = {
  'rightSidebar.subagents.systemEvents.stop-requested': '父任务请求了停止。',
  'rightSidebar.subagents.systemEvents.turn-ended': 'Subagent 本轮已结束。',
  'rightSidebar.subagents.controlRejection.stopped': '已请求停止。',
  'rightSidebar.subagents.controlRejection.targetTerminal': '目标不可用。',
  'rightSidebar.subagents.controlRejection.unsupportedControl': '不支持指令。',
  'rightSidebar.subagents.controlRejection.unknown': '指令未送达。',
};
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) =>
      STRINGS[key] ?? options?.defaultValue ?? key,
  }),
}));

import { SystemLogRow } from '../SubagentChrome';

let sequence = 0;
function entry(overrides: Partial<SubagentTranscriptEntry> & { id: string }): SubagentTranscriptEntry {
  sequence += 1;
  return { sequence, role: 'system', content: '', occurredAt: 0, ...overrides };
}

afterEach(cleanup);

describe('SystemLogRow localization', () => {
  it('localizes a line Cindy synthesised', () => {
    render(<SystemLogRow entry={entry({
      id: 'a',
      content: 'A stop was requested from the parent task.',
      systemEvent: { kind: 'stop-requested' },
    })} />);
    expect(screen.getByText('父任务请求了停止。')).toBeTruthy();
    expect(screen.queryByText('A stop was requested from the parent task.')).toBeNull();
  });

  it.each([
    ['stopped', '已请求停止。'],
    ['target-terminal', '目标不可用。'],
    ['unsupported-control', '不支持指令。'],
    ['future-reason', '指令未送达。'],
  ])('localizes rejection reason %s in the runtime log', (reason, expected) => {
    render(<SystemLogRow entry={entry({ id: 'rejected', content: `Control request rejected: ${reason}`, systemEvent: { kind: 'control-error' } })} />);
    expect(screen.getByText(expected)).toBeTruthy();
    expect(screen.queryByText(/Control request rejected/)).toBeNull();
  });

  it('shows runtime output verbatim', () => {
    render(<SystemLogRow entry={entry({ id: 'b', content: 'raw runner noise' })} />);
    expect(screen.getByText('raw runner noise')).toBeTruthy();
  });

  it('falls back to the recorded sentence for a record written before the slug existed', () => {
    render(<SystemLogRow entry={entry({ id: 'c', content: 'Subagent turn ended.' })} />);
    expect(screen.getByText('Subagent turn ended.')).toBeTruthy();
  });

  it('falls back when the producer knows a slug this bundle does not', () => {
    render(<SystemLogRow entry={entry({
      id: 'd',
      content: 'Something new happened.',
      systemEvent: { kind: 'not-in-this-bundle' },
    })} />);
    expect(screen.getByText('Something new happened.')).toBeTruthy();
    expect(screen.queryByText(/rightSidebar\.subagents/)).toBeNull();
  });
});
