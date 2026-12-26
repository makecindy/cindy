import assert from 'node:assert/strict';
import test from 'node:test';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import {
  createHostRelayCommandRoutes,
  parseHostRelayHandoverRequest,
  projectHostRelayTakeOver,
  type HostRelayCommandOwner,
} from './selfHostedRelayCommandCore.js';

const ctx = { caller: 'local', callerDocument: 'relay-window' } as unknown as HostIpcHandlerContext;
const proof = { status: 'released', handoverId: 'handover-1', owner: 'owner-a', lockFile: '/profile/relay/host-runner.lock.db', releasedAt: 1 };

async function code(run: () => unknown) {
  try {
    await run();
  } catch (error) {
    return (error as { code?: unknown }).code;
  }
  return 'resolved';
}

test('only a well-formed take-over or hand-back reaches the relay owner', async () => {
  assert.deepEqual(parseHostRelayHandoverRequest({ action: 'take-over', port: 47820, proof, extra: true }),
    { action: 'take-over', port: 47820, proof });
  assert.deepEqual(parseHostRelayHandoverRequest({ action: 'hand-back', handoverId: 'handover-1' }),
    { action: 'hand-back', handoverId: 'handover-1' });
  for (const raw of [
    null, [], 'take-over', { action: 'stop' },
    { action: 'hand-back', handoverId: '' }, { action: 'hand-back', handoverId: '../escape' }, { action: 'hand-back', handoverId: 'a b' },
    { action: 'take-over', port: 0, proof }, { action: 'take-over', port: 65_536, proof }, { action: 'take-over', port: 1.5, proof },
    { action: 'take-over', port: 47820 },
    { action: 'take-over', port: 47820, proof: { ...proof, status: 'host-running' } },
    { action: 'take-over', port: 47820, proof: { ...proof, lockFile: '' } },
    { action: 'take-over', port: 47820, proof: { ...proof, lockFile: 'x'.repeat(4097) } },
    { action: 'take-over', port: 47820, proof: { ...proof, releasedAt: Number.NaN } },
    { action: 'take-over', port: 47820, proof: { ...proof, owner: 'x'.repeat(257) } },
  ]) {
    assert.equal(await code(() => parseHostRelayHandoverRequest(raw)), 'INVALID_PARAMS', JSON.stringify(raw));
  }
});

test('without a registered relay owner both channels refuse instead of answering for Desktop', async () => {
  const routes = createHostRelayCommandRoutes({ owner: () => null });
  assert.equal(await code(() => routes.command(ctx, { type: 'state' })), 'PRECONDITION_FAILED');
  assert.equal(await code(() => routes.handover(ctx, { action: 'hand-back', handoverId: 'handover-1' })), 'PRECONDITION_FAILED');
  assert.equal(await code(() => routes.handover(ctx, { action: 'nope' })), 'INVALID_PARAMS');
});

test('replies carry only the handover facts Desktop needs, never the running server or lease', async () => {
  const calls: string[] = [];
  let takeOver: Awaited<ReturnType<HostRelayCommandOwner['takeOver']>> = { status: 'busy' };
  const owner: HostRelayCommandOwner = {
    async command(_ctx, raw) {
      calls.push(`command:${(raw as { type: string }).type}`);
      return { state: { host: { running: true } } } as never;
    },
    async takeOver(_ctx, received, options) {
      calls.push(`take-over:${received.handoverId}:${options.port}`);
      return takeOver;
    },
    async handBack(_ctx, handoverId) {
      calls.push(`hand-back:${handoverId}`);
      return handoverId === 'handover-1' ? { status: 'returned', handoverId } : { status: 'not-found' };
    },
  };
  const routes = createHostRelayCommandRoutes({ owner: () => owner });
  assert.deepEqual(await routes.command(ctx, { type: 'state' }), { state: { host: { running: true } } });
  assert.deepEqual(await routes.handover(ctx, { action: 'hand-back', handoverId: 'handover-1' }), { status: 'returned', handoverId: 'handover-1' });
  assert.deepEqual(await routes.handover(ctx, { action: 'hand-back', handoverId: 'other' }), { status: 'not-found' });
  assert.deepEqual(await routes.handover(ctx, { action: 'take-over', port: 47820, proof }), { status: 'busy' });
  takeOver = { status: 'running', lease: { handoverId: 'handover-1', generation: 3, signal: new AbortController().signal }, server: { port: 47820 } } as never;
  assert.deepEqual(await routes.handover(ctx, { action: 'take-over', port: 47820, proof }), { status: 'running', handoverId: 'handover-1', generation: 3 });
  assert.deepEqual(calls, ['command:state', 'hand-back:handover-1', 'hand-back:other', 'take-over:handover-1:47820', 'take-over:handover-1:47820']);

  assert.deepEqual(projectHostRelayTakeOver({ status: 'window-retired' } as never), { status: 'window-retired' });
  assert.deepEqual(projectHostRelayTakeOver({ status: 'window-retired', returned: { status: 'returned', handoverId: 'h' } } as never),
    { status: 'window-retired', returned: { status: 'returned', handoverId: 'h' } });
  assert.deepEqual(projectHostRelayTakeOver({ status: 'failed', error: Object.assign(new Error('/private/path in use'), { code: 'EADDRINUSE' }),
    returned: { status: 'unconfirmed' } } as never), { status: 'failed', code: 'EADDRINUSE', returned: { status: 'unconfirmed' } });
  assert.deepEqual(projectHostRelayTakeOver({ status: 'failed', error: new Error('no code'), returned: { status: 'busy' } } as never),
    { status: 'failed', returned: { status: 'busy' } });
});
