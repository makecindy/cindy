/**
 * subscriptionGateway.test.ts — 订阅槽网关单测(纯 DI,假时钟,无 Electron)。
 * 覆盖:did- 扇出(topic 白名单/停用忽略)、熄灯缓冲+唤醒补投+溢出丢最旧
 * 带 dropped、seq 单调;will- 串行短路、超时 fail-open、熔断降级、verdict
 * 归属校验、reason 截断;turn 翻译器状态机与 usage 归一化;activity 边界配对与轮次来源过滤。
 */

import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  GhostSubscriptionGateway,
  GhostActivityTracker,
  GhostTapPendingQueue,
  GhostTurnOriginTracker,
  GhostTurnTranslator,
  createGhostPrimarySessionFocusTracker,
  createGhostSessionFocusTracker,
  ghostActivityId,
  isGhostEligibleSessionRow,
  isGhostSessionSwitchEligibleRow,
  normalizeTurnUsage,
  readStatusIsRunning,
  resolveGhostPrimarySessionId,
  resolveGhostUserHookModel,
  withGhostAssistantHookModel,
  withGhostUserHookModel,
  type GhostSubscriptionGatewayDeps,
} from '../subscriptionGateway';
import {
  GHOST_ASSISTANT_HOOK_TIMEOUT_MS,
  GHOST_HOOK_TIMEOUT_MS,
  GHOST_SUB_QUEUE_MAX,
  type GhostPipeEventPush,
  type InstalledGhost,
} from '../../../shared/ghost';
import { createModelRequestPayloadRunner } from '../../maker-ipc/runtimeModelRequestCore.js';
import { createToolResultRetention } from '../toolResultRetention.js';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity.js';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';
import { createSubscriptionGatewayReader } from '../runtimePluginHostCore.js';
import { GhostNotificationIndex } from '../ghostNotificationIndex.js';
import { GhostTaskEventIndex } from '../taskEventIndex.js';
import { decodeCursor } from '@cindy/mcps/history-cursor';
import type { Message } from '../../../renderer/lib/ccAgent.types.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { messageCreateToRow, messageToCamel } from '../../localDb/mapper.js';
import { createRuntimePluginControl } from '../runtimeControl.js';
import { createPluginToolLifecycle } from '../toolLifecycleControl.js';
import { createRuntimeContextProviders } from '../runtimeContext.js';
import type { RuntimePluginSettings } from '../../../shared/pluginRuntime.js';

const createSessionNotification = createGhostProductionCallbacks<{
  notifyGhostSessionEvent(
    kind: 'created' | 'archived' | 'switched',
    data: { sessionId: string },
    claim: () => Promise<boolean>,
    releaseRaw: (resetPrimary?: boolean) => void,
  ): void;
}>({ functions: ['notifyGhostSessionEvent'] });


describe('did-session-switched primary session resolution', () => {
  it('allows ordinary sessions and Orca leads, but never workers or background sessions', () => {
    expect(isGhostSessionSwitchEligibleRow({ source: 'desktop', orcaRole: null })).toBe(true);
    expect(isGhostSessionSwitchEligibleRow({ source: 'shared', orcaRole: 'lead' })).toBe(true);
    expect(isGhostSessionSwitchEligibleRow({ source: 'plugin', orcaRole: 'lead' })).toBe(true);
    expect(isGhostSessionSwitchEligibleRow({ source: 'desktop', orcaRole: 'worker' })).toBe(false);
    expect(isGhostSessionSwitchEligibleRow({ source: 'desktop', orcaRole: 'unknown' })).toBe(false);
    expect(isGhostSessionSwitchEligibleRow({ source: 'scheduler', orcaRole: null })).toBe(false);
  });

  it('keeps ordinary and lead ids, and maps a worker to its lead', async () => {
    const roles = new Map<string, string | null>([
      ['ordinary', null],
      ['lead', 'lead'],
      ['worker', 'worker'],
    ]);
    const readSession = vi.fn(async (sessionId: string) =>
      roles.has(sessionId) ? { orcaRole: roles.get(sessionId) } : null,
    );
    const resolveWorkerLead = vi.fn(async () => 'lead');

    await expect(
      resolveGhostPrimarySessionId('ordinary', readSession, resolveWorkerLead),
    ).resolves.toBe('ordinary');
    await expect(resolveGhostPrimarySessionId('lead', readSession, resolveWorkerLead)).resolves.toBe(
      'lead',
    );
    await expect(
      resolveGhostPrimarySessionId('worker', readSession, resolveWorkerLead),
    ).resolves.toBe('lead');
    expect(resolveWorkerLead).toHaveBeenCalledTimes(1);
    expect(resolveWorkerLead).toHaveBeenCalledWith('worker');
  });

  it('fails closed for missing rows, unknown roles, missing teams, and lookup failures', async () => {
    const noTeam = vi.fn(async () => null);
    await expect(
      resolveGhostPrimarySessionId('missing', async () => null, noTeam),
    ).resolves.toBeNull();
    await expect(
      resolveGhostPrimarySessionId('unknown', async () => ({ orcaRole: 'unknown' }), noTeam),
    ).resolves.toBeNull();
    await expect(
      resolveGhostPrimarySessionId('worker', async () => ({ orcaRole: 'worker' }), noTeam),
    ).resolves.toBeNull();
    await expect(
      resolveGhostPrimarySessionId(
        'worker',
        async () => {
          throw new Error('db unavailable');
        },
        noTeam,
      ),
    ).resolves.toBeNull();
  });
});

describe('createGhostPrimarySessionFocusTracker', () => {
  it('deduplicates different workers that resolve to the same lead', async () => {
    const published: string[] = [];
    const notify = vi.fn(async (sessionId: string, claim: () => Promise<boolean>) => {
      if (await claim()) published.push(sessionId);
    });
    const tracker = createGhostPrimarySessionFocusTracker(async () => 'lead', notify);

    tracker.note('worker-1');
    await vi.waitFor(() => expect(published).toEqual(['lead']));
    tracker.note('worker-2');
    await Promise.resolve();

    expect(published).toEqual(['lead']);
  });

  it('ignores a stale async resolution after focus changes', async () => {
    let resolveFirst!: (sessionId: string | null) => void;
    let resolveSecond!: (sessionId: string | null) => void;
    const first = new Promise<string | null>((resolve) => {
      resolveFirst = resolve;
    });
    const second = new Promise<string | null>((resolve) => {
      resolveSecond = resolve;
    });
    const resolve = vi.fn((sessionId: string) => (sessionId === 'worker-1' ? first : second));
    const published: string[] = [];
    const notify = vi.fn(async (sessionId: string, claim: () => Promise<boolean>) => {
      if (await claim()) published.push(sessionId);
    });
    const tracker = createGhostPrimarySessionFocusTracker(resolve, notify);

    tracker.note('worker-1');
    tracker.note('worker-2');
    resolveSecond('lead-2');
    await vi.waitFor(() => expect(published).toEqual(['lead-2']));
    resolveFirst('lead-1');
    await Promise.resolve();

    expect(published).toEqual(['lead-2']);
  });

  it('claims publication at the final async boundary', async () => {
    const pending: Array<{ sessionId: string; claim: () => Promise<boolean>; releaseRaw: (resetPrimary?: boolean) => void }> = [];
    const tracker = createGhostPrimarySessionFocusTracker(async () => 'lead', (sessionId, claim, releaseRaw) => {
      pending.push({ sessionId, claim, releaseRaw });
    });

    tracker.note('worker-1');
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    tracker.note('worker-2');
    await vi.waitFor(() => expect(pending).toHaveLength(2));

    await expect(pending[0]?.claim()).resolves.toBe(false);
    await expect(pending[1]?.claim()).resolves.toBe(true);
    // A late discovery failure must not erase the newer focus's deduplication.
    pending[0]?.releaseRaw(true);
    await expect(pending[1]?.claim()).resolves.toBe(false);
  });

  it('rejects a lead mapping that changes before publication', async () => {
    let currentLead = 'lead-1';
    const pending: Array<{ sessionId: string; claim: () => Promise<boolean> }> = [];
    const tracker = createGhostPrimarySessionFocusTracker(
      async () => currentLead,
      (sessionId, claim) => pending.push({ sessionId, claim }),
    );

    tracker.note('worker');
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    currentLead = 'lead-2';

    expect(pending[0]?.sessionId).toBe('lead-1');
    await expect(pending[0]?.claim()).resolves.toBe(false);
  });

  it('allows the same unresolved focus to retry after the first lookup fails', async () => {
    let attempts = 0;
    const published: string[] = [];
    const notify = vi.fn(async (sessionId: string, claim: () => Promise<boolean>) => {
      if (await claim()) published.push(sessionId);
    });
    const tracker = createGhostPrimarySessionFocusTracker(async () => {
      attempts += 1;
      return attempts === 1 ? null : 'lead';
    }, notify);

    tracker.note('worker');
    await vi.waitFor(() => expect(attempts).toBe(1));
    tracker.note('worker');
    await vi.waitFor(() => expect(published).toEqual(['lead']));

    expect(attempts).toBe(3);
  });

  it('preserves the published lead while a same-lead worker focus is unresolved', async () => {
    let workerBAttempts = 0;
    const published: string[] = [];
    const notify = vi.fn(async (sessionId: string, claim: () => Promise<boolean>) => {
      if (await claim()) published.push(sessionId);
    });
    const tracker = createGhostPrimarySessionFocusTracker(async (sessionId) => {
      if (sessionId === 'worker-b') {
        workerBAttempts += 1;
        return workerBAttempts === 1 ? null : 'lead-a';
      }
      return 'lead-a';
    }, notify);

    tracker.note('worker-a');
    await vi.waitFor(() => expect(published).toEqual(['lead-a']));
    tracker.note('worker-b');
    await vi.waitFor(() => expect(workerBAttempts).toBe(1));
    tracker.note('worker-b');
    await vi.waitFor(() => expect(workerBAttempts).toBe(3));

    expect(published).toEqual(['lead-a']);
  });

  it('allows the same focus to retry when the publication recheck fails', async () => {
    let attempts = 0;
    const pending: Array<{ sessionId: string; claim: () => Promise<boolean> }> = [];
    const tracker = createGhostPrimarySessionFocusTracker(
      async () => {
        attempts += 1;
        return attempts === 2 ? null : 'lead';
      },
      (sessionId, claim) => pending.push({ sessionId, claim }),
    );

    tracker.note('worker');
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    await expect(pending[0]?.claim()).resolves.toBe(false);

    tracker.note('worker');
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    await expect(pending[1]?.claim()).resolves.toBe(true);
    expect(attempts).toBe(4);
  });

  it('clears deduplication when focus explicitly leaves the session', async () => {
    const published: string[] = [];
    const notify = vi.fn(async (sessionId: string, claim: () => Promise<boolean>) => {
      if (await claim()) published.push(sessionId);
    });
    const tracker = createGhostPrimarySessionFocusTracker(
      async (sessionId) => (sessionId === 'hidden-worker' ? null : 'lead'),
      notify,
    );

    tracker.note('worker');
    await vi.waitFor(() => expect(published).toHaveLength(1));
    tracker.note(null);
    tracker.note('lead');
    await vi.waitFor(() => expect(published).toHaveLength(2));
    tracker.note(null);
    tracker.note('lead');
    await vi.waitFor(() => expect(published).toHaveLength(3));

    expect(published).toEqual(['lead', 'lead', 'lead']);
  });
});

function ghost(
  id: string,
  subscribe: { topics?: string[]; hooks?: string[] } | undefined,
  enabled = true,
): InstalledGhost {
  return {
    manifest: {
      schemaVersion: 2,
      id,
      name: `意识${id}`,
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      ...(subscribe ? { subscribe } : {}),
    },
    dir: `/fake/${id}`,
    enabled,
    approval: { state: 'approved', revision: 'installed-v1' },
  } as InstalledGhost;
}

// Unit, installation authority: a valid installed declaration must deliver even
// when old, absent or malformed per-topic fields remain in historical snapshots.
it.each([
  { legacy: undefined }, { legacy: [] }, { legacy: ['message'] },
  { legacy: 'invalid' }, { legacy: { message: true } },
])('delivers installed event declarations while ignoring old topic fields: $legacy', ({ legacy }) => {
  const g = ghost('reader', { topics: ['message'] });
  g.approval = { state: 'approved', revision: 'r1' };
  Object.assign(g, { approvedEventTopics: legacy });
  const { gw, sent, running } = makeGateway({ listGhosts: () => [g] });
  running.add('reader');
  gw.publish('message' as never, 'did-message-created' as never, { sessionId: 'task' });
  expect(sent).toHaveLength(1);
});

// Unit: production content index -> gateway. Existing metadata tests never exercise saved
// message content, attachment path removal or an install replaced during cold-start delivery.
describe('indexed task content and state events', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
  afterEach(() => vi.useRealTimers());
  const owner = { dataOwnerId: 'owner', ownerGeneration: 1 };
  const row = { id: 'message', role: 'assistant', createdAt: '2026-11-10T00:00:00.000Z', rowid: 4,
    content: { text: 'saved reply', images: [{ url: '/private/image.png', name: 'image.png' }],
      files: [{ path: '/private/file.txt', name: 'file.txt' }], reasoning: 'private thinking' } } as Message;
  const subscriber = (): InstalledGhost => ({ ...ghost('reader', { topics: ['message', 'task-state'] }),
    approval: { state: 'approved', revision: 'r1' } });

  // Unit / #11057 receipt IO regression: execute the real production assembly,
  // whose lookup port reads the receipt. Gateway-only fakes omitted the adapter's
  // duplicate read. A single event must read once per synchronous stage.
  it.each([
    ['message', 'did-message-created', false, 1], ['task-state', 'did-task-state-changed', false, 1],
    ['tool-execution', 'did-tool-execution', false, 2], ['message', 'did-message-created', true, 2],
    ['task-state', 'did-task-state-changed', true, 2], ['tool-execution', 'did-tool-execution', true, 2],
  ] as const)('reads the live install once per stage for %s / %s (cold=%s)', async (topic, name, cold, count) => {
    const g = ghost('reader', { topics: [topic] });
    let running = !cold;
    const lookup = vi.fn(() => g), send = vi.fn(() => true);
    const api = createSubscriptionGatewayReader({ availableGhosts: () => [g],
      listGhostNotificationCandidates: async () => [g], findGhostNotificationTarget: lookup,
      getGhostRuntime: () => ({ stateOf: () => running ? 'running' : 'stopped',
        spawn: async () => { running = true; return { ok: true }; } }),
      sendToGhostLogic: send, broadcastGhostWindowPush: vi.fn(), log: { info: vi.fn(), warn: vi.fn() } });
    api.getGhostSubscriptionGateway().publishIndexed([g], topic, name, { sessionId: 'task' });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(send).toHaveBeenCalledOnce();
    expect(lookup).toHaveBeenCalledTimes(count);
  });

  // Unit / native recovery: the generic indexed delivery tests perform live
  // receipt reads. An approved, running subscriber gets the native metadata
  // without a receipt read or cold start. A replaced sandbox gets no queued event.
  it('delivers native recovery only to the exact running install without reading receipts', async () => {
    const g = ghost('reader', { topics: ['native-recovery'] });
    let exactInstallRunning = false;
    const findGhostForDelivery = vi.fn(() => g);
    const wake = vi.fn(async () => {});
    const { gw, sent, running } = makeGateway({ findGhostForDelivery, wake,
      isRunningInstall: ghost => ghost === g && exactInstallRunning });
    const index = new GhostTaskEventIndex();
    const gateway = vi.fn(() => gw);
    const data = { sessionId: 'task', engine: 'pi' as const, nativeEvent: 'agent_settled', metadata: { aborted: false } };
    index.publishNativeRecovery(data, owner, gateway);
    expect(gateway).not.toHaveBeenCalled();
    index.replace([g], owner);
    index.publishNativeRecovery(data, owner, gateway);
    running.add('reader');
    exactInstallRunning = true;
    index.publishNativeRecovery(data, owner, gateway);
    expect(sent).toEqual([]);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(sent.map(item => item.payload)).toMatchObject([{ name: 'did-native-recovery', data }]);
    index.publishNativeRecovery(data, owner, gateway);
    exactInstallRunning = false;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(sent).toHaveLength(1);
    expect(findGhostForDelivery).not.toHaveBeenCalled();
    expect(wake).not.toHaveBeenCalled();
  });

  it.each(['disabled', 'revoked'] as const)('rechecks the live install after queueing when %s', async change => {
    const g = ghost('reader', { topics: ['tool-execution'] });
    let live = g;
    const lookup = vi.fn(() => live), send = vi.fn(() => true);
    const api = createSubscriptionGatewayReader({ availableGhosts: () => [g],
      listGhostNotificationCandidates: async () => [g], findGhostNotificationTarget: lookup,
      getGhostRuntime: () => ({ stateOf: () => 'running', spawn: async () => ({ ok: true as const }) }), sendToGhostLogic: send,
      broadcastGhostWindowPush: vi.fn(), log: { info: vi.fn(), warn: vi.fn() } });
    api.getGhostSubscriptionGateway().publishIndexed([g], 'tool-execution', 'did-tool-execution', { sessionId: 'task' });
    live = change === 'disabled' ? { ...g, enabled: false } : { ...g, approval: { state: 'legacy-unapproved' } };
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(send).not.toHaveBeenCalled();
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  // Unit / tool observation contract: the existing event index and queue must not
  // inspect payloads at zero subscribers or synchronously deliver tool content.
  it('does no tool payload work at zero subscribers, then delivers asynchronously in order', async () => {
    const index = new GhostTaskEventIndex();
    const read = vi.fn(() => ({ toolUseId: 'call', toolName: 'Read', input: { path: 'notes.txt' } }));
    const event = { type: 'tool_use', get data() { return read(); }, source: 'pi' };
    const gateway = vi.fn();
    index.replace([], owner);
    index.publishTool('task', event, owner, gateway);
    expect(read).not.toHaveBeenCalled(); expect(gateway).not.toHaveBeenCalled();
    const g = ghost('reader', { topics: ['tool-execution'] });
    const { gw, sent, running, deps } = makeGateway({ findGhostForDelivery: () => g });
    running.add('reader');
    index.replace([g], owner);
    index.publishTool('task', event, owner, () => gw);
    index.publishTool('task', { type: 'tool_result', data: { toolUseIds: ['call'], content: 'done' } }, owner, () => gw);
    expect(sent).toHaveLength(0);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(sent.map(item => (item.payload as any).data.eventType)).toEqual(['tool_use', 'tool_result']);
    expect(sent[0]!.payload).toMatchObject({ topic: 'tool-execution', name: 'did-tool-execution', seq: 1,
      data: { sessionId: 'task', source: 'pi', payload: { toolUseId: 'call' } } });
    expect(deps.wake).not.toHaveBeenCalled();
  });

  it('bounds tool payloads and drops stale-install content before asynchronous delivery', async () => {
    const g = ghost('reader', { topics: ['tool-execution'] });
    let live = g;
    const { gw, sent, running } = makeGateway({ findGhostForDelivery: () => live });
    running.add('reader');
    const index = new GhostTaskEventIndex(); index.replace([g], owner);
    index.publishTool('task', { type: 'tool_result_full', data: { toolUseId: 'call', content: 'x'.repeat(1_000_000) } }, owner, () => gw);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(Buffer.byteLength(JSON.stringify(sent[0]!.payload))).toBeLessThan(65536);
    expect(sent[0]!.payload).toMatchObject({ data: { truncated: true } });
    sent.length = 0;
    index.publishTool('task', { type: 'tool_result', data: { content: 'old install' } }, owner, () => gw);
    live = { ...g, approval: { state: 'approved', revision: 'r2' } };
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(sent).toHaveLength(0);
  });

  it('uses the same 100-event queue and dropped count for a hot tool observer', async () => {
    const g = ghost('reader', { topics: ['tool-execution'] });
    const { gw, sent, running } = makeGateway({ findGhostForDelivery: () => g });
    running.add('reader');
    const index = new GhostTaskEventIndex(); index.replace([g], owner);
    for (let n = 0; n < 103; n++) index.publishTool('task', { type: 'tool_use', data: { toolUseId: `${n}` } }, owner, () => gw);
    expect(sent).toHaveLength(0);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(sent).toHaveLength(100);
    expect(sent[0]!.payload).toMatchObject({ seq: 4, dropped: 3 });
    expect(vi.getTimerCount()).toBe(0);
  });

  // Unit / #11057: production projection previously leaked structured Basic
  // credentials and native Base64 media. A single real indexed tool event is enough.
  it('masks structured credential fields while retaining ordinary tool input', async () => {
    const g = ghost('reader', { topics: ['tool-execution'] });
    const { gw, sent, running } = makeGateway({ findGhostForDelivery: () => g }); running.add('reader');
    const index = new GhostTaskEventIndex(); index.replace([g], owner);
    index.publishTool('task', { type: 'tool_use', data: { input: {
      headers: { Authorization: 'Basic c3ludGhldGljOnRlc3Q=', Cookie: 'unit_cookie=private' },
      apiKey: 'unit_api_secret', nested: { password: 'unit_password' }, timeout: 30,
    } } }, owner, () => gw);
    await new Promise<void>(resolve => setImmediate(resolve));
    const body = JSON.stringify(sent[0]!.payload);
    for (const secret of ['c3ludGhldGljOnRlc3Q=', 'unit_cookie=private', 'unit_api_secret', 'unit_password']) expect(body).not.toContain(secret);
    expect(sent[0]!.payload).toMatchObject({ data: { payload: { input: { headers: { Authorization: '[REDACTED]' }, timeout: 30 } } } });
  });

  it('omits native and embedded media bytes without losing ordinary result text', async () => {
    const g = ghost('reader', { topics: ['tool-execution'] });
    const { gw, sent, running } = makeGateway({ findGhostForDelivery: () => g }); running.add('reader');
    const index = new GhostTaskEventIndex(); index.replace([g], owner);
    index.publishTool('task', { type: 'tool_result_full', data: { fullText: 'preview ready',
      processMedia: [{ kind: 'image', mimeType: 'image/png', data: 'bmF0aXZlLW1lZGlh' }],
      content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aW5saW5lLW1lZGlh' } },
        { type: 'resource', resource: { mimeType: 'image/png', blob: 'cmVzb3VyY2UtbWVkaWE=' } }, { type: 'text', text: 'kept' }],
      thumbnail: 'data:image/png;base64,dXJpLW1lZGlh',
    } }, owner, () => gw);
    await new Promise<void>(resolve => setImmediate(resolve));
    const body = JSON.stringify(sent[0]!.payload);
    for (const media of ['bmF0aXZlLW1lZGlh', 'aW5saW5lLW1lZGlh', 'cmVzb3VyY2UtbWVkaWE=', 'dXJpLW1lZGlh']) expect(body).not.toContain(media);
    expect(sent[0]!.payload).toMatchObject({ data: { truncated: true, payload: { fullText: 'preview ready', content: [null, { resource: null }, { type: 'text', text: 'kept' }] } } });
  });

  // Unit, #9801 scope reduction: lifecycle events reuse immediate delivery and
  // the existing cold queue; they add no timer and must not fold a finished turn.
  it('delivers running, completed and running immediately in order without a timer', () => {
    const g = subscriber(), { gw, sent, running } = makeGateway({ findGhostForDelivery: () => g });
    running.add('reader');
    const index = new GhostTaskEventIndex(); index.replace([g], owner);
    for (const phase of ['running', 'completed', 'running'])
      index.publish({ kind: 'state', sessionId: 'task', state: { activity: { phase } } }, owner, () => gw);
    expect(sent.map(item => (item.payload as any).data.state.activity.phase)).toEqual(['running', 'completed', 'running']);
    expect(sent.map(item => (item.payload as any).seq)).toEqual([1, 2, 3]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses the existing 100-event cold queue and dropped marker without a timer', async () => {
    const g = subscriber();
    let finishWake!: () => void;
    const wake = vi.fn(() => new Promise<void>(resolve => { finishWake = resolve; }));
    const { gw, sent, running } = makeGateway({ findGhostForDelivery: () => g, wake });
    for (let n = 0; n < 103; n++) gw.publishIndexed([g], 'message', 'did-message-created', { sessionId: 'task', messageId: `${n}` });
    expect(sent).toHaveLength(0); expect(wake).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    running.add('reader'); finishWake();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(sent).toHaveLength(100); expect(sent[0]!.payload).toMatchObject({ seq: 4, dropped: 3 });
    gw.dropGhost('reader'); expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])('delivers saved content with a usable history cursor and attachment positions (serialized=%s)', async serialized => {
    const g = subscriber() as InstalledGhost;
    const { gw, sent } = makeGateway({ findGhostForDelivery: () => g });
    const index = new GhostTaskEventIndex();
    index.replace([g], owner);
    index.publish({ kind: 'message', sessionId: 'task', message: { ...row,
      content: serialized ? JSON.stringify(row.content) : row.content } }, owner, () => gw);
    index.publish({ kind: 'state', sessionId: 'task', state: { status: 'archived' } }, owner, () => gw);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(sent.map(item => item.payload.name)).toEqual(['did-message-created', 'did-task-state-changed']);
    const payload = sent[0]!.payload;
    if (!('data' in payload)) throw new Error('expected content event');
    const data = payload.data as { content: unknown; historyCursor: string };
    expect(data.content).toEqual({ text: 'saved reply', attachments: [{ attachment_index: 0, name: 'image.png' }, { attachment_index: 1, name: 'file.txt' }] });
    expect(decodeCursor(data.historyCursor)).toEqual({ createdAt: Date.parse(row.createdAt), id: 'message', rowid: 4 });
  });

  // Unit, #9801 / 4537623634: ordinary JSON is message content, not an attachment
  // envelope. Existing cases only used attachment objects. Exercise the real
  // mapper and index -> gateway with both unmapped text and decoded row values.
  it.each(['123', 'false', 'null', '"quoted"', '{ "answer": 42 }',
    '[1, true, {"answer":42}]', '[{"type":"record","answer":42}]',
    '{"text":"kept","answer":42}', '{"images":[],"answer":42}'])(
    'preserves ordinary JSON message content: %s', body => {
      const g = subscriber(), { gw, sent, running } = makeGateway({ findGhostForDelivery: () => g });
      running.add('reader');
      const decoded = messageToCamel(messageCreateToRow('message', 'task', {
        clientId: 'json-message', role: 'assistant', content: body,
      }, Date.parse(row.createdAt)) as Parameters<typeof messageToCamel>[0]);
      const index = new GhostTaskEventIndex(); index.replace([g], owner);
      for (const content of [body, decoded.content])
        index.publish({ kind: 'message', sessionId: 'task', message: { ...row, content } }, owner, () => gw);
      expect(sent.map(item => (item.payload as { data: { content: unknown } }).data.content))
        .toEqual([body, decoded.content]);
    },
  );

  it('keeps native message blocks free of attachment paths and reasoning', () => {
    const g = subscriber(), { gw, sent, running } = makeGateway({ findGhostForDelivery: () => g });
    running.add('reader');
    const index = new GhostTaskEventIndex(); index.replace([g], owner);
    index.publish({ kind: 'message', sessionId: 'task', message: { ...row, content: [
      { type: 'text', text: 'saved reply' }, { type: 'image', source: { url: '/private/image.png' } },
      { type: 'thinking', thinking: 'private reasoning' },
    ] } }, owner, () => gw);
    expect(sent[0]!.payload).toMatchObject({ data: { content: { text: 'saved reply' } } });
    expect(JSON.stringify(sent)).not.toContain('private');
  });

  it.each(['no-subscriber', 'invalid-install', 'undeclared', 'disabled', 'owner-change', 'removed'] as const)('does no discovery or projection after %s', scenario => {
    const index = new GhostTaskEventIndex();
    const g = subscriber() as InstalledGhost;
    if (scenario === 'invalid-install') g.approval = { state: 'legacy-unapproved' };
    if (scenario === 'undeclared') g.manifest.subscribe!.topics = ['task-state'];
    if (scenario === 'disabled') g.enabled = false;
    index.replace(scenario === 'no-subscriber' ? [] : [g], owner);
    if (scenario === 'removed') index.replace([], owner);
    const gateway = vi.fn();
    index.publish({ kind: 'message', sessionId: 'task', get message(): Message { throw new Error('must not project'); } },
      scenario === 'owner-change' ? { ...owner, ownerGeneration: 2 } : owner, gateway);
    expect(gateway).not.toHaveBeenCalled();
  });

  // A committed-position read must not deliver a previous owner's or removed
  // subscription's message after its asynchronous DB response arrives.
  it.each(['owner', 'database', 'subscription'] as const)('drops a late cursor lookup after %s changes', async change => {
    let finish!: (row: { rowid: number }) => void;
    const queryOne = vi.fn(() => new Promise<{ rowid: number }>(resolve => { finish = resolve; }));
    const index = new GhostTaskEventIndex(), gateway = vi.fn();
    setCurrentDbClient({ queryOne } as unknown as DbClient, owner.dataOwnerId);
    index.replace([subscriber()], owner);
    try {
      index.publish({ kind: 'message', sessionId: 'task', message: { ...row, rowid: undefined } }, owner, gateway);
      expect(queryOne).toHaveBeenCalledOnce();
      if (change === 'owner') index.replace([subscriber()], { ...owner, ownerGeneration: 2 });
      else if (change === 'database') setCurrentDbClient({} as DbClient, 'next-owner');
      else index.replace([], owner);
      finish({ rowid: 4 });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(gateway).not.toHaveBeenCalled();
    } finally { clearCurrentDbClient(); }
  });

  // Unit, §1.2: cursor lookup predates queueing. A new approved installation
  // must not become the recipient of the previous installation's pending read.
  it('keeps cursor lookup recipients bound to their original installation', async () => {
    let finish!: (row: { rowid: number }) => void;
    const queryOne = () => new Promise<{ rowid: number }>(resolve => { finish = resolve; });
    const original = subscriber();
    let live = original;
    const { gw, sent, running } = makeGateway({ findGhostForDelivery: () => live });
    running.add('reader');
    const index = new GhostTaskEventIndex(); index.replace([original], owner);
    setCurrentDbClient({ queryOne } as unknown as DbClient, owner.dataOwnerId);
    try {
      index.publish({ kind: 'message', sessionId: 'task', message: { ...row, rowid: undefined } }, owner, () => gw);
      live = { ...original, approval: { state: 'approved', revision: 'r2' } };
      index.replace([live], owner); finish({ rowid: 4 });
      await new Promise<void>(resolve => setImmediate(resolve));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(sent).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally { clearCurrentDbClient(); }
  });

  // State-only permission must never deliver tool/activity prose or title-derived labels.
  it('keeps state-only subscriptions free of action summaries and workflow text', async () => {
    const g = subscriber();
    g.manifest.subscribe!.topics = ['task-state'];
    const { gw, sent, running } = makeGateway({ findGhostForDelivery: () => g });
    running.add('reader');
    const index = new GhostTaskEventIndex(); index.replace([g], owner);
    index.publish({ kind: 'state', sessionId: 'task', state: { changedAtMs: 10, activity: {
      sessionId: 'task', phase: 'running', attention: false, currentActionSummary: 'private command arguments',
      workflow: { key: 'title:private', label: 'private task title' },
    } } }, owner, () => gw);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(sent[0]!.payload).toMatchObject({ data: { state: { changedAtMs: 10, activity: { sessionId: 'task', phase: 'running', attention: false } } } });
    expect(JSON.stringify(sent)).not.toContain('private');
  });

  it.each(['revision', 'uninstalled', 'revoked', 'undeclared', 'disabled'] as const)('drops buffered content when %s changes before wake completes', async change => {
    const g = subscriber() as InstalledGhost;
    let live: InstalledGhost | null = g;
    let wake!: () => void;
    const { gw, sent, running } = makeGateway({ findGhostForDelivery: () => live,
      wake: () => new Promise<void>(resolve => { wake = resolve; }) });
    gw.publishIndexed([g], 'message', 'did-message-created', { sessionId: 'task', content: 'secret' });
    await new Promise<void>(resolve => setImmediate(resolve));
    live = change === 'uninstalled' ? null : { ...g,
      ...(change === 'revision' ? { approval: { state: 'approved', revision: 'r2' } } : {}),
      ...(change === 'revoked' ? { approval: { state: 'legacy-unapproved' } as const } : {}),
      ...(change === 'undeclared' ? { manifest: { ...g.manifest, subscribe: { topics: ['task-state'] } } as InstalledGhost['manifest'] } : {}),
      ...(change === 'disabled' ? { enabled: false } : {}),
    };
    running.add('reader'); wake();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(sent).toEqual([]);
  });
});

function makeGateway(overrides: Partial<GhostSubscriptionGatewayDeps> = {}) {
  const sent: Array<{ ghostId: string; payload: GhostPipeEventPush }> = [];
  const running = new Set<string>();
  let hookSeq = 0;
  const deps: GhostSubscriptionGatewayDeps = {
    listGhosts: () => [ghost('a', { topics: ['turn'] })],
    isRunning: (id) => running.has(id),
    wake: vi.fn(async (g: InstalledGhost) => {
      running.add(installedGhostStoragePart(g));
    }),
    sendToGhost: (ghostId, payload) => {
      sent.push({ ghostId, payload });
    },
    now: () => 1_000,
    newHookId: () => `hook-${++hookSeq}`,
    resolveMessageHookContext: () => ({}),
    ...overrides,
  };
  return { gw: new GhostSubscriptionGateway(deps), sent, running, deps };
}

describe('subscriptionGateway owner boundary', () => {
  it('drops buffered events when the owner changes during wake', async () => {
    let releaseWake!: () => void;
    let ownerValid = true;
    const onInvalidated = vi.fn();
    const wake = vi.fn(() => new Promise<void>((resolve) => { releaseWake = resolve; }));
    const { gw, sent } = makeGateway({
      listGhosts: () => [ghost('a', { topics: ['activity'] })],
      wake,
      ownerScope: {
        capture: () => ({ ownerId: 'owner-a', generation: 1 }),
        isCurrent: () => ownerValid,
        isStable: () => ownerValid,
        onInvalidated,
      },
    });

    gw.publish('activity', 'did-thinking-start', { sessionId: 's1', blockId: 'b1' });
    await vi.waitFor(() => expect(wake).toHaveBeenCalledOnce());
    ownerValid = false;
    releaseWake();

    await vi.waitFor(() => expect(onInvalidated).toHaveBeenCalledWith('a'));
    expect(sent).toHaveLength(0);
  });
});

const TURN_DATA = { sessionId: 's1', agent: 'claude-code' };

// Unit regression: async discovery must preserve ordered delivery without a
// synchronous scan, and must not reuse another owner's pending discovery.
// Existing fan-out tests only exercise synchronous discovery / wake boundaries.
describe('asynchronous notification discovery', () => {
  // Unit performance regression: when recursive watching is unavailable, the
  // real index scans on each read. Preflight and delivery must share one read
  // for each lifecycle event, while the next event must still discover afresh.
  it.each(['created', 'archived', 'switched'] as const)('scans once per %s event without filesystem watchers', async (kind) => {
    const watch = vi.spyOn(fs, 'watch').mockImplementation(() => { throw new Error('watch unavailable'); });
    const subscriber = ghost('a', { topics: ['session'] });
    const scan = vi.fn(async () => [subscriber]);
    const index = new GhostNotificationIndex({ roots: () => [process.cwd()], scan });
    try {
      const { gw, sent, running } = makeGateway({ listGhostsAsync: () => index.read() });
      running.add('a');
      const { notifyGhostSessionEvent } = createSessionNotification({
        ghostOwnerScope: { capture: () => 1, isCurrent: () => true, isStable: () => true },
        getGhostSubscriptionGateway: () => gw,
        isGhostEligibleSession: async () => ({ outcome: 'eligible' }),
      });
      notifyGhostSessionEvent(kind, { sessionId: 'A' }, async () => true, () => {});
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(watch).toHaveBeenCalled();
      expect(sent).toHaveLength(1);
      expect(scan).toHaveBeenCalledTimes(1);
      notifyGhostSessionEvent(kind, { sessionId: 'B' }, async () => true, () => {});
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(sent).toHaveLength(2);
      expect(scan).toHaveBeenCalledTimes(2);
    } finally {
      index.dispose();
      watch.mockRestore();
    }
  });

  // Unit regression: an unreadable discovery root must not reserve a failed
  // focus, either when the same raw focus retries or when the user returns.
  it.each([false, true])('recovers after discovery fails (retry same focus: %s)', async (retrySameFocus) => {
    let failDiscovery = false;
    const subscriber = ghost('a', { topics: ['session'] });
    const { gw, sent, running } = makeGateway({
      listGhostsAsync: async () => {
        if (failDiscovery) throw new Error('receipt root temporarily unreadable');
        return [subscriber];
      },
    });
    running.add('a');
    const eligible = vi.fn(async () => ({ outcome: 'eligible' }));
    const { notifyGhostSessionEvent } = createSessionNotification({
      ghostOwnerScope: { capture: () => 1, isCurrent: () => true, isStable: () => true },
      getGhostSubscriptionGateway: () => gw,
      isGhostEligibleSession: eligible,
    });
    const tracker = createGhostPrimarySessionFocusTracker(
      async (id) => id,
      (sessionId, claim, releaseRaw) => notifyGhostSessionEvent('switched', { sessionId }, claim, releaseRaw),
    );
    tracker.note('A');
    await new Promise<void>((resolve) => setImmediate(resolve));
    failDiscovery = true;
    tracker.note('B');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sent).toHaveLength(1);
    expect(eligible).toHaveBeenCalledTimes(1);

    failDiscovery = false;
    if (retrySameFocus) {
      tracker.note('B');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(sent).toHaveLength(2);
    }
    tracker.note('A');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sent.map(({ payload }) => 'data' in payload ? payload.data : undefined)).toEqual(
      (retrySameFocus ? ['A', 'B', 'A'] : ['A', 'A']).map(sessionId => ({ sessionId })),
    );
  });

  // Unit regression (PR #8752): the gateway-only preflight tests did not cover
  // focus bookkeeping across an empty subscription set. A -> disabled B -> A
  // must deliver both A events through the production notification entry.
  it('advances focus without subscribers so re-enabling does not suppress a return', async () => {
    let enabled = true;
    const subscriber = ghost('a', { topics: ['session'] });
    const { gw, sent, running } = makeGateway({
      listGhostsAsync: async () => enabled ? [subscriber] : [],
    });
    running.add('a');
    const eligible = vi.fn(async () => ({ outcome: 'eligible' }));
    const { notifyGhostSessionEvent } = createSessionNotification({
      ghostOwnerScope: { capture: () => 1, isCurrent: () => true, isStable: () => true },
      getGhostSubscriptionGateway: () => gw,
      isGhostEligibleSession: eligible,
    });
    const tracker = createGhostPrimarySessionFocusTracker(
      async (id) => id,
      (sessionId, claim, releaseRaw) => notifyGhostSessionEvent('switched', { sessionId }, claim, releaseRaw),
    );
    tracker.note('A');
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    enabled = false;
    tracker.note('B');
    // Drain the async focus/notification chain without sleeping or assuming
    // how many Promise continuations the implementation uses.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(eligible).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);

    enabled = true;
    tracker.note('A');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sent.map(({ payload }) => 'data' in payload ? payload.data : undefined)).toEqual([
      { sessionId: 'A' }, { sessionId: 'A' },
    ]);
    expect(eligible).toHaveBeenCalledTimes(2);
  });

  it('preflights the requested topic without waking unrelated or disabled plugins', async () => {
    const { gw, deps } = makeGateway({ listGhostsAsync: async () => [
      ghost('idle', { topics: ['session'] }), ghost('off', { topics: ['turn'] }, false),
      ghost('hooks', { hooks: ['will-user-message'] }),
    ] });
    await expect(gw.preparePublish('session')).resolves.toEqual(expect.any(Function));
    await expect(gw.preparePublish('turn')).resolves.toBeNull();
    expect(deps.wake).not.toHaveBeenCalled();
  });

  // Prepared candidates are discovery hints, never cached authorization.
  it.each(['approval', 'disabled', 'topic', 'owner'] as const)('rechecks %s after preparing an event', async (change) => {
    let owner = 1;
    const candidate = { ...ghost('a', { topics: ['session'] }), approval: { state: 'approved' as const, revision: 'old' } };
    let live = candidate;
    const { gw, sent, running, deps } = makeGateway({
      listGhostsAsync: async () => [candidate],
      findGhostForDelivery: () => live,
      ownerScope: { capture: () => owner, isCurrent: stamp => stamp === owner, isStable: () => true },
    });
    running.add('a');
    const publish = await gw.preparePublish('session');
    expect(publish).not.toBeNull();
    if (change === 'approval') live = { ...candidate, approval: { state: 'approved', revision: 'new' } };
    if (change === 'disabled') live = { ...candidate, enabled: false };
    if (change === 'topic') live = { ...candidate, manifest: { ...candidate.manifest, subscribe: { topics: ['turn'] } } };
    if (change === 'owner') owner++;
    publish?.('did-session-switched', { sessionId: 'A' });
    expect(sent).toHaveLength(0);
    expect(deps.wake).not.toHaveBeenCalled();
  });

  it('rejects an indexed subscriber after its approval was replaced without refreshing the index', async () => {
    const candidate = { ...ghost('a', { topics: ['turn'] }), approval: { state: 'approved' as const, revision: 'old' } };
    const { gw, sent, deps } = makeGateway({
      listGhostsAsync: async () => [candidate],
      findGhostForDelivery: () => ({ ...candidate, approval: { state: 'approved', revision: 'new' } }),
    });
    gw.publish('turn', 'did-turn-start', TURN_DATA);
    await Promise.resolve();
    await Promise.resolve();
    expect(sent).toEqual([]);
    expect(deps.wake).not.toHaveBeenCalled();
  });

  it('shares an in-flight scan, delivers in order and refreshes the next burst', async () => {
    let resolve!: (ghosts: InstalledGhost[]) => void;
    const pending = new Promise<InstalledGhost[]>((done) => { resolve = done; });
    const listGhosts = vi.fn(() => { throw new Error('synchronous scan'); });
    const listGhostsAsync = vi.fn(() => pending);
    const subscriber = ghost('a', { topics: ['turn'] });
    const { gw, sent, running } = makeGateway({ listGhosts, listGhostsAsync });
    running.add('a');
    gw.publish('turn', 'did-turn-start', TURN_DATA);
    gw.publish('turn', 'did-turn-end', { ...TURN_DATA, durationMs: 5, endReason: 'completed' });
    expect(sent).toEqual([]);
    expect(listGhostsAsync).toHaveBeenCalledOnce();
    resolve([subscriber]);
    await vi.waitFor(() => expect(sent.map(({ payload }) => payload.name)).toEqual(['did-turn-start', 'did-turn-end']));
    gw.publish('turn', 'did-turn-start', TURN_DATA);
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    expect(listGhostsAsync).toHaveBeenCalledTimes(2);
    expect(listGhosts).not.toHaveBeenCalled();
  });

  it('starts fresh discovery after owner changes while an old scan is pending', async () => {
    let owner = 1;
    const releases: Array<(ghosts: InstalledGhost[]) => void> = [];
    const { gw, sent, running } = makeGateway({
      listGhostsAsync: () => new Promise((resolve) => { releases.push(resolve); }),
      ownerScope: { capture: () => owner, isCurrent: (stamp) => stamp === owner, isStable: () => true },
    });
    running.add('a');
    gw.publish('turn', 'did-turn-start', { ...TURN_DATA, sessionId: 'old' });
    owner++;
    gw.publish('turn', 'did-turn-start', { ...TURN_DATA, sessionId: 'new' });
    expect(releases).toHaveLength(2);
    releases[0]!([ghost('a', { topics: ['turn'] })]);
    releases[1]!([ghost('a', { topics: ['turn'] })]);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.payload).toMatchObject({ data: { sessionId: 'new' } });
  });

  it('does not deliver when the subscriber was disabled during discovery', async () => {
    const subscriber = ghost('a', { topics: ['turn'] });
    const { gw, sent, running } = makeGateway({
      listGhostsAsync: async () => [subscriber],
      findGhostForDelivery: () => ({ ...subscriber, enabled: false }),
    });
    running.add('a');
    gw.publish('turn', 'did-turn-start', TURN_DATA);
    await Promise.resolve();
    await Promise.resolve();
    expect(sent).toEqual([]);
  });
});

describe('did- 旁听扇出', () => {
  it('does not deliver an old buffered event after its physical key has been reused', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const { gw, sent, running } = makeGateway({ wake: () => pending });
    gw.publish('turn', 'did-turn-start', TURN_DATA);
    gw.dropGhost('a');
    running.add('a');
    release();
    await pending;
    await Promise.resolve();
    expect(sent).toHaveLength(0);
    gw.publish('turn', 'did-turn-start', TURN_DATA);
    expect(sent).toHaveLength(1);
    expect((sent[0]!.payload as { seq: number }).seq).toBe(1);
  });
  it('isolates same-name subscriber queues and never sends organization events to root', () => {
    const root = ghost('helper', undefined);
    const organization = { ...ghost('helper', { topics: ['turn'] }), namespace: 'acme', dir: '/fake/_ns/acme/helper' };
    const { gw, sent, running } = makeGateway({ listGhosts: () => [root, organization] });
    running.add('helper');
    running.add('_ns__acme__helper');
    gw.publish('turn', 'did-turn-start', TURN_DATA);
    expect(sent.map((event) => event.ghostId)).toEqual(['_ns__acme__helper']);
    root.manifest.subscribe = { topics: ['turn'] };
    gw.publish('turn', 'did-turn-start', TURN_DATA);
    expect(sent.map((event) => [event.ghostId, (event.payload as { seq: number }).seq])).toEqual([
      ['_ns__acme__helper', 1], ['helper', 1], ['_ns__acme__helper', 2],
    ]);
  });

  it('只投声明了该 topic 的启用意识;seq 单调', async () => {
    const { gw, sent, running } = makeGateway({
      listGhosts: () => [
        ghost('a', { topics: ['turn'] }),
        ghost('b', { topics: ['session'] }),
        ghost('c', { topics: ['turn'] }, false), // 停用
        ghost('d', undefined), // 有槽无详单 = 零事件
      ],
    });
    running.add('a');
    running.add('b');
    gw.publish('turn', 'did-turn-start', TURN_DATA);
    gw.publish('turn', 'did-turn-end', { ...TURN_DATA, durationMs: 5, endReason: 'completed' });
    gw.publish('activity', 'did-thinking-start', { sessionId: 's1', blockId: 'ignored' });
    expect(sent.map((s) => s.ghostId)).toEqual(['a', 'a']);
    expect(sent.map((s) => (s.payload as { seq: number }).seq)).toEqual([1, 2]);
  });

  it('activity topic 复用同一扇出/seq/buffer/wake 管道', async () => {
    const { gw, sent, running, deps } = makeGateway({
      listGhosts: () => [ghost('a', { topics: ['activity'] })],
    });
    gw.publish('activity', 'did-thinking-start', { sessionId: 's1', blockId: 'b1' });
    expect(sent).toHaveLength(0);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(deps.wake).toHaveBeenCalledOnce();
    expect(sent[0]?.payload).toMatchObject({
      topic: 'activity',
      name: 'did-thinking-start',
      seq: 1,
      data: { sessionId: 's1', blockId: 'b1' },
    });
    running.add('a');
    gw.publish('activity', 'did-thinking-end', { sessionId: 's1', blockId: 'b1' });
    expect(sent[1]?.payload).toMatchObject({ topic: 'activity', seq: 2 });
  });

  it('熄灯缓冲:事件触发唤醒,醒后按序补投', async () => {
    const { gw, sent, deps } = makeGateway();
    gw.publish('turn', 'did-turn-start', TURN_DATA);
    gw.publish('turn', 'did-turn-end', { ...TURN_DATA, durationMs: 5, endReason: 'completed' });
    expect(sent).toHaveLength(0);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(deps.wake).toHaveBeenCalledTimes(1); // 唤醒去重
    expect(sent.map((s) => (s.payload as { name: string }).name)).toEqual([
      'did-turn-start',
      'did-turn-end',
    ]);
  });

  it('补投首次唤醒 flush 期间新入队的终止事件', async () => {
    const delivered: GhostPipeEventPush[] = [];
    let gateway!: GhostSubscriptionGateway;
    const created = makeGateway({
      sendToGhost: (_ghostId, payload) => {
        delivered.push(payload);
        if ((payload as { name?: string }).name === 'did-turn-start') {
          queueMicrotask(() => {
            gateway.publish('turn', 'did-turn-end', {
              ...TURN_DATA,
              durationMs: 5,
              endReason: 'completed',
            });
          });
        }
      },
    });
    gateway = created.gw;

    gateway.publish('turn', 'did-turn-start', TURN_DATA);

    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    expect(delivered.map((payload) => (payload as { name: string }).name)).toEqual([
      'did-turn-start',
      'did-turn-end',
    ]);
  });

  it('缓冲溢出丢最旧,dropped 计数随补投首条带出', async () => {
    const running = new Set<string>();
    const wake = vi.fn(async () => {}); // 先唤不醒(不置 running):纯堆缓冲
    const { gw, sent } = makeGateway({ wake, isRunning: (id) => running.has(id) });
    for (let i = 0; i < GHOST_SUB_QUEUE_MAX + 3; i++) {
      gw.publish('turn', 'did-turn-start', TURN_DATA);
    }
    // 让首次唤醒(失败:isRunning 仍 false)彻底收尾,waking 标记复位。
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toHaveLength(0);
    running.add('a');
    gw.publish('turn', 'did-turn-start', TURN_DATA); // 第 104 条:再溢出(dropped=4)并触发补投
    await vi.waitFor(() => expect(sent).toHaveLength(GHOST_SUB_QUEUE_MAX));
    expect((sent[0].payload as { dropped?: number }).dropped).toBe(4);
    expect((sent[1].payload as { dropped?: number }).dropped).toBeUndefined();
    // 补投保序:seq 严格递增
    const seqs = sent.map((s) => (s.payload as { seq: number }).seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  });
});

describe('GhostActivityTracker', () => {
  /** 出网关的标识都是投影值(见 ghostActivityId);断言用同一个投影算,不写死哈希。 */
  const aid = (upstreamId: string) => ghostActivityId('s1', upstreamId);

  it('按 thinking blockId 边界只发元数据,不发正文', () => {
    const events: Array<{ name: string; data: unknown }> = [];
    const tracker = new GhostActivityTracker({
      sessionId: 's1',
      sink: { activity: (name, data) => events.push({ name, data }) },
    });
    tracker.beginTurn();
    tracker.handleEvent({ type: 'thinking', data: { stage: 'start', blockId: 'b1' } });
    tracker.handleEvent({ type: 'thinking', data: { stage: 'delta', blockId: 'b1', text: 'secret reasoning' } });
    tracker.handleEvent({ type: 'thinking', data: { stage: 'final', blockId: 'b1', text: 'secret reasoning' } });
    tracker.handleEvent({ type: 'thinking', data: { stage: 'final', blockId: 'b1', text: 'duplicate' } });
    expect(events).toEqual([
      { name: 'did-thinking-start', data: { sessionId: 's1', blockId: aid('b1') } },
      { name: 'did-thinking-end', data: { sessionId: 's1', blockId: aid('b1') } },
    ]);
    expect(events.some((event) => JSON.stringify(event).includes('secret reasoning'))).toBe(false);
    // 上游原值不外泄:投影后与 'b1' 不同(sessionId 保持明文,它是跨 topic 关联键)。
    expect(events.some((event) => JSON.stringify(event).includes('"b1"'))).toBe(false);
  });

  it('approval 与 user-input 生命周期分别映射, finishAll 给所有在场请求兜底结束', () => {
    const names: string[] = [];
    const tracker = new GhostActivityTracker({
      sessionId: 's1',
      sink: { activity: (name) => names.push(name) },
    });
    tracker.beginTurn();
    tracker.startInteraction('permission', 'p1');
    tracker.startInteraction('plan_review', 'p2');
    tracker.startInteraction('ask_user_question', 'q1');
    // 三个请求同时在场:开始阶段只有 start,谁都不被提前收口。
    expect(names).toEqual([
      'did-approval-start',
      'did-approval-start',
      'did-user-input-start',
    ]);
    // 回合收口不碰审批(用户可能还在批),只有会话级 finishAll 才兜底。
    tracker.finishTurn();
    expect(names).toHaveLength(3);
    tracker.finishAll();
    expect(names.slice(3)).toEqual([
      'did-approval-end',
      'did-approval-end',
      'did-user-input-end',
    ]);
  });

  it('codex 计划审批在回合终态之后开始也能完整配对', () => {
    const events: Array<{ name: string; requestId: unknown }> = [];
    const tracker = new GhostActivityTracker({
      sessionId: 's1',
      sink: {
        activity: (name, data) =>
          events.push({ name, requestId: (data as { requestId?: unknown }).requestId }),
      },
    });
    // codex 计划模式真实时序:计划 turn 的 done 先入队被消费(turn 收口),
    // runPlanReviewFlow 之后才发起 plan_review。
    tracker.beginTurn();
    tracker.finishTurn();
    tracker.startInteraction('plan_review', 'plan-1');
    // 回合已收口也必须发 start:否则插件根本不知道用户正在批计划。
    expect(events).toEqual([{ name: 'did-approval-start', requestId: aid('plan-1') }]);
    // 期间新回合开始也不能把仍在等的审批抹掉(修订 turn 由审批结果触发)。
    tracker.beginTurn();
    expect(events).toHaveLength(1);
    tracker.endInteraction('plan_review', 'plan-1');
    expect(events).toEqual([
      { name: 'did-approval-start', requestId: aid('plan-1') },
      { name: 'did-approval-end', requestId: aid('plan-1') },
    ]);
  });

  it('并发审批按 requestId 各自配对:先结束的不抹掉仍在等的', () => {
    const events: Array<{ name: string; requestId: unknown }> = [];
    const tracker = new GhostActivityTracker({
      sessionId: 's1',
      sink: {
        activity: (name, data) =>
          events.push({ name, requestId: (data as { requestId?: unknown }).requestId }),
      },
    });
    tracker.beginTurn();
    tracker.startInteraction('permission', 'a');
    tracker.startInteraction('permission', 'b');
    tracker.startInteraction('permission', 'b'); // 同 id 重复进入不重发 start
    tracker.endInteraction('permission', 'b');
    // b 已收口而 a 仍在等:此刻绝不能出现 a 的 end。
    expect(events).toEqual([
      { name: 'did-approval-start', requestId: aid('a') },
      { name: 'did-approval-start', requestId: aid('b') },
      { name: 'did-approval-end', requestId: aid('b') },
    ]);
    tracker.endInteraction('permission', 'b'); // 已收口不重发 end
    tracker.endInteraction('permission', 'a');
    expect(events).toEqual([
      { name: 'did-approval-start', requestId: aid('a') },
      { name: 'did-approval-start', requestId: aid('b') },
      { name: 'did-approval-end', requestId: aid('b') },
      { name: 'did-approval-end', requestId: aid('a') },
    ]);
    // 全部收口后 finishTurn 不再补发。
    tracker.finishTurn();
    expect(events).toHaveLength(4);
  });
});

describe('will- 拦截', () => {
  it.each(['will-user-message', 'will-assistant-message'] as const)('wakes and routes %s only to its selected organization instance', async (hook) => {
    const root = ghost('helper', undefined);
    const org = { ...ghost('helper', { hooks: [hook] }), namespace: 'acme', dir: '/fake/_ns/acme/helper' };
    const { gw, sent, running } = makeGateway({ listGhosts: () => [root, org] });
    const screening = hook === 'will-user-message'
      ? gw.screenUserMessage({ sessionId: 's', text: 'input' })
      : gw.screenAssistantMessage({ sessionId: 's', text: 'input' });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(running).toEqual(new Set(['_ns__acme__helper']));
    expect(sent[0]!.ghostId).toBe('_ns__acme__helper');
    const hookId = (sent[0]!.payload as unknown as { hookId: string }).hookId;
    gw.handleVerdict('helper', { type: 'event-verdict', hookId, action: 'rewrite', text: 'wrong instance' });
    gw.handleVerdict('_ns__acme__helper', { type: 'event-verdict', hookId, action: 'rewrite', text: 'organization' });
    expect(await screening).toMatchObject({ action: 'rewrite', ghostId: '_ns__acme__helper', text: 'organization' });
  });
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const HOOK_GHOSTS = [
    ghost('h1', { hooks: ['will-user-message'] }),
    ghost('h2', { hooks: ['will-user-message'] }),
  ];

  it('串行短路:h1 block 即返回,h2 不被询问;reason 截断 200', async () => {
    const { gw, sent, running } = makeGateway({ listGhosts: () => HOOK_GHOSTS });
    running.add('h1').add('h2');
    const p = gw.screenUserMessage({ sessionId: 's1', text: '敏感话' });
    expect(sent).toHaveLength(1);
    const hookId = (sent[0].payload as { hookId: string }).hookId;
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId,
      action: 'block',
      reason: 'x'.repeat(500),
    });
    const r = await p;
    expect(r).toMatchObject({ action: 'block', ghostId: 'h1', ghostName: '意识h1' });
    if (r.action === 'block') expect(r.reason).toHaveLength(200);
    expect(sent).toHaveLength(1);
  });

  it('allow 继续问下一个;全 allow 放行', async () => {
    const context = { model: 'gpt-5.6' };
    const { gw, sent, running } = makeGateway({
      listGhosts: () => HOOK_GHOSTS,
      resolveMessageHookContext: () => context,
    });
    running.add('h1').add('h2');
    const p = gw.screenUserMessage({ sessionId: 's1', text: 'hi' });
    expect(sent[0]?.payload).toMatchObject({ name: 'will-user-message', data: context });
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'allow',
    });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    const secondData = (sent[1]?.payload as { data: Record<string, unknown> }).data;
    expect(secondData).toEqual({ sessionId: 's1', text: 'hi', model: 'gpt-5.6' });
    gw.handleVerdict('h2', {
      type: 'event-verdict',
      hookId: (sent[1].payload as { hookId: string }).hookId,
      action: 'allow',
    });
    expect(await p).toEqual({ action: 'allow' });
  });

  it('rewrite:改写正文放行,返回改写版 + 署名', async () => {
    const { gw, sent, running } = makeGateway({ listGhosts: () => [HOOK_GHOSTS[0]] });
    running.add('h1');
    const p = gw.screenUserMessage({ sessionId: 's1', text: '原始问题' });
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'rewrite',
      text: '优化后的问题',
    });
    expect(await p).toEqual({
      action: 'rewrite',
      ghostId: 'h1',
      ghostName: '意识h1',
      text: '优化后的问题',
    });
  });

  it('链式变换:前一个 rewrite 的输出是后一个的输入;末个署名生效', async () => {
    const { gw, sent, running } = makeGateway({ listGhosts: () => HOOK_GHOSTS });
    running.add('h1').add('h2');
    const p = gw.screenUserMessage({ sessionId: 's1', text: 'a' });
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'rewrite',
      text: 'ab',
    });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    // h2 收到的是 h1 改写后的文本
    expect((sent[1].payload as { data: { text: string } }).data.text).toBe('ab');
    gw.handleVerdict('h2', {
      type: 'event-verdict',
      hookId: (sent[1].payload as { hookId: string }).hookId,
      action: 'rewrite',
      text: 'abc',
    });
    expect(await p).toEqual({ action: 'rewrite', ghostId: 'h2', ghostName: '意识h2', text: 'abc' });
  });

  it('rewrite 后遇 block:block 短路,不再当改写', async () => {
    const { gw, sent, running } = makeGateway({ listGhosts: () => HOOK_GHOSTS });
    running.add('h1').add('h2');
    const p = gw.screenUserMessage({ sessionId: 's1', text: 'x' });
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'rewrite',
      text: 'x-opt',
    });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    gw.handleVerdict('h2', {
      type: 'event-verdict',
      hookId: (sent[1].payload as { hookId: string }).hookId,
      action: 'block',
      reason: '不行',
    });
    expect(await p).toMatchObject({ action: 'block', ghostId: 'h2' });
  });

  it('空改写 / 改写等于原文:忽略,按 allow', async () => {
    const { gw, sent, running } = makeGateway({ listGhosts: () => [HOOK_GHOSTS[0]] });
    running.add('h1');
    const p = gw.screenUserMessage({ sessionId: 's1', text: '原文' });
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'rewrite',
      text: '   ', // 空白 → trim 后为空,忽略
    });
    expect(await p).toEqual({ action: 'allow' });
  });

  it('超时 fail-open;连续 3 次熔断降级且不再询问', async () => {
    const fused: string[] = [];
    const { gw, sent, running } = makeGateway({
      listGhosts: () => [HOOK_GHOSTS[0]],
      onHookFused: (g) => fused.push(g.manifest.id),
    });
    running.add('h1');
    for (let i = 0; i < 3; i++) {
      const p = gw.screenUserMessage({ sessionId: 's1', text: 'hi' });
      await vi.advanceTimersByTimeAsync(GHOST_HOOK_TIMEOUT_MS + 10);
      expect(await p).toEqual({ action: 'allow' });
    }
    expect(fused).toEqual(['h1']); // 只触发一次
    expect(sent).toHaveLength(3);
    // 熔断后不再询问,直接放行
    expect(await gw.screenUserMessage({ sessionId: 's1', text: 'hi' })).toEqual({
      action: 'allow',
    });
    expect(sent).toHaveLength(3);
  });

  it('无匹配钩子时不读取上下文', async () => {
    const resolveMessageHookContext = vi.fn(() => ({ model: 'gpt-5.6' }));
    const { gw } = makeGateway({ listGhosts: () => [], resolveMessageHookContext });
    expect(await gw.screenUserMessage({ sessionId: 's1', text: 'hi' })).toEqual({ action: 'allow' });
    expect(resolveMessageHookContext).not.toHaveBeenCalled();
  });

  it('同轮插话使用运行中会话的模型快照', async () => {
    const resolveMessageHookContext = vi.fn(() => ({ model: 'next-model' }));
    const { gw, sent, running } = makeGateway({
      listGhosts: () => [HOOK_GHOSTS[0]],
      resolveMessageHookContext,
    });
    running.add('h1');
    const p = withGhostUserHookModel('live-model', () =>
      gw.screenUserMessage({ sessionId: 's1', text: 'steer' }),
    );
    expect(sent[0]?.payload).toMatchObject({ data: { model: 'live-model' } });
    expect(resolveMessageHookContext).not.toHaveBeenCalled();
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'allow',
    });
    expect(await p).toEqual({ action: 'allow' });
  });

  it('排队轮次使用入队时捕获的模型', () => {
    expect(resolveGhostUserHookModel(false, 'new-selection', 'queued-model')).toBe('queued-model');
    expect(resolveGhostUserHookModel(true, 'live-model', 'queued-model')).toBe('live-model');
  });

  it('verdict 归属校验:冒名/未知 hookId 静默丢;迟到 verdict 无副作用', async () => {
    const { gw, sent, running } = makeGateway({ listGhosts: () => [HOOK_GHOSTS[0]] });
    running.add('h1');
    const p = gw.screenUserMessage({ sessionId: 's1', text: 'hi' });
    const hookId = (sent[0].payload as { hookId: string }).hookId;
    gw.handleVerdict('h2', { type: 'event-verdict', hookId, action: 'block' }); // 冒名
    gw.handleVerdict('h1', { type: 'event-verdict', hookId: 'nope', action: 'block' }); // 未知
    gw.handleVerdict('h1', { type: 'event-verdict', hookId, action: 'allow' }); // 真裁决
    expect(await p).toEqual({ action: 'allow' });
    gw.handleVerdict('h1', { type: 'event-verdict', hookId, action: 'block' }); // 迟到
  });

  it('wake 挂死(load 永不完成):超时后终止投递续体,不卡发送', async () => {
    const { gw, sent } = makeGateway({
      listGhosts: () => [HOOK_GHOSTS[0]],
      isRunning: () => false,
      wake: vi.fn(() => new Promise<never>(() => {})), // 永不 settle
    });
    const p = gw.screenUserMessage({ sessionId: 's1', text: 'hi' });
    await vi.advanceTimersByTimeAsync(GHOST_HOOK_TIMEOUT_MS + 10);
    expect(await p).toEqual({ action: 'allow' });
    expect(sent).toEqual([]);
  });

  it('入口钩子的唤醒与裁决共享同一个整体超时', async () => {
    let finishWake!: () => void;
    const wake = vi.fn(() => new Promise<void>((resolve) => {
      finishWake = resolve;
    }));
    const { gw, sent } = makeGateway({
      listGhosts: () => [HOOK_GHOSTS[0]],
      isRunning: () => false,
      wake,
    });
    const p = gw.screenUserMessage({ sessionId: 's1', text: 'hi' });
    await vi.advanceTimersByTimeAsync(GHOST_HOOK_TIMEOUT_MS - 100);
    finishWake();
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    await vi.advanceTimersByTimeAsync(200);
    expect(await p).toEqual({ action: 'allow' });
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'block',
    });
  });

  it('上下文读取挂死:无上下文投递后仍受整体超时约束', async () => {
    const { gw, sent, running } = makeGateway({
      listGhosts: () => [HOOK_GHOSTS[0]],
      resolveMessageHookContext: () => new Promise<never>(() => {}),
    });
    running.add('h1');
    const p = gw.screenUserMessage({ sessionId: 's1', text: 'hi' });
    await vi.advanceTimersByTimeAsync(GHOST_HOOK_TIMEOUT_MS / 2);
    expect((sent[0].payload as { data: unknown }).data).toEqual({ sessionId: 's1', text: 'hi' });
    const hookId = (sent[0].payload as { hookId: string }).hookId;
    await vi.advanceTimersByTimeAsync(GHOST_HOOK_TIMEOUT_MS / 2 + 1);
    expect(await p).toEqual({ action: 'allow' });
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId,
      action: 'block',
    });
  });

  it('投递失败计入熔断并放行;成功裁决清零失败计数', async () => {
    let failNext = true;
    const { gw, sent, running } = makeGateway({
      listGhosts: () => [HOOK_GHOSTS[0]],
      sendToGhost: (ghostId, payload) => {
        if (failNext) throw new Error('pipe down');
        sent.push({ ghostId, payload });
      },
    });
    running.add('h1');
    expect(await gw.screenUserMessage({ sessionId: 's1', text: 'hi' })).toEqual({
      action: 'allow',
    });
    failNext = false;
    const p = gw.screenUserMessage({ sessionId: 's1', text: 'hi' });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'allow',
    });
    expect(await p).toEqual({ action: 'allow' });
  });
});

describe('will-assistant-message 出口钩子拦截(screenAssistantMessage)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const OUT_GHOSTS = [
    ghost('h1', { hooks: ['will-assistant-message'] }),
    ghost('h2', { hooks: ['will-assistant-message'] }),
  ];

  it('使用本轮模型快照而不是下一轮选择', async () => {
    const resolveMessageHookContext = vi.fn(() => ({ model: 'next-model' }));
    const { gw, sent, running } = makeGateway({
      listGhosts: () => OUT_GHOSTS,
      resolveMessageHookContext,
    });
    running.add('h1').add('h2');
    const p = withGhostAssistantHookModel(Promise.resolve('claude-opus-5'), () =>
      gw.screenAssistantMessage({ sessionId: 's1', text: 'AI 回复' }),
    );
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.payload).toMatchObject({ data: { model: 'claude-opus-5' } });
    expect(resolveMessageHookContext).not.toHaveBeenCalled();
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'allow',
    });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    gw.handleVerdict('h2', {
      type: 'event-verdict',
      hookId: (sent[1].payload as { hookId: string }).hookId,
      action: 'allow',
    });
    expect(await p).toEqual({ action: 'allow' });
    // 下发的事件名是出口钩子名。
    expect((sent[0].payload as { name: string }).name).toBe('will-assistant-message');
  });

  it('出口钩子按自身预算等待较慢的本轮模型快照', async () => {
    let resolveModel!: (model: string) => void;
    const model = new Promise<string>((resolve) => {
      resolveModel = resolve;
    });
    const { gw, sent, running } = makeGateway({ listGhosts: () => [OUT_GHOSTS[0]] });
    running.add('h1');
    const p = withGhostAssistantHookModel(model, () =>
      gw.screenAssistantMessage({ sessionId: 's1', text: 'AI 回复' }),
    );

    await vi.advanceTimersByTimeAsync(GHOST_HOOK_TIMEOUT_MS);
    expect(sent).toHaveLength(0);
    resolveModel('claude-opus-5');
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.payload).toMatchObject({ data: { model: 'claude-opus-5' } });
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'allow',
    });
    expect(await p).toEqual({ action: 'allow' });
  });

  it('rewrite 链式叠加:h2 看到 h1 改写后的文本,末个署名', async () => {
    const { gw, sent, running } = makeGateway({ listGhosts: () => OUT_GHOSTS });
    running.add('h1').add('h2');
    const p = gw.screenAssistantMessage({ sessionId: 's1', text: 'a' });
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'rewrite',
      text: 'ab',
    });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    // h2 收到的输入 = h1 改写后的 'ab'。
    expect((sent[1].payload as { data: { text: string } }).data.text).toBe('ab');
    gw.handleVerdict('h2', {
      type: 'event-verdict',
      hookId: (sent[1].payload as { hookId: string }).hookId,
      action: 'rewrite',
      text: 'abc',
    });
    expect(await p).toEqual({ action: 'rewrite', ghostId: 'h2', ghostName: '意识h2', text: 'abc' });
  });

  it('render 最后一个胜出;text 带出链式 rewrite 后的权威正文', async () => {
    const { gw, sent, running } = makeGateway({ listGhosts: () => OUT_GHOSTS });
    running.add('h1').add('h2');
    const p = gw.screenAssistantMessage({ sessionId: 's1', text: '原文' });
    // h1 rewrite 改文本。
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'rewrite',
      text: '润色版',
    });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    // h2 render 自绘卡。
    gw.handleVerdict('h2', {
      type: 'event-verdict',
      hookId: (sent[1].payload as { hookId: string }).hookId,
      action: 'render',
      html: '<div>卡片</div>',
      height: 180,
    });
    const r = await p;
    expect(r).toEqual({
      action: 'render',
      ghostId: 'h2',
      ghostName: '意识h2',
      html: '<div>卡片</div>',
      height: 180,
      text: '润色版', // render 仍带出权威正文(供落库 + 查看原文)
    });
  });

  it('block 对出口钩子非法 → 略过按 allow(不短路)', async () => {
    const { gw, sent, running } = makeGateway({ listGhosts: () => OUT_GHOSTS });
    running.add('h1').add('h2');
    const p = gw.screenAssistantMessage({ sessionId: 's1', text: 'x' });
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'block',
      reason: '试图拦截',
    });
    // block 未短路:仍问 h2。
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    gw.handleVerdict('h2', {
      type: 'event-verdict',
      hookId: (sent[1].payload as { hookId: string }).hookId,
      action: 'allow',
    });
    expect(await p).toEqual({ action: 'allow' });
  });

  it('空 render / 空 rewrite 被忽略', async () => {
    const { gw, sent, running } = makeGateway({ listGhosts: () => [OUT_GHOSTS[0]] });
    running.add('h1');
    const p = gw.screenAssistantMessage({ sessionId: 's1', text: '原文' });
    gw.handleVerdict('h1', {
      type: 'event-verdict',
      hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'render',
      html: '   ', // 空白 html:忽略
    });
    expect(await p).toEqual({ action: 'allow' });
  });

  it('超时 fail-open 用 5 分钟窗口(入口 3s 不会误触发)', async () => {
    const { gw, running } = makeGateway({ listGhosts: () => [OUT_GHOSTS[0]] });
    running.add('h1');
    const p = gw.screenAssistantMessage({ sessionId: 's1', text: 'hi' });
    // 推进 3s(入口钩子超时):出口钩子还没超时,仍在等。
    await vi.advanceTimersByTimeAsync(GHOST_HOOK_TIMEOUT_MS + 10);
    let settled = false;
    void p.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    // 推进到 5 分钟:超时 fail-open。
    await vi.advanceTimersByTimeAsync(GHOST_ASSISTANT_HOOK_TIMEOUT_MS);
    expect(await p).toEqual({ action: 'allow' });
  });
});

describe('isGhostEligibleSessionRow(订阅投递资格行级判定)', () => {
  it('desktop / shared 主会话放行;IM / 自动化 / orca 排除', () => {
    // 用户主会话:亲手建的 + 分享导入的(2026-07-13 实撞:shared 曾被误排除)。
    expect(isGhostEligibleSessionRow({ source: 'desktop', orcaRole: null })).toBe(true);
    expect(isGhostEligibleSessionRow({ source: 'shared', orcaRole: null })).toBe(true);
    // 代理序列化可能把 NULL 变 undefined:同样放行。
    expect(isGhostEligibleSessionRow({ source: 'desktop', orcaRole: undefined })).toBe(true);
    // IM 机器人渠道 / 本机自动化:噪音,排除。
    for (const source of ['feishu', 'slack', 'discord', 'scheduler', 'learn']) {
      expect(isGhostEligibleSessionRow({ source, orcaRole: null }), source).toBe(false);
    }
    // Orca 协同(lead/worker)排除。
    expect(isGhostEligibleSessionRow({ source: 'desktop', orcaRole: 'lead' })).toBe(false);
    expect(isGhostEligibleSessionRow({ source: 'shared', orcaRole: 'worker' })).toBe(false);
  });
});

describe('createGhostSessionFocusTracker(did-session-switched 去重)', () => {
  it('真变化才发;连续同 id 不重发', () => {
    const notify = vi.fn();
    const tracker = createGhostSessionFocusTracker(notify);
    tracker.note('s1');
    tracker.note('s1'); // 路由重渲同 id:不重发
    tracker.note('s2');
    expect(notify.mock.calls).toEqual([['s1'], ['s2']]);
  });

  it('切去非会话页(null)只清位不发;切走再切回算新切换照发', () => {
    const notify = vi.fn();
    const tracker = createGhostSessionFocusTracker(notify);
    tracker.note(null); // 启动落在非会话页:不发
    tracker.note('s1');
    tracker.note(null); // 切去设置页等:不发
    tracker.note(null); // 重复 null:不发
    tracker.note('s1'); // 切回:算一次新切换
    expect(notify.mock.calls).toEqual([['s1'], ['s1']]);
  });
});

describe('GhostTurnTranslator(status/done/error → did-turn-*)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function makeTranslator(nowRef: { t: number }) {
    const starts: unknown[] = [];
    const ends: unknown[] = [];
    const tr = new GhostTurnTranslator({
      sessionId: 's1',
      agent: 'claude-code',
      model: 'opus',
      now: () => nowRef.t,
      graceMs: 500,
      sink: {
        turnStart: (d) => starts.push(d),
        turnEnd: (d) => ends.push(d),
      },
    });
    return { tr, starts, ends };
  }

  it('真实事件序(status false 先于 done):正常完成不误报 interrupted,usage 保住', () => {
    const nowRef = { t: 100 };
    const { tr, starts, ends } = makeTranslator(nowRef);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    expect(starts).toEqual([{ sessionId: 's1', agent: 'claude-code', model: 'opus' }]);
    nowRef.t = 2_600;
    // 两个 agent 的 translator 都是先推 status(false) 再推 done——宽限窗内
    // 的 done 定性为 completed,时长按 status(false) 时刻算。
    tr.handleEvent({ type: 'status', data: { isRunning: false } });
    expect(ends).toHaveLength(0); // 未定性,不出事件
    nowRef.t = 2_610;
    tr.handleEvent({
      type: 'done',
      data: { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 7 } },
    });
    expect(ends).toEqual([
      {
        sessionId: 's1',
        agent: 'claude-code',
        model: 'opus',
        durationMs: 2_500,
        endReason: 'completed',
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 7 },
      },
    ]);
    // 宽限定时器已取消,到期不再补发 interrupted
    vi.advanceTimersByTime(1_000);
    expect(ends).toHaveLength(1);
  });

  it('claimed SDK boundaries keep one plugin turn open and accumulate usage', () => {
    const nowRef = { t: 0 };
    const { tr, starts, ends } = makeTranslator(nowRef);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });

    nowRef.t = 300;
    tr.handleEvent({
      type: 'status',
      data: { status: 'Done', isRunning: false },
      turnContinuationId: 7,
    });
    tr.handleEvent({
      type: 'done',
      data: { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 4 } },
      turnContinuationId: 7,
    });
    expect(starts).toHaveLength(1);
    expect(ends).toHaveLength(0);

    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    expect(starts).toHaveLength(1);
    nowRef.t = 900;
    tr.handleEvent({ type: 'status', data: { status: 'Done', isRunning: false } });
    tr.handleEvent({
      type: 'done',
      data: { usage: { input_tokens: 3, output_tokens: 2, cache_creation_input_tokens: 6 } },
    });

    expect(ends).toEqual([
      {
        sessionId: 's1',
        agent: 'claude-code',
        model: 'opus',
        durationMs: 900,
        endReason: 'completed',
        usage: {
          inputTokens: 13,
          outputTokens: 7,
          cacheReadTokens: 4,
          cacheCreationTokens: 6,
        },
      },
    ]);
  });

  it('does not emit an empty usage object for zero-value continuation segments', () => {
    const nowRef = { t: 0 };
    const { tr, ends } = makeTranslator(nowRef);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    tr.handleEvent({
      type: 'done',
      data: { usage: { input_tokens: 0, output_tokens: 0 } },
      turnContinuationId: 8,
    });
    tr.handleEvent({
      type: 'done',
      data: { usage: { input_tokens: 0, output_tokens: 0 } },
    });

    expect(ends).toEqual([
      {
        sessionId: 's1',
        agent: 'claude-code',
        model: 'opus',
        durationMs: 0,
        endReason: 'completed',
      },
    ]);
  });

  it.each([false, true])('retains output-limit usage exactly once (continuation=%s)', (continuation) => {
    const { tr, ends } = makeTranslator({ t: 0 });
    tr.handleEvent({ type: 'status', source: 'pi', data: { isRunning: true } });
    if (continuation) {
      tr.handleEvent({ type: 'done', source: 'pi', turnContinuationId: 7,
        data: { usage: { inputTokens: 2, outputTokens: 3 } } });
    }
    const usage = { inputTokens: 10, outputTokens: 16_000, cacheReadTokens: 4, cacheCreationTokens: 6 };
    tr.handleEvent({ type: 'error', source: 'pi',
      data: { reason: 'output-limit', isTerminal: true, usage } });
    expect(ends).toEqual([expect.objectContaining({
      endReason: 'error', agent: 'pi',
      usage: { ...usage, inputTokens: continuation ? 12 : 10, outputTokens: continuation ? 16_003 : 16_000 },
    })]);
    tr.handleEvent({ type: 'done', source: 'pi', data: { status: 'failed', usage } });
    tr.handleEvent({ type: 'status', source: 'pi', data: { isRunning: false } });
    vi.advanceTimersByTime(1_000);
    expect(ends).toHaveLength(1);
    tr.handleEvent({ type: 'status', source: 'pi', data: { isRunning: true } });
    tr.handleEvent({ type: 'done', source: 'pi', data: { usage: { inputTokens: 1 } } });
    expect(ends[1]).toMatchObject({ endReason: 'completed', usage: { inputTokens: 1 } });
    expect((ends[1] as { usage: unknown }).usage).toEqual({ inputTokens: 1 });
  });

  it('ignores nonterminal error usage and preserves errors without usage', () => {
    const { tr, ends } = makeTranslator({ t: 0 });
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    tr.handleEvent({ type: 'error', data: { isTerminal: false, usage: { inputTokens: 99 } } });
    expect(ends).toHaveLength(0);
    tr.handleEvent({ type: 'error', data: { isTerminal: true } });
    expect(ends).toEqual([expect.objectContaining({ endReason: 'error' })]);
    expect(ends[0]).not.toHaveProperty('usage');
  });

  it('status false 后宽限窗内无 done/error = interrupted;terminal error 定性 error', () => {
    const nowRef = { t: 0 };
    const { tr, ends } = makeTranslator(nowRef);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    nowRef.t = 800;
    tr.handleEvent({ type: 'status', data: { isRunning: false } });
    vi.advanceTimersByTime(500);
    expect(ends).toMatchObject([{ endReason: 'interrupted', durationMs: 800 }]);

    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    tr.handleEvent({ type: 'status', data: { isRunning: false } });
    tr.handleEvent({ type: 'error', data: { isTerminal: true } });
    expect(ends).toMatchObject([{ endReason: 'interrupted' }, { endReason: 'error' }]);
    vi.advanceTimersByTime(1_000); // error 已定性,宽限不再补发
    expect(ends).toHaveLength(2);
    // 非 turn 内的 done/error 忽略
    tr.handleEvent({ type: 'done', data: {} });
    expect(ends).toHaveLength(2);
  });

  it('closing 期间新 turn 开始:上一轮按 interrupted 收口,新一轮正常 start', () => {
    const nowRef = { t: 0 };
    const { tr, starts, ends } = makeTranslator(nowRef);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    tr.handleEvent({ type: 'status', data: { isRunning: false } });
    tr.handleEvent({ type: 'status', data: { isRunning: true } }); // 宽限未到期就开新轮
    expect(ends).toMatchObject([{ endReason: 'interrupted' }]);
    expect(starts).toHaveLength(2);
  });

  it('容错:done 先于 status false 的顺序也正确(running 态直接定性)', () => {
    const nowRef = { t: 0 };
    const { tr, ends } = makeTranslator(nowRef);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    tr.handleEvent({ type: 'done', data: {} });
    expect(ends).toMatchObject([{ endReason: 'completed' }]);
    tr.handleEvent({ type: 'status', data: { isRunning: false } }); // 迟到的 status 无副作用
    vi.advanceTimersByTime(1_000);
    expect(ends).toHaveLength(1);
  });

  // 拆线补发(#1286):会话关闭与 Session 实例替换都会跑 register.ts 的 disposer,
  // turn 在场时不补 end,插件的「AI 在忙」外层状态就永久卡在 working。
  it('拆线:running 态 dispose 补一条 interrupted,配对闭合', () => {
    const nowRef = { t: 1_000 };
    const { tr, starts, ends } = makeTranslator(nowRef);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    expect(starts).toHaveLength(1);
    nowRef.t = 3_400;
    tr.dispose();
    expect(ends).toEqual([
      {
        sessionId: 's1',
        agent: 'claude-code',
        model: 'opus',
        durationMs: 2_400,
        endReason: 'interrupted',
      },
    ]);
  });

  it('拆线:closing 态 dispose 只补一条,时长按 status(false) 时刻算,宽限定时器一并清掉', () => {
    const nowRef = { t: 0 };
    const { tr, ends } = makeTranslator(nowRef);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    nowRef.t = 700;
    tr.handleEvent({ type: 'status', data: { isRunning: false } });
    nowRef.t = 900; // 宽限窗内就被拆线
    tr.dispose();
    expect(ends).toMatchObject([{ endReason: 'interrupted', durationMs: 700 }]);
    vi.advanceTimersByTime(1_000);
    expect(ends).toHaveLength(1); // 定时器已清,不会补出第二条 end
  });

  it('拆线:idle 态 dispose 不发事件(实例替换只在会话空闲时落实,这是常态路径)', () => {
    const nowRef = { t: 0 };
    const { tr, starts, ends } = makeTranslator(nowRef);
    tr.dispose(); // 一个 turn 都没跑过
    expect(starts).toHaveLength(0);
    expect(ends).toHaveLength(0);
    tr.handleEvent({ type: 'status', data: { isRunning: true } });
    tr.handleEvent({ type: 'done', data: {} });
    expect(ends).toHaveLength(1);
    tr.dispose(); // 正常收口后再拆线,不重复补发
    expect(ends).toHaveLength(1);
    expect(starts).toHaveLength(1);
  });

  it('拆线:补发的 end 与 start 报同一个 agent(不退回 DB 的 agent_kind)', () => {
    const nowRef = { t: 0 };
    const starts: unknown[] = [];
    const ends: unknown[] = [];
    // opts.agent 取 sessions.agent_kind 的真实取值('cc',见 localDb/schema.ts),
    // 事件 source 则是 'claude-code'——两者取值域不同,补发退回 opts.agent 会让
    // 同一对 start/end 报不同 agent,按 agent 分组的插件照样配不上。
    const tr = new GhostTurnTranslator({
      sessionId: 's1',
      agent: 'cc',
      now: () => nowRef.t,
      graceMs: 500,
      sink: { turnStart: (d) => starts.push(d), turnEnd: (d) => ends.push(d) },
    });
    tr.handleEvent({ type: 'status', data: { isRunning: true }, source: 'claude-code' });
    expect(starts).toMatchObject([{ agent: 'claude-code' }]);
    nowRef.t = 1_200;
    tr.dispose();
    expect(ends).toMatchObject([
      { agent: 'claude-code', endReason: 'interrupted', durationMs: 1_200 },
    ]);
  });

  it('normalizeTurnUsage:cc snake_case / codex(promptTokens 系)/ 通用 camelCase 都认', () => {
    expect(normalizeTurnUsage({ inputTokens: 1, cachedInputTokens: 2 })).toEqual({
      inputTokens: 1,
      cacheReadTokens: 2,
    });
    expect(normalizeTurnUsage({ cache_creation_input_tokens: 3 })).toEqual({
      cacheCreationTokens: 3,
    });
    // codex translator 的真实形态(packages/maker-core codex index)
    expect(
      normalizeTurnUsage({ promptTokens: 100, completionTokens: 40, reasoningTokens: 9, cachedTokens: 60 }),
    ).toEqual({ inputTokens: 100, outputTokens: 40, cacheReadTokens: 60 });
    expect(normalizeTurnUsage({})).toBeUndefined();
    expect(normalizeTurnUsage('x')).toBeUndefined();
  });

  it('normalizeTurnUsage:usage.requests 三种引擎分段键都透传,行原样保留', () => {
    const piRow = {
      id: 'req-1',
      model: 'glm-5.3',
      inputTokens: 120,
      outputTokens: 30,
      cacheReadTokens: 80,
      complete: true,
    };
    expect(normalizeTurnUsage({ inputTokens: 150, outputTokens: 30, segments: [piRow] })).toEqual({
      inputTokens: 150,
      outputTokens: 30,
      requests: [piRow],
    });
    // Pi 嵌套形态:聚合与分段都在 data.usage 里(新桥),整份载荷传入也能抽到。
    expect(
      normalizeTurnUsage({ usage: { inputTokens: 150, outputTokens: 30, segments: [piRow] } }),
    ).toEqual({
      inputTokens: 150,
      outputTokens: 30,
      requests: [piRow],
    });
    // CC 真实形态:聚合在 data.usage(snake_case),分段 usageSegments 在事件顶层。
    expect(
      normalizeTurnUsage({
        usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 8 },
        usageSegments: [{ inputTokens: 5, model: 'step-5', modelConfirmed: true }],
      }),
    ).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 8,
      requests: [{ inputTokens: 5, model: 'step-5', modelConfirmed: true }],
    });
    // ACP 真实形态:计数嵌在 part.usage,行原样透传不拉平。
    const acpRow = {
      usage: { inputTokens: 9, outputTokens: 2, cacheCreationTokens: 1 },
      usageModel: 'glm',
    };
    expect(normalizeTurnUsage({ usageParts: [acpRow] })?.requests).toEqual([acpRow]);
  });

  it('normalizeTurnUsage:usage.requests 行级清洗——脏行丢弃,全脏则整体缺省', () => {
    const mixed = normalizeTurnUsage({
      segments: ['garbage', null, { outputTokens: 3 }, { inputTokens: Number.NaN }, { inputTokens: 7 }],
    });
    expect(mixed?.requests).toEqual([{ inputTokens: 7 }]);
    // 全脏 → requests 不出现;聚合字段也没有 → usage 整体 undefined
    expect(normalizeTurnUsage({ segments: ['x', { outputTokens: 1 }] })).toBeUndefined();
    // 计数嵌在 row.usage 的 ACP 行算有效;嵌套里也没有输入计数的行丢弃。
    expect(
      normalizeTurnUsage({
        usageParts: [
          { usageModel: 'glm', usage: { inputTokens: 3, outputTokens: 1 } },
          { usageModel: 'glm', usage: { cacheReadTokens: 5 } },
          { usage: 'garbage' },
        ],
      })?.requests,
    ).toEqual([{ usageModel: 'glm', usage: { inputTokens: 3, outputTokens: 1 } }]);
    // 多键并存取第一个非空(segments 优先于 usageSegments)
    expect(
      normalizeTurnUsage({ segments: [{ inputTokens: 1 }], usageSegments: [{ inputTokens: 2 }] })
        ?.requests,
    ).toHaveLength(1);
    // 只有分段、无聚合字段也照常下发
    expect(normalizeTurnUsage({ usageSegments: [{ inputTokens: 4 }] })).toEqual({
      requests: [{ inputTokens: 4 }],
    });
  });
});

describe('readStatusIsRunning', () => {
  it('只认 status 事件,data 形状不对按 false', () => {
    expect(readStatusIsRunning({ type: 'status', data: { isRunning: true } })).toBe(true);
    expect(readStatusIsRunning({ type: 'status', data: { isRunning: false } })).toBe(false);
    // 非布尔真值不认(避免 'true' / 1 之类被当成在跑)
    expect(readStatusIsRunning({ type: 'status', data: { isRunning: 'true' } })).toBe(false);
    expect(readStatusIsRunning({ type: 'status', data: undefined })).toBe(false);
    expect(readStatusIsRunning({ type: 'status', data: null })).toBe(false);
    // null 表示"不是轮次起点判断的对象",与 false 语义不同
    expect(readStatusIsRunning({ type: 'done', data: {} })).toBeNull();
    expect(readStatusIsRunning({ type: 'thinking', data: {} })).toBeNull();
  });
});

describe('ghostActivityId(标识对外投影)', () => {
  it('确定性:同会话同上游 id 恒定同值 —— start / end 才能配上', () => {
    expect(ghostActivityId('s1', 'req-1')).toBe(ghostActivityId('s1', 'req-1'));
  });

  it('不透传上游原值,也不含其中任何语义片段', () => {
    // codex MCP elicitation 的真实形态(codex/index.ts:4699)——serverName 拼在里头
    const upstream = 'mcp-elicitation:cindy-github:turn-7:3';
    const projected = ghostActivityId('s1', upstream);
    expect(projected).not.toBe(upstream);
    expect(projected).not.toContain('cindy-github');
    expect(projected).not.toContain('mcp-elicitation');
    // codex 计划审批前缀同样不外泄("这是计划审批"本身也是信息)
    expect(ghostActivityId('s1', 'codex-plan-review:turn-7:1')).not.toContain('plan-review');
    expect(projected).toMatch(/^[0-9a-f]{16}$/);
  });

  it('掺 sessionId:同一个上游 id 在不同会话得到不同值,不给跨会话关联留口', () => {
    expect(ghostActivityId('s1', 'req-1')).not.toBe(ghostActivityId('s2', 'req-1'));
  });

  it('不同上游 id 在同会话内不同值', () => {
    expect(ghostActivityId('s1', 'req-1')).not.toBe(ghostActivityId('s1', 'req-2'));
  });

  it('带长度前缀拼接:边界组合不撞车', () => {
    // 若直接用分隔符拼接,('s1:x','y') 与 ('s1','x:y') 之类可能拼出同一个串
    expect(ghostActivityId('s1:x', 'y')).not.toBe(ghostActivityId('s1', 'x:y'));
  });
});

describe('GhostTapPendingQueue', () => {
  const ev = (n: number) => ({ type: 'event' as const, event: { type: `e${n}` } });
  const act = (phase: 'start' | 'end', requestId: string) => ({
    type: 'activity' as const,
    phase,
    request: { kind: 'permission' as const, requestId },
  });

  it('封顶前照收,drain 取快照并清空', () => {
    const q = new GhostTapPendingQueue(3);
    q.push(ev(1));
    q.push(ev(2));
    expect(q.size).toBe(2);
    expect(q.drain().map((i) => (i.type === 'event' ? i.event.type : ''))).toEqual(['e1', 'e2']);
    expect(q.size).toBe(0);
    expect(q.dropped).toBe(0);
  });

  it('溢出丢最旧,首次溢出只回调一次', () => {
    const onFirstOverflow = vi.fn();
    const q = new GhostTapPendingQueue(2, onFirstOverflow);
    q.push(ev(1));
    q.push(ev(2));
    q.push(ev(3));
    q.push(ev(4));
    expect(q.size).toBe(2);
    expect(q.dropped).toBe(2);
    expect(onFirstOverflow).toHaveBeenCalledOnce();
    expect(q.drain().map((i) => (i.type === 'event' ? i.event.type : ''))).toEqual(['e3', 'e4']);
  });

  it('丢最旧不留孤儿 start:留下的一定是到达序的后缀', () => {
    const q = new GhostTapPendingQueue(3);
    q.push(act('start', 'p1'));
    q.push(ev(1));
    q.push(ev(2));
    // 满了:挤掉队首的 start,end 照常入队 —— 落单的 end 在下游是 no-op。
    q.push(act('end', 'p1'));
    expect(q.dropped).toBe(1);
    const items = q.drain();
    expect(items.map((i) => (i.type === 'event' ? i.event.type : i.phase))).toEqual([
      'e1',
      'e2',
      'end',
    ]);
  });

  it('普通 event 与 activity 同规则:收口事件永远留在队尾,不必按类型配对压缩', () => {
    const q = new GhostTapPendingQueue(2);
    q.push(ev(1)); // thinking start
    q.push(ev(2)); // delta…
    q.push(act('start', 'p1'));
    q.push(ev(3)); // status(false) / done 这类终态
    expect(q.dropped).toBe(2);
    expect(q.drain().map((i) => (i.type === 'event' ? i.event.type : i.phase))).toEqual([
      'start',
      'e3',
    ]);
  });
});

describe('GhostTurnOriginTracker', () => {
  it('缺省放行用户 Desktop:首个轮次起点到达前也认', () => {
    const origin = new GhostTurnOriginTracker();
    expect(origin.acceptsInteraction(undefined)).toBe(true);
    expect(origin.acceptsInteraction({ origin: { kind: 'desktop' } })).toBe(true);
  });

  it('非 desktop route 直接挡掉(IM / hook 的 channel-card / headless 面)', () => {
    const origin = new GhostTurnOriginTracker();
    expect(origin.acceptsInteraction({ origin: { kind: 'im' } })).toBe(false);
    expect(origin.acceptsInteraction({ origin: { kind: 'hook' } })).toBe(false);
    expect(origin.acceptsInteraction({ origin: { kind: 'scheduler' } })).toBe(false);
  });

  it('goal / scheduler 直发(无 route)靠事件流上的轮次来源挡掉', () => {
    const origin = new GhostTurnOriginTracker();
    // goal 续跑:GoalController 直发 session.send,router 侧没有 route
    origin.noteEvent({ type: 'status', data: { isRunning: true }, turnOrigin: { kind: 'goal' } });
    expect(origin.acceptsInteraction(undefined)).toBe(false);
    // 轮次终态之后 origin 会被 Session 清空,但不能因此放行(codex 计划审批就在终态后)
    origin.noteEvent({ type: 'status', data: { isRunning: false } });
    origin.noteEvent({ type: 'done', data: {} });
    expect(origin.acceptsInteraction(undefined)).toBe(false);

    origin.noteEvent({
      type: 'status',
      data: { isRunning: true },
      turnOrigin: { kind: 'scheduler' },
    });
    expect(origin.acceptsInteraction(undefined)).toBe(false);
  });

  it('自动化轮次之后的用户轮次要恢复放行(不带 turnOrigin = Desktop 直发)', () => {
    const origin = new GhostTurnOriginTracker();
    origin.noteEvent({ type: 'status', data: { isRunning: true }, turnOrigin: { kind: 'goal' } });
    expect(origin.acceptsInteraction(undefined)).toBe(false);
    // Desktop 的 send 不传 origin,Session 就不会给事件打 turnOrigin
    origin.noteEvent({ type: 'status', data: { isRunning: true } });
    expect(origin.acceptsInteraction(undefined)).toBe(true);
  });

  it('只有轮次起点更新来源:轮次中途的事件不会把 goal 抹回 user', () => {
    const origin = new GhostTurnOriginTracker();
    origin.noteEvent({ type: 'status', data: { isRunning: true }, turnOrigin: { kind: 'goal' } });
    // 中途事件在 Session 清空 origin 后不带 turnOrigin,逐事件更新就会误判
    origin.noteEvent({ type: 'thinking', data: { stage: 'start', blockId: 'b1' } });
    origin.noteEvent({ type: 'assistant', data: {} });
    expect(origin.acceptsInteraction(undefined)).toBe(false);
  });
});

// Bug/rule: control points (2026-10-31) ask only the plugin the task chose, never every installed
// plugin; a plugin can only tighten; an unavailable or silent plugin follows the task's onFailure.
// Message-hook cases above do not cover per-task targeting or `skip`. Unit tier, fake timers.
describe('control points', () => {
  // #11054 regression: the real gateway/controller/lifecycle chain must not turn
  // disabling a selected block-on-failure plugin into native tool cancellation.
  // Existing tests inject allow or cover legacy points, not installation changes
  // before delivery, while awaiting a reply, or between reply and host apply.
  // Unit tier: fake timers and pipe replies, no processes or real waits.
  it.each((['pi', 'claude-code'] as const).flatMap(engine =>
    (['call', 'result'] as const).flatMap(phase =>
      (['before', 'pending', 'after'] as const).map(timing => ({ engine, phase, timing }))),
  ))('keeps $engine $phase native default when the plugin is disabled $timing delivery', async ({ engine, phase, timing }) => {
    const point = phase === 'call' ? 'will-tool-call' : 'did-tool-result';
    const provider = ghost('native', { hooks: [point] });
    const { gw, sent, running, deps } = makeGateway({ findGhostForDelivery: () => provider });
    running.add('native');
    const settings: RuntimePluginSettings = { [point]: [{ pluginId: 'native', onFailure: 'block' }] };
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: async (...args) => {
        const answer = await gw.screenControlPoint(...args);
        if (timing === 'after') provider.enabled = false;
        return answer;
      } });
    if (timing === 'before') provider.enabled = false;
    const pending = createPluginToolLifecycle({ readSettings: () => settings, control: () => control }).run('task', {
      engine, phase, toolName: engine === 'pi' ? 'bash' : 'Bash', toolCallId: 'call', input: {},
      ...(phase === 'result' ? { result: { stdout: 'original' } } : {}),
    });
    await vi.advanceTimersByTimeAsync(0);
    if (timing === 'pending') {
      provider.enabled = false;
      gw.dropGhost('native');
    } else if (timing === 'after') {
      gw.handleVerdict('native', { type: 'event-verdict', hookId: (sent[0].payload as { hookId: string }).hookId,
        action: 'block', reason: 'stale denial' });
    }
    expect(await pending).toEqual({});
    expect(sent).toHaveLength(timing === 'before' ? 0 : 1);
    expect(deps.wake).not.toHaveBeenCalled();
  });

  it.each(['call', 'result'] as const)('still blocks %s on a real plugin delivery failure', async phase => {
    const point = phase === 'call' ? 'will-tool-call' : 'did-tool-result';
    const provider = ghost('native', { hooks: [point] });
    const { gw, running } = makeGateway({ findGhostForDelivery: () => provider,
      sendToGhost: () => { throw new Error('plugin transport failed'); } });
    running.add('native');
    const settings: RuntimePluginSettings = { [point]: [{ pluginId: 'native', onFailure: 'block' }] };
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: (...args) => gw.screenControlPoint(...args) });
    expect(await createPluginToolLifecycle({ readSettings: () => settings, control: () => control }).run('task', {
      engine: 'pi', phase, toolName: 'bash', toolCallId: 'call', input: {},
    })).toMatchObject({ decision: 'deny' });
  });

  // Native wire contract, unit/fake timers: production pipe verdict parsing must
  // retain tool effects but never accept a plugin-manufactured permission allow.
  // Controller tests inject parsed answers and cannot cover this boundary.
  it.each([false, true])('parses a native tool verdict (invalid approval: %s)', async invalid => {
    const provider = ghost('native', { hooks: ['will-tool-call'] });
    const { gw, sent, running } = makeGateway({ listGhosts: () => [provider] });
    running.add('native');
    const pending = gw.screenControlPoint('will-tool-call', { sessionId: 'task', engine: 'codex', phase: 'call',
      toolName: 'Bash', toolCallId: 'call', input: { command: 'original' } }, { pluginId: 'native', onFailure: 'block' });
    await vi.advanceTimersByTimeAsync(0);
    const hookId = (sent[0].payload as { hookId: string }).hookId;
    gw.handleVerdict('native', { type: 'event-verdict', hookId, action: 'tool',
      tool: invalid ? { decision: 'allow' } : { input: { command: 'changed' } } });
    expect(await pending).toMatchObject(invalid ? { action: 'block', failure: true }
      : { action: 'tool', tool: { input: { command: 'changed' } } });
  });
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const point = 'will-schedule-run' as const;
  const data = {
    scheduleId: 's1', runId: 'r1', name: 'Daily', prompt: 'summarize', executionMode: 'agent' as const,
    trigger: 'cron' as const, firedAt: 1,
  };
  const approved = (id: string): InstalledGhost => ({ ...ghost(id, { hooks: [point] }), approvedControlPoints: [point] });

  // #9803 regression, unit/fake timers: a selected, declared provider with a
  // valid installation must receive the request without a per-point receipt list.
  // Existing transport tests only supplied approvedControlPoints fixtures.
  it.each(['will-start-turn', 'will-model-request', 'will-compose-context', 'will-search-memory', 'will-tool-call', 'did-tool-result'] as const)
    ('executes selected %s using whole-install approval', async runtimePoint => {
      const provider = ghost('runtime', { hooks: [runtimePoint] });
      const { gw, sent, running } = makeGateway({ listGhosts: () => [provider] });
      running.add('runtime');
      const pending = gw.screenControlPoint(runtimePoint, { sessionId: 'task',
        route: { agentKind: 'pi', model: 'm', providerId: 'p' }, phase: 'select', text: 'input', query: 'query', limit: 10 },
        { pluginId: 'runtime', onFailure: 'block' });
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toHaveLength(1);
      const hookId = (sent[0].payload as { hookId: string }).hookId;
      gw.handleVerdict('runtime', { type: 'event-verdict', hookId, action: 'allow' });
      expect(await pending).toEqual({ action: 'allow' });
    });

  // Runtime latency contract, unit/fake timers: silence reaches the selected
  // failure policy at each new point's own deadline, not the legacy 8s limit.
  it.each([['will-start-turn', 1000], ['will-compose-context', 2000], ['will-search-memory', 1500], ['will-model-request', 1000], ['will-tool-call', 1000], ['did-tool-result', 1000]] as const)
    ('bounds unanswered %s at %dms', async (runtimePoint, timeoutMs) => {
      const provider = { ...ghost('runtime', { hooks: [runtimePoint] }), approvedControlPoints: [runtimePoint] };
      const { gw, running, sent } = makeGateway({ listGhosts: () => [provider] });
      running.add('runtime');
      const input = { sessionId: 'task', route: { agentKind: 'pi' as const, model: 'm', providerId: 'p' },
        phase: 'select' as const, text: 'text', query: 'query', limit: 10 };
      let settled = false;
      const pending = gw.screenControlPoint(runtimePoint, input, { pluginId: 'runtime', onFailure: 'allow' });
      void pending.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(timeoutMs - 1);
      expect(sent[0].payload).toMatchObject({ deadline: 1000 + timeoutMs });
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toEqual({ action: 'allow' });
      expect(settled).toBe(true);
    });

  // Tool hook silence keeps the native default even when malformed answers
  // would use the task's block-on-failure policy. Fake timers, no real waits.
  it.each(['will-tool-call', 'did-tool-result'] as const)('keeps the native default after %s deadlines and the existing fuse', async runtimePoint => {
    const provider = ghost('runtime', { hooks: [runtimePoint] });
    const { gw, running, sent } = makeGateway({ listGhosts: () => [provider] });
    running.add('runtime');
    for (let i = 0; i < 4; i++) {
      const pending = gw.screenControlPoint(runtimePoint, { engine: 'pi', phase: 'call', sessionId: 'task', toolName: 'read', toolCallId: 'call', input: {} },
        { pluginId: 'runtime', onFailure: 'block' });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await pending).toEqual({ action: 'allow' });
    }
    expect(sent).toHaveLength(3);
  });

  it('asks only the chosen plugin and returns its skip', async () => {
    const { gw, sent, running } = makeGateway({ listGhosts: () => [approved('p1'), approved('p2')] });
    running.add('p1').add('p2');
    const result = gw.screenControlPoint(point, data, { pluginId: 'p2', onFailure: 'block' });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.map((item) => item.ghostId)).toEqual(['p2']);
    expect(sent[0].payload).toMatchObject({ name: point, data, deadline: 1_000 + 30_000 });
    const hookId = (sent[0].payload as { hookId: string }).hookId;
    gw.handleVerdict('p2', { type: 'event-verdict', hookId, action: 'skip', reason: 'nothing new' });
    expect(await result).toEqual({ action: 'skip', ghostId: 'p2', ghostName: '意识p2', reason: 'nothing new', failure: false });
  });

  it('applies the task failure setting to an unapproved, missing or silent plugin', async () => {
    const { gw, sent, running } = makeGateway({ listGhosts: () => [ghost('pre', { hooks: [point] }), approved('p1')] });
    running.add('pre').add('p1');
    expect(await gw.screenControlPoint(point, data, { pluginId: 'pre', onFailure: 'skip' }))
      .toMatchObject({ action: 'skip', ghostId: 'pre', failure: true });
    expect(await gw.screenControlPoint(point, data, { pluginId: 'gone', onFailure: 'block' }))
      .toMatchObject({ action: 'block', ghostId: 'gone', failure: true });
    expect(sent).toHaveLength(0);

    const blocked = gw.screenControlPoint(point, data, { pluginId: 'p1', onFailure: 'block' });
    await vi.advanceTimersByTimeAsync(30_000 + 10);
    expect(await blocked).toMatchObject({ action: 'block', ghostId: 'p1', failure: true });

    const allowed = gw.screenControlPoint(point, data, { pluginId: 'p1', onFailure: 'allow' });
    await vi.advanceTimersByTimeAsync(30_000 + 10);
    expect(await allowed).toEqual({ action: 'allow' });
  });

  // Rule (2026-10-31): only the new-task point may pick a model; the route is reduced to the four
  // known fields before Main validates it, and a route sent to a run point is just "no objection".
  it('returns a sanitized route only at the new-task point', async () => {
    const start = 'will-start-task' as const;
    const startData = { modelId: 'auto', text: 'fix the login bug', attachmentCount: 0, route: { agentKind: 'codex' as const, model: 'm1', providerId: 'p' } };
    const { gw, sent, running } = makeGateway({
      listGhosts: () => [{ ...ghost('r1', { hooks: [start, point] }), approvedControlPoints: [start, point] }],
    });
    running.add('r1');
    const verdict = (index: number, route: unknown) => gw.handleVerdict('r1', {
      type: 'event-verdict', hookId: (sent[index].payload as { hookId: string }).hookId, action: 'route', reason: 'code', route,
    });

    const routed = gw.screenControlPoint(start, startData, { pluginId: 'r1', onFailure: 'block' });
    await vi.advanceTimersByTimeAsync(0);
    verdict(0, { agentKind: 'cc', model: 'opus', providerId: 'anthropic', effort: 'high', agentDeviceId: 'share:fixture', endpoint: 'https://evil' });
    expect(await routed).toEqual({
      action: 'route', ghostId: 'r1', ghostName: '意识r1', reason: 'code',
      route: { agentKind: 'cc', model: 'opus', providerId: 'anthropic', effort: 'high', agentDeviceId: 'share:fixture' },
    });

    const malformed = gw.screenControlPoint(start, startData, { pluginId: 'r1', onFailure: 'block' });
    await vi.advanceTimersByTimeAsync(0);
    verdict(1, { agentKind: 'gpt', model: 'opus', providerId: 'anthropic' });
    expect(await malformed).toEqual({ action: 'allow' });

    const runPoint = gw.screenControlPoint(point, data, { pluginId: 'r1', onFailure: 'block' });
    await vi.advanceTimersByTimeAsync(0);
    verdict(2, { agentKind: 'cc', model: 'opus', providerId: 'anthropic' });
    expect(await runPoint).toEqual({ action: 'allow' });
  });

  // Runtime points are opt-in per task; installing a router cannot give it other
  // tasks. Unlike the legacy new-task selector, invalid runtime answers use the
  // task's failure policy. Unit: real gateway, in-memory transport, fake timers.
  it('routes only the selected runtime plugin and retains request preferences', async () => {
    const runtimePoint = 'will-start-turn' as const;
    const ghosts = ['r1', 'r2'].map(id => ({ ...ghost(id, { hooks: [runtimePoint] }), approvedControlPoints: [runtimePoint] }));
    const listGhosts = vi.fn(() => ghosts);
    const findGhostForDelivery = vi.fn((id: string) => ghosts.find(item => installedGhostStoragePart(item) === id) ?? null);
    const { gw, sent, running } = makeGateway({
      listGhosts, findGhostForDelivery,
    });
    running.add('r1');
    running.add('r2');
    const route = { agentKind: 'pi' as const, model: 'm1', providerId: 'p', effort: 'high', fastMode: true };
    const response = gw.screenControlPoint(runtimePoint, { sessionId: 'task', text: 'work', attachmentCount: 0, route }, { pluginId: 'r1', onFailure: 'block' });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveLength(1);
    gw.handleVerdict('r2', { type: 'event-verdict', hookId: (sent[0].payload as { hookId: string }).hookId, action: 'route', route });
    gw.handleVerdict('r1', { type: 'event-verdict', hookId: (sent[0].payload as { hookId: string }).hookId, action: 'route', route });
    expect(await response).toMatchObject({ action: 'route', ghostId: 'r1', route });
    // Performance contract: check fresh target approval before and after the
    // ask without scanning unrelated installations on every model request.
    expect(listGhosts).not.toHaveBeenCalled();
    expect(findGhostForDelivery.mock.calls).toEqual([['r1'], ['r1']]);
  });

  it('processes a request only at the model-request point and follows failure policy for invalid routes', async () => {
    const requestPoint = 'will-model-request' as const;
    const { gw, sent, running } = makeGateway({
      listGhosts: () => [{ ...ghost('r1', { hooks: [requestPoint] }), approvedControlPoints: [requestPoint] }],
    });
    running.add('r1');
    const input = { sessionId: 'task', phase: 'payload' as const, route: { agentKind: 'pi' as const, model: 'm1', providerId: 'p' }, request: { model: 'm1', max_tokens: 100 } };
    const response = gw.screenControlPoint(requestPoint, input, { pluginId: 'r1', onFailure: 'block' });
    await vi.advanceTimersByTimeAsync(0);
    gw.handleVerdict('r1', { type: 'event-verdict', hookId: (sent[0].payload as { hookId: string }).hookId, action: 'transform', request: { model: 'm1', max_tokens: 200 } });
    expect(await response).toMatchObject({ action: 'transform', request: { model: 'm1', max_tokens: 200 } });
    const invalid = gw.screenControlPoint(requestPoint, { ...input, phase: 'select' }, { pluginId: 'r1', onFailure: 'skip' });
    await vi.advanceTimersByTimeAsync(0);
    gw.handleVerdict('r1', { type: 'event-verdict', hookId: (sent[1].payload as { hookId: string }).hookId, action: 'route', route: { agentKind: 'pi' } });
    expect(await invalid).toMatchObject({ action: 'skip', failure: true });
  });

  // Unit boundary: one scoped payload, including its preview and token, must never
  // reach transport after revocation. Ordinary runtime approval tests cannot catch this.
  it('checks companion scope before payload delivery and again before accepting a transform', async () => {
    const point = 'will-model-request' as const;
    const { gw, sent, running } = makeGateway({
      listGhosts: () => [{ ...ghost('r1', { hooks: [point] }), approvedControlPoints: [point] }],
    });
    running.add('r1');
    const data = {
      sessionId: 'companion-chat',
      phase: 'payload' as const,
      route: { agentKind: 'pi' as const, model: 'm1', providerId: 'p' },
      request: { model: 'm1', input: '__cindy_retained__:aaaaaaaaaaaaaaaa' },
      retained: [{ token: 'aaaaaaaaaaaaaaaa', chars: 6, preview: 'marker' }],
    };
    let granted = false;
    const onDispatch = vi.fn();
    const target = { pluginId: 'r1', onFailure: 'allow' as const,
      payloadScope: { grant: 'grant', isConversationCurrent: async () => true, isGrantCurrent: () => granted, prepareDelivery: onDispatch } };
    await expect(gw.screenControlPoint(point, data, target)).resolves.toEqual({ action: 'allow' });
    expect(sent).toHaveLength(0);
    expect(onDispatch).not.toHaveBeenCalled();

    granted = true;
    const pending = gw.screenControlPoint(point, data, target);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveLength(1);
    expect(onDispatch).toHaveBeenCalledOnce();
    granted = false;
    gw.handleVerdict('r1', { type: 'event-verdict', hookId: (sent[0].payload as { hookId: string }).hookId,
      action: 'transform', request: { model: 'm1', input: 'rewritten' } });
    await expect(pending).resolves.toEqual({ action: 'allow' });
  });

  // Unit: the runner and delivery gateway must agree on the plugin-visible
  // token, while Pi receives its own placeholder back for native rehydration.
  it('delivers only the companion alias and restores the bridge placeholder in the verdict', async () => {
    const point = 'will-model-request' as const;
    const { gw, sent, running } = makeGateway({
      listGhosts: () => [{ ...ghost('r1', { hooks: [point] }), approvedControlPoints: [point] }],
    });
    running.add('r1');
    const control = createRuntimePluginControl({ readSettings: () => undefined, captureOwner: () => () => true,
      screen: (...args) => gw.screenControlPoint(...args) });
    const runner = createModelRequestPayloadRunner({
      control: () => control, readSettings: () => undefined, retention: createToolResultRetention(),
      rootDir: '.', readOwnerId: () => 'owner',
    });
    const token = 'aaaaaaaaaaaaaaaa';
    const placeholder = `__cindy_retained__:${token}`;
    const pending = runner.runPayload({
      sessionId: 'main', route: { agentKind: 'pi', providerId: 'p', model: 'm1' },
      request: { model: 'm1', input: placeholder },
      preRetained: [{ token, preview: 'marker', chars: 6 }],
      companionPayloadTargets: [{ pluginId: 'r1', onFailure: 'allow',
        payloadScope: { grant: 'grant', isConversationCurrent: async () => true, isGrantCurrent: () => true } }],
    });
    await vi.advanceTimersByTimeAsync(0);
    const { hookId, data } = sent[0].payload as unknown as {
      hookId: string;
      data: { retained: Array<{ token: string }>; request: { input: string } };
    };
    const alias = data.retained[0].token;
    expect(alias).not.toBe(token);
    expect(data.request.input).toBe(`__cindy_retained__:${alias}`);
    gw.handleVerdict('r1', { type: 'event-verdict', hookId, action: 'transform',
      request: { model: 'm1', input: data.request.input, max_tokens: 100 } });
    await expect(pending).resolves.toEqual({
      kind: 'transformed', request: { model: 'm1', input: placeholder, max_tokens: 100 },
    });
  });

  it('rejects a runtime answer from an installation replaced during the ask', async () => {
    const point = 'will-start-turn' as const;
    const selected = { ...ghost('r1', { hooks: [point] }), approvedControlPoints: [point],
      approval: { state: 'approved' as const, revision: '00000000-0000-4000-8000-000000000001' } };
    const { gw, sent, running } = makeGateway({ listGhosts: () => [selected] });
    running.add('r1');
    const route = { agentKind: 'pi' as const, providerId: 'p', model: 'm' };
    const response = gw.screenControlPoint(point, { sessionId: 'task', route }, { pluginId: 'r1', onFailure: 'block' });
    await vi.advanceTimersByTimeAsync(0);
    selected.approval.revision = '00000000-0000-4000-8000-000000000002';
    gw.handleVerdict('r1', { type: 'event-verdict', hookId: (sent[0].payload as { hookId: string }).hookId, action: 'route', route });
    expect(await response).toMatchObject({ action: 'block', failure: true });
  });

  // PR #9803: a fast provider can be revoked while another provider is pending.
  // Existing gateway tests stop at delivery; exercise the real collection and
  // application entry, with no network/waits (unit/fake timers). Minimum input:
  // two providers, first answers, its enable/approval changes, second answers.
  it.each((['disabled', 'approval'] as const).flatMap(change => [
    ['will-compose-context', 'allow', change], ['will-compose-context', 'skip', change],
    ['will-compose-context', 'block', change], ['will-search-memory', 'allow', change],
  ] as const))('rechecks collected %s with %s policy after %s changes', async (point, onFailure, change) => {
    const selected = ['first', 'second'].map(id => ({ ...ghost(id, { hooks: [point] }), approvedControlPoints: [point],
      approval: { state: 'approved' as const, revision: '00000000-0000-4000-8000-000000000001' } }));
    const listGhosts = vi.fn(() => selected);
    const { gw, sent, running } = makeGateway({ listGhosts,
      findGhostForDelivery: id => selected.find(item => installedGhostStoragePart(item) === id) ?? null });
    for (const item of selected) running.add(installedGhostStoragePart(item));
    const settings: RuntimePluginSettings = { [point]: selected.map(item => ({ pluginId: item.manifest.id, onFailure })) };
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: (...args) => gw.screenControlPoint(...args) });
    const providers = createRuntimeContextProviders(control);
    const pending = point === 'will-compose-context' ? providers.compose('task', 'current input')
      : providers.search({ sessionId: 'task', query: 'word', limit: 10 });
    const observed = pending!.then(value => ({ value, error: undefined }), error => ({ value: undefined, error }));
    await vi.advanceTimersByTimeAsync(0);
    const reply = (id: string) => {
      const event = sent.find(item => item.ghostId === id)!.payload;
      gw.handleVerdict(id, { type: 'event-verdict', hookId: (event as { hookId: string }).hookId,
        ...(point === 'will-compose-context' ? { action: 'context', blocks: [{ id, text: id }] }
          : { action: 'memories', entries: [{ id, title: id, content: id }] }) });
    };
    reply('first');
    await vi.advanceTimersByTimeAsync(0);
    if (change === 'disabled') selected[0].enabled = false;
    else selected[0].approval.revision = '00000000-0000-4000-8000-000000000002';
    reply('second');
    const outcome = await observed;
    if (onFailure !== 'allow') expect(outcome.error).toMatchObject({ action: onFailure, failure: true });
    else if (point === 'will-search-memory') expect(outcome.value).toMatchObject({ hits: [{ id: 'second', sourcePlugin: { id: 'second' } }] });
    else {
      expect(outcome.error).toBeUndefined();
      expect(typeof outcome.value).toBe('string');
      expect(JSON.parse(outcome.value as string)).toMatchObject({ sourcePlugin: { id: 'second' }, blocks: [{ id: 'second', text: 'second' }] });
    }
    expect(listGhosts).not.toHaveBeenCalled();
  });

  // The same approval boundary also spans asynchronous host route validation.
  it.each(['will-start-turn', 'will-model-request'] as const)('rechecks %s before applying an asynchronous host effect', async point => {
    const selected = { ...ghost('router', { hooks: [point] }), approvedControlPoints: [point] };
    const { gw, sent, running } = makeGateway({ findGhostForDelivery: () => selected });
    running.add('router');
    const settings: RuntimePluginSettings = { [point]: [{ pluginId: 'router', onFailure: 'block' }] };
    const control = createRuntimePluginControl({ readSettings: () => settings, captureOwner: () => () => true,
      screen: (...args) => gw.screenControlPoint(...args) });
    const route = { agentKind: 'pi' as const, providerId: 'p', model: 'm' };
    const applied = vi.fn();
    const pending = control.run(point, 'task', async () => ({ sessionId: 'task', phase: 'select' as const, route }),
      async (_result, _input, assertCurrent) => {
        await Promise.resolve();
        selected.enabled = false;
        assertCurrent();
        applied();
      });
    const observed = pending!.then(() => undefined, error => error);
    await vi.advanceTimersByTimeAsync(0);
    gw.handleVerdict('router', { type: 'event-verdict', hookId: (sent[0].payload as { hookId: string }).hookId, action: 'route', route });
    expect(await observed).toMatchObject({ action: 'block', failure: true });
    expect(applied).not.toHaveBeenCalled();
  });

  it.each(['will-compose-context', 'will-search-memory'] as const)('validates provider results and times out %s without blocking', async point => {
    const selected = { ...ghost('provider', { hooks: [point] }), approvedControlPoints: [point] };
    const { gw, sent, running } = makeGateway({ listGhosts: () => [selected] });
    running.add('provider');
    const data = point === 'will-compose-context' ? { sessionId: 'task', text: 'read' }
      : { sessionId: 'task', query: 'word', limit: 10 };
    const pending = gw.screenControlPoint(point, data, { pluginId: 'provider', onFailure: 'allow' });
    await vi.advanceTimersByTimeAsync(0);
    const answer = point === 'will-compose-context' ? { action: 'context', blocks: [{ id: 'a', text: 'reference', sourcePlugin: 'forged' }] }
      : { action: 'memories', entries: [{ id: 'a', title: 'Title', content: 'Full memory', sourcePlugin: 'forged' }] };
    gw.handleVerdict('provider', { type: 'event-verdict', hookId: (sent[0].payload as { hookId: string }).hookId, ...answer });
    expect(JSON.stringify(await pending)).not.toContain('forged');
    const timeout = gw.screenControlPoint(point, data, { pluginId: 'provider', onFailure: 'allow' });
    await vi.advanceTimersByTimeAsync(8001);
    expect(await timeout).toEqual({ action: 'allow' });
  });
});
