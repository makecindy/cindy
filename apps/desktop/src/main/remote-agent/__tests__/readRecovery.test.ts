import { describe, expect, it, vi } from 'vitest';

import { CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT, syntheticTriggerKind } from '@cindy/maker-shared/synthetic-trigger';
import { parseRemoteAgentRequest, REMOTE_AGENT_READ_MAX_BYTES } from '@cindy/device-link';
import { createRemoteRunReader, isRemoteRunReadCheckpoint, type RemoteRunReadPosition } from '../controller/readRecovery';
import { RemoteAgentRunClient } from '../controller/runClient';
import { RemoteAgentPoller } from '../controller/poller';
import { EventLog } from '../eventLog';
import { RemoteEventProjection } from '../controller/eventProjection';
import { ExecutorWorkspace } from '../executor/workspace';

const runId = '12345678-1234-4234-8234-123456789012';
const checkpoint = {
  runId,
  cursor: 23,
  deviceId: 'share:example',
  nativeId: 'native-conversation',
  target: 'original-shared-host',
};
const item = (row: unknown, from = checkpoint.cursor) => {
  const bytes = Buffer.from(JSON.stringify(row) + '\n');
  return { runId, from, cursor: from + bytes.length, data: bytes.toString('base64') };
};

describe('reading the original run after a controller restart', () => {
  const requestId = 'eeeecafe-1234-4234-8234-123456789012';
  const request = { t: 'request', requestId, request: { type: 'http', method: 'POST', path: '/tool', headers: [] } };
  const event = { type: 'text', data: { text: 'before' } };
  const line = (row: unknown) => Buffer.from(JSON.stringify(row) + '\n');
  const page = (bytes: Buffer, from = checkpoint.cursor) => ({
    runs: [{ runId, from, cursor: from + bytes.length, data: bytes.toString('base64') }],
  });

  it.each([0, 12])('keeps the first unresolved request re-readable with %i acknowledged bytes', async split => {
    const before = line({ t: 'event', event });
    const bytes = Buffer.concat([before, line(request), line(request), line({ t: 'event', event })]);
    const read = createRemoteRunReader(checkpoint);
    const persist = vi.fn<NonNullable<Parameters<typeof read>[1]>>(async next => next);
    const poll = vi.fn();
    if (split) {
      poll.mockResolvedValueOnce(page(bytes.subarray(0, before.length + split)));
      await expect(read(poll, persist)).resolves.toBe('pending');
    }
    const consumed = split ? before.length + split : 0;
    poll.mockResolvedValue(page(bytes.subarray(consumed), checkpoint.cursor + consumed));
    await expect(read(poll, persist)).resolves.toBe('unresolved-request');
    const [saved] = persist.mock.calls.at(-1)!;
    expect(saved).toMatchObject({ readOutcome: 'unresolved-request', cursor: checkpoint.cursor + before.length + split });
    expect(Buffer.concat([Buffer.from(saved.partialLine ?? '', 'base64'), bytes.subarray(saved.cursor - checkpoint.cursor)]))
      .toEqual(bytes.subarray(before.length));
    expect(persist.mock.calls.flatMap(([, events]) => events)).toEqual([{ event, offset: checkpoint.cursor }]);
    const restored = JSON.parse(JSON.stringify(saved));
    expect(isRemoteRunReadCheckpoint(restored)).toBe(true);
    poll.mockClear();
    await expect(createRemoteRunReader(restored)(poll)).resolves.toBe('unresolved-request');
    expect(poll).not.toHaveBeenCalled();
  });

  it('only releases the cancelled request and honors a subsequent product terminal', async () => {
    const second = { ...request, requestId: runId };
    const cancelled = { t: 'cancel', requestId };
    const prefix = line(request);
    const rows = Buffer.concat([prefix, line(second), line(cancelled)]);
    const read = createRemoteRunReader(checkpoint);
    const persist = vi.fn<NonNullable<Parameters<typeof read>[1]>>(async next => next);
    await expect(read(async () => page(rows), persist)).resolves.toBe('unresolved-request');
    expect(persist.mock.calls[0][0].cursor).toBe(checkpoint.cursor + prefix.length);
    await expect(createRemoteRunReader(checkpoint)(async () => page(Buffer.concat([prefix, line(cancelled)])))).resolves.toBe('pending');
    const terminal = Buffer.concat([rows, line({ t: 'event', event: { type: 'done' } })]);
    await expect(createRemoteRunReader(checkpoint)(async () => page(terminal))).resolves.toBe('completed');
  });

  it('flushes buffered text exactly at the manual recovery boundary', async () => {
    const workspace = new ExecutorWorkspace({ workingDir: process.cwd() });
    workspace.setVirtualRoot('/remote/workspace');
    const projection = new RemoteEventProjection(workspace);
    const text = (value: string) => line({ t: 'event', event: { type: 'text', source: 'codex', data: { text: value, isFinal: false } } });
    const before = text('before]');
    const bytes = Buffer.concat([before, line(request), text('after')]);
    const read = createRemoteRunReader(checkpoint, projection);
    const persist = vi.fn<NonNullable<Parameters<typeof read>[1]>>(async next => next);
    await expect(read(async () => page(bytes), persist)).resolves.toBe('unresolved-request');
    const [next, recovered] = persist.mock.calls[0];
    expect(next.cursor).toBe(checkpoint.cursor + before.length);
    expect(recovered.map(({ event }) => (event.data as { text: string }).text).join('')).toBe('before]');
  });

  it.each([
    { error: undefined, done: { cancelled: true }, expected: 'cancelled' },
    { error: { willRetry: false }, done: {}, expected: 'failed' },
    { error: { willRetry: true }, done: {}, expected: 'completed' },
  ])('classifies recovered terminal events ($error, $done)', async ({ error, done, expected }) => {
    const rows = [line({ t: 'event', event })];
    if (error) rows.push(line({ t: 'event', event: { type: 'error', data: error } }));
    rows.push(line({ t: 'event', event: { type: 'done', data: done } }));
    const read = createRemoteRunReader(checkpoint);
    const persist = vi.fn<NonNullable<Parameters<typeof read>[1]>>(async next => next);
    const bytes = Buffer.concat(rows);
    await expect(read(async () => page(bytes), persist)).resolves.toBe(expected);
    const [saved, events] = persist.mock.calls[0];
    expect(saved).toMatchObject({ cursor: checkpoint.cursor + bytes.length, readOutcome: expected });
    expect(events[0]).toEqual({ offset: checkpoint.cursor, event });
    const poll = vi.fn();
    await expect(createRemoteRunReader(saved)(poll)).resolves.toBe(expected);
    expect(poll).not.toHaveBeenCalled();
  });

  it('keeps the original cursor through a failed read, then recognizes a finished turn', async () => {
    const done = item({ t: 'event', event: { type: 'done' } });
    const poll = vi.fn().mockRejectedValueOnce(new Error('DEVICE_OFFLINE'))
      .mockResolvedValueOnce({ runs: [] })
      .mockResolvedValueOnce({ runs: [done] });
    const read = createRemoteRunReader(checkpoint);
    await expect(read(poll)).rejects.toThrow('DEVICE_OFFLINE');
    await expect(read(poll)).resolves.toBe('pending');
    await expect(read(poll)).resolves.toBe('completed');
    expect(poll).toHaveBeenNthCalledWith(3, [{ op: 'poll', runs: [{ runId, cursor: checkpoint.cursor }], waitMs: 0 }]);
  });

  it.each(['missing', 'controller-gone'] as const)('allows a new continuation only after the old run ends (%s)', async reason => {
    const original = item({ t: 'event', event: { type: 'text', data: 'more output' } });
    const final = reason === 'missing' ? { runId, cursor: original.cursor, missing: true }
      : item({ t: 'closed', reason }, original.cursor);
    const poll = vi.fn().mockResolvedValueOnce({ runs: [original] }).mockResolvedValueOnce({ runs: [final] });
    const read = createRemoteRunReader(checkpoint);
    await expect(read(poll)).resolves.toBe('pending');
    await expect(read(poll)).resolves.toBe('ended');
    expect(poll).toHaveBeenNthCalledWith(2, [{ op: 'poll', runs: [{ runId, cursor: original.cursor }], waitMs: 0 }]);
    expect(syntheticTriggerKind(CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT)).toBe('continue');
    expect(CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT).toContain('may or may not have completed');
    expect(CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT).toContain('Do not repeat steps that already completed');
  });

  it.each([false, true])('restores a partial event after acknowledged pages (over limit: %s)', async overLimit => {
    const log = new EventLog(8 * REMOTE_AGENT_READ_MAX_BYTES);
    const event = { type: 'text', data: { text: 'x'.repeat((overLimit ? 4 : 2) * REMOTE_AGENT_READ_MAX_BYTES) } };
    log.append({ t: 'event', event });
    log.append({ t: 'event', event: { type: 'done' } });
    log.end();
    let saved: RemoteRunReadPosition | undefined;
    const poller = new RemoteAgentPoller(vi.fn());
    const client = new RemoteAgentRunClient(runId, poller, {
      onReadInterrupted: position => { saved = position; return true; },
      onEvent() {}, onState() {}, onWs() {}, onClosed() {},
      onRequest: async () => ({ type: 'callback', value: null }),
    }, () => runId);
    let cursor = 0;
    for (let page = 0; page < (overLimit ? 3 : 2); page++) {
      const read = log.readNow(cursor, REMOTE_AGENT_READ_MAX_BYTES);
      client.onData(read.data!, read.done === true);
      cursor = read.cursor;
    }
    expect(client.onReadInterrupted(cursor)).toBe(true);
    expect(log.readNow(0, 1).from).toBeGreaterThan(0);
    expect(saved?.cursor).toBe(cursor);
    expect(saved?.partialLine === null).toBe(overLimit);

    const poll = vi.fn(async ([raw]: unknown[]) => {
      const request = parseRemoteAgentRequest(raw);
      if (request.op !== 'poll') throw new Error('Expected a poll request');
      const { data, ...read } = log.readNow(request.runs[0].cursor, REMOTE_AGENT_READ_MAX_BYTES);
      return { runs: [{ ...read, runId, data: data?.toString('base64') }] };
    });
    const read = createRemoteRunReader(JSON.parse(JSON.stringify({ ...checkpoint, ...saved })));
    if (overLimit) {
      await expect(read(poll)).resolves.toBe('invalid');
      expect(poll).not.toHaveBeenCalled();
    } else {
      const persist = vi.fn<NonNullable<Parameters<typeof read>[1]>>(async (position) => position);
      await expect(read(poll, persist)).resolves.toBe('completed');
      expect(persist).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ readOutcome: 'completed' }), [{ offset: 0, event }]);
    }
    client.abandon('fixture-complete');
  });

  it('leaves a revoked run for manual recovery', async () => {
    const read = createRemoteRunReader(checkpoint);
    const poll = vi.fn().mockResolvedValue({ runs: [item({ t: 'closed', reason: 'access-revoked' })] });
    await expect(read(poll)).resolves.toBe('invalid');
  });
});
