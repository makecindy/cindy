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

afterEach(async () => {
  access.assertOwnerTokenLimit.mockReset();
  access.allows.mockReset();
  await Promise.all(hosts.splice(0).map(host => host.dispose()));
});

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

const access = vi.hoisted(() => ({
  assertOwnerTokenLimit: vi.fn(), allows: vi.fn(() => true),
}));
vi.mock('../../maker-host/remote-provider-access-store.js', () => ({ isRemoteProviderInvocationAllowed: () => true }));
vi.mock('../../device-link/remoteModelAccess.js', () => ({ remoteModelAccess: { allows: access.allows, subscribe: () => () => {} } }));
vi.mock(import('../../device-link/providerShareBudgetRuntime.js'), async original => ({
  ...await original(), assertOwnerTokenLimit: access.assertOwnerTokenLimit,
}));
vi.mock('../../device-link/index.js', () => ({ getSelfDeviceId: vi.fn(), remoteBackgroundInvoke: vi.fn() }));
vi.mock('../../device-link/dispatch.desktop.js', () => ({}));
vi.mock('../../maker-host/index.js', () => ({ getMakerIfReady: vi.fn() }));
vi.mock('../../cindy-evaluate/remoteDecisionHost.js', () => ({}));
vi.mock('../../device-link/providerShareUsageStore.js', () => ({
  installProviderShareUsageStore: () => ({}),
}));
vi.mock('../../utility-model/oneShotCandidates.js', () => ({ requestExplicitUtilityText: vi.fn(), requestUtilityText: vi.fn() }));

vi.mock('../../device-link/providerShareReserveRuntime.js', () => ({
  readHostProviderShareReserve: () => 35,
  resolveDesktopHostedReservePercent: ({ providerId, guest }: { providerId: string; guest: boolean }) =>
    providerId === 'provider-a' && !guest ? 35 : undefined,
}));

function desktopPorts() {
  const capture = vi.spyOn(runHost, 'createRemoteAgentHost').mockImplementationOnce(() => { throw new Error('captured'); });
  try {
    expect(() => installRemoteAgentHost({
      getTextGenerator: () => requestExplicitUtilityText,
      userDataDir: 'unused', getMaker: () => { throw new Error('unexpected'); }, settleContextWindowBudget: () => null,
    })).toThrow('captured');
    return capture.mock.calls[0][0];
  } finally {
    capture.mockRestore();
  }
}

it('wires Desktop hosting to the explicit local text entry', async () => {
  const ports = desktopPorts();
  const generate = ports.getTextGenerator?.();
  expect(generate).toBeDefined();
  const host = setup(generate!, {
    textReservePercent: ports.textReservePercent,
    providerAccess: { ...ports.providerAccess!, resolve: async () => start.providerId },
  });
  vi.mocked(requestExplicitUtilityText).mockResolvedValue({ ok: false, reason: 'no_candidate', attempts: [] });
  await host.handle('a', start);
  await expect(host.handle('a', read)).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
  expect(requestExplicitUtilityText).toHaveBeenCalledExactlyOnceWith('hello', expect.objectContaining({ model: 'sample', reservePercent: 35 }));
});

function hostPorts(getOneShot: () => { requestExplicitUtilityText: GenerateRemoteText } | undefined,
  holdGeneration = () => 0, assertWritable = () => {}) {
  return createHostBuiltinRemoteHosting({
    readInheritedReserve: () => 25,
    readBoundSubscriptionBelowReserve: async () => undefined,
    readBoundPluginEngineBelowReserve: async () => undefined,
    getMaker: () => null, getOneShot, textAdmission: { holdGeneration, assertWritable, assertAccepting: () => {} }, piAgentHome: () => 'unused',
    isRemoteProviderInvocationAllowed: () => true, modelAccess: () => ({ allows: () => true, read: () => ({ models: null, providerModels: null }) }),
    readProviders: async () => [{
      id: start.providerId, name: 'Sample', source: 'builtin', agents: ['pi'], connected: true,
      auth: { method: 'apiKey' }, routing: { pi: { baseUrl: 'https://example.invalid' } },
      models: { pi: [{ id: start.model, name: 'Sample' }] },
    } as unknown as ProviderView],
  });
}

it('resolves the live Host generator and reads its exact result in chunks without a Desktop runtime', async () => {
  let generate: GenerateRemoteText | undefined;
  const builtin = hostPorts(() => generate && ({ requestExplicitUtilityText: generate }));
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
    reservePercent: 25, providerId: 'provider-a', model: 'sample', agentKind: 'pi', systemPrompt: 'brief', maxTokens: 256, disableReasoning: true,
  }));
  await host.handle('a', release);
  await expect(host.handle('a', read)).rejects.toThrow();
});

it.each(['success', 'failure', 'cancel'])('accounts for every billed attempt on %s', async outcome => {
  const recordOwnerUsage = vi.fn();
  let notify!: () => void;
  const started = new Promise<void>(resolve => { notify = resolve; });
  let finish!: () => void;
  const reported = new Promise<void>(resolve => { finish = resolve; });
  const host = setup(async (_, options) => {
    notify();
    if (outcome === 'cancel') await new Promise<void>(resolve =>
      options.signal.addEventListener('abort', () => resolve(), { once: true }));
    await options.onUsage?.({ inputTokens: 7, cacheReadTokens: 3 }, { model: 'resolved' });
    await options.onUsage?.({ outputTokens: 4, cacheCreateTokens: 2 }, {});
    finish();
    return outcome === 'success' ? { ok: true, text: 'answer' } : { ok: false };
  }, { recordOwnerUsage });
  await host.handle('a', start);
  await started;
  if (outcome === 'cancel') await host.handle('a', release);
  await reported;
  expect(recordOwnerUsage.mock.calls).toEqual([
    ['a', { kind: 'pi', providerId: start.providerId, memberKey: 'local', samples: [{
      model: 'resolved', turns: 1, inputTokens: 7, outputTokens: 0, cacheReadTokens: 3, cacheCreateTokens: 0, sdkCostUsd: 0,
    }] }],
    ['a', { kind: 'pi', providerId: start.providerId, memberKey: 'local', samples: [{
      model: start.model, turns: 0, inputTokens: 0, outputTokens: 4, cacheReadTokens: 0, cacheCreateTokens: 2, sdkCostUsd: 0,
    }] }],
  ]);
});

it.each(['resolution', 'held', 'resumed', 'writable'])('checks Host write admission at dispatch after %s', async stage => {
  let generation = 1;
  let held = false;
  const dispatch = vi.fn();
  const generate: GenerateRemoteText = async (_, options) => {
    if (stage === 'held') held = true;
    if (stage === 'resumed') generation++;
    if (!await options.beforeDispatch()) return { ok: false };
    dispatch();
    return { ok: true, text: 'answer' };
  };
  const builtin = hostPorts(() => ({ requestExplicitUtilityText: generate }), () => generation, () => {
    if (held) throw new Error('paused');
  });
  const host = setup(generate, { ...builtin, providerAccess: {
    isAllowed: () => true,
    resolve: async () => {
      if (stage === 'resolution') generation++;
      return start.providerId;
    },
  } });
  await host.handle('a', start);
  if (stage === 'writable') {
    expect(await host.handle('a', read)).toEqual({ text: 'answer', done: true });
    expect(dispatch).toHaveBeenCalledOnce();
  } else {
    await expect(host.handle('a', read)).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
    expect(dispatch).not.toHaveBeenCalled();
  }
});

it('does not charge a new owner for a late usage report', async () => {
  const recordOwnerUsage = vi.fn();
  let current = true;
  const host = setup(async (_, options) => {
    current = false;
    await options.onUsage({ inputTokens: 5 }, {});
    return { ok: true, text: 'old' };
  }, { isOwnerCurrent: () => current, recordOwnerUsage });
  await host.handle('a', start);
  await expect(host.handle('a', read)).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
  expect(recordOwnerUsage).not.toHaveBeenCalled();
});

it('counts a successful turn without a usage receipt only once', async () => {
  const recordOwnerUsage = vi.fn();
  const host = setup(async (_, options) => {
    await options.onUsage({ inputTokens: 0 }, {});
    return { ok: true, text: 'ok' };
  }, { recordOwnerUsage });
  await host.handle('a', start);
  expect(await host.handle('a', read)).toEqual({ text: 'ok', done: true });
  expect(recordOwnerUsage).toHaveBeenCalledExactlyOnceWith('a', expect.objectContaining({
    samples: [expect.objectContaining({ turns: 1, model: start.model, inputTokens: 0 })],
  }));
});

it('logs a controlled resolution failure once until recovery without exposing request data', async () => {
  const log = { info: vi.fn(), warn: vi.fn() };
  const generate = vi.fn<GenerateRemoteText>().mockResolvedValue({ ok: true, text: 'ok' });
  let blocked = true;
  const host = setup(generate, { log, providerAccess: {
    resolve: async () => {
      if (blocked) throw Object.assign(new Error('private detail'), { code: 'REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED' });
      return start.providerId;
    },
    isAllowed: () => true,
  } });
  async function denied() {
    await host.handle('a', start);
    await expect(host.handle('a', read)).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
  }
  await denied();
  await denied();
  expect(generate).not.toHaveBeenCalled();
  expect(log.warn).toHaveBeenCalledExactlyOnceWith('remote text failed', {
    stage: 'resolve', code: 'REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED',
  });
  blocked = false;
  await host.handle('a', start);
  expect(await host.handle('a', read)).toEqual({ text: 'ok', done: true });
  await host.handle('a', release);
  expect(log.info).toHaveBeenCalledWith('remote text recovered', { stage: 'resolve' });
  blocked = true;
  await denied();
  expect(log.warn).toHaveBeenCalledTimes(2);
});

it('delivers the paid result at the token limit but blocks another dispatch and revoked reads', async () => {
  let used = 98;
  access.assertOwnerTokenLimit.mockImplementation(() => {
    if (used >= 100) throw new Error('quota');
  });
  const generate = vi.fn<GenerateRemoteText>(async (_, options) => {
    await options.onUsage({ inputTokens: 3 }, {});
    return { ok: true, text: 'paid' };
  });
  const host = setup(generate, {
    recordOwnerUsage: (_, usage) => { used += usage.samples[0].inputTokens; },
    providerAccess: {
      ...desktopPorts().providerAccess!,
      resolve: async () => start.providerId,
    },
  });
  await host.handle('a', start);
  expect(await host.handle('a', read)).toEqual({ text: 'paid', done: true });
  expect(used).toBe(101);
  await expect(host.handle('a', { ...start, requestId: randomUUID() })).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
  expect(generate).toHaveBeenCalledOnce();
  access.allows.mockReturnValueOnce(false);
  await expect(host.handle('a', read)).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
});

it('counts unfinished generation but not retained text during maintenance drain', async () => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const host = setup(async () => {
    await pending;
    return { ok: true, text: 'retained' };
  });
  await host.handle('a', start);
  expect(host.maintenanceActiveCount()).toBe(1);
  finish();
  expect(await host.handle('a', read)).toEqual({ text: 'retained', done: true });
  expect(host.maintenanceActiveCount()).toBe(0);
  expect(await host.handle('a', read)).toEqual({ text: 'retained', done: true });
  await host.handle('a', release);
  await expect(host.handle('a', read)).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
});

it('refuses a new dispatch when maintenance begins during preparation', async () => {
  let draining = false;
  const dispatch = vi.fn();
  const host = setup(async (_, options) => {
    draining = true;
    if (!await options.beforeDispatch()) return { ok: false };
    dispatch();
    return { ok: true, text: 'unexpected' };
  }, { textAdmission: {
    holdGeneration: () => 0, assertWritable() {},
    assertAccepting() { if (draining) throw new Error('maintenance'); },
  } });
  await host.handle('a', start);
  await expect(host.handle('a', read)).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
  expect(dispatch).not.toHaveBeenCalled();
});

it.each(['hold', 'write'] as const)('retains the %s guard on result delivery during maintenance', async stage => {
  let draining = false;
  const host = setup(async () => {
    draining = true;
    return { ok: true, text: 'private' };
  }, { textAdmission: {
    holdGeneration: () => draining && stage === 'hold' ? 2 : 1,
    assertWritable() { if (draining && stage === 'write') throw new Error('read-only'); },
    assertAccepting() { if (draining) throw new Error('maintenance'); },
  } });
  await host.handle('a', start);
  await expect(host.handle('a', read)).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
});

it('reports skipped generation once without logging provider details or cancelled jobs', async () => {
  const log = { info: vi.fn(), warn: vi.fn() };
  const skipped = { ok: false, reason: 'no_candidate', attempts: [
    { status: 'skipped', reason: 'api_key_missing', providerId: 'private detail' },
  ] } as const;
  const generate = vi.fn<GenerateRemoteText>().mockResolvedValue(skipped);
  const host = setup(generate, { log });
  for (let n = 0; n < 2; n++) {
    await host.handle('a', start);
    await expect(host.handle('a', read)).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
  }
  expect(log.warn).toHaveBeenCalledExactlyOnceWith('remote text failed', {
    stage: 'generate', code: 'api_key_missing',
  });
  generate.mockResolvedValueOnce({ ok: true, text: 'ok' });
  await host.handle('a', start);
  expect(await host.handle('a', read)).toEqual({ text: 'ok', done: true });
  await host.handle('a', release);
  expect(log.info).toHaveBeenCalledWith('remote text recovered', { stage: 'generate' });
  generate.mockImplementationOnce(async (_, { signal }) => {
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    return skipped;
  });
  await host.handle('a', start);
  await host.handle('a', release);
  await new Promise(resolve => setImmediate(resolve));
  expect(generate).toHaveBeenCalledTimes(4);
  expect(log.warn).toHaveBeenCalledOnce();
});
