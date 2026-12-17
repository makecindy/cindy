import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { providerShareHostPeer, type RemoteAgentEngineKind } from '@cindy/device-link';
import type { AgentEvent, AgentSessionHandle, InteractionDecision, InteractionRequest, InteractionResolver, Logger } from '@cindy/maker-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { connectStartupTools } from './connectStartupTools.js';
import { commitVolatileAppSession, getActiveAppSession } from '../../appSessionState.js';
import { plugin, setupRemotePlugin } from '../../cindy-brain/__tests__/remotePluginHarness.js';
import { REMOTE_PLUGIN_INVOKE_TIMEOUT_MS, type RemotePluginPort } from '../controller/pluginController.js';
import { createDeviceAgentStarter, type DeviceAgentServiceDeps } from '../controller/service.js';
import { createRemoteAgentHost, type PluginEngineHostedStartInput } from '../host/runHost.js';
import {
  agentNetDirect, agentNetRelay, EXECUTOR, forwardingRelay, inProcess, selfHostedRelay, TASK_COMPUTER, type RemoteInvoke, type Transport,
} from './remoteAgentTransports.js';

vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://endpoint.test.invalid' }));

type WireRequest = { op: string; runId?: string; payload?: unknown; runs?: Array<{ runId: string; cursor: number }> };
type Review = NonNullable<RemotePluginPort['review']>;

interface ExecutorAgent {
  ask(): Promise<InteractionDecision>;
  interact: InteractionResolver;
  emit(event: Omit<AgentEvent, 'source'>): void;
  aborted: Promise<void>;
}

const ACP_PROVIDER = 'acp-plugin:_root__test-engine:test';
const SESSION = 'task-session';
const COMMAND = 'rm -rf /private/project-secret';
const QUESTION = 'private question';
const logger: Logger = {
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger,
};

let root: string;
const cleanups: Array<() => unknown> = [];
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-plugin-controller-'))); });
afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose();
  fs.rmSync(root, { recursive: true, force: true });
});

const settle = async () => { for (let turn = 0; turn < 5; turn += 1) await new Promise(resolve => setImmediate(resolve)); };

function executorHost(script: (agent: ExecutorAgent) => Promise<void>, authorized: () => boolean, guest: boolean) {
  const start = async (input: PluginEngineHostedStartInput & { kind: RemoteAgentEngineKind }) => {
    const items: AgentEvent[] = [];
    let wake = () => {};
    let ended = false;
    let resolver!: InteractionResolver;
    let abort = () => {};
    const emit = (event: Omit<AgentEvent, 'source'>) => { items.push({ ...event, source: input.kind } as AgentEvent); wake(); };
    return {
      id: `native-${input.hostSessionId}`, agentKind: input.kind, model: input.options.model,
      async send() {
        const aborted = new Promise<void>(resolve => { abort = resolve; });
        await script({ emit, aborted, interact: (...args) => resolver(...args),
          ask: () => resolver({ kind: 'permission', requestId: 'approval-1', toolName: 'Bash', input: { command: COMMAND } }) });
      },
      async steer() {},
      async abort() { abort(); },
      async close() { ended = true; abort(); wake(); },
      events: async function* () {
        for (;;) {
          while (items.length) yield items.shift()!;
          if (ended) return;
          await new Promise<void>(resolve => { wake = resolve; });
        }
      },
      getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
      setInteractionResolver(next: InteractionResolver) { resolver = next; },
    } as unknown as AgentSessionHandle;
  };
  const host = createRemoteAgentHost({
    isAgentAvailable: () => true, isControllerAuthorized: authorized,
    captureOwner: () => 'account', isOwnerCurrent: () => true, runsRoot: path.join(root, 'executor'),
    ...(guest ? {
      controllerTrust: () => 'guest' as const,
      providerAccess: { resolve: async () => 'provider', isAllowed: () => true },
      bindGuestProviderRoute: async () => ({ routeToken: 'route', modelIds: ['model'], release() {} }),
    } : {}),
    startHosted: start,
    pluginEngines: {
      isOffered: id => id === ACP_PROVIDER,
      start: async input => {
        await connectStartupTools(input.tunnel);
        return start({ ...input, kind: 'acp' });
      },
    },
  });
  cleanups.push(() => host.dispose());
  return host;
}

interface TaskOptions {
  port?: RemotePluginPort;
  kind?: RemoteAgentEngineKind;
  script?: (agent: ExecutorAgent) => Promise<void>;
  connect?: (host: ReturnType<typeof executorHost>, cleanup: (dispose: () => unknown) => void, root: string) => Promise<Transport>;
  decide?: InteractionResolver;
  onRequest?: (request: WireRequest, forward: () => ReturnType<RemoteInvoke>) => ReturnType<RemoteInvoke>;
  deps?: Partial<DeviceAgentServiceDeps>;
  guest?: boolean;
  deviceId?: string;
}

const askThenFinish = async (agent: ExecutorAgent) => {
  const decision = await agent.ask();
  agent.emit({ type: 'text', data: { text: `decision:${decision.kind === 'permission' ? decision.behavior : decision.kind}`, isFinal: true } });
  agent.emit({ type: 'done', data: { usage: { inputTokens: 11, outputTokens: 7, cacheReadTokens: 5, cacheCreationTokens: 3 } } });
};

async function startTask(options: TaskOptions = {}) {
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  const state = { authorized: true };
  const host = executorHost(options.script ?? askThenFinish, () => state.authorized, options.guest === true);
  const transport = await (options.connect ?? inProcess)(host, dispose => cleanups.push(dispose), root);
  const requests: WireRequest[] = [];
  const start = createDeviceAgentStarter({
    remoteInvoke: async (deviceId, channel, args) => {
      const request = args[0] as WireRequest;
      requests.push(JSON.parse(JSON.stringify(request)) as WireRequest);
      const forward = () => transport.invoke(deviceId, channel, args);
      return options.onRequest ? options.onRequest(request, forward) : forward();
    },
    rgPath: () => '/usr/bin/false', mcpProviders: () => [], prepareMcpBridge: async () => null, makerMemory: () => undefined,
    captureKnownFileBefore: async () => {}, noteOpaqueTurnChange() {}, logger,
    ...(options.port ? { remotePlugins: options.port } : {}),
    ...options.deps,
  });
  const handle = await start({ agentKind: options.kind ?? 'pi', deviceId: options.deviceId ?? EXECUTOR, options: {
    sessionId: SESSION, workingDir: project, model: 'model',
    ...(options.kind === 'acp' ? { providerId: ACP_PROVIDER } : {}),
  } });
  cleanups.push(() => handle.close().catch(() => undefined));
  const decide = vi.fn<InteractionResolver>(options.decide ?? (async () => ({ kind: 'permission', behavior: 'allow' })));
  handle.setInteractionResolver(decide);
  const events: AgentEvent[] = [];
  const listeners = new Set<() => void>();
  void (async () => {
    for await (const event of handle.events()) { events.push(event); for (const listener of listeners) listener(); }
  })().catch(() => undefined);
  const done = () => events.filter(event => event.type === 'done').length;
  return {
    handle, decide, events, requests, transport, host, state,
    texts: () => events.flatMap(event => event.type === 'text' ? [(event.data as { text: string }).text] : []),
    async turn() {
      const target = done() + 1;
      await handle.send({ type: 'user', content: QUESTION });
      await new Promise<void>(resolve => {
        const check = () => { if (done() >= target) { listeners.delete(check); resolve(); } };
        listeners.add(check);
        check();
      });
      await settle();
    },
  };
}

function pluginPort(review: Review = async () => 'continue') {
  return { usage: vi.fn<NonNullable<RemotePluginPort['usage']>>(), review: vi.fn<Review>(review) };
}

describe('remote plugins over a real connection', () => {
  it('enforces separate grants from AgentNet through the plugin gateway and back', { timeout: 60_000 }, async () => {
    const runtime = setupRemotePlugin({
      plugins: [plugin('reviewer', ['tool-approval']), plugin('meter', ['usage']), plugin('legacy', null)],
      selected: ['legacy', 'meter', 'reviewer'],
      reply: () => ({ action: 'block' }),
    });
    const task = await startTask({ connect: agentNetRelay, port: runtime.port });
    await task.turn();
    expect(task.decide).not.toHaveBeenCalled();
    expect(task.texts()).toEqual(['decision:deny']);
    expect(runtime.sent.map(({ id, envelope }) => [id, envelope.name, envelope.data])).toEqual([
      ['reviewer', 'will-tool-call', { sessionId: SESSION, agent: 'pi', phase: 'call', remoteApproval: true,
        toolName: 'Bash', requestId: 'approval-1' }],
      ['meter', 'did-remote-usage', { sessionId: SESSION, agent: 'pi',
        usage: { inputTokens: 11, outputTokens: 7, cacheReadTokens: 5, cacheCreationTokens: 3 } }],
    ]);
    runtime.state.plugins = [plugin('reviewer', null), plugin('meter', null), plugin('legacy', null)];
    await task.turn();
    expect(runtime.sent).toHaveLength(2);
    expect(task.decide).toHaveBeenCalledOnce();
    expect(task.texts()).toEqual(['decision:deny', 'decision:allow']);
  });

  it.each([
    ['the in-process link', inProcess, undefined],
    ['a Device Link relay', forwardingRelay, undefined],
    ['a self-hosted relay', selfHostedRelay, undefined],
    ['an AgentNet relay', agentNetRelay, 'relay'],
    ['a direct AgentNet path', agentNetDirect, 'direct'],
  ] as const)('reports usage and reviews an approval once over %s', { timeout: 60_000 }, async (_name, connect, route) => {
    const port = pluginPort();
    const task = await startTask({ connect, port });
    await task.turn();
    expect(port.review).toHaveBeenCalledExactlyOnceWith(SESSION, 'pi', 'Bash', 'approval-1', expect.any(AbortSignal));
    expect(port.usage).toHaveBeenCalledExactlyOnceWith(SESSION, 'pi',
      { inputTokens: 11, outputTokens: 7, cacheReadTokens: 5, cacheCreationTokens: 3 });
    expect(task.decide).toHaveBeenCalledOnce();
    expect(task.texts()).toEqual(['decision:allow']);
    if (!route) return;
    expect(task.transport.path!()).toBe(route);
    expect(task.transport.deviceLinkInvokes!()).toBe(0);
    for (const text of [QUESTION, COMMAND, 'cacheCreationTokens']) expect(task.transport.relayed!().includes(text)).toBe(false);
  });

  it.each([
    ['a Device Link relay', forwardingRelay],
    ['an AgentNet relay', agentNetRelay],
  ] as const)('returns a plugin denial to the executor over %s', { timeout: 60_000 }, async (_name, connect) => {
    const task = await startTask({ connect, port: pluginPort(async () => 'deny') });
    await task.turn();
    expect(task.decide).not.toHaveBeenCalled();
    expect(task.texts()).toEqual(['decision:deny']);
  });

  it('adds no request and changes no request when a plugin is selected', async () => {
    const run = async (port?: RemotePluginPort) => {
      const task = await startTask({ port });
      await task.turn();
      await task.handle.close();
      return task.requests.filter(request => request.op !== 'poll');
    };
    const stable = (requests: WireRequest[]) => JSON.stringify(requests)
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'id');
    const plain = await run();
    const selected = await run(pluginPort());
    expect(plain.map(request => request.op)).toEqual(expect.arrayContaining(['caps', 'open', 'call', 'reply', 'close']));
    expect(selected.map(request => request.op)).toEqual(plain.map(request => request.op));
    expect(stable(selected)).toBe(stable(plain));
  });

  it('gives the plugin neither the command nor any conversation text', async () => {
    const port = pluginPort();
    const task = await startTask({ port });
    await task.turn();
    const received = JSON.stringify([port.review.mock.calls, port.usage.mock.calls]);
    for (const text of [COMMAND, QUESTION, 'decision:', root]) expect(received).not.toContain(text);
    expect(port.review.mock.calls[0]).toHaveLength(5);
  });
});

describe('remote plugin usage over a connection', () => {
  it('delivers standalone Pi compactions without waiting for a usage-bearing turn end', async () => {
    const port = pluginPort();
    const task = await startTask({ port, kind: 'pi', script: async agent => {
      const receipt = { id: 'pi-compact:1', inputTokens: 16, outputTokens: 2, cacheReadTokens: 4, cacheCreateTokens: 3 };
      for (const settlementId of ['pi-compact:first', 'pi-compact:first', 'pi-compact:second']) {
        agent.emit({ type: 'account_usage', turnScope: 'background', data: { type: 'pi/request_usage', usage: {
          settlementId, receipts: [receipt], segments: [receipt], segmentsComplete: true,
          inputTokens: 16, outputTokens: 2, cacheReadTokens: 4, cacheCreationTokens: 3,
        } } });
      }
      agent.emit({ type: 'done', data: {} });
    } });
    await task.turn();
    const counters = { inputTokens: 16, outputTokens: 2, cacheReadTokens: 4, cacheCreationTokens: 3 };
    expect(port.usage.mock.calls).toEqual([[SESSION, 'pi', counters], [SESSION, 'pi', counters]]);
  });

  it('reports a late Codex receipt once and excludes segments already counted by done', async () => {
    const port = pluginPort();
    const task = await startTask({ port, kind: 'codex', script: async agent => {
      const first = { id: 'first', inputTokens: 5, outputTokens: 1 };
      const late = { id: 'late', inputTokens: 7, outputTokens: 2, cacheReadTokens: 3, cacheCreateTokens: 4 };
      agent.emit({ type: 'done', data: { usage: { promptTokens: 5, completionTokens: 1, segments: [first] } } });
      const usage = { promptTokens: 12, completionTokens: 3, cachedTokens: 3, cacheCreationTokens: 4, segments: [first, late] };
      agent.emit({ type: 'account_usage', data: { type: 'codex/usage_receipt', usage } });
      agent.emit({ type: 'account_usage', data: { type: 'codex/usage_receipt', usage } });
    } });
    await task.turn();
    await vi.waitFor(() => expect(task.events.filter(event => event.type === 'account_usage')).toHaveLength(2));
    await settle();
    expect(port.usage.mock.calls.map(call => call[2])).toEqual([
      { inputTokens: 5, outputTokens: 1 },
      { inputTokens: 7, outputTokens: 2, cacheReadTokens: 3, cacheCreationTokens: 4 },
    ]);
  });

  it('reports each ACP compaction total without counting its parts or waiting for a prompt end', async () => {
    const port = pluginPort();
    const usage = { inputTokens: 900, outputTokens: 600, cacheReadTokens: 0, cacheCreationTokens: 0 };
    const task = await startTask({ port, kind: 'acp', script: async agent => {
      for (let i = 0; i < 2; i++) {
        agent.emit({ type: 'account_usage', turnScope: 'background', data: {
          type: 'acp/compact_usage', usage, usageModel: 'private', usageParts: [{ usage, usageModel: 'private' }],
        } });
        agent.emit({ type: 'compact_boundary', turnScope: 'background', data: { trigger: 'manual', preTokens: 120000 } });
      }
    } });
    await task.handle.send({ type: 'user', content: QUESTION });
    await vi.waitFor(() => expect(task.events.filter(event => event.type === 'compact_boundary')).toHaveLength(2));
    await settle();
    expect(port.usage.mock.calls).toEqual([[SESSION, 'acp', usage], [SESSION, 'acp', usage]]);
  });

  it('preserves successive ACP prompt ends after both sends have been accepted', async () => {
    const port = pluginPort();
    let accepted = 0;
    const task = await startTask({ port, kind: 'acp', script: async agent => {
      if (++accepted < 2) return;
      agent.emit({ type: 'error', data: { type: 'acp/prompt_end', isTerminal: true, message: 'refused', usage: { inputTokens: 5 } } });
      agent.emit({ type: 'done', data: { type: 'acp/prompt_end', usage: { inputTokens: 7 } } });
    } });
    await task.handle.send({ type: 'user', content: QUESTION });
    await task.turn();
    expect(port.usage.mock.calls.map(call => call[2])).toEqual([{ inputTokens: 5 }, { inputTokens: 7 }]);
  });

  it('delivers suppressed Claude usage and the subsequent visible turn delta separately', async () => {
    const port = pluginPort();
    const compact = { inputTokens: 210_000, outputTokens: 20 };
    const followUp = { inputTokens: 10_000, outputTokens: 80 };
    const task = await startTask({ port, kind: 'claude-code', script: async agent => {
      agent.emit({ type: 'account_usage', turnScope: 'background', data: { type: 'claude/turn_usage', usage: compact } });
      agent.emit({ type: 'done', data: {
        type: 'result', usage: { input_tokens: 220_000, output_tokens: 100 }, claudeTurnUsage: followUp,
      } });
    } });
    await task.turn();
    expect(port.usage.mock.calls.map(call => call[2])).toEqual([compact, followUp]);
  });

  it('uses Claude turn counts across a query rebuild with increasing totals in one run', async () => {
    const port = pluginPort();
    const results = [
      {
        usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 200 },
        claudeTurnUsage: { inputTokens: 100, outputTokens: 1, cacheReadTokens: 200 },
      },
      { reason: 'stream_end', usage: { input_tokens: 17 }, usageSegments: [] },
      {
        usage: { input_tokens: 120, output_tokens: 1, cache_read_input_tokens: 220 },
        claudeTurnUsage: { inputTokens: 120, outputTokens: 1, cacheReadTokens: 220 },
      },
      {
        usage: { input_tokens: 150, output_tokens: 4, cache_read_input_tokens: 242, cache_creation_input_tokens: 7 },
        claudeTurnUsage: { inputTokens: 30, outputTokens: 3, cacheReadTokens: 22, cacheCreateTokens: 7, model: 'private' },
      },
    ];
    const task = await startTask({ port, kind: 'claude-code', script: async agent => {
      const result = results.shift()!;
      agent.emit({ type: 'done', data: 'reason' in result ? result : { type: 'result', ...result } });
    } });
    while (results.length) await task.turn();
    expect(port.usage.mock.calls.map(call => call[2])).toEqual([
      { inputTokens: 100, outputTokens: 1, cacheReadTokens: 200 },
      { inputTokens: 17 },
      { inputTokens: 120, outputTokens: 1, cacheReadTokens: 220 },
      { inputTokens: 30, outputTokens: 3, cacheReadTokens: 22, cacheCreationTokens: 7 },
    ]);
  });

  it('reports Claude SDK totals as deltas and restarts all counters when one resets', async () => {
    const port = pluginPort();
    const totals = [
      { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 90, cache_creation_input_tokens: 3 },
      { input_tokens: 30, output_tokens: 2, cache_read_input_tokens: 170, cache_creation_input_tokens: 5 },
      { input_tokens: 35, output_tokens: 3, cache_read_input_tokens: 2 },
      { input_tokens: 35, output_tokens: 3, cache_read_input_tokens: 2 },
    ];
    const task = await startTask({ port, kind: 'claude-code', script: async agent => {
      agent.emit({ type: 'done', data: { type: 'result', usage: totals.shift() } });
    } });
    while (totals.length) await task.turn();
    expect(port.usage.mock.calls.map(call => call[2])).toEqual([
      { inputTokens: 10, outputTokens: 1, cacheReadTokens: 90, cacheCreationTokens: 3 },
      { inputTokens: 20, outputTokens: 1, cacheReadTokens: 80, cacheCreationTokens: 2 },
      { inputTokens: 35, outputTokens: 3, cacheReadTokens: 2 },
      { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
    ]);
  });

  it.each(['pi', 'codex'] as const)('keeps per-turn counters from %s unchanged', async kind => {
    const port = pluginPort();
    let input = 0;
    const task = await startTask({ port, kind, script: async agent => {
      input += 10;
      agent.emit({ type: 'done', data: { usage: { input_tokens: input } } });
    } });
    await task.turn();
    await task.turn();
    expect(port.usage.mock.calls.map(call => call[2])).toEqual([{ inputTokens: 10 }, { inputTokens: 20 }]);
  });

  it('counts a terminal error receipt once even when done follows, and counts the next turn separately', async () => {
    const port = pluginPort();
    const task = await startTask({ port, script: async agent => {
      const usage = { inputTokens: 18, outputTokens: 2 };
      agent.emit({ type: 'error', data: { isTerminal: true, message: 'refused', usage } });
      agent.emit({ type: 'done', data: { usage: { ...usage, outputTokens: 3 } } });
    } });
    await task.turn();
    await task.turn();
    expect(port.usage.mock.calls).toEqual([
      [SESSION, 'pi', { inputTokens: 18, outputTokens: 2 }],
      [SESSION, 'pi', { inputTokens: 18, outputTokens: 2 }],
    ]);
  });

  it.each([
    ['codex', { promptTokens: 9, completionTokens: 4, cachedTokens: 3, cacheCreationTokens: 1 },
      { inputTokens: 9, outputTokens: 4, cacheReadTokens: 3, cacheCreationTokens: 1 }],
    ['claude-code', { input_tokens: 8, output_tokens: 6, cache_read_input_tokens: 4, cache_creation_input_tokens: 2 },
      { inputTokens: 8, outputTokens: 6, cacheReadTokens: 4, cacheCreationTokens: 2 }],
    ['pi', { inputTokens: 7, outputTokens: 2 }, { inputTokens: 7, outputTokens: 2 }],
  ] as const)('reads the usage %s already sends', async (kind, usage, expected) => {
    const port = pluginPort();
    const task = await startTask({ port, kind, script: async agent => { agent.emit({ type: 'done', data: { usage } }); } });
    await task.turn();
    expect(port.usage.mock.calls).toEqual([[SESSION, kind, expected]]);
  });

  it('counts a turn once when the same events are read twice', async () => {
    const port = pluginPort();
    let repeated = false;
    const task = await startTask({ port, onRequest: async (request, forward) => {
      const reply = await forward();
      const runs = (reply.result as { runs?: Array<{ data?: string }> } | undefined)?.runs;
      if (repeated || request.op !== 'poll'
        || !runs?.some(run => run.data && Buffer.from(run.data, 'base64').includes('"done"'))) return reply;
      repeated = true;
      return forward();
    } });
    await task.turn();
    await task.turn();
    expect(repeated).toBe(true);
    expect(port.usage).toHaveBeenCalledTimes(2);
    expect(port.review).toHaveBeenCalledTimes(2);
  });

  it('delivers every turn result while the plugin keeps failing', async () => {
    const port = pluginPort();
    port.usage.mockImplementation(() => { throw new Error('plugin stopped'); });
    const task = await startTask({ port });
    await task.turn();
    await task.turn();
    expect(port.usage).toHaveBeenCalledTimes(2);
    expect(task.events.filter(event => event.type === 'done')).toHaveLength(2);
  });
});

describe('remote plugin approval over a connection', () => {
  it('never approves on behalf of the user', async () => {
    for (const answer of ['continue', 'allow']) {
      const port = pluginPort((async () => answer) as unknown as Review);
      const task = await startTask({ port, decide: async () => ({ kind: 'permission', behavior: 'deny' }) });
      await task.turn();
      expect(task.decide).toHaveBeenCalledOnce();
      expect(task.texts()).toEqual(['decision:deny']);
    }
  });

  it('asks the user only after the plugin answered', async () => {
    const reviewing = Promise.withResolvers<void>();
    const verdict = Promise.withResolvers<'continue'>();
    const task = await startTask({ port: pluginPort(() => { reviewing.resolve(); return verdict.promise; }) });
    const turn = task.turn();
    await reviewing.promise;
    await settle();
    expect(task.decide).not.toHaveBeenCalled();
    verdict.resolve('continue');
    await turn;
    expect(task.decide).toHaveBeenCalledOnce();
  });

  it('falls back to the user when the plugin is disabled during the task', async () => {
    const granted = pluginPort(async () => 'deny');
    const port: RemotePluginPort = { ...granted };
    const task = await startTask({ port });
    await task.turn();
    delete port.review;
    delete port.usage;
    await task.turn();
    expect(granted.review).toHaveBeenCalledOnce();
    expect(granted.usage).toHaveBeenCalledOnce();
    expect(task.decide).toHaveBeenCalledOnce();
    expect(task.texts()).toEqual(['decision:deny', 'decision:allow']);
  });

  it('falls back to the user when the plugin does not answer in time', { timeout: 10_000 }, async () => {
    const answer = Promise.withResolvers<'deny'>();
    const port = pluginPort(() => answer.promise);
    const task = await startTask({ port });
    const startedAt = performance.now();
    await task.turn();
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(REMOTE_PLUGIN_INVOKE_TIMEOUT_MS - 50);
    expect(port.review.mock.calls[0]![4].aborted).toBe(true);
    answer.resolve('deny');
    await settle();
    expect(task.decide).toHaveBeenCalledOnce();
    expect(task.texts()).toEqual(['decision:allow']);
  });

  it('leaves questions and plan reviews to the user', async () => {
    const port = pluginPort();
    const task = await startTask({
      port, decide: async request => request.kind === 'ask_user_question'
        ? { kind: 'ask_user_question', answers: {} } : { kind: 'plan_review', behavior: 'deny' },
      script: async agent => {
        await agent.interact({ kind: 'ask_user_question', requestId: 'question', questions: [] });
        await agent.interact({ kind: 'plan_review', requestId: 'plan', plan: 'steps' } as InteractionRequest);
        agent.emit({ type: 'done', data: {} });
      },
    });
    await task.turn();
    expect(task.decide).toHaveBeenCalledTimes(2);
    expect(port.review).not.toHaveBeenCalled();
  });
});

describe('remote plugin cancellation over a connection', () => {
  async function pendingReview(connect?: TaskOptions['connect']) {
    const reviewing = Promise.withResolvers<AbortSignal>();
    const verdict = Promise.withResolvers<'continue'>();
    const decisions: string[] = [];
    const task = await startTask({
      connect, port: pluginPort((...args) => { reviewing.resolve(args[4]); return verdict.promise; }),
      script: async agent => {
        await Promise.race([agent.aborted, agent.ask().then(
          decision => { decisions.push(decision.kind === 'permission' ? decision.behavior : decision.kind); }, () => undefined)]);
        agent.emit({ type: 'done', data: {} });
      },
    });
    void task.handle.send({ type: 'user', content: QUESTION }).catch(() => undefined);
    const signal = await reviewing.promise;
    expect(signal.aborted).toBe(false);
    return { task, signal, verdict, decisions };
  }

  it.each([
    ['the user stops the turn', undefined, task => task.handle.abort()],
    ['the task closes', undefined, task => task.handle.close()],
    ['the executor withdraws access', undefined, task => {
      task.state.authorized = false;
      return task.host.abortControllers(controller => controller === TASK_COMPUTER);
    }],
    ['the user stops the turn over AgentNet', agentNetRelay, task => task.handle.abort()],
  ] as Array<[string, TaskOptions['connect'], (task: Awaited<ReturnType<typeof startTask>>) => Promise<void>]>)(
    'cancels a pending review when %s and ignores its late answer', { timeout: 30_000 }, async (_name, connect, end) => {
      const { task, signal, verdict, decisions } = await pendingReview(connect);
      const startedAt = performance.now();
      const ended = end(task);
      await vi.waitFor(() => expect(signal.aborted).toBe(true));
      expect(performance.now() - startedAt).toBeLessThan(REMOTE_PLUGIN_INVOKE_TIMEOUT_MS / 2);
      verdict.resolve('continue');
      await ended;
      await settle();
      expect(task.decide).not.toHaveBeenCalled();
      expect(decisions).not.toContain('allow');
    });

  it('drops an answer that arrives after the account changed and stops using the plugin', async () => {
    const session = getActiveAppSession();
    cleanups.push(() => commitVolatileAppSession(session.mode, session.dataOwnerId));
    const port = pluginPort(async () => {
      commitVolatileAppSession('cloud', 'another-account');
      return 'continue';
    });
    const outcomes: string[] = [];
    const task = await startTask({ port, script: async agent => {
      await agent.ask().then(() => { outcomes.push('decided'); }, () => { outcomes.push('refused'); });
      agent.emit({ type: 'done', data: { usage: { inputTokens: 1 } } });
    } });
    await task.turn();
    expect(outcomes).toEqual(['refused']);
    expect(task.decide).not.toHaveBeenCalled();
    await task.turn();
    expect(port.review).toHaveBeenCalledOnce();
    expect(port.usage).not.toHaveBeenCalled();
  });
});

describe('remote plugin scope over a connection', () => {
  it('keeps the original approval and result without a plugin', async () => {
    const task = await startTask();
    await task.turn();
    expect(task.decide).toHaveBeenCalledOnce();
    expect(task.texts()).toEqual(['decision:allow']);
  });

  it.each([['usage', 'review'], ['review', 'usage']] as const)('uses only %s when %s was not granted', async (granted, missing) => {
    const port = pluginPort();
    const task = await startTask({ port: { [granted]: port[granted] } as RemotePluginPort });
    await task.turn();
    expect(port[granted]).toHaveBeenCalledOnce();
    expect(port[missing]).not.toHaveBeenCalled();
    expect(task.texts()).toEqual(['decision:allow']);
  });

  it.each([
    ['a shared provider', { guest: true, deps: { isSharedProviderDevice: () => true } }],
    ['a peer reached through a share', { guest: true, deviceId: providerShareHostPeer('share', EXECUTOR) }],
  ] as Array<[string, TaskOptions]>)('never reaches the plugin for %s', async (_name, options) => {
    const port = pluginPort(async () => 'deny');
    const task = await startTask({ port, ...options });
    await task.turn();
    expect(port.review).not.toHaveBeenCalled();
    expect(port.usage).not.toHaveBeenCalled();
    expect(task.decide).toHaveBeenCalledOnce();
    expect(task.texts()).toEqual(['decision:allow']);
  });

  it('keeps working after the executor run is rebuilt', async () => {
    const lost = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    let firstRun: string | undefined;
    const port = pluginPort();
    const task = await startTask({
      port, onRequest: (request, forward) => {
        if (request.op === 'open') firstRun ??= request.runId;
        const { runs } = request;
        if (request.op !== 'poll' || !runs?.some(run => run.runId === firstRun)) return forward();
        return Promise.race([forward(), lost.promise.then(() =>
          ({ ok: true, result: { runs: runs.map(run => ({ ...run, missing: true })) } }))]);
      },
      deps: { logger: { ...logger, child: () => ({ ...logger, info: message => {
        if (String(message).includes('released by the other computer')) released.resolve();
      } }) } },
    });
    await task.turn();
    lost.resolve();
    await released.promise;
    await task.turn();
    expect(task.requests.filter(request => request.op === 'open')).toHaveLength(2);
    expect(port.usage).toHaveBeenCalledTimes(2);
    expect(port.review).toHaveBeenCalledTimes(2);
  });

  it('works with an executor that predates every optional capability', async () => {
    const port = pluginPort();
    const task = await startTask({ port, onRequest: async (request, forward) => {
      const reply = await forward();
      if (request.op !== 'caps' || !reply.ok) return reply;
      const { version, agents, maxRuns, uploadChunkBytes, maxPayloadBytes, virtualWorkspace } = reply.result as Record<string, unknown>;
      return { ok: true, result: { version, agents, maxRuns, uploadChunkBytes, maxPayloadBytes, virtualWorkspace } };
    } });
    await task.turn();
    expect(port.usage).toHaveBeenCalledOnce();
    expect(port.review).toHaveBeenCalledOnce();
    expect(task.texts()).toEqual(['decision:allow']);
  });
});
