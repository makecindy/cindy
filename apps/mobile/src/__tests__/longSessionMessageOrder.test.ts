import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compareCreatedAt, compareMessageOrder, orderMessages } from '../session/messagePaging';
import { appendWithSettledToolInputs, projectLargeSettledToolInputs } from '../session/messageToolPayloadProjection';
import { remoteSessionStore } from '../session/remoteSessionStore';
import type { RemoteMessage } from '../session/types';

const SESSION = 'long-session';
const START = Date.parse('2026-01-01T00:00:00.000Z');
const at = (seconds: number) => new Date(START + seconds * 1000).toISOString();

function row(id: string, role: RemoteMessage['role'], seconds: number, extra: Partial<RemoteMessage> = {}): RemoteMessage {
  return { id, clientId: id, sessionId: SESSION, role, content: id, toolUseId: null, agentMeta: null,
    createdAt: at(seconds), ...extra };
}
const toolUse = (id: string, seconds: number, tool: string, command = 'ls') => row(id, 'tool_use', seconds, {
  toolUseId: tool, content: { toolUseId: tool, toolName: 'Bash', input: { command } } });
const toolResult = (id: string, seconds: number, tool: string) => row(id, 'tool_result', seconds, {
  toolUseId: tool, content: { toolUseId: tool, content: 'ok' } });
const history = (count: number) => Array.from({ length: count }, (_, index) =>
  row(`old-${index}`, index % 2 ? 'assistant' : 'user', index));
const created = (message: RemoteMessage) => remoteSessionStore.applyRemotePush('dev-1', 'local-db:messages:created', {
  sessionId: SESSION, message });
const ids = () => remoteSessionStore.getMessages(SESSION).map((message) => message.id);

function pushStep(seconds: number) {
  remoteSessionStore.applyRemotePush('dev-1', 'maker:event', { sessionId: SESSION, persistId: `reply-${seconds}`,
    event: { type: 'text', data: { text: 'Working', isFinal: false, isFullText: true } } });
  created(row(`host-${seconds}`, 'assistant', seconds, { clientId: `reply-${seconds}`, content: 'Working on it' }));
  created(toolUse(`use-${seconds}`, seconds + 1, `tool-${seconds}`));
  created(toolResult(`result-${seconds}`, seconds + 2, `tool-${seconds}`));
}

function localeComparisonsForStep(loaded: number): number {
  remoteSessionStore.clear();
  remoteSessionStore.enterSessionMessageDetail(SESSION);
  remoteSessionStore.setMessages(SESSION, history(loaded));
  const compare = vi.spyOn(String.prototype, 'localeCompare');
  try {
    pushStep(loaded + 10);
    return compare.mock.calls.length;
  } finally {
    compare.mockRestore();
  }
}

describe('new rows in a conversation that stays open', () => {
  beforeEach(() => remoteSessionStore.clear());
  afterEach(() => remoteSessionStore.clear());

  it('does not repeat locale comparisons for every loaded message', () => {
    const short = localeComparisonsForStep(100);
    const long = localeComparisonsForStep(3_000);
    expect(remoteSessionStore.getMessages(SESSION)).toHaveLength(3_003);
    expect(ids().slice(-3)).toEqual(['host-3010', 'use-3010', 'result-3010']);
    expect(long).toBe(short);
    expect(long).toBeLessThan(50);
  });

  it('keeps the full-sort order when rows arrive late, share a time or change time', () => {
    remoteSessionStore.enterSessionMessageDetail(SESSION);
    const loaded = history(40);
    remoteSessionStore.setMessages(SESSION, loaded);
    const arrivals = [
      row('late', 'assistant', 5.5),
      row('tie-b', 'assistant', 39, { rowid: 2 }),
      row('tie-a', 'assistant', 39, { rowid: 1 }),
      toolResult('orphan-result', 12.5, 'missing'),
      toolUse('late-use', 12.25, 'late-tool'),
      row('no-millis', 'assistant', 50, { createdAt: '2026-01-01T00:00:50Z' }),
      row('newest', 'assistant', 60),
    ];
    for (const message of arrivals) created(message);
    created(row('old-31', 'assistant', 3.5));
    const expected = [...loaded.filter((message) => message.id !== 'old-31'), ...arrivals, row('old-31', 'assistant', 3.5)];
    const actual = remoteSessionStore.getMessages(SESSION);
    expect([...ids()].sort()).toEqual(expected.map((message) => message.id).sort());
    expect(ids()).toEqual([...actual].sort(compareMessageOrder).map((message) => message.id));
    expect(ids().indexOf('old-31')).toBe(ids().indexOf('old-3') + 1);
    expect(ids().indexOf('tie-a')).toBeLessThan(ids().indexOf('tie-b'));
  });

  it.each(['use-first', 'result-first'] as const)('still shortens a large settled tool input (%s)', (arrival) => {
    remoteSessionStore.enterSessionMessageDetail(SESSION);
    remoteSessionStore.setMessages(SESSION, history(10));
    const pair = [toolUse('use', 20, 'tool', 'x'.repeat(40 * 1024)), toolResult('result', 20, 'tool')];
    for (const message of arrival === 'use-first' ? pair : pair.reverse()) created(message);
    expect(remoteSessionStore.getMessages(SESSION).find((message) => message.id === 'use')?.mobileToolInputProjection)
      .toMatchObject({ projected: true, toolUseId: 'tool' });
  });
});

describe('message ordering helpers', () => {
  it('matches locale order for UTC millisecond times and falls back for other shapes', () => {
    const times = [at(0), at(0.001), at(59.999), at(3600), at(86_400), '2026-01-01T00:00:00Z', '2026-01-01T00:00:00+08:00', ''];
    for (const left of times) for (const right of times) {
      expect(Math.sign(compareCreatedAt(left, right))).toBe(Math.sign(left.localeCompare(right)));
    }
  });

  it('returns a new ordered list for ordered and unordered input', () => {
    const ordered = history(5);
    expect(orderMessages(ordered)).toEqual(ordered);
    expect(orderMessages(ordered)).not.toBe(ordered);
    expect(orderMessages([...ordered].reverse())).toEqual(ordered);
  });

  it('gives the same rows as projecting the whole list', () => {
    const base = [toolUse('large', 1, 'a', 'x'.repeat(40 * 1024)), toolUse('small', 2, 'b'), toolResult('other', 3, 'b')];
    for (const message of [toolResult('done', 4, 'a'), toolResult('again', 4, 'b'), toolUse('repeat', 4, 'b'), row('text', 'assistant', 4)]) {
      const appended = appendWithSettledToolInputs(base, message);
      expect(appended.messages).toEqual(projectLargeSettledToolInputs([...base, message]));
      expect(appended.projected).toBe(message.id === 'done');
    }
  });
});
