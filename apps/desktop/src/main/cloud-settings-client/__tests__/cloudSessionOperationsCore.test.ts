import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createCloudSessionOperations, type CloudSessionPorts } from '../cloudSessionOperationsCore';
import { fixture } from './fixture';

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { release, wait };
}

it('consumes a revision once and recovers the accepted save by its original request', async () => {
  const f = fixture();
  try {
    const api = f.bridge(), { handle } = await api.open({ deviceId: 'cloud-a' });
    const [result] = await api.read({ handle, domains: ['memory'] });
    if (!result?.ok || !('settings' in result) || result.settings.status !== 'ready') throw Error('missing issued revision');
    const { revision, operationId } = result.settings;
    const change = { domain: 'memory' as const, operationId, expectedRevision: revision, set: { maker: false } };
    f.loseReply();
    const [accepted, duplicate] = await Promise.allSettled([api.save({ handle, change }), api.save({ handle, change })]);
    expect(accepted).toMatchObject({ status: 'fulfilled', value: { receipt: { status: 'saved', operationId } } });
    expect(duplicate).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('NOT_READY') } });
    const updates = f.request.mock.calls.filter(([, , , body]) => (body as { command?: { kind: string } })?.command?.kind === 'update');
    expect(updates).toHaveLength(1);
    const requestId = (updates[0]![3] as { requestId: string }).requestId;
    expect(f.request.mock.calls.filter(([, path, method]) => method === 'GET' && path.endsWith('/requests/' + requestId))).toHaveLength(1);
    expect(await api.receipt({ handle, operationId })).toMatchObject({ receipt: { status: 'saved', operationId } });
    const other = await f.bridge(2).open({ deviceId: 'cloud-a' });
    await expect(f.bridge(2).receipt({ handle: other.handle, operationId })).rejects.toThrow('SCOPE_CHANGED');
  } finally { f.stop(); }
});

it('retires an in-flight heartbeat and callback on double close even when DELETE fails', async () => {
  const f = fixture(), beat = gate(), receive = gate(), deleting = gate();
  const started = gate(), submitted = gate(), deleteStarted = gate();
  let tick!: () => Promise<void>, callback!: Parameters<CloudSessionPorts['createCallback']>[0];
  const stopTimer = vi.fn(), closeReceiver = vi.fn();
  let deletes = 0, beats = 0, responds = 0;
  const ops = createCloudSessionOperations({
    identity: f.identity,
    keepAlive(refresh) { tick = refresh; return stopTimer; },
    createCallback(input) {
      callback = input;
      return { url: input.prompt.url, ready: Promise.resolve(), close: closeReceiver, finish: vi.fn(), claimManual: vi.fn() };
    },
    http: { async request(...args) {
      if (args[1].endsWith('/heartbeat')) { beats++; started.release(); await beat.wait; return; }
      if (args[2] === 'DELETE') { deletes++; deleteStarted.release(); await deleting.wait; throw Error('offline'); }
      if ((args[3] as { command?: { command?: { operation?: string } } })?.command?.command?.operation === 'respond') {
        responds++; submitted.release(); await receive.wait; return {};
      }
      return f.request(...args);
    } },
  });
  try {
    f.run.mockImplementation(async (_values, execution) => {
      execution.prompt({ kind: 'callback', url: 'https://login.example.test/authorize', expiresAt: Date.now() + 60_000 });
      await new Promise<void>(resolve => execution.signal.addEventListener('abort', () => resolve(), { once: true }));
    });
    const caller = f.caller(), { handle } = await ops.open(caller, 'cloud-a');
    const page = await ops.manage(caller, handle, { operation: 'list', section: 'providers' });
    if (!page.ok || !('management' in page) || page.management.kind !== 'page') throw Error('missing authorization action');
    const operationId = randomUUID();
    await ops.manage(caller, handle, { operation: 'run', operationId, actionId: page.management.items[0]!.actions[0]!.id, values: {} });
    await ops.manage(caller, handle, { operation: 'status', operationId });
    const pendingBeat = tick(), pendingReply = callback.submit('synthetic-response');
    await Promise.all([started.wait, submitted.wait]);
    const first = ops.close(caller, handle), second = ops.close(caller, handle);
    expect(first).toBe(second);
    await deleteStarted.wait;
    beat.release(); receive.release();
    await pendingBeat;
    await expect(pendingReply).rejects.toThrow('SCOPE_CHANGED');
    await expect(callback.submit('late-response')).rejects.toThrow('SCOPE_CHANGED');
    await tick();
    deleting.release();
    await expect(first).rejects.toThrow('offline');
    await expect(ops.read(caller, handle, ['memory'])).rejects.toThrow('SCOPE_CHANGED');
    expect([beats, responds, deletes, closeReceiver.mock.calls.length, stopTimer.mock.calls.length]).toEqual([1, 1, 1, 1, 1]);
  } finally { beat.release(); receive.release(); deleting.release(); ops.invalidate(); f.stop(); }
});

it('discards an issued revision delivered after switching accounts', async () => {
  const f = fixture(), gateRead = gate(), upstreamReady = gate();
  const original = f.request.getMockImplementation()!;
  const ids: string[] = [];
  try {
    const a = f.bridge(), session = await a.open({ deviceId: 'cloud-a' });
    f.request.mockImplementationOnce(async (...args) => {
      const result = await original(...args) as { result: { entries: { result: { settings: { operationId: string } } }[] } };
      ids.push(result.result.entries[0]!.result.settings.operationId);
      upstreamReady.release();
      await gateRead.wait;
      return result;
    });
    const reading = a.read({ handle: session.handle, domains: ['memory'] });
    await upstreamReady.wait;
    f.setIdentity({ ...f.identity(), key: 'owner-b:realm-cn:2', generation: 2 });
    gateRead.release();
    await expect(reading).rejects.toThrow('SCOPE_CHANGED');
    const replacement = await a.open({ deviceId: 'cloud-a' });
    await expect(a.save({ handle: replacement.handle, change: {
      operationId: ids[0]!, expectedRevision: 'r1', domain: 'memory', set: { maker: false },
    } })).rejects.toThrow('NOT_READY');
    expect(f.history.map(command => command.kind)).toEqual(['readBatch']);
  } finally { gateRead.release(); f.stop(); }
});
