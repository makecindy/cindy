import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RemoteAgentPoller, RemoteAgentRunClient } from '../../../desktop/src/main/remote-agent/controller/runClient.js';
import { createRemoteAgentHost } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { providerShareGuestPeer } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import type { HostedStartInput } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import {
  createHostBuiltinRemoteHosting,
  type HostBuiltinRemoteHostingPorts,
  type HostRemoteModelAccess,
} from './remote-agent-builtin-hosting.js';

const OWNER = 'owner-device-1';
const GUEST = providerShareGuestPeer('share-1', 'member-1', 'guest-device-1');

function view(id: string, models: Array<{ id: string; disabled?: boolean }>): ProviderView {
  return {
    id,
    name: id,
    source: 'builtin',
    agents: ['claude-code'],
    auth: { method: 'apiKey' },
    routing: { 'claude-code': { baseUrl: 'https://example.invalid' } },
    connected: true,
    models: { 'claude-code': models.map(model => ({ id: model.id, name: model.id, ...(model.disabled ? { disabled: true } : {}) })) },
  } as unknown as ProviderView;
}

const OPEN_RULE = { models: null, providerModels: null, memberBudget: null };

function modelAccess(overrides: Partial<HostRemoteModelAccess> = {}): HostRemoteModelAccess {
  return { allows: () => true, read: () => OPEN_RULE, ...overrides };
}

function startInput(overrides: Partial<HostedStartInput> = {}): HostedStartInput {
  return {
    kind: 'claude-code',
    hostSessionId: 'host-session-1',
    shadowDir: '/shadow/host-session-1',
    mirrorRoot: '/mirror',
    options: { model: 'model-a', providerId: 'provider-a', contextWindowBudget: 200_000 },
    workspace: { workingDir: '/controller/project', platform: 'darwin', extraDirs: [], writableDirs: [] },
    tunnel: { url: 'http://127.0.0.1:9/tunnel', token: 'tunnel-token' },
    mcpServers: [],
    ...overrides,
  } as unknown as HostedStartInput;
}

function harness(overrides: Partial<HostBuiltinRemoteHostingPorts> = {}) {
  const starts: Array<{ kind: string; options: Record<string, unknown> }> = [];
  const forks: Array<{ kind: string; options: unknown }> = [];
  const purged: Array<[string, unknown, unknown?]> = [];
  const policy = { isAllowed: () => true };
  const policyCalls: Array<{ sessionId: string; provider: string | null | undefined; requireGroup?: boolean }> = [];
  const maker = {
    listAvailableAgents: () => ['claude-code', 'codex'] as const,
    startHostedAgentSession: async (kind: string, options: Record<string, unknown>) => {
      starts.push({ kind, options });
      return { id: String(options.sessionId) };
    },
    forkSdkSession: async (kind: string, options: unknown) => {
      forks.push({ kind, options });
      return { newSdkSessionId: 'forked', uuidMap: new Map() };
    },
  };
  const ports: HostBuiltinRemoteHostingPorts = {
    getMaker: () => maker as never,
    readProviders: async () => [
      view('provider-a', [{ id: 'model-a' }, { id: 'model-b' }, { id: 'model-off', disabled: true }]),
      view('provider-closed', [{ id: 'model-a' }]),
    ],
    isRemoteProviderInvocationAllowed: providerId => providerId === 'provider-a',
    modelAccess: () => modelAccess(),
    readInheritedReserve: () => 0,
    readBoundSubscriptionBelowReserve: async () => undefined,
    readBoundPluginEngineBelowReserve: async () => undefined,
    piAgentHome: () => '/profile/pi-agent-home',
    createFastModePolicy: (sessionId, provider, requireGroup) => {
      policyCalls.push({ sessionId, provider: provider(), requireGroup });
      return policy as never;
    },
    purge: {
      claudeTranscripts: async ids => { purged.push(['claude-transcripts', ids]); },
      claudeArtifacts: async ids => { purged.push(['claude-artifacts', ids]); },
      piSubagentRuns: async (ids, home) => { purged.push(['pi-runs', ids, home]); },
    },
    ...overrides,
  };
  return { hosting: createHostBuiltinRemoteHosting(ports), starts, forks, purged, policy, policyCalls };
}

test('reports only the built-in engines the Host runtime has registered', () => {
  const { hosting } = harness();
  assert.equal(hosting.isAgentAvailable('claude-code'), true);
  assert.equal(hosting.isAgentAvailable('codex'), true);
  assert.equal(hosting.isAgentAvailable('pi'), false);
  assert.equal(harness({ getMaker: () => null }).hosting.isAgentAvailable('claude-code'), false);
  const throwing = harness({ getMaker: () => ({ listAvailableAgents: () => { throw new Error('stopped'); } }) as never });
  assert.equal(throwing.hosting.isAgentAvailable('claude-code'), false);
});

test('starts a hosted built-in session with the requested engine, model, budget and fast policy', async () => {
  const { hosting, starts, policy, policyCalls } = harness();
  let startupChecks = 0;
  const handle = await hosting.startHosted(startInput({ assertStartupCurrent: () => { startupChecks += 1; } }));
  assert.deepEqual(handle, { id: 'host-session-1' });
  assert.equal(startupChecks, 1);
  assert.equal(starts.length, 1);
  assert.equal(starts[0]!.kind, 'claude-code');
  const options = starts[0]!.options;
  assert.equal(options.sessionId, 'host-session-1');
  assert.equal(options.model, 'model-a');
  assert.equal(options.providerId, 'provider-a');
  assert.equal(options.contextWindowBudget, 200_000);
  assert.equal(options.workingDir, '/shadow/host-session-1');
  assert.equal(options.fastModePolicy, policy);
  assert.equal((options.deviceHosted as { guest?: boolean }).guest, undefined);
  assert.deepEqual(policyCalls, [{ sessionId: 'host-session-1', provider: 'provider-a', requireGroup: undefined }]);
});

test('omits the fast policy when the Host has no subscription fast policy runtime', async () => {
  const { hosting, starts } = harness({ createFastModePolicy: undefined });
  await hosting.startHosted(startInput({ options: { model: 'model-a', providerId: 'provider-a' } as never }));
  assert.equal('fastModePolicy' in starts[0]!.options, false);
  assert.equal('contextWindowBudget' in starts[0]!.options, false);
});

test('a task that needs the group Fast switch does not start without a Fast policy runtime', async () => {
  const { hosting, starts } = harness({ createFastModePolicy: undefined });
  await assert.rejects(hosting.startHosted(startInput({ requireGroupFastPolicy: true })), /REMOTE_AGENT_UNAVAILABLE/);
  assert.equal(starts.length, 0);
});

test('takes group Fast policies from other computers only when the Host can store them', () => {
  const receiveGroupFastPolicy: HostBuiltinRemoteHostingPorts['receiveGroupFastPolicy'] = async (_origin, command) => command;
  assert.equal(harness({ receiveGroupFastPolicy }).hosting.fastPolicy, receiveGroupFastPolicy);
  assert.equal('fastPolicy' in harness().hosting, false);
});

test('refuses shared-provider guests and provider groups before touching the runtime', async () => {
  const { hosting, starts } = harness();
  await assert.rejects(hosting.startHosted(startInput({ guest: true })), /REMOTE_AGENT_UNSUPPORTED/);
  await assert.rejects(hosting.startHosted(startInput({ groupProviderId: 'group-1' })), /REMOTE_AGENT_UNSUPPORTED/);
  assert.equal(starts.length, 0);
});

test('reports the runtime as unavailable while the Host agent runtime is not ready', async () => {
  const { hosting } = harness({ getMaker: () => null });
  await assert.rejects(hosting.startHosted(startInput()), /REMOTE_AGENT_UNAVAILABLE/);
  await assert.rejects(hosting.forkHosted('claude-code', { sourceSdkSessionId: 's', model: 'm', workingDir: '/w' } as never), /REMOTE_AGENT_UNAVAILABLE/);
});

test('forks through the Host runtime', async () => {
  const { hosting, forks } = harness();
  const result = await hosting.forkHosted('codex', { sourceSdkSessionId: 'sdk-1', model: 'model-a', workingDir: '/w' } as never);
  assert.equal(result.newSdkSessionId, 'forked');
  assert.equal(forks[0]!.kind, 'codex');
});

test('resolves providers for same-account computers only when remote use is turned on', async () => {
  const { hosting } = harness();
  const access = hosting.providerAccess;
  assert.equal(await access.resolve('claude-code', 'model-a', 'provider-a', OWNER), 'provider-a');
  assert.equal(await access.resolve('claude-code', 'model-a', 'provider-closed', OWNER), null);
  assert.equal(await access.resolve('claude-code', 'model-a', 'provider-missing', OWNER), null);
  assert.equal(await access.resolve('claude-code', 'model-a', 'provider-a', GUEST), null);
});

test('applies the remote model allow-list to resolution, checks and model lists', async () => {
  const { hosting } = harness({
    modelAccess: () => modelAccess({ allows: (_providerId, model) => model === 'model-b' }),
  });
  const access = hosting.providerAccess;
  assert.equal(await access.resolve('claude-code', 'model-a', 'provider-a', OWNER), null);
  assert.equal(await access.resolve('claude-code', 'model-b', 'provider-a', OWNER), 'provider-a');
  assert.equal(access.isAllowed('provider-a', OWNER, 'model-a'), false);
  assert.equal(access.isAllowed('provider-a', OWNER, 'model-b'), true);
  assert.deepEqual(await access.models!('claude-code', 'provider-a', OWNER), ['model-b']);
});

test('lists enabled models of open providers and nothing for closed providers or guests', async () => {
  const { hosting } = harness();
  const access = hosting.providerAccess;
  assert.deepEqual(await access.models!('claude-code', 'provider-a', OWNER), ['model-a', 'model-b']);
  assert.deepEqual(await access.models!('claude-code', 'provider-closed', OWNER), []);
  assert.deepEqual(await access.models!('claude-code', 'provider-a', GUEST), []);
  assert.equal(access.isAllowed('provider-a', GUEST, 'model-a'), false);
  assert.equal(access.isAllowed('provider-closed', OWNER, 'model-a'), false);
});

test('fails closed when remote model access cannot be read', async () => {
  const missing = harness({ modelAccess: () => null }).hosting.providerAccess;
  assert.equal(missing.isAllowed('provider-a', OWNER, 'model-a'), false);
  assert.equal(await missing.resolve('claude-code', 'model-a', 'provider-a', OWNER), null);
  assert.equal(missing.restricted!('provider-a', OWNER), true);
  const throwing = harness({
    modelAccess: () => modelAccess({
      allows: () => { throw new Error('unreadable'); },
      read: () => { throw new Error('unreadable'); },
    }),
  }).hosting.providerAccess;
  assert.equal(throwing.isAllowed('provider-a', OWNER, 'model-a'), false);
  assert.equal(throwing.restricted!('provider-a', OWNER), true);
});

test('marks a provider restricted when it has a model allow-list or budget rules', () => {
  const restricted = (rule: ReturnType<HostRemoteModelAccess['read']>, controller = OWNER) =>
    harness({ modelAccess: () => modelAccess({ read: () => rule }) }).hosting.providerAccess.restricted!('provider-a', controller);
  assert.equal(restricted(OPEN_RULE), false);
  assert.equal(restricted(OPEN_RULE, GUEST), true);
  assert.equal(restricted({ ...OPEN_RULE, models: ['model-a'] }), true);
  assert.equal(restricted({ ...OPEN_RULE, providerModels: [] }), true);
  assert.equal(restricted({ ...OPEN_RULE, memberBudget: { enabled: true, rules: [{}] } }), true);
  assert.equal(restricted({ ...OPEN_RULE, memberBudget: { enabled: true, rules: [] } }), false);
  assert.equal(restricted({ ...OPEN_RULE, memberTokenLimit: { enabled: true } }), true);
  assert.equal(restricted({ ...OPEN_RULE, memberTokenLimit: { enabled: false } }), false);
});

const CAP = { basis: 'member-input-output-30d', enabled: true, maxTokens: 100 } as const;
const PAUSED = { code: 'REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED' };

function capped(usedTokens: number | null, rule: Partial<ReturnType<HostRemoteModelAccess['read']>> = { ownerTokenLimit: CAP }) {
  const recorded: Array<[string, unknown]> = [];
  const access = harness({
    isRemoteProviderInvocationAllowed: () => true,
    modelAccess: () => modelAccess({ read: providerId => (providerId === 'provider-a' ? { ...OPEN_RULE, ...rule } : OPEN_RULE) }),
    partyUsage: {
      recordDevice: (deviceId, usage) => { recorded.push([deviceId, usage]); },
      tokenSnapshot() {
        if (usedTokens === null) throw new Error('EIO: /private/profile/provider-usage-by-party.json');
        return { available: true, windowStart: '2026-12-02', windowEnd: '2026-12-31', nextWindowAt: 1, models: [{ model: 'model-a', tokens: usedTokens }] };
      },
    },
  }).hosting;
  return { hosting: access, recorded, start: (providerId: string | null) => access.providerAccess.resolve('claude-code', 'model-a', providerId, OWNER) };
}

test('refuses other computers once the 30-day cap is used up, and only for that provider', async () => {
  const below = capped(99);
  assert.equal(await below.start('provider-a'), 'provider-a');
  assert.equal(below.hosting.providerAccess.isAllowed('provider-a', OWNER, 'model-a'), true);

  const reached = capped(100);
  await assert.rejects(reached.start('provider-a'), PAUSED);
  assert.throws(() => reached.hosting.providerAccess.isAllowed('provider-a', OWNER, 'model-a'), PAUSED);
  assert.equal(await reached.start('provider-closed'), 'provider-closed');
  assert.equal(await reached.start(null), 'provider-closed');
  assert.equal(reached.hosting.providerAccess.isAllowed('provider-a', OWNER, 'model-a', undefined, 'text-result'), true);
});

test('a cap that is off or absent never refuses', async () => {
  for (const rule of [{ ownerTokenLimit: { ...CAP, enabled: false } }, { ownerTokenLimit: null }, {}]) {
    assert.equal(await capped(1_000, rule).start('provider-a'), 'provider-a');
    assert.equal(await capped(null, rule).start('provider-a'), 'provider-a');
  }
});

test('refuses when the cap or the recorded usage cannot be read, without naming local files', async () => {
  const damagedCap = capped(0, { ownerTokenLimit: null, ownerTokenLimitUnreadable: true });
  await assert.rejects(damagedCap.start('provider-a'), { code: 'PRECONDITION_FAILED', message: /Owner token limit could not be read/ });
  assert.throws(() => damagedCap.hosting.providerAccess.isAllowed('provider-a', OWNER, 'model-a'), { code: 'PRECONDITION_FAILED' });

  const unreadableUsage = capped(null);
  const withoutPath = (error: Error & { code?: string }) => error.code === 'PRECONDITION_FAILED' && !error.message.includes('/private/');
  await assert.rejects(unreadableUsage.start('provider-a'), withoutPath);
  assert.throws(() => unreadableUsage.hosting.providerAccess.isAllowed('provider-a', OWNER, 'model-a'), withoutPath);

  const uncounted = harness({ modelAccess: () => modelAccess({ read: () => ({ ...OPEN_RULE, ownerTokenLimit: CAP }) }) }).hosting;
  await assert.rejects(uncounted.providerAccess.resolve('claude-code', 'model-a', 'provider-a', OWNER), { code: 'PRECONDITION_FAILED' });
});

test('hands the usage of other computers to the recorder', () => {
  const { hosting, recorded } = capped(0);
  const usage = { kind: 'claude-code' as const, providerId: 'provider-a', memberKey: 'local', samples: [] };
  hosting.recordOwnerUsage!(OWNER, usage);
  assert.deepEqual(recorded, [[OWNER, usage]]);
});

test('purges hosted Claude transcripts, Claude artifacts, Pi subagent runs and group Fast bindings', async () => {
  const { hosting, purged } = harness({ forgetGroupFastPolicy: async ids => { purged.push(['fast-bindings', ids]); } });
  await hosting.purgeHostedTranscripts(['host-session-1'], ['native-1']);
  assert.deepEqual(purged, [
    ['claude-transcripts', ['host-session-1']],
    ['claude-artifacts', ['native-1']],
    ['pi-runs', ['host-session-1'], '/profile/pi-agent-home'],
    ['fast-bindings', ['host-session-1']],
  ]);
});

test('passes the configured context window settlement through unchanged', () => {
  const settle = () => 123;
  assert.equal(harness({ settleContextWindowBudget: settle }).hosting.settleContextWindowBudget, settle);
  assert.equal('settleContextWindowBudget' in harness().hosting, false);
});

test('enforces saved share reserve and controller reserve through checkHostedReserve for subscription and plugin providers', async () => {
  const seen: Array<{ kind: 'sub' | 'plugin'; reserve: number }> = [];
  const { hosting } = harness({
    modelAccess: () => modelAccess({
      read: providerId => ({
        ...OPEN_RULE,
        shareReservePercent: providerId === 'anthropic' ? 15 : null,
      }),
    }),
    readInheritedReserve: () => 5,
    readBoundSubscriptionBelowReserve: async (_p, _s, _m, reserve) => {
      seen.push({ kind: 'sub', reserve });
      return reserve >= 15 ? 'belowReserve' : false;
    },
    readBoundPluginEngineBelowReserve: async (_p, _s, _m, reserve) => {
      seen.push({ kind: 'plugin', reserve });
      return reserve >= 5 ? 'belowReserve' : false;
    },
  });

  assert.equal(await hosting.checkHostedReserve!({
    controller: OWNER,
    trust: 'owner',
    kind: 'claude-code',
    providerId: 'anthropic',
    hostSessionId: 'h1',
    model: 'claude-opus-4-7',
    controllerReservePercent: 25,
  }), 'below-reserve');
  assert.equal(await hosting.checkHostedReserve!({
    controller: GUEST,
    trust: 'guest',
    kind: 'claude-code',
    providerId: 'anthropic',
    hostSessionId: 'h1',
    model: 'claude-opus-4-7',
    controllerReservePercent: 80,
  }), 'below-reserve');
  assert.equal(await hosting.checkHostedReserve!({
    controller: OWNER,
    trust: 'owner',
    kind: 'acp',
    providerId: 'acp-plugin:antigravity:agy',
    hostSessionId: 'h2',
    model: 'gemini-3-pro',
  }), 'below-reserve');
  assert.deepEqual(seen, [
    { kind: 'sub', reserve: 25 },
    { kind: 'sub', reserve: 15 },
    { kind: 'plugin', reserve: 5 },
  ]);
});

const RESERVE_TARGETS = [
  { kind: 'claude-code', providerId: 'anthropic', reader: 'readBoundSubscriptionBelowReserve' },
  { kind: 'acp', providerId: 'acp-plugin:antigravity:agy', reader: 'readBoundPluginEngineBelowReserve' },
] as const;

function reserveCheck(target: typeof RESERVE_TARGETS[number], overrides: Partial<HostBuiltinRemoteHostingPorts>) {
  return harness(overrides).hosting.checkHostedReserve({
    controller: OWNER, trust: 'owner', kind: target.kind, providerId: target.providerId, hostSessionId: 'h1', model: 'model-a',
  });
}

for (const target of RESERVE_TARGETS) {
  test(`says whether a ${target.kind} account is below the reserve or its quota could not be read`, async () => {
    const check = (hold: 'quotaUnreadable' | 'belowReserve' | false) =>
      reserveCheck(target, { readInheritedReserve: () => 10, [target.reader]: async () => hold });

    assert.equal(await check('quotaUnreadable'), 'quota-unreadable');
    assert.equal(await check('belowReserve'), 'below-reserve');
    assert.equal(await check(false), 'ok');
  });

  test(`does not clear a ${target.kind} message to send when its account cannot be read`, async () => {
    await assert.rejects(reserveCheck(target, {
      readInheritedReserve: () => 10,
      [target.reader]: async () => { throw new Error('[ACCOUNT_UNREADABLE] store closed'); },
    }), /ACCOUNT_UNREADABLE/);
  });

  for (const [name, failure] of [
    ['smart routing settings', { readInheritedReserve: () => { throw new Error('[SETTING_UNREADABLE] settings'); } }],
    ['sharing settings', { modelAccess: () => modelAccess({ read: () => { throw new Error('[SETTING_UNREADABLE] settings'); } }) }],
    ['saved share reserve', { modelAccess: () => modelAccess({ read: () => ({ ...OPEN_RULE, shareReservePercentUnreadable: true }) }) }],
  ] satisfies Array<[string, Partial<HostBuiltinRemoteHostingPorts>]>) {
    test(`does not clear a ${target.kind} message to send when the ${name} cannot be read`, async () => {
      const readingWith = (percentLeft: number | undefined) => ({ ...failure,
        [target.reader]: async (_p: string, _s: string, _m: string, reserve: number) =>
          percentLeft === undefined ? undefined : percentLeft <= reserve && 'belowReserve' });

      await assert.rejects(reserveCheck(target, readingWith(90)), /SETTING_UNREADABLE/);
      assert.equal(await reserveCheck(target, readingWith(undefined)), 'ok');
    });
  }
}

test('uses a saved share reserve without reading the smart routing settings', async () => {
  const check = (shareReservePercent: number) => reserveCheck(RESERVE_TARGETS[0], {
    modelAccess: () => modelAccess({ read: () => ({ ...OPEN_RULE, shareReservePercent }) }),
    readInheritedReserve: () => { throw new Error('unreadable'); },
    readBoundSubscriptionBelowReserve: async (_p, _s, _m, reserve) => reserve >= 15 && 'belowReserve',
  });
  assert.equal(await check(0), 'ok');
  assert.equal(await check(10), 'ok');
  assert.equal(await check(15), 'below-reserve');
});

async function remoteChat(overrides: Partial<HostBuiltinRemoteHostingPorts>) {
  const reached: string[] = [];
  let finish!: () => void;
  const closed = new Promise<void>(resolve => { finish = resolve; });
  const handle = { id: 'native', agentKind: 'claude-code', model: 'model-a', setInteractionResolver() {},
    send: async () => { reached.push('send'); }, steer: async () => { reached.push('steer'); }, abort: async () => {}, close: async () => finish(),
    events: () => ({ async *[Symbol.asyncIterator]() { await closed; } }),
    getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }) };
  const { hosting } = harness({
    getMaker: () => ({ listAvailableAgents: () => ['claude-code'], startHostedAgentSession: async () => handle }) as never, ...overrides });
  const runsRoot = await mkdtemp(path.join(tmpdir(), 'host-reserve-'));
  const host = createRemoteAgentHost({ ...hosting, runsRoot, captureOwner: () => 'owner', isOwnerCurrent: () => true,
    isControllerAuthorized: () => true, controllerTrust: () => 'owner' });
  const poller = new RemoteAgentPoller(async args =>
    JSON.parse(JSON.stringify(await host.handle(OWNER, JSON.parse(JSON.stringify(args[0]))) ?? null)));
  const client = new RemoteAgentRunClient(randomUUID(), poller, { onEvent() {}, onState() {}, onWs() {}, onClosed() {},
    onRequest: async () => ({ type: 'callback', value: undefined }) }, randomUUID);
  await client.open('claude-code', { sessionId: 'task', virtualWorkspace: true, options: { model: 'model-a', providerId: 'provider-a' },
    workspace: { workingDir: '/controller/work', platform: 'darwin', shell: 'bash' },
    projectFiles: [], ancestorFiles: [], personal: { files: [] }, mcpServers: [] });
  return { reached, call: (method: 'send' | 'steer') => client.call(method, [{ content: 'hello', attachments: [] }]),
    async close() { client.abandon('test-finished'); await host.dispose(); await rm(runsRoot, { recursive: true, force: true }); } };
}

for (const method of ['send', 'steer'] as const) {
  test(`another computer's ${method} reaches the engine only while the reserve can be read and is not used up`, async t => {
    let reserve = async () => 20;
    let percentLeft = 50;
    const task = await remoteChat({ requireInheritedReserve: () => reserve(), readInheritedReserve: () => 0,
      readBoundSubscriptionBelowReserve: async (_p, _s, _m, minimum) => percentLeft <= minimum && 'belowReserve' });
    t.after(() => task.close());
    await task.call(method);
    assert.deepEqual(task.reached, [method]);

    percentLeft = 5;
    await assert.rejects(task.call(method), /belowReserve/);
    percentLeft = 50;
    reserve = async () => { throw new Error('[RESERVE_SETTING_UNREADABLE] settings'); };
    await assert.rejects(task.call(method), /quotaUnreadable/);
    assert.deepEqual(task.reached, [method]);

    reserve = async () => 20;
    await task.call(method);
    assert.deepEqual(task.reached, [method, method]);
  });
}

for (const method of ['send', 'steer'] as const) {
  test(`another computer's ${method} is told about the 30-day cap first and about the reserve once the cap allows it`, async t => {
    let usedTokens: number | null = 0;
    type Hold = 'belowReserve' | 'quotaUnreadable' | false;
    let hold: Hold = false;
    let reserveReads = 0;
    const task = await remoteChat({
      modelAccess: () => modelAccess({ read: () => ({ ...OPEN_RULE, ownerTokenLimit: CAP }) }),
      partyUsage: { recordDevice() {}, tokenSnapshot() {
        if (usedTokens === null) throw new Error('EIO');
        return { available: true, windowStart: '2026-12-02', windowEnd: '2026-12-31', nextWindowAt: 1, models: [{ model: 'model-a', tokens: usedTokens }] };
      } },
      readInheritedReserve: () => 20,
      readBoundSubscriptionBelowReserve: async () => { reserveReads += 1; return hold; },
    });
    t.after(() => task.close());
    const refusals: Array<[used: number | null, hold: Hold, reason: RegExp, reserveReads: number]> = [
      [100, 'belowReserve', /REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED/, 0],
      [100, 'quotaUnreadable', /REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED/, 0],
      [null, 'belowReserve', /Provider usage could not be read/, 0],
      [99, 'belowReserve', /MODEL_SELECTION_UNAVAILABLE.*belowReserve/, 1],
      [99, 'quotaUnreadable', /MODEL_SELECTION_UNAVAILABLE.*quotaUnreadable/, 1],
      [100, false, /REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED/, 0],
    ];
    for (const [used, held, reason, reads] of refusals) {
      [usedTokens, hold, reserveReads] = [used, held, 0];
      await assert.rejects(task.call(method), reason);
      assert.equal(reserveReads, reads, `${used} ${held}`);
    }
    assert.deepEqual(task.reached, []);
    [usedTokens, hold] = [99, false];
    await task.call(method);
    assert.deepEqual(task.reached, [method]);
  });
}
