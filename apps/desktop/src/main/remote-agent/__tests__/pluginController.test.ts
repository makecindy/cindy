import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { REMOTE_AGENT_VERSION } from '@cindy/device-link';
import { LOCAL_AGENT_CLIENT, type AgentEvent, type AgentSessionHandle, type InteractionDecision, type InteractionRequest, type InteractionResolver, type Logger, type StartSessionOptions } from '@cindy/maker-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { beginAppSessionBoundary, commitVolatileAppSession, getActiveAppSession } from '../../appSessionState';
import {
  REMOTE_PLUGIN_INVOKE_TIMEOUT_MS,
  createRemotePluginController,
  createRemoteUsageReader,
  remotePluginUsageOf,
  remoteToolApprovalOf,
  type RemotePluginBinding,
  type RemotePluginController,
  type RemotePluginPort,
} from '../controller/pluginController';
import { createDeviceAgentStarter, type DeviceAgentServiceDeps } from '../controller/service';
import { createRemoteAgentHost, type HostedStartInput } from '../host/runHost';
import { createRemotePluginPort } from '../../cindy-brain/remotePluginPort';
import { createRuntimePluginControl } from '../../cindy-brain/runtimeControl';
import { GHOST_CONTROL_POINTS } from '../../../shared/ghost';

vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://remote-plugin.test.invalid' }));
vi.mock('../controller/projectFiles', () => ({
  collectPersonalConfig: async () => ({ personal: { files: [] }, roots: [] }),
  collectProjectInstructionFiles: async () => [],
  collectAncestorInstructionFiles: async () => [],
  collectAncestorMarkers: async () => undefined,
  collectInstructionImports: async () => [],
}));

const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));
const APPROVAL = { toolName: 'Bash', requestId: 'request-1' };

function setup(port: RemotePluginPort, isAuthorized: () => boolean = () => true) {
  const warn = vi.fn();
  const plugins = createRemotePluginController({ port, isAuthorized, sessionId: 'task', agent: 'claude-code', log: { warn } });
  return { plugins, warn };
}

function bind(plugins: RemotePluginController, isCurrent: () => boolean = () => true, runId = 'run-1'): RemotePluginBinding {
  const result = plugins.negotiate({ runId, version: REMOTE_AGENT_VERSION, isCurrent });
  if (result.status !== 'bound') throw new Error(`not bound: ${result.reason}`);
  return result.binding;
}

const approve = (plugins: RemotePluginController, binding: RemotePluginBinding, signal = new AbortController().signal) =>
  plugins.invoke(binding, 'tool-approval', APPROVAL, signal);

describe('remote plugin negotiation', () => {
  const port: RemotePluginPort = { usage() {}, review: async () => 'continue' };

  it.each([
    ['disabled', {}, true, REMOTE_AGENT_VERSION, true],
    ['unauthorized', port, false, REMOTE_AGENT_VERSION, true],
    ['unsupported', port, true, REMOTE_AGENT_VERSION - 1, true],
    ['expired', port, true, REMOTE_AGENT_VERSION, false],
  ] as const)('keeps %s apart from the other refusals', (reason, candidate, authorized, version, current) => {
    const { plugins } = setup(candidate, () => authorized);
    expect(plugins.negotiate({ runId: 'run-1', version, isCurrent: () => current })).toEqual({ status: 'refused', reason });
  });

  it('treats a failing authorization check as unauthorized', () => {
    const { plugins } = setup(port, () => { throw new Error('account unavailable'); });
    expect(plugins.negotiate({ runId: 'run-1', version: REMOTE_AGENT_VERSION, isCurrent: () => true }))
      .toEqual({ status: 'refused', reason: 'unauthorized' });
  });

  it('binds only the operations the port offers', async () => {
    const { plugins } = setup({ usage() {} });
    const binding = bind(plugins);
    expect([...binding.emits]).toEqual(['usage']);
    expect([...binding.invokes]).toEqual([]);
    await expect(approve(plugins, binding)).resolves.toEqual({ status: 'refused', reason: 'disabled' });
  });

  it('expires the earlier run when another run is bound and never binds after release', async () => {
    const review = vi.fn(async () => 'continue' as const);
    const usage = vi.fn();
    const { plugins } = setup({ usage, review });
    const earlier = bind(plugins);
    const later = bind(plugins, () => true, 'run-2');
    await expect(approve(plugins, earlier)).resolves.toEqual({ status: 'refused', reason: 'expired' });
    expect(plugins.emit(earlier, 'usage', { inputTokens: 1 })).toBe(false);
    await expect(approve(plugins, later)).resolves.toEqual({ status: 'answered', verdict: 'continue' });
    plugins.release();
    await expect(approve(plugins, later)).resolves.toEqual({ status: 'refused', reason: 'expired' });
    expect(plugins.negotiate({ runId: 'run-3', version: REMOTE_AGENT_VERSION, isCurrent: () => true }))
      .toEqual({ status: 'refused', reason: 'expired' });
    expect(review).toHaveBeenCalledOnce();
  });
});

describe('remote plugin usage delivery', () => {
  it('does not subtract from synthetic Claude usage or replace the SDK baseline', () => {
    const read = createRemoteUsageReader('claude-code');
    const result = (input: number) => ({ type: 'done', data: { type: 'result', usage: { input_tokens: input } } });
    expect(read(result(100))).toEqual({ inputTokens: 100 });
    for (const reason of ['sdk_stream_crashed', 'stream_end', 'remote_daemon_closed']) {
      expect(read({ type: 'done', data: { reason, usage: { input_tokens: 150 }, usageSegments: [
        { inputTokens: 150, includedInTurnTotal: true },
      ] } })).toEqual({ inputTokens: 150 });
    }
    expect(read(result(175))).toEqual({ inputTokens: 75 });
  });

  it.each([
    ['claude-code', 'claude/turn_usage'],
    ['acp', 'acp/compact_usage'],
    ['pi', 'pi/request_usage'],
    ['codex', 'codex/usage_receipt'],
  ] as const)('accepts the standalone receipt %s only on its own engine', (owner, type) => {
    const usage = { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheCreationTokens: 1 };
    const event = { type: 'account_usage', turnScope: 'background', data: { type, usage, usageModel: 'private' } };
    for (const agent of ['acp', 'pi', 'codex', 'claude-code'] as const) {
      const read = createRemoteUsageReader(agent);
      expect(read(event)).toEqual(agent === owner ? usage : undefined);
      expect(read({ ...event, type: 'status' })).toBeUndefined();
      expect(read({ ...event, data: { type: 'rate_limits', usage } })).toBeUndefined();
      expect(read({ ...event, data: { type } })).toBeUndefined();
    }
  });

  it.each(['bridge_send_abandoned', 'bridge_aborted', 'bridge_upstream_response_idle_timeout'])(
    'does not count a suppressed Claude result again on %s', reason => {
      const read = createRemoteUsageReader('claude-code');
      const usage = { inputTokens: 210_000, outputTokens: 20 };
      expect(read({ type: 'account_usage', turnScope: 'background', data: { type: 'claude/turn_usage', usage } })).toEqual(usage);
      expect(read({ type: 'done', data: {
        type: 'result', reason, claudeTurnUsage: 'reported', usage: { input_tokens: 210_000, output_tokens: 20 },
      } })).toBeUndefined();
    },
  );

  it.each([
    ['pi', 'done'], ['pi', 'error'], ['codex', 'done'], ['codex', 'error'],
  ] as const)('retains unfinished %s receipts through a large %s aggregate', (agent, end) => {
    const read = createRemoteUsageReader(agent);
    const type = agent === 'pi' ? 'pi/request_usage' : 'codex/usage_receipt';
    const entries = Array.from({ length: 4097 }, (_, i) => ({
      id: i % 2 ? `${agent}-child:task:${i}` : `${agent}:${i}`, inputTokens: 1,
    }));
    const usageOf = (items: typeof entries) => agent === 'pi'
      ? { settlementId: 'pending', receipts: items, inputTokens: items.length }
      : { segments: items, promptTokens: items.length };
    let published = 0;
    for (const item of entries) {
      const receipt = { type: 'account_usage', data: { type, usage: usageOf([item]) } };
      published += read(receipt)?.inputTokens ?? 0;
    }
    expect(published).toBe(entries.length);
    const background = { type: 'account_usage', turnScope: 'background', data: {
      type, usage: { ...usageOf([{ id: 'background', inputTokens: 1 }]), settlementId: 'other' },
    } };
    expect(read(background)).toEqual({ inputTokens: 1 });
    expect(read(background)).toBeUndefined();
    const aggregate = { type: end, data: { isTerminal: true, usage: usageOf(entries) } };
    expect(read(aggregate)).toBeUndefined();
    expect(read({ ...aggregate, type: 'done' })).toBeUndefined();
  });

  it('keeps Pi settlements independent across interleaved partial totals and late receipts', () => {
    const read = createRemoteUsageReader('pi');
    const items = Array.from({ length: 4097 }, (_, i) => ({ id: `pi:${i}`, inputTokens: 1 }));
    const event = (settlementId: string, receipts: typeof items, type = 'account_usage') => ({
      type, data: { type: 'pi/request_usage', usage: { settlementId, receipts, inputTokens: receipts.length } },
    });
    expect(read(event('a', items))).toEqual({ inputTokens: 4097 });
    expect(read(event('b', items))).toEqual({ inputTokens: 4097 });
    expect(read(event('b', items, 'done'))).toBeUndefined();
    expect(read(event('a', [...items.reverse(), { id: 'new', inputTokens: 1 }], 'done'))).toEqual({ inputTokens: 1 });
    expect(read(event('a', items))).toBeUndefined();
  });

  it('counts Pi receipts once per settlement including partially overlapping turn totals', () => {
    const read = createRemoteUsageReader('pi');
    const first = { id: 'pi:1', inputTokens: 11, outputTokens: 1 };
    const second = { id: 'pi:2', inputTokens: 5, outputTokens: 2, unpriced: true };
    const usage = { settlementId: 'turn-1', receipts: [first], inputTokens: 11, outputTokens: 1 };
    const receipt = { type: 'account_usage', data: { type: 'pi/request_usage', usage } };
    expect(read(receipt)).toEqual({ inputTokens: 11, outputTokens: 1 });
    const done = { type: 'done', data: { usage: {
      ...usage, receipts: [first, second], inputTokens: 16, outputTokens: 3, segments: [first],
    } } };
    expect(read(done)).toEqual({ inputTokens: 5, outputTokens: 2 });
    expect(read(receipt)).toBeUndefined();
    expect(read(done)).toBeUndefined();
    expect(read({ type: 'done', data: { usage: { ...usage, settlementId: 'turn-2' } } }))
      .toEqual({ inputTokens: 11, outputTokens: 1 });
  });

  it('deduplicates a Codex receipt that precedes the final total and keeps receipt IDs local to each run', () => {
    const read = createRemoteUsageReader('codex');
    const usage = { promptTokens: 10, segments: [{ id: 'request', inputTokens: 10 }] };
    const receipt = { type: 'account_usage', data: { type: 'codex/usage_receipt', usage } };
    expect(read({ type: 'account_usage', data: { type: 'pi/request_usage', usage } })).toBeUndefined();
    expect(createRemoteUsageReader('pi')(receipt)).toBeUndefined();
    expect(read(receipt)).toEqual({ inputTokens: 10 });
    expect(read({ type: 'done', data: { usage } })).toBeUndefined();
    expect(createRemoteUsageReader('codex')(receipt)).toEqual({ inputTokens: 10 });
    expect(read({ type: 'done', data: { usage: { ...usage, promptTokens: 30 } } })).toEqual({ inputTokens: 30 });
  });

  it('isolates Claude baselines by run and leaves other receipts out of the main total', () => {
    const read = createRemoteUsageReader('claude-code');
    const result = (input: number) => ({ type: 'done', data: { usage: { input_tokens: input } } });
    expect(read(result(10))).toEqual({ inputTokens: 10 });
    expect(read({ ...result(7), turnScope: 'background' })).toEqual({ inputTokens: 7 });
    expect(read({ ...result(8), agentMeta: { parentUuid: 'parent' } })).toEqual({ inputTokens: 8 });
    expect(read({ type: 'done', data: { usage: { inputTokens: 4 } } })).toEqual({ inputTokens: 4 });
    expect(read({ type: 'done', data: {} })).toBeUndefined();
    expect(read(result(30))).toEqual({ inputTokens: 20 });
    expect(createRemoteUsageReader('claude-code')(result(30))).toEqual({ inputTokens: 30 });
  });

  it.each([
    [{ input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 5, cache_creation_input_tokens: 6, service_tier: 'private' },
      { inputTokens: 3, outputTokens: 4, cacheReadTokens: 5, cacheCreationTokens: 6 }],
    [{ promptTokens: 3, completionTokens: 4, cachedTokens: 5, segments: [{ id: 'private' }] },
      { inputTokens: 3, outputTokens: 4, cacheReadTokens: 5 }],
    [{ inputTokens: 0, outputTokens: 4, cacheReadTokens: -1, cacheCreationTokens: Number.NaN }, { inputTokens: 0, outputTokens: 4 }],
    [{ inputTokens: '3' }, undefined],
    [undefined, undefined],
  ])('reads only reported token counts from %j', (usage, expected) => {
    expect(remotePluginUsageOf({ type: 'done', data: { usage, result: 'private' } })).toEqual(expected);
  });

  it('ignores usage outside a finished turn', () => {
    expect(remotePluginUsageOf({ type: 'status', data: { usage: { inputTokens: 1 } } })).toBeUndefined();
    expect(remotePluginUsageOf({ type: 'error', data: { isTerminal: false, usage: { inputTokens: 1 } } })).toBeUndefined();
  });

  it('projects only counters from a terminal ACP prompt receipt without a done event', () => {
    const usage = { inputTokens: 15, outputTokens: 0, cacheReadTokens: 4, cacheCreationTokens: 2 };
    expect(remotePluginUsageOf({ type: 'error', data: {
      type: 'acp/prompt_end', message: 'refused', isTerminal: true, usageModel: 'private', usage,
    } })).toEqual(usage);
  });

  it('delivers in order after the caller continues and strips unlisted fields', async () => {
    const usage = vi.fn();
    const { plugins } = setup({ usage });
    const binding = bind(plugins);
    expect(plugins.emit(binding, 'usage', { inputTokens: 1, prompt: 'private' } as never)).toBe(true);
    expect(plugins.emit(binding, 'usage', { outputTokens: 2 })).toBe(true);
    expect(usage).not.toHaveBeenCalled();
    await nextTurn();
    expect(usage.mock.calls).toEqual([['task', 'claude-code', { inputTokens: 1 }], ['task', 'claude-code', { outputTokens: 2 }]]);
  });

  it('keeps usage accepted just before the run ended but drops it after the account changed', async () => {
    let current = true;
    let authorized = true;
    const usage = vi.fn();
    const { plugins } = setup({ usage }, () => authorized);
    const binding = bind(plugins, () => current);
    plugins.emit(binding, 'usage', { inputTokens: 1 });
    current = false;
    plugins.release();
    await nextTurn();
    expect(usage).toHaveBeenCalledOnce();

    const next = setup({ usage }, () => authorized);
    next.plugins.emit(bind(next.plugins), 'usage', { inputTokens: 2 });
    authorized = false;
    await nextTurn();
    expect(usage).toHaveBeenCalledOnce();
  });

  it('does not deliver usage of a replaced run through the next binding', async () => {
    const usage = vi.fn();
    const { plugins } = setup({ usage });
    plugins.emit(bind(plugins), 'usage', { inputTokens: 1 });
    plugins.emit(bind(plugins, () => true, 'run-2'), 'usage', { inputTokens: 2 });
    await nextTurn();
    expect(usage.mock.calls).toEqual([['task', 'claude-code', { inputTokens: 2 }]]);
  });

  it.each([
    ['throws', () => { throw new Error('private detail'); }],
    ['rejects', async () => { throw new Error('private detail'); }],
  ])('contains a subscriber that %s without logging its message', async (_name, usage) => {
    const { plugins, warn } = setup({ usage });
    expect(plugins.emit(bind(plugins), 'usage', { inputTokens: 1 })).toBe(true);
    await nextTurn();
    await nextTurn();
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
  });
});

describe('remote tool approval requests', () => {
  const permission = (fields: Record<string, unknown> = {}) => ({ kind: 'permission', requestId: 'request-1', toolName: 'Bash',
    input: { command: 'print secret' }, title: 'secret', description: 'secret', ...fields });

  it('exposes only the tool name and the request id', () => {
    expect(remoteToolApprovalOf('claude-code', permission())).toEqual(APPROVAL);
  });

  it.each([
    ['question', { kind: 'ask_user_question', questions: [] }],
    ['plan', { kind: 'plan_review', plan: 'secret' }],
    ['link', { toolName: 'mcp_url' }],
    ['user input', { toolName: 'request_user_input' }],
    ['tool question', { toolName: 'mcp:server:ask', metadata: { userInputKind: 'tool_side_effect' } }],
    ['permission profile', { toolName: 'permissions' }],
    ['credential confirmation', { metadata: { hostOwnedConfirmation: 'shared_provider_credential' } }],
    ['missing id', { requestId: undefined }],
    ['missing name', { toolName: undefined }],
    ['empty name', { toolName: ' ' }],
    ['multi-line name', { toolName: 'a\nb' }],
    ['oversized name', { toolName: 'x'.repeat(257) }],
  ])('leaves a %s to the original handling', (_name, fields) => {
    expect(remoteToolApprovalOf('codex', permission(fields))).toBeUndefined();
  });

  it.each([
    [{ toolName: 'print secret', metadata: { acpReportedToolName: 'shell', acpToolKind: 'execute' } }, 'shell'],
    [{ toolName: 'print secret', metadata: { acpPolicyToolName: 'Bash', acpToolKind: 'execute' } }, 'Bash'],
    [{ toolName: 'mcp__files__read' }, 'mcp__files__read'],
  ])('never uses a plugin engine title as the tool name (%j)', (fields, toolName) => {
    expect(remoteToolApprovalOf('acp', permission(fields))).toEqual({ toolName, requestId: 'request-1' });
  });

  it('does not review a plugin engine call that only carries a title', () => {
    expect(remoteToolApprovalOf('acp', permission({ toolName: 'print secret', metadata: { acpToolKind: 'execute' } }))).toBeUndefined();
  });
});

describe('remote tool approval outcomes', () => {
  it('passes the port its arguments and returns the verdict', async () => {
    const review = vi.fn<NonNullable<RemotePluginPort['review']>>(async () => 'deny');
    const { plugins } = setup({ review });
    await expect(approve(plugins, bind(plugins))).resolves.toEqual({ status: 'answered', verdict: 'deny' });
    expect(review).toHaveBeenCalledWith('task', 'claude-code', 'Bash', 'request-1', expect.any(AbortSignal));
  });

  it('does not ask once the request was cancelled', async () => {
    const review = vi.fn(async () => 'continue' as const);
    const { plugins } = setup({ review });
    await expect(approve(plugins, bind(plugins), AbortSignal.abort())).resolves.toEqual({ status: 'stopped', reason: 'cancelled' });
    expect(review).not.toHaveBeenCalled();
  });

  it.each([
    ['the supplier cancels', 'cancelled', ({ request }: Stops) => request.abort()],
    ['the turn is stopped here', 'cancelled', ({ plugins }: Stops) => plugins.cancelPending()],
    ['the task is closed', 'expired', ({ plugins }: Stops) => plugins.release()],
    ['another run takes over', 'expired', ({ plugins }: Stops) => { bind(plugins, () => true, 'run-2'); }],
  ] as const)('stops a pending review when %s', async (_name, reason, stop) => {
    let seen: AbortSignal | undefined;
    const { plugins } = setup({ review: (_session, _agent, _tool, _id, signal) => { seen = signal; return new Promise(() => {}); } });
    const request = new AbortController();
    const pending = approve(plugins, bind(plugins), request.signal);
    stop({ plugins, request });
    await expect(pending).resolves.toEqual({ status: 'stopped', reason });
    expect(seen?.aborted).toBe(true);
  });

  it.each([
    ['expired', 'run', 'continue'], ['expired', 'run', 'deny'],
    ['unauthorized', 'account', 'continue'], ['unauthorized', 'account', 'deny'],
  ] as const)('discards an answer as %s after the %s changed during review (%s)', async (reason, change, verdict) => {
    let valid = true;
    const answer = Promise.withResolvers<'continue' | 'deny'>();
    const { plugins } = setup({ review: () => answer.promise }, () => change !== 'account' || valid);
    const pending = approve(plugins, bind(plugins, () => change !== 'run' || valid));
    valid = false;
    answer.resolve(verdict);
    await expect(pending).resolves.toEqual({ status: 'stopped', reason });
  });

  it.each([
    ['throws', () => { throw new Error('private detail'); }],
    ['rejects', async () => { throw new Error('private detail'); }],
    ['answers something else', async () => 'allow' as never],
  ])('reports a port that %s as failed', async (_name, review) => {
    const { plugins, warn } = setup({ review });
    await expect(approve(plugins, bind(plugins))).resolves.toEqual({ status: 'failed', reason: 'error' });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
  });

  describe('with a deadline', () => {
    beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
    afterEach(() => { vi.useRealTimers(); });

    it('starts no timer when the port answers without waiting', async () => {
      const timers = vi.spyOn(globalThis, 'setTimeout');
      const { plugins } = setup({ review: async () => 'continue' });
      await expect(approve(plugins, bind(plugins))).resolves.toEqual({ status: 'answered', verdict: 'continue' });
      expect(timers).not.toHaveBeenCalled();
      timers.mockRestore();
    });

    it.each([['block', 'deny'], ['allow', 'continue']] as const)(
      'lets the selected failure choice %s decide before the deadline', async (onFailure, verdict) => {
        const pointTimeoutMs = GHOST_CONTROL_POINTS['will-tool-call'].timeoutMs;
        const settings = { 'will-tool-call': [{ pluginId: 'plugin', onFailure }] };
        const control = createRuntimePluginControl({
          readSettings: () => settings, captureOwner: () => () => true,
          screen: (_point, _data, _target, timeoutMs) => new Promise(resolve => setTimeout(() => resolve(onFailure === 'allow'
            ? { action: 'allow' } : { action: onFailure, ghostId: 'plugin', ghostName: 'plugin', reason: '', failure: true }), timeoutMs)),
        });
        const { plugins } = setup(createRemotePluginPort({ readSettings: () => settings, control: () => control,
          gateway: () => { throw new Error('unused'); }, isEligibleSession: async () => true, log: { info() {}, warn() {} } }));
        const pending = approve(plugins, bind(plugins));
        await vi.advanceTimersByTimeAsync(pointTimeoutMs);
        await expect(pending).resolves.toEqual({ status: 'answered', verdict });
        expect(pointTimeoutMs).toBeLessThan(REMOTE_PLUGIN_INVOKE_TIMEOUT_MS);
      });

    it('gives up on a silent port and ignores its late answer', async () => {
      const answer = Promise.withResolvers<'deny'>();
      const { plugins } = setup({ review: () => answer.promise });
      const pending = approve(plugins, bind(plugins));
      await vi.advanceTimersByTimeAsync(REMOTE_PLUGIN_INVOKE_TIMEOUT_MS);
      await expect(pending).resolves.toEqual({ status: 'failed', reason: 'timeout' });
      answer.resolve('deny');
      expect(vi.getTimerCount()).toBe(0);
    });

    it('accepts a denial the port gives when the deadline signal fires', async () => {
      const { plugins } = setup({ review: (_session, _agent, _tool, _id, signal) => new Promise(resolve => {
        signal.addEventListener('abort', () => resolve('deny'), { once: true });
      }) });
      const pending = approve(plugins, bind(plugins));
      await vi.advanceTimersByTimeAsync(REMOTE_PLUGIN_INVOKE_TIMEOUT_MS);
      await expect(pending).resolves.toEqual({ status: 'answered', verdict: 'deny' });
    });
  });
});

interface Stops { plugins: RemotePluginController; request: AbortController }

describe('remote plugins on a task that runs on another computer', () => {
  const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger } as unknown as Logger;
  const USAGE = { input_tokens: 3, output_tokens: 4, secret: 'private' };
  const REQUEST: InteractionRequest = { kind: 'permission', requestId: 'request-1', toolName: 'Bash', input: { command: 'print secret' }, title: 'secret' };
  const ALLOW: InteractionDecision = { kind: 'permission', behavior: 'allow' };
  let root: string;
  let host: ReturnType<typeof createRemoteAgentHost>;
  let requests: InteractionRequest[];
  let decisions: Array<InteractionDecision | 'failed'>;
  let aborts: number;
  const handles: AgentSessionHandle[] = [];
  const wire: Array<Record<string, unknown>> = [];
  const session = getActiveAppSession();

  function hosted(input: HostedStartInput): AgentSessionHandle {
    const items: AgentEvent[] = [];
    let wake: (() => void) | undefined;
    let ended = false;
    let resolver: InteractionResolver | undefined;
    const push = (event: AgentEvent) => { items.push(event); wake?.(); };
    return {
      id: `native-${randomUUID()}`, agentKind: input.kind, model: input.options.model,
      async send() {
        for (const request of requests) decisions.push(await resolver!(request).catch(() => 'failed' as const));
        push({ type: 'done', source: input.kind, data: { usage: USAGE, result: 'private' } });
      },
      async steer() {}, async abort() { aborts += 1; },
      async close() { ended = true; wake?.(); },
      events: async function* () {
        while (!ended || items.length) {
          if (items.length) yield items.shift()!;
          else await new Promise<void>(resolve => { wake = resolve; });
        }
      },
      getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
      setInteractionResolver(next: InteractionResolver) { resolver = next; },
    } as unknown as AgentSessionHandle;
  }

  async function open(remotePlugins: RemotePluginPort | undefined, options: {
    resolver?: InteractionResolver; deps?: Partial<DeviceAgentServiceDeps>; start?: Partial<StartSessionOptions>;
  } = {}) {
    const start = createDeviceAgentStarter({
      remoteInvoke: async (_deviceId, _channel, args) => {
        wire.push(structuredClone(args[0]) as Record<string, unknown>);
        return { ok: true, result: JSON.parse(JSON.stringify(await host.handle('task-computer', JSON.parse(JSON.stringify(args[0]))) ?? null)) };
      },
      rgPath: () => '/usr/bin/false', mcpProviders: () => [], prepareMcpBridge: async () => null, makerMemory: () => undefined,
      captureKnownFileBefore: async () => {}, noteOpaqueTurnChange() {}, logger, ...(remotePlugins ? { remotePlugins } : {}), ...options.deps,
    });
    const handle = await start({ agentKind: 'claude-code', deviceId: 'executor-computer',
      options: { sessionId: 'task', workingDir: path.join(root, 'project'), model: 'm', ...options.start } as StartSessionOptions });
    handles.push(handle);
    const resolver = vi.fn<InteractionResolver>(options.resolver ?? (async () => ALLOW));
    handle.setInteractionResolver(resolver);
    const events = handle.events()[Symbol.asyncIterator]();
    const turn = async () => {
      await handle.send({ type: 'user', content: 'question' });
      for (;;) {
        const next = await events.next();
        if (next.done || next.value.type === 'done') break;
      }
      await nextTurn();
    };
    return { handle, resolver, turn };
  }

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-remote-plugin-')));
    fs.mkdirSync(path.join(root, 'project'));
    requests = [REQUEST];
    decisions = [];
    aborts = 0;
    wire.length = 0;
    host = createRemoteAgentHost({
      isAgentAvailable: () => true, isControllerAuthorized: () => true, captureOwner: () => 'owner', isOwnerCurrent: () => true,
      runsRoot: path.join(root, 'host'), startHosted: async input => hosted(input),
    });
  });
  afterEach(async () => {
    await Promise.all(handles.splice(0).map(handle => handle.close({ reason: 'navigation' })));
    await host.dispose();
    commitVolatileAppSession(session.mode, session.dataOwnerId);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('reports usage and continues with the unchanged original approval', async () => {
    const usage = vi.fn();
    const review = vi.fn<NonNullable<RemotePluginPort['review']>>(async () => 'continue');
    const task = await open({ usage, review });
    await task.turn();
    expect(review.mock.calls.map(call => call.slice(0, 4))).toEqual([['task', 'claude-code', 'Bash', 'request-1']]);
    expect(task.resolver).toHaveBeenCalledOnce();
    expect(task.resolver.mock.calls[0]![0]).toEqual(REQUEST);
    expect(decisions).toEqual([ALLOW]);
    expect(usage.mock.calls).toEqual([['task', 'claude-code', { inputTokens: 3, outputTokens: 4 }]]);
  });

  it('continues into an original denial', async () => {
    const denied: InteractionDecision = { kind: 'permission', behavior: 'deny', reason: 'user denied' };
    const task = await open({ review: async () => 'continue' }, { resolver: async () => denied });
    await task.turn();
    expect(decisions).toEqual([denied]);
  });

  it('denies without consulting the original approval', async () => {
    const task = await open({ review: async () => 'deny' });
    await task.turn();
    expect(task.resolver).not.toHaveBeenCalled();
    expect(decisions).toEqual([{ kind: 'permission', behavior: 'deny', reason: 'Blocked by a plugin selected for this task.' }]);
  });

  it('falls back to the original approval when the port fails', async () => {
    const task = await open({ review: async () => { throw new Error('unavailable'); } });
    await task.turn();
    expect(task.resolver).toHaveBeenCalledOnce();
    expect(decisions).toEqual([ALLOW]);
  });

  it('keeps questions and plans away from the port', async () => {
    requests = [
      { kind: 'ask_user_question', requestId: 'question', questions: [{ question: 'secret' }] },
      { kind: 'plan_review', requestId: 'plan', plan: 'secret' },
    ];
    const review = vi.fn(async () => 'deny' as const);
    const task = await open({ review }, { resolver: async request => request.kind === 'plan_review'
      ? { kind: 'plan_review', behavior: 'allow' } : { kind: 'ask_user_question', answers: {} } });
    await task.turn();
    expect(review).not.toHaveBeenCalled();
    expect(task.resolver).toHaveBeenCalledTimes(2);
  });

  it('adds nothing to the wire', async () => {
    const operations = () => wire.filter(request => request.op !== 'poll').map(request => [request.op, Object.keys(request).sort(),
      request.op === 'open' ? Object.keys((request.payload as { json: object }).json).sort() : null]);
    await (await open(undefined)).turn();
    const without = operations();
    await handles.pop()!.close({ reason: 'navigation' });
    wire.length = 0;
    await (await open({ usage() {}, review: async () => 'continue' })).turn();
    expect(operations()).toEqual(without.filter(([op]) => op !== 'close'));
  });

  it.each([
    ['a shared supplier', { deps: { isSharedProviderDevice: () => true } }],
    ['an external application', { start: { [LOCAL_AGENT_CLIENT]: { url: 'http://127.0.0.1:1', token: 'token', hostToolsOnly: false } } }],
  ])('stays off for %s', async (_name, options) => {
    const usage = vi.fn();
    const review = vi.fn(async () => 'deny' as const);
    const task = await open({ usage, review }, options as Parameters<typeof open>[1]);
    await task.turn();
    expect(usage).not.toHaveBeenCalled();
    expect(review).not.toHaveBeenCalled();
    expect(task.resolver).toHaveBeenCalledOnce();
    expect(decisions).toEqual([ALLOW]);
  });

  it.each(['switched', 'switching'] as const)('stops using the port once the account is %s', async state => {
    const usage = vi.fn();
    const review = vi.fn(async () => 'deny' as const);
    const task = await open({ usage, review });
    const end = state === 'switching' ? beginAppSessionBoundary() : undefined;
    if (state === 'switched') commitVolatileAppSession('cloud', 'another-user');
    try { await task.turn(); }
    finally { end?.(); }
    expect(usage).not.toHaveBeenCalled();
    expect(review).not.toHaveBeenCalled();
  });

  it('never opens the original approval after the turn was stopped during review', async () => {
    const reviewing = Promise.withResolvers<AbortSignal>();
    const task = await open({ review: (_session, _agent, _tool, _id, signal) => { reviewing.resolve(signal); return new Promise(() => {}); } });
    const turn = task.turn();
    const signal = await reviewing.promise;
    await task.handle.abort();
    await turn;
    expect(signal.aborted).toBe(true);
    expect(aborts).toBe(1);
    expect(task.resolver).not.toHaveBeenCalled();
    expect(decisions).toEqual(['failed']);
  });

  it('ends a pending review when the task is closed', async () => {
    const reviewing = Promise.withResolvers<AbortSignal>();
    const task = await open({ review: (_session, _agent, _tool, _id, signal) => { reviewing.resolve(signal); return new Promise(() => {}); } });
    const turn = task.handle.send({ type: 'user', content: 'question' }).catch(() => undefined);
    const signal = await reviewing.promise;
    await task.handle.close({ reason: 'navigation' });
    await turn;
    expect(signal.aborted).toBe(true);
    expect(task.resolver).not.toHaveBeenCalled();
  });
});
