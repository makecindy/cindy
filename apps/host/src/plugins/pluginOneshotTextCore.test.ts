import assert from 'node:assert/strict';
import test from 'node:test';
import type { Maker } from '@cindy/maker-core';

import type { UtilityTextRequestOptions } from '../../../desktop/src/main/utility-model/oneShotCandidatesCore.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type { UtilityTextResult } from '../../../desktop/src/shared/utilityTextResult.js';
import {
  createHostPluginOneshotModels,
  createHostPluginOneshotText,
  type HostPluginOneshotAgent,
  type HostPluginOneshotModelPorts,
  type HostPluginOneshotRefusal,
} from './pluginOneshotTextCore.js';

const ghost = (showTaskPreferences?: boolean) =>
  ({ manifest: { ...(showTaskPreferences === undefined ? {} : { showTaskPreferences }) } }) as unknown as InstalledGhost;

const modelPorts = (over: Partial<HostPluginOneshotModelPorts> = {}): HostPluginOneshotModelPorts => ({
  readTaskConfig: () => ({}),
  routeCandidates: () => [],
  catalog: () => ({ providers: [] }) as never,
  disableOverrides: () => undefined,
  providerOrder: () => ['xd'],
  hasCredential: () => true,
  ...over,
});

function settleWithin<T>(value: Promise<T> | T, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`the fake model reply did not settle within ${ms}ms`)), ms);
  });
  return Promise.race([Promise.resolve(value), bound]).finally(() => clearTimeout(timer));
}

function untilAborted(signal: AbortSignal, ms = 2_000): Promise<never> {
  return new Promise((_resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the model call was never aborted')), ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new DOMException('aborted', 'AbortError'));
    }, { once: true });
  });
}

async function until(condition: () => boolean, label: string, ms = 2_000) {
  const deadline = performance.now() + ms;
  while (!condition()) {
    if (performance.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise(resolve => setImmediate(resolve));
  }
}

const success = (text = 'hello'): UtilityTextResult =>
  ({ ok: true, text, providerId: 'xd', model: 'fast', transport: 'litellm-chat-completions' });

function harness(opts: { agentReady?: boolean; now?: () => number; livenessPollMs?: number; guardThrows?: () => boolean } = {}) {
  const maker = { id: 'maker' } as unknown as Maker;
  const calls: Array<{ prompt: string; options: UtilityTextRequestOptions; dispatched: boolean }> = [];
  let respond: (options: UtilityTextRequestOptions) => Promise<UtilityTextResult> = async () => success();
  const agent: HostPluginOneshotAgent = {
    maker,
    async requestUtilityText(_maker, prompt, options) {
      const call = { prompt, options, dispatched: false };
      calls.push(call);
      call.dispatched = await options.beforeDispatch!({ providerId: 'xd', agentKind: 'codex', model: 'fast' });
      if (!call.dispatched) return { ok: false, reason: 'all_candidates_failed', attempts: [] };
      return settleWithin(respond(options), 5_000);
    },
  };
  let current: HostPluginOneshotAgent | null = opts.agentReady === false ? null : agent;
  let refusal: HostPluginOneshotRefusal | null = null;
  let guards = 0;
  const delivery = new AbortController();
  const deps = createHostPluginOneshotText({
    models: modelPorts(),
    agent: () => current,
    modelAccess: { ready: () => true, transient: () => false },
    inflightLimit: () => null,
    agentPollMs: 2,
    livenessPollMs: opts.livenessPollMs ?? 2,
    ...(opts.now ? { now: opts.now } : {}),
  }, () => null, () => {
    guards += 1;
    return {
      refused: () => {
        if (opts.guardThrows?.()) throw new Error('ghost lookup failed');
        return refusal;
      },
      signal: delivery.signal,
    };
  });
  return {
    deps, calls, agent, maker,
    setAgent(next: HostPluginOneshotAgent | null) { current = next; },
    refuse(next: HostPluginOneshotRefusal | null) { refusal = next; },
    respondWith(fn: typeof respond) { respond = fn; },
    guards: () => guards,
    delivery,
  };
}

test('model selection follows the Desktop order: model group, stored model, then the auxiliary chain', { timeout: 10_000 }, () => {
  const models = createHostPluginOneshotModels(modelPorts({
    readTaskConfig: id => (id === 'group'
      ? { modelGroup: 'fast-group', model: 'ignored' }
      : id === 'pi' ? { agentKind: 'pi', providerId: 'my-relay', model: 'gpt-5.5' }
        : id === 'cc' ? { agentKind: 'cc', providerId: 'anthropic', model: 'sonnet' }
          : id === 'acp' ? { agentKind: 'acp', model: 'remote' }
            : id === 'remote' ? { model: 'm', agentDeviceId: 'other-device' } : {}),
    routeCandidates: () => [
      { agentKind: 'acp', providerId: 'acp-host', model: 'skip-me' },
      { agentKind: 'pi', providerId: 'relay', model: 'not-in-catalog' },
      { agentKind: 'cc', providerId: 'anthropic', model: 'haiku' },
    ],
    providerOrder: () => ['xd', 'openai'],
  }));
  assert.deepEqual(models.select(ghost(), 'group'), { agentKind: 'claude-code', model: 'haiku', providerId: 'anthropic' },
    'a Pi candidate that does not resolve on its own provider is skipped; the next builtin candidate wins');
  assert.deepEqual(models.select(ghost(), 'pi'), { agentKind: 'pi', model: 'gpt-5.5', providerId: 'my-relay' },
    'an unresolved Pi route keeps the user-chosen provider');
  assert.deepEqual(models.select(ghost(), 'cc'), { agentKind: 'claude-code', model: 'sonnet', providerId: 'anthropic' });
  assert.equal(models.select(ghost(), 'acp'), null);
  assert.equal(models.select(ghost(), 'remote'), null, 'a model on another device is not used for a local oneshot');
  assert.equal(models.select(ghost(), 'none'), null, 'no stored model falls back to the auxiliary chain');
});

test('model selection ignores stored task preferences when the plugin opts out or is missing', { timeout: 10_000 }, () => {
  let reads = 0;
  const models = createHostPluginOneshotModels(modelPorts({
    readTaskConfig: () => { reads += 1; return { agentKind: 'codex', model: 'stored' }; },
  }));
  assert.equal(models.select(ghost(false), 'hidden'), null);
  assert.equal(models.select(null, 'missing'), null);
  assert.equal(reads, 0, 'the preference store is not read for a plugin that opted out');
  assert.deepEqual(models.select(ghost(), 'visible'), { agentKind: 'codex', model: 'stored' });
  assert.equal(reads, 1);
});

test('保留插件图文顺序和使用量归属', async () => {
  const h = harness({});
  const parts = [{ type: 'text' as const, text: 'p' }, { type: 'image' as const, url: 'data:image/png;base64,AA==' }];
  await h.deps.oneshotText({ prompt: 'p', parts, timeoutMs: 60_000 });
  assert.deepEqual(h.calls[0]?.options.parts, parts);
  assert.equal(h.calls[0]?.options.source, 'plugin-text');
});

test('a oneshot dispatches once with the plugin-text source, the chosen route and the remaining budget', { timeout: 10_000 }, async () => {
  let clock = 1_000;
  const h = harness({ now: () => clock });
  const controller = new AbortController();
  const result = await h.deps.oneshotText({
    prompt: 'p', maxTokens: 64, timeoutMs: 60_000, signal: controller.signal,
    route: { kind: 'catalog', providerId: 'xd', agentKind: 'codex', model: 'fast' },
  });
  assert.deepEqual(result, { ok: true, text: 'hello', model: 'xd/fast' });
  assert.equal(h.calls.length, 1, 'the model chain is called exactly once');
  const { options } = h.calls[0]!;
  assert.equal(options.source, 'plugin-text', 'usage is settled under the same source as Desktop');
  assert.equal(options.sessionId, undefined, 'Desktop does not attribute plugin oneshot usage to a task');
  assert.deepEqual([options.providerId, options.agentKind, options.model, options.disableReasoning, options.maxTokens],
    ['xd', 'codex', 'fast', true, 64]);
  assert.equal(options.timeoutMs, 60_000);
  assert.ok(options.signal instanceof AbortSignal && !options.signal.aborted);
  controller.abort();
  assert.equal(options.signal.aborted, true, 'cancelling the tool call still aborts the model call');
  assert.equal(h.guards(), 1, 'the write guard is captured once at the start of the request');

  await h.deps.oneshotText({ prompt: 'p', timeoutMs: 60_000 });
  const chain = h.calls[1]!.options;
  assert.equal(chain.model, undefined, 'without a route the auxiliary chain picks the model');
  assert.equal(chain.disableReasoning, undefined);
});

test('a oneshot waits for the Host agent like Desktop waits for Maker, and times out without dispatching', { timeout: 10_000 }, async () => {
  const h = harness({ agentReady: false });
  const pending = h.deps.oneshotText({ prompt: 'p', timeoutMs: 2_000 });
  assert.equal(h.calls.length, 0, 'nothing is dispatched while the Host agent is missing');
  h.setAgent(h.agent);
  assert.deepEqual(await pending, { ok: true, text: 'hello', model: 'xd/fast' });

  const never = harness({ agentReady: false });
  assert.deepEqual(await never.deps.oneshotText({ prompt: 'p', timeoutMs: 20 }),
    { ok: false, reason: 'timeout', message: '快问快答超时,请稍后再试' });
  assert.equal(never.calls.length, 0);

  const aborted = harness({ agentReady: false });
  const controller = new AbortController();
  const waiting = aborted.deps.oneshotText({ prompt: 'p', timeoutMs: 5_000, signal: controller.signal });
  controller.abort();
  await assert.rejects(waiting, /abort/i, 'cancelling the tool call stops the wait');
  assert.equal(aborted.calls.length, 0);
});

for (const [refusal, message] of [['account', 'ACCOUNT_CHANGED'], ['page', '插件页面已不可用,本次结果已丢弃']] as const) {
  test(`a oneshot is not dispatched once the ${refusal} guard fails`, { timeout: 10_000 }, async () => {
    const before = harness();
    before.refuse(refusal);
    assert.deepEqual(await before.deps.oneshotText({ prompt: 'p', timeoutMs: 1_000 }), { ok: false, reason: 'failed', message });
    assert.equal(before.calls.length, 0, 'nothing is sent to a model after write rights are lost');

    const atDispatch = harness();
    atDispatch.respondWith(async () => assert.fail('the model must not be dispatched'));
    const original = atDispatch.agent.requestUtilityText;
    atDispatch.agent.requestUtilityText = (...args) => { atDispatch.refuse(refusal); return original(...args); };
    assert.deepEqual(await atDispatch.deps.oneshotText({ prompt: 'p', timeoutMs: 1_000 }), { ok: false, reason: 'failed', message });
    assert.equal(atDispatch.calls[0]?.dispatched, false, 'the dispatch check refuses the model call');
  });

  test(`a oneshot result that returns after the ${refusal} guard fails is dropped`, { timeout: 10_000 }, async () => {
    const h = harness();
    h.respondWith(async () => { h.refuse(refusal); return success('late text'); });
    const result = await h.deps.oneshotText({ prompt: 'p', timeoutMs: 1_000 });
    assert.deepEqual(result, { ok: false, reason: 'failed', message });
    assert.equal(h.calls.length, 1);
  });
}

test('a oneshot is not dispatched on a replaced Host agent', { timeout: 10_000 }, async () => {
  const h = harness();
  const replacement: HostPluginOneshotAgent = { maker: h.maker, requestUtilityText: async () => assert.fail('not used') };
  const original = h.agent.requestUtilityText;
  h.agent.requestUtilityText = (...args) => { h.setAgent(replacement); return original(...args); };
  await h.deps.oneshotText({ prompt: 'p', timeoutMs: 1_000 });
  assert.equal(h.calls[0]?.dispatched, false);
});

test('chain failures map to the same reasons and messages as Desktop', { timeout: 10_000 }, async () => {
  const h = harness();
  h.respondWith(async () => ({ ok: false, reason: 'no_candidate', attempts: [
    { providerId: 'openai', model: 'x', transport: 'codex-responses', status: 'skipped', reason: 'not_authenticated' },
  ] }));
  assert.deepEqual(await h.deps.oneshotText({ prompt: 'p', timeoutMs: 1_000 }), {
    ok: false, reason: 'no_candidate', providerId: 'openai',
    message: '当前没有可用的快速通道模型(用户未配置或凭证不可用),请如实告知用户并优雅降级',
  });
  h.respondWith(async () => ({ ok: false, reason: 'timeout', attempts: [] }));
  assert.deepEqual(await h.deps.oneshotText({ prompt: 'p', timeoutMs: 1_000 }),
    { ok: false, reason: 'timeout', message: '快问快答超时,请稍后再试' });
  h.respondWith(async () => ({ ok: false, reason: 'all_candidates_failed', attempts: [] }));
  assert.deepEqual(await h.deps.oneshotText({ prompt: 'p', timeoutMs: 1_000 }),
    { ok: false, reason: 'failed', message: '快速通道各候选均失败,请稍后再试' });
});

test('a model call in flight is aborted soon after the guard fails, so the pipe can drain', { timeout: 10_000 }, async () => {
  for (const settle of ['rejects', 'resolves'] as const) {
    const h = harness();
    h.respondWith(options => untilAborted(options.signal!).catch((error: unknown) => {
      if (settle === 'rejects' || !options.signal!.aborted) throw error;
      return { ok: false, reason: 'all_candidates_failed', attempts: [] } as UtilityTextResult;
    }));
    const pending = h.deps.oneshotText({ prompt: 'p', timeoutMs: 60_000 });
    await until(() => h.calls[0]?.dispatched === true, 'the model call to start');
    h.refuse('page');
    assert.deepEqual(await pending, { ok: false, reason: 'failed', message: '插件页面已不可用,本次结果已丢弃' },
      `an aborted call that ${settle} reports the lost page, not a model error`);
    assert.equal(h.calls[0]!.options.signal!.aborted, true,
      'the poll aborts the model call instead of waiting for it to finish on its own');
  }
});

test('a model error that is not caused by a lost guard is passed on', { timeout: 10_000 }, async () => {
  const h = harness();
  h.respondWith(async () => { throw new Error('chain broke'); });
  await assert.rejects(h.deps.oneshotText({ prompt: 'p', timeoutMs: 1_000 }), /chain broke/);
});

test('a Desktop handover aborts the model call at once through the pipe delivery signal', { timeout: 10_000 }, async () => {
  const h = harness({ livenessPollMs: 60_000 });
  let abortedSync = false;
  h.respondWith(options => untilAborted(options.signal!));
  const pending = h.deps.oneshotText({ prompt: 'p', timeoutMs: 60_000 });
  await until(() => h.calls[0]?.dispatched === true, 'the model call to start');
  const signal = h.calls[0]!.options.signal!;
  h.refuse('page');
  h.delivery.abort();
  abortedSync = signal.aborted;
  assert.equal(abortedSync, true, 'the model call is aborted in the same tick as the pause, before any usage can be recorded');
  assert.deepEqual(await pending, { ok: false, reason: 'failed', message: '插件页面已不可用,本次结果已丢弃' });
});

test('a guard that throws refuses the request and never crashes a timer callback', { timeout: 10_000 }, async () => {
  let throwing = false;
  const before = harness({ guardThrows: () => throwing });
  throwing = true;
  assert.deepEqual(await before.deps.oneshotText({ prompt: 'p', timeoutMs: 1_000 }),
    { ok: false, reason: 'failed', message: '插件页面已不可用,本次结果已丢弃' });
  assert.equal(before.calls.length, 0, 'nothing is dispatched when the guard cannot be evaluated');

  throwing = false;
  const during = harness({ guardThrows: () => throwing });
  during.respondWith(options => untilAborted(options.signal!));
  const pending = during.deps.oneshotText({ prompt: 'p', timeoutMs: 60_000 });
  await until(() => during.calls[0]?.dispatched === true, 'the model call to start');
  throwing = true;
  assert.deepEqual(await pending, { ok: false, reason: 'failed', message: '插件页面已不可用,本次结果已丢弃' },
    'a guard that starts throwing while the model runs aborts the call from the poll instead of crashing it');

  throwing = false;
  const waiting = harness({ agentReady: false, guardThrows: () => throwing });
  const queued = waiting.deps.oneshotText({ prompt: 'p', timeoutMs: 60_000 });
  assert.equal(waiting.calls.length, 0, 'the request is still waiting for the Host agent');
  throwing = true;
  assert.deepEqual(await queued, { ok: false, reason: 'failed', message: '插件页面已不可用,本次结果已丢弃' });
});
