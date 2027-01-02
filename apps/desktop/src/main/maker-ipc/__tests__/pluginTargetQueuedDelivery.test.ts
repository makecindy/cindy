import { describe, expect, it, vi } from 'vitest';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { AcceptedCallbackDispatchCancelled, AcceptedInputRejected } from '../acceptedCallbackRunner.js';
import { assertPluginTargetQueuedInput } from '../pluginTargetQueuedDelivery.js';

const item = {
  clientId: 'delivery-1',
  sourcePlugin: { pluginId: 'notes', name: 'Notes' },
} as AgentInputQueuedMessage;

function ports(rejection?: Error) {
  const settle = vi.fn(async () => {});
  return {
    settle,
    owner: vi.fn<() => object | null>().mockReturnValue({}),
    store: () => ({ settle }) as never,
    assertDelivery: vi.fn(async () => { if (rejection) throw rejection; }),
    execution: () => ({ instanceId: 'instance', generation: 3 }),
  };
}

function stableOwner(value: ReturnType<typeof ports>) {
  const owner = {};
  value.owner.mockReturnValue(owner);
  return value;
}

const rejected = () => Object.assign(new Error('TARGET_REVOKED'), { reason: 'the delivery was withdrawn' });

describe('assertPluginTargetQueuedInput', () => {
  it('accepts an authorized delivery without settling it', async () => {
    const value = stableOwner(ports());
    await assertPluginTargetQueuedInput('task', item, value);
    expect(value.settle).not.toHaveBeenCalled();
  });

  it.each([false, true])('settles failed and names the plugin and reason (settleFails=%s)', async (settleFails) => {
    const value = stableOwner(ports(rejected()));
    if (settleFails) value.settle.mockRejectedValueOnce(new Error('disk unavailable'));
    const error = await assertPluginTargetQueuedInput('task', item, value).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AcceptedInputRejected);
    expect((error as Error).message).toBe('Message from plugin "Notes" was not delivered: the delivery was withdrawn');
    expect(value.settle).toHaveBeenCalledExactlyOnceWith('delivery-1', 'task',
      { instanceId: 'instance', generation: 3, outcome: 'failed' });
  });

  it.each(['changed', 'signed-out'])('leaves the receipt alone when the owner is %s', async (path) => {
    const value = ports(rejected());
    if (path === 'signed-out') value.owner.mockReturnValue(null);
    else value.owner.mockReturnValueOnce({}).mockReturnValue({});
    const error = await assertPluginTargetQueuedInput('task', item, value).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AcceptedCallbackDispatchCancelled);
    expect(error).not.toBeInstanceOf(AcceptedInputRejected);
    expect(value.settle).not.toHaveBeenCalled();
  });
});
