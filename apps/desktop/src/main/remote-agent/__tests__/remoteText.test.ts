import { installRemoteAgentHost } from '../host/service';
import { requestExplicitUtilityText } from '../../utility-model/oneShotCandidates.js';
import { randomUUID } from 'node:crypto';
import * as runHost from '../host/runHost';
import { REMOTE_TEXT_CHUNK_CHARS, providerShareGuestPeer } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import { afterEach, expect, it, vi } from 'vitest';
import { createHostBuiltinRemoteHosting } from '../../../../../host/src/agent/remote-agent-builtin-hosting';
import type { GenerateRemoteText } from '../../utility-model/remoteTextJobs';
import { createRemoteAgentHost, type RemoteAgentHostDeps } from '../host/runHost';

const start = {
  op: 'text', action: 'start', requestId: randomUUID(), providerId: 'provider-a', model: 'sample',
  agentKind: 'pi', prompt: 'hello', systemPrompt: 'brief', maxTokens: 256, disableReasoning: true,
};
const read = { op: 'text', action: 'read', requestId: start.requestId, offset: 0 };
const release = { op: 'text', action: 'release', requestId: start.requestId };
const hosts: ReturnType<typeof createRemoteAgentHost>[] = [];

function setup(generate: GenerateRemoteText, overrides: Partial<RemoteAgentHostDeps> = {}) {
  const host = createRemoteAgentHost({
    checkHostedReserve: async () => 'ok' as const,
    isAgentAvailable: () => true, startHosted: async () => { throw new Error('unexpected'); },
    runsRoot: 'unused', captureOwner: () => 'current', isOwnerCurrent: () => true,
    isControllerAuthorized: () => true, controllerTrust: peer => peer === 'guest' ? 'guest' : 'owner',
    providerAccess: { resolve: async () => start.providerId, isAllowed: () => true },
    getTextGenerator: () => generate, ...overrides,
  });
  hosts.push(host);
  return host;
}

afterEach(async () => { await Promise.all(hosts.splice(0).map(host => host.dispose())); });

it('rejects shared and relayed callers and scopes reads and releases to the initiating device', async () => {
  const generate = vi.fn<GenerateRemoteText>().mockResolvedValue({ ok: true, text: 'answer' });
  const host = setup(generate);
  for (const peer of ['guest', providerShareGuestPeer('share-1', 'member-1', 'guest-device-1')]) {
    expect(await host.handle(peer, { op: 'caps' })).not.toHaveProperty('text');
    for (const request of [start, read, release]) await expect(host.handle(peer, request)).rejects.toThrow();
  }
  for (const field of ['relay', 'reshareKey']) {
    await expect(host.handle('a', { ...start, [field]: 'x' })).rejects.toThrow('REMOTE_AGENT_INVALID');
  }
  expect(generate).not.toHaveBeenCalled();
  await host.handle('a', start);
  await expect(host.handle('a', start)).rejects.toThrow('REMOTE_AGENT_BUSY');
  await expect(host.handle('b', read)).rejects.toThrow();
  await host.handle('b', release);
  expect(await host.handle('a', read)).toEqual({ text: 'answer', done: true });
  expect(generate).toHaveBeenCalledTimes(1);
});

it('streams a bounded prefix, then cancels a pending read on release', async () => {
  let signal: AbortSignal | undefined;
  const host = setup(async (_, options) => {
    signal = options.signal;
    options.onText('hello');
    return new Promise(resolve => options.signal.addEventListener('abort', () => resolve({ ok: false })));
  });
  await host.handle('a', start);
  expect(await host.handle('a', read)).toEqual({ text: 'hello', done: false });
  const pending = host.handle('a', { ...read, offset: 5 });
  await host.handle('a', release);
  expect(signal?.aborted).toBe(true);
  await expect(pending).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
  await expect(host.handle('a', read)).rejects.toThrow();
});

it('never exposes provider errors or returns text after revocation', async () => {
  let allowed = true;
  const host = setup(async () => { throw new Error('private detail'); });
  await host.handle('a', start);
  await expect(host.handle('a', read)).rejects.toThrow(/^\[REMOTE_AGENT_UNAVAILABLE\] Remote text unavailable$/);
  const second = setup(async () => ({ ok: true, text: 'private' }), { isOwnerCurrent: () => allowed });
  await second.handle('a', start);
  allowed = false;
  await expect(second.handle('a', read)).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
});

vi.mock('../../device-link/index.js', () => ({ getSelfDeviceId: vi.fn(), remoteBackgroundInvoke: vi.fn() }));
vi.mock('../../device-link/dispatch.desktop.js', () => ({}));
vi.mock('../../maker-host/index.js', () => ({ getMakerIfReady: vi.fn() }));
vi.mock('../../cindy-evaluate/remoteDecisionHost.js', () => ({}));
vi.mock('../../device-link/providerShareUsageStore.js', () => ({
  installProviderShareUsageStore: () => ({}),
}));
vi.mock('../../utility-model/oneShotCandidates.js', () => ({ requestExplicitUtilityText: vi.fn(), requestUtilityText: vi.fn() }));

it('wires Desktop hosting to the explicit local text entry', async () => {
  const capture = vi.spyOn(runHost, 'createRemoteAgentHost').mockImplementationOnce(() => { throw new Error('captured'); });
  try {
    expect(() => installRemoteAgentHost({
      getTextGenerator: () => requestExplicitUtilityText,
      userDataDir: 'unused', getMaker: () => { throw new Error('unexpected'); }, settleContextWindowBudget: () => null,
    })).toThrow('captured');
    const generate = capture.mock.calls[0][0].getTextGenerator?.();
    expect(generate).toBeDefined();
    const host = setup(generate!);
    vi.mocked(requestExplicitUtilityText).mockResolvedValue({ ok: false, reason: 'no_candidate', attempts: [] });
    await host.handle('a', start);
    await expect(host.handle('a', read)).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
    expect(requestExplicitUtilityText).toHaveBeenCalledExactlyOnceWith('hello', expect.objectContaining({ model: 'sample' }));
  } finally {
    capture.mockRestore();
  }
});

it('resolves the live Host generator and reads its exact result in chunks without a Desktop runtime', async () => {
  let generate: GenerateRemoteText | undefined;
  const builtin = createHostBuiltinRemoteHosting({
    readInheritedReserve: () => 0,
    readBoundSubscriptionBelowReserve: async () => undefined,
    readBoundPluginEngineBelowReserve: async () => undefined,
    getMaker: () => null, getOneShot: () => generate && ({ requestExplicitUtilityText: generate }), piAgentHome: () => 'unused',
    isRemoteProviderInvocationAllowed: () => true, modelAccess: () => ({ allows: () => true, read: () => ({ models: null, providerModels: null }) }),
    readProviders: async () => [{
      id: start.providerId, name: 'Sample', source: 'builtin', agents: ['pi'], connected: true,
      auth: { method: 'apiKey' }, routing: { pi: { baseUrl: 'https://example.invalid' } },
      models: { pi: [{ id: start.model, name: 'Sample' }] },
    } as unknown as ProviderView],
  });
  const host = setup(async () => { throw new Error('unexpected'); }, { getTextGenerator: undefined, ...builtin });
  expect(await host.handle('a', { op: 'caps' })).not.toHaveProperty('text');
  const text = '字'.repeat(REMOTE_TEXT_CHUNK_CHARS) + '尾';
  const fake = vi.fn<GenerateRemoteText>().mockResolvedValue({ ok: true, text });
  generate = fake;
  expect(await host.handle('a', { op: 'caps' })).toHaveProperty('text', true);
  expect(await host.handle('a', start)).toEqual({ accepted: true });
  expect(await host.handle('a', read)).toEqual({ text: text.slice(0, -1), done: false });
  expect(await host.handle('a', { ...read, offset: REMOTE_TEXT_CHUNK_CHARS })).toEqual({ text: '尾', done: true });
  expect(fake).toHaveBeenCalledExactlyOnceWith('hello', expect.objectContaining({
    providerId: 'provider-a', model: 'sample', agentKind: 'pi', systemPrompt: 'brief', maxTokens: 256, disableReasoning: true,
  }));
  await host.handle('a', release);
  await expect(host.handle('a', read)).rejects.toThrow();
});
