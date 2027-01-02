import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildAgentNetMediaKey, MAX_MEDIA_BINARY_CHUNK_BYTES } from '@cindy/agent-net-protocol';
import { generateIdentity, uploadEncryptedMedia, type AgentNetClient } from '@cindy/agent-net-relay/client';
import { openAgentNetMedia } from '../agentNetMedia.js';

const state = vi.hoisted(() => ({
  lookup: vi.fn(), owner: vi.fn(), selection: vi.fn(), shared: vi.fn(),
}));
vi.mock('../agentNetRuntime.js', () => ({ agentNetClientForMediaSlot: state.lookup, agentNetSelectionKey: state.selection }));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: state.owner, isAppSessionBoundaryPending: () => false }));
vi.mock('../agentNetSharing.js', () => ({ agentNetSharingMediaClient: state.shared }));
vi.mock('../agentNetLinkedShares.js', () => ({ linkedProviderShareMediaClient: () => null }));
vi.mock('../invoke-context.js', () => ({ getDeviceLinkInvokeContext: () => ({ controllerDeviceId: 'phone' }) }));

const slot = '11111111-1111-4111-8111-111111111111';
const networkId = 'private:' + slot;
const reference = { slot, networkId, id: '22222222-2222-4222-8222-222222222222', headerSha256: 'a'.repeat(64), contentType: 'text/plain' };
const key = buildAgentNetMediaKey(reference);
const mediaResponse = vi.fn();
const client = { identity: generateIdentity(), certificate: { networkId }, mediaResponse };

beforeEach(() => {
  vi.useFakeTimers();
  state.lookup.mockReturnValue(null);
  state.shared.mockReturnValue(null);
  state.owner.mockReturnValue('owner');
  state.selection.mockReturnValue('relay');
});
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

it.each([false, true])('downloads encrypted bytes once with initial miss = %s', async (miss) => {
  const data = Buffer.from('attachment');
  const sender = {
    identity: generateIdentity(),
    createMedia: async () => ({ id: reference.id, chunkBytes: MAX_MEDIA_BINARY_CHUNK_BYTES }),
    putMediaChunk: async (_id: string, _offset: number, body: Buffer) => {
      mediaResponse.mockResolvedValue(new Response(new Uint8Array(body), { headers: { 'content-length': String(body.length) } }));
      return { received: body.length };
    },
  } as unknown as AgentNetClient;
  const uploaded = await uploadEncryptedMedia(sender, client.identity.deviceId, client.identity.transportKey, data.length, async () => data);
  if (miss) state.lookup.mockReturnValueOnce(null);
  state.lookup.mockReturnValue(client);
  const download = openAgentNetMedia(buildAgentNetMediaKey({ ...reference, headerSha256: uploaded.headerSha256 }));
  expect(state.lookup).toHaveBeenCalledTimes(1);
  expect(mediaResponse).toHaveBeenCalledTimes(miss ? 0 : 1);
  if (miss) {
    await vi.advanceTimersByTimeAsync(249);
    expect(state.lookup).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
  }
  expect(await (await download).text()).toBe('attachment');
  expect(state.lookup.mock.calls).toEqual(miss ? [[slot, networkId, false], [slot, networkId, true]] : [[slot, networkId, false]]);
  expect(mediaResponse).toHaveBeenCalledTimes(1);
});

it('keeps the source error after one recheck', async () => {
  const result = expect(openAgentNetMedia(key)).rejects.toThrow('AGENT_NET_MEDIA_SOURCE_UNAVAILABLE');
  vi.advanceTimersByTime(250);
  await result;
  expect(state.lookup).toHaveBeenCalledTimes(2);
});

it.each(['owner', 'selection', 'abort'] as const)('stops before rechecking on %s change', async (change) => {
  const controller = new AbortController();
  state.lookup.mockReturnValueOnce(null).mockReturnValue(client);
  const download = openAgentNetMedia(key, undefined, controller.signal);
  if (change === 'abort') {
    controller.abort();
    expect(vi.getTimerCount()).toBe(0);
    await expect(download).rejects.toMatchObject({ name: 'AbortError' });
  } else {
    state[change].mockReturnValue('changed');
    vi.advanceTimersByTime(250);
    await expect(download).rejects.toThrow('AGENT_NET_OWNER_CHANGED');
  }
  expect(state.lookup).toHaveBeenCalledTimes(1);
  expect(mediaResponse).not.toHaveBeenCalled();
});

it('rejects a missing shared task route without ordinary lookup', async () => {
  const shared = buildAgentNetMediaKey({ ...reference, sharedTask: { sharedTaskId: 'task', deviceId: 'phone' } });
  await expect(openAgentNetMedia(shared)).rejects.toThrow('AGENT_NET_MEDIA_SCOPE_MISMATCH');
  expect(state.lookup).not.toHaveBeenCalled();
});

it('rejects a delegated client on recheck', async () => {
  state.lookup.mockReturnValueOnce(null).mockReturnValue({ ...client, delegation: { id: slot } });
  const result = expect(openAgentNetMedia(key)).rejects.toThrow('AGENT_NET_MEDIA_SOURCE_UNAVAILABLE');
  vi.advanceTimersByTime(250);
  await result;
  expect(state.lookup).toHaveBeenCalledTimes(2);
  expect(mediaResponse).not.toHaveBeenCalled();
});

it('does not switch to a shared route during the wait', async () => {
  state.shared.mockReturnValueOnce(null).mockReturnValue(client);
  const result = expect(openAgentNetMedia(key)).rejects.toThrow('AGENT_NET_MEDIA_SOURCE_UNAVAILABLE');
  vi.advanceTimersByTime(250);
  await result;
  expect(state.shared).toHaveBeenCalledTimes(2);
  expect(mediaResponse).not.toHaveBeenCalled();
});
