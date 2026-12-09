import {
  MAKER_EVENT_BATCH_CHANNEL,
  PeerRecoveryScheduler,
  PROTOCOL_VERSION,
  REMOTE_DESKTOP_CHANNEL,
  REMOTE_RESOURCE_LIST_CHANNEL,
  REMOTE_RESOURCE_PROTOCOL_VERSION,
  type DeviceLinkTiming,
  type Envelope,
  type LinkOpenPayload,
  type PushPayload,
} from '@cindy/device-link';
import {
  historyPrefetchVersion,
  historyViewLeaves,
  selectHistoryPrefetchSessions,
  type HistoryMessageSource,
  type HistoryViewController,
  type HistoryWorkPatch,
} from '@cindy/maker-shared/message-window';
import { PROJECT_AUTO_ICON_CHANNEL, parseAutomaticProjectIcon } from '@cindy/maker-shared/project-alias-sync';
import path from 'node:path';
import { CONTROLLED_MODEL_CATALOG_CHANNEL, type ControlledModelLocation } from '../../shared/controlledModelCatalog';
import { GHOST_COMPOSER_LIST_CHANNEL, type GhostComposerEntry } from '../../shared/ghostComposer';
import { PLUGIN_ENGINES_INVOKE } from '../../shared/pluginEngines';
import { capToolResultTextForPersist } from '../../shared/toolResultPersistCap';
import { readHarnessSwitches } from './switches';
import type { BaselineController } from './controllerHarness';
import { startBaselineController } from './controllerHarness';
import {
  FIXTURE_EPOCH,
  LONG_SESSION_ID,
  LONG_TURN,
  SHORT_TURN,
  WEAK_NET_PROJECT_KEYS,
  codeText,
  createRandom,
  fixtureId,
  turnTools,
  zhProse,
  type TurnShape,
} from './fixture';
import type { BaselineHost } from './hostHarness';
import { createDropOnceReliableResultRule, type LinkShaper } from './linkShaper';
import type { ControllerProfile } from './profiles';
import type { WireMeter } from './wireMeter';

export const STAGES = ['open_long_task', 'live_turn', 'reconnect', 'sidebar_refresh'] as const;
export const EXTRA_STAGES = ['live_turn_tool_results', 'expand_work_groups', 'live_turn_with_expanded'] as const;
export const LIST_REPEAT_STAGES = {
  phone: ['foreground_list_unchanged', 'foreground_list_changed'],
  desktop: ['reconcile_list_unchanged', 'reconcile_list_changed'],
} as const;
export const LIST_REPEAT_SETUP_STAGES = ['v3_connect', 'v3_list_first', 'v3_tick_first'] as const;
export const LIST_SCALE_SUFFIX = '.rows200';

export function withListScale(names: readonly string[]): string[] {
  return names.flatMap((name) => [name, `${name}${LIST_SCALE_SUFFIX}`]);
}
export const V4_STAGES = ['reconnect_after_prefetch', 'reconnect_after_prefetch_noskip', 'reconnect_after_long_turn', 'live_turn_expanded_running'] as const;
export const V4_SETUP_STAGES = ['v4_connect', 'v4_home', 'v4_open'] as const;
export const V5_WEAK_NET_STAGES = [
  'weak_net_cold_boot',
  'weak_net_warm_unchanged',
  'weak_net_warm_changed',
  'weak_net_reconnect_retransmit',
] as const;
export const V5_WEAK_NET_SETUP_STAGES = ['v5_connect'] as const;
export const SCENARIO_VERSION = 5;

const SETTLE_IDLE_MS = 2_200;
const WEAK_NET_SETTLE_IDLE_MS = 600;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface ScenarioEnv {
  host: BaselineHost;
  meter: WireMeter;
  wsUrl: string;
  credentials: Map<string, string>;
  shaper?: LinkShaper;
  controllerTiming?: Partial<DeviceLinkTiming>;
  dropTransfer?: readonly string[];
}

function setStage(env: ScenarioEnv, stage: string): void {
  env.meter.setStage(stage);
  env.shaper?.setStage(stage);
}

async function settle(
  env: ScenarioEnv,
  controller: BaselineController | null,
  timeoutMs = 60_000,
  idleMs = SETTLE_IDLE_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const queued = controller
      ? env.host.client.getReliableSendQueueDepth(controller.profile.deviceId)
        + controller.client.getReliableSendQueueDepth(env.host.deviceId)
      : 0;
    const shaping = env.shaper?.pendingCount() ?? 0;
    if (queued === 0 && shaping === 0 && env.meter.idleMs() >= idleMs) return;
    if (Date.now() > deadline) throw new Error(`stage ${env.meter.currentStage} did not settle`);
    await sleep(100);
  }
}

async function until(check: () => boolean, label: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(20);
  }
}

let liveRow = 0;
const liveId = (kind: string) => fixtureId(`live${kind}`, ++liveRow);
let liveClock = FIXTURE_EPOCH + 60_000;
const nextAt = () => (liveClock += 1_000);

export const LIVE_LARGE_RESULT_BYTES = Math.round(1.05 * 1024 * 1024);

async function beginTurn(host: BaselineHost, sessionId: string, userText: string): Promise<void> {
  host.setRunning(sessionId, true);
  host.broadcast('maker:status-changed', { sessionId, status: 'running' });
  host.makerEvent(sessionId, { type: 'status', data: { status: 'running' } });
  await host.persist(sessionId, { clientId: liveId('u'), role: 'user', content: { text: userText, images: [], files: [] }, toolUseId: null, createdAt: nextAt() });
}

async function finishTurn(host: BaselineHost, sessionId: string, answer: string, textDeltas: number): Promise<void> {
  const answerId = liveId('a');
  const step = Math.ceil(answer.length / textDeltas);
  for (let i = 0; i < textDeltas; i++) {
    host.makerEvent(sessionId, { type: 'text', data: { text: answer.slice(i * step, (i + 1) * step), isFinal: false } }, answerId);
    await sleep(25);
  }
  host.makerEvent(sessionId, { type: 'text', data: { text: answer, isFinal: true } }, answerId);
  await host.persist(sessionId, { clientId: answerId, role: 'assistant', content: answer, toolUseId: null, agentMeta: { turnCompleted: true }, createdAt: nextAt() });
  host.makerEvent(sessionId, { type: 'done', data: {} });
  host.setRunning(sessionId, false);
  host.broadcast('maker:status-changed', { sessionId, status: 'idle' });
  host.patchSession(sessionId, { lastTurnEndedAt: liveClock, updatedAt: liveClock });
}

interface HostTurnHooks {
  resolvedContent?: boolean;
  beforeLargeResult?: () => Promise<void>;
  step?: () => Promise<void>;
}

async function runHostTurn(host: BaselineHost, sessionId: string, seed: number, shape: TurnShape & { textDeltas: number },
  hooks: HostTurnHooks = {}): Promise<number | null> {
  const random = createRandom(seed);
  await beginTurn(host, sessionId, zhProse(random, shape.userChars));
  await hooks.step?.();
  const thinking = zhProse(random, shape.thinkingChars);
  for (let i = 0; i * 100 < thinking.length; i++) {
    host.makerEvent(sessionId, { type: 'thinking', data: { text: thinking.slice(i * 100, (i + 1) * 100), isFinal: false } });
    await sleep(30);
  }
  await host.persist(sessionId, { clientId: liveId('t'), role: 'thinking', content: { kind: 'thinking', text: thinking, durationMs: 1_500, isRedacted: false }, toolUseId: null, createdAt: nextAt() });
  await hooks.step?.();
  const tools = turnTools(random, shape);
  const largeIndex = shape.largeResultBytes > 0 ? tools.length - 1 : -1;
  if (largeIndex >= 0) tools[largeIndex].result = codeText(random, LIVE_LARGE_RESULT_BYTES);
  let largeAt: number | null = null;
  for (const [index, tool] of tools.entries()) {
    const toolUseId = liveId('tool');
    host.noteToolName(toolUseId, tool.toolName);
    host.makerEvent(sessionId, { type: 'tool_use', data: { toolUseId, toolName: tool.toolName, input: tool.input } });
    await host.persist(sessionId, { clientId: liveId('tu'), role: 'tool_use', content: { toolUseId, toolName: tool.toolName, input: tool.input }, toolUseId, createdAt: nextAt() });
    await sleep(150);
    const resultId = liveId('tr');
    if (index === largeIndex) await hooks.beforeLargeResult?.();
    if (hooks.resolvedContent) {
      host.broadcast('maker:event', { sessionId, event: { type: 'tool_result_full', data: { toolUseId, fullText: tool.result } }, persistId: resultId, resolvedContent: tool.result });
    } else host.makerEvent(sessionId, { type: 'tool_result_full', data: { toolUseId, fullText: tool.result } }, resultId);
    const resultAt = nextAt();
    if (index === largeIndex) largeAt = resultAt;
    await host.persist(sessionId, { clientId: resultId, role: 'tool_result', content: capToolResultTextForPersist(tool.result), toolUseId, createdAt: resultAt });
    await sleep(100);
    await hooks.step?.();
  }
  await finishTurn(host, sessionId, zhProse(random, shape.answerChars), shape.textDeltas);
  return largeAt;
}

const LIVE_TURN = { ...LONG_TURN, largeResultBytes: 1, textDeltas: 40 };
const CATCH_UP_TURN = { ...SHORT_TURN, textDeltas: 12 };
const EXPANDED_TURN = { ...LONG_TURN, largeResultBytes: 0, textDeltas: 40 };

interface VisibleTool { toolName: string; input: Record<string, unknown>; result: string; isError?: boolean }

function visibleTools(random: () => number): VisibleTool[] {
  const editSnippet = codeText(random, 1_536);
  return [
    { toolName: 'Edit', input: { file_path: '/workspace/demo/src/lib/cache.ts', old_string: codeText(random, 600), new_string: codeText(random, 800) },
      result: `The file /workspace/demo/src/lib/cache.ts has been updated. Here's the result of running \`cat -n\` on a snippet of the edited file:\n${editSnippet}` },
    { toolName: 'Write', input: { file_path: '/workspace/demo/src/lib/http.ts', content: codeText(random, 3_072) },
      result: 'File created successfully at: /workspace/demo/src/lib/http.ts' },
    { toolName: 'TodoWrite', input: { todos: Array.from({ length: 5 }, (_, i) => ({ content: zhProse(random, 24), status: i < 2 ? 'completed' : i === 2 ? 'in_progress' : 'pending', activeForm: zhProse(random, 20) })) },
      result: 'Todos have been modified successfully. Ensure that you continue to use the todo list to track your progress. Please proceed with the current tasks if applicable' },
    { toolName: 'mcp__cindy__ghost_call', input: { ghost_id: 'demo-plugin', tool: 'search', args: { query: zhProse(random, 12) } },
      result: JSON.stringify({ ok: true, items: Array.from({ length: 24 }, (_, i) => ({ id: `item-${i}`, title: zhProse(random, 18), snippet: zhProse(random, 60) })) }) },
    { toolName: 'Bash', input: { command: 'pnpm vitest run test/http.test.ts', description: zhProse(random, 12) },
      result: codeText(random, 1_536), isError: true },
    { toolName: 'Agent', input: { description: zhProse(random, 10), prompt: zhProse(random, 400), subagent_type: 'general-purpose' },
      result: zhProse(random, 4_096) },
  ];
}

async function runToolResultsTurn(host: BaselineHost, sessionId: string, seed: number, step?: () => Promise<void>): Promise<void> {
  const random = createRandom(seed);
  await beginTurn(host, sessionId, zhProse(random, 120));
  await step?.();
  for (const tool of visibleTools(random)) {
    const toolUseId = liveId('tool');
    host.noteToolName(toolUseId, tool.toolName);
    host.makerEvent(sessionId, { type: 'tool_use', data: { toolUseId, toolName: tool.toolName, input: tool.input } });
    await host.persist(sessionId, { clientId: liveId('tu'), role: 'tool_use', content: { toolUseId, toolName: tool.toolName, input: tool.input }, toolUseId, createdAt: nextAt() });
    await sleep(150);
    const resultId = liveId('tr');
    const fullText = tool.isError ? `<tool_use_error>${tool.result}</tool_use_error>` : tool.result;
    host.broadcast('maker:event', {
      sessionId,
      event: { type: 'tool_result_full', data: { toolUseId, fullText: tool.result, ...(tool.isError ? { isError: true } : {}) } },
      persistId: resultId,
      resolvedContent: fullText,
    });
    await host.persist(sessionId, { clientId: resultId, role: 'tool_result', content: capToolResultTextForPersist(fullText), toolUseId, createdAt: nextAt() });
    await sleep(100);
    await step?.();
  }
  await finishTurn(host, sessionId, zhProse(random, 600), 20);
}

interface MobileRehydrateStep { capturedPresenceEpoch: number; capturedResponseEvidenceEpoch: number; request: Promise<unknown> }
interface MobileRecoveryCore {
  rehydrateDeviceLinkPeer(plan: unknown, deps: {
    createDeviceSendCohort(deviceId: string): number;
    capturePresenceEpoch(deviceId: string): number;
    captureResponseEvidenceEpoch(deviceId: string): number;
    isPresenceEpochCurrent(deviceId: string, epoch: number): boolean;
    isResponseEvidenceEpochCurrent(deviceId: string, epoch: number): boolean;
    openLink(deviceId: string): MobileRehydrateStep;
    subscribe(deviceId: string, topics: readonly string[]): Promise<unknown>;
    requestSessionsReseed(deviceId: string): void;
    rebuildSessionSnapshot(deviceId: string, sessionId: string): Promise<unknown>;
  }): Promise<{ transientFailures: number }>;
  DeviceLinkTopicRegistry: new () => {
    trackOpenLink(deviceId: string): void;
    trackSubscribe(owner: string, deviceId: string, topics: readonly string[]): void;
    snapshotDevice(deviceId: string): unknown;
  };
}

const MOBILE_DEVICE_LINK = path.resolve(__dirname, '../../../../mobile/src/device-link');

async function loadMobileRecoveryCore(): Promise<MobileRecoveryCore> {
  const [rehydrate, registry] = await Promise.all([
    import(/* @vite-ignore */ path.join(MOBILE_DEVICE_LINK, 'rehydrate.ts')),
    import(/* @vite-ignore */ path.join(MOBILE_DEVICE_LINK, 'topicRegistry.ts')),
  ]);
  return { rehydrateDeviceLinkPeer: rehydrate.rehydrateDeviceLinkPeer, DeviceLinkTopicRegistry: registry.DeviceLinkTopicRegistry };
}

interface OpenTask {
  view: HistoryViewController<HistoryMessageSource>;
  off(): void;
}

function pushes(controller: BaselineController, handler: (channel: string, payload: unknown) => void): () => void {
  return controller.client.onFrame((env: Envelope) => {
    if (env.kind !== 'push') return;
    const push = env.payload as PushPayload;
    if (push.channel === MAKER_EVENT_BATCH_CHANNEL) {
      for (const event of (push.payload as { events?: unknown[] }).events ?? []) handler('maker:event', event);
    } else handler(push.channel, push.payload);
  });
}

function wirePhoneTask(controller: BaselineController, view: HistoryViewController<HistoryMessageSource>, sessionId: string): () => void {
  return pushes(controller, (channel, payload) => {
    if ((payload as { sessionId?: unknown } | null)?.sessionId !== sessionId) return;
    if (channel === 'maker:history-view-changed') view.invalidate();
    else if (channel === 'maker:history-work-patch') view.applyWorkPatch(payload as HistoryWorkPatch);
    else if ((channel === 'local-db:messages:created' || channel === 'maker:status-changed') && view.getSnapshot().ready) view.invalidate();
  });
}

function wireDesktopTask(controller: BaselineController, view: HistoryViewController<HistoryMessageSource>, sessionId: string): () => void {
  let repairTimer: ReturnType<typeof setTimeout> | null = null;
  let lastNoticeAt = 0;
  let reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  const reconcile = () => {
    void view.refresh(false, true);
    void controller.invoke('maker:get-pending-interactions', [sessionId]).catch(() => undefined);
  };
  const armRepair = () => {
    lastNoticeAt = Date.now();
    if (repairTimer) return;
    repairTimer = setTimeout(() => {
      repairTimer = null;
      if (view.latestReadOkStartedAt() > lastNoticeAt) return;
      reconcile();
    }, 1_500);
  };
  const off = pushes(controller, (channel, payload) => {
    const value = payload as { sessionId?: unknown; status?: unknown; persistId?: unknown; listMessage?: unknown; event?: { type?: unknown; data?: { isFinal?: unknown } } } | null;
    if (value?.sessionId !== sessionId) return;
    if (channel === 'maker:history-view-changed' || channel === 'maker:status-changed' || channel === 'usage:message-turn-cost') view.invalidate();
    if (channel === 'maker:history-work-patch') view.applyWorkPatch(payload as HistoryWorkPatch);
    if (channel === 'local-db:messages:created') {
      view.invalidate();
      if (value.listMessage !== true) armRepair();
    }
    if (channel === 'maker:event' && typeof value.persistId === 'string') {
      const plainDelta = value.event?.type === 'text' && value.event.data?.isFinal === false;
      if (!plainDelta) armRepair();
    }
    if (channel === 'maker:status-changed') {
      const nowRunning = value.status === 'running';
      if (running && !nowRunning) {
        if (reconcileTimer) clearTimeout(reconcileTimer);
        reconcileTimer = setTimeout(reconcile, 200);
      }
      running = nowRunning;
    }
  });
  return () => {
    off();
    if (repairTimer) clearTimeout(repairTimer);
    if (reconcileTimer) clearTimeout(reconcileTimer);
  };
}

async function openPhoneTask(controller: BaselineController, sessionId: string): Promise<OpenTask> {
  await controller.subscribe([`session:${sessionId}`]);
  const view = controller.createHistoryView(sessionId);
  const off = wirePhoneTask(controller, view, sessionId);
  await Promise.all([
    controller.invoke('local-db:sessions:get', [sessionId]),
    view.refresh(),
    controller.invoke('maker:get-pending-interactions', [sessionId]),
    controller.invoke('maker:input:get-projection', [sessionId]),
    controller.invoke('maker:list-active', [{ summary: true, snapshotVersion: 2 }]),
    controller.invoke('maker:goal:get-status', [sessionId]),
  ]);
  return { view, off };
}

async function openDesktopTask(controller: BaselineController, sessionId: string): Promise<OpenTask> {
  const view = controller.createHistoryView(sessionId);
  const off = wireDesktopTask(controller, view, sessionId);
  const subscribed = controller.subscribe([`session:${sessionId}`]);
  await Promise.all([
    controller.invoke('local-db:sessions:get', [sessionId]),
    controller.invoke('maker:input:get-projection', [sessionId]),
    view.refresh(),
    controller.invoke('maker:get-pending-interactions', [sessionId]),
  ]);
  await subscribed;
  await Promise.all([view.refresh(false, true), controller.invoke('maker:get-pending-interactions', [sessionId])]);
  await sleep(200);
  if (view.getSnapshot().hasMore) await view.refresh(true);
  return { view, off };
}

type WorkLeaf = Extract<ReturnType<typeof historyViewLeaves<HistoryMessageSource>>[number], { type: 'work' }>;

function workLeaves(view: HistoryViewController<HistoryMessageSource>): WorkLeaf[] {
  return historyViewLeaves(view.getSnapshot().items).filter((item): item is WorkLeaf => item.type === 'work');
}

async function expandAndLoad(view: HistoryViewController<HistoryMessageSource>, key: string): Promise<void> {
  view.setExpanded(key, true);
  await until(() => {
    const detail = view.getSnapshot().details.get(key);
    return !!detail && !detail.loading && (detail.complete || detail.error !== null);
  }, `details of ${key}`);
}

async function expandWorkGroups(task: OpenTask, largeResultAt: number): Promise<string> {
  const leaves = workLeaves(task.view);
  const expanded = task.view.getSnapshot().expanded;
  const large = leaves.find((item) => item.summary.startedAtMs <= largeResultAt && largeResultAt <= item.summary.endedAtMs);
  if (!large) throw new Error('large result work group is not on the latest page');
  const older = leaves.find((item) => item.key !== large.key && !item.summary.isStreaming && !expanded.has(item.key));
  if (!older) throw new Error('no folded history work group on the latest page');
  if (expanded.has(large.key)) throw new Error('large result work group is already expanded');
  await expandAndLoad(task.view, older.key);
  task.view.setExpanded(older.key, false);
  await expandAndLoad(task.view, large.key);
  return large.key;
}

interface ListedSession { id: string; updatedAt: string; status?: string; source?: string; activeTurnStartedAt?: number | null; lastTurnEndedAt?: number | null }

async function refreshSidebar(controller: BaselineController, options: {
  openSessionId?: string;
  cached?: ReadonlySet<string>;
  prefetched?: Map<string, string>;
}): Promise<void> {
  const profile = controller.profile;
  const listArgs = [200, 'active', { includePinned: true, fresh: true }];
  let listed: ListedSession[];
  if (profile.id === 'phone') {
    const [list] = await Promise.all([
      controller.invoke<ListedSession[]>('local-db:sessions:list', listArgs),
      controller.invoke('maker:list-active', [{ summary: true, snapshotVersion: 2 }]),
    ]);
    listed = list;
    await controller.invoke('sidebar-settings:get-project-aliases', []);
  } else {
    await controller.invoke('sidebar-settings:get-project-aliases', []);
    listed = await controller.invoke<ListedSession[]>('local-db:sessions:list', listArgs);
    await controller.invoke('local-db:history:query', [{ tool: 'list_sessions', args: { source: 'bot', time_field: 'activity', limit: 200 } }]);
    await Promise.all([
      controller.invoke('maker:schedule:list-sidebar-index-runs', []),
      controller.invoke('maker:schedule:list', [null, { sessionBindings: true }]),
    ]);
  }
  if (profile.id === 'phone') await sleep(1_500);
  const targets = selectHistoryPrefetchSessions(listed, {
    eligible: (session) => session.status !== 'archived' && session.source !== 'scheduler' && session.id !== options.openSessionId,
    prefetchedAt: (id) => options.prefetched?.get(id),
  }).filter((session) => !options.cached?.has(session.id));
  for (const session of targets) {
    await controller.invoke('local-db:messages:view', [session.id, profile.prefetchViewOptions()]);
    const version = historyPrefetchVersion(session);
    if (version !== undefined) options.prefetched?.set(session.id, version);
  }
}

async function connect(
  env: ScenarioEnv,
  profile: ControllerProfile,
  options: { idleMs?: number; topics?: string[] } = {},
): Promise<BaselineController> {
  const controller = startBaselineController({
    profile,
    wsUrl: env.wsUrl,
    credential: env.credentials.get(profile.deviceId)!,
    hostDeviceId: env.host.deviceId,
    meter: env.meter,
    shaper: env.shaper,
    timing: env.controllerTiming,
    dropTransfer: env.dropTransfer,
  });
  await until(() => controller.client.getStatus() === 'online', `${profile.id} online`);
  await controller.openLink();
  await controller.subscribe(options.topics ?? ['sessions']);
  await settle(env, controller, 60_000, options.idleMs ?? SETTLE_IDLE_MS);
  return controller;
}

type TopicRegistry = InstanceType<MobileRecoveryCore['DeviceLinkTopicRegistry']>;

function createPhoneRecovery(core: MobileRecoveryCore, controller: BaselineController, hostId: string,
  openSessionId: string | null, rebuild: (sessionId: string) => Promise<unknown>) {
  const registry: TopicRegistry = new core.DeviceLinkTopicRegistry();
  registry.trackOpenLink(hostId);
  registry.trackSubscribe('home', hostId, ['sessions']);
  if (openSessionId) registry.trackSubscribe(`session:${openSessionId}`, hostId, ['sessions', `session:${openSessionId}`]);
  const state = { reseeds: 0, done: false };
  const scheduler = new PeerRecoveryScheduler(async (deviceId) => {
    const result = await core.rehydrateDeviceLinkPeer(registry.snapshotDevice(deviceId), {
      createDeviceSendCohort: () => 0,
      capturePresenceEpoch: () => 0,
      captureResponseEvidenceEpoch: () => 0,
      isPresenceEpochCurrent: () => true,
      isResponseEvidenceEpochCurrent: () => true,
      openLink: (id) => ({
        capturedPresenceEpoch: 0,
        capturedResponseEvidenceEpoch: 0,
        request: controller.client.openLink(id, {
          controllerName: controller.profile.deviceName,
          protocolVersion: PROTOCOL_VERSION,
          appVersion: '0.0.0-baseline',
          capabilities: controller.profile.controllerCapabilities,
        } satisfies LinkOpenPayload),
      }),
      subscribe: (_id, topics) => controller.subscribe([...topics]),
      requestSessionsReseed: () => { state.reseeds++; },
      rebuildSessionSnapshot: (_id, sid) => rebuild(sid),
    });
    const retry = result.transientFailures > 0;
    if (!retry) state.done = true;
    return { retry };
  }, { retryBaseMs: 200, retryMaxMs: 1_000 });
  return { state, scheduler };
}

interface ReconnectOptions {
  offlineWork?: () => Promise<unknown>;
  prefetched?: Map<string, string>;
  requireReseed?: boolean;
}

async function reconnectPhone(env: ScenarioEnv, controller: BaselineController, task: OpenTask, sessionId: string,
  options: ReconnectOptions = {}): Promise<void> {
  const core = await loadMobileRecoveryCore();
  const { state, scheduler } = createPhoneRecovery(core, controller, env.host.deviceId, sessionId, async (sid) => {
    await Promise.all([
      task.view.refresh(false, true),
      controller.invoke('maker:get-pending-interactions', [sid]),
      controller.invoke('maker:input:get-projection', [sid]),
      controller.invoke('maker:goal:get-status', [sid]),
    ]);
  });
  controller.dropNetwork();
  await until(() => controller.client.getStatus() !== 'online', 'phone offline');
  await (options.offlineWork ?? (() => runHostTurn(env.host, sessionId, 901, CATCH_UP_TURN)))();
  await sleep(500);
  controller.restoreNetwork();
  await until(() => controller.client.getStatus() === 'online', 'phone back online');
  scheduler.request(env.host.deviceId);
  const rerun = Promise.all([
    controller.invoke('local-db:sessions:get', [sessionId]),
    controller.invoke('maker:list-active', [{ summary: true, snapshotVersion: 2 }]),
  ]);
  await until(() => state.done, 'phone recovery');
  await rerun;
  scheduler.pause();
  if (options.requireReseed && state.reseeds === 0) throw new Error('reconnect recovery did not reseed the task list');
  if (state.reseeds > 0) await refreshSidebar(controller, { openSessionId: sessionId, prefetched: options.prefetched });
}

async function reconnectDesktop(env: ScenarioEnv, controller: BaselineController, task: OpenTask, sessionId: string,
  options: ReconnectOptions = {}): Promise<void> {
  controller.dropNetwork();
  await until(() => controller.client.getStatus() !== 'online', 'desktop offline');
  await (options.offlineWork ?? (() => runHostTurn(env.host, sessionId, 902, CATCH_UP_TURN)))();
  await sleep(500);
  controller.restoreNetwork();
  await until(() => controller.client.getStatus() === 'online', 'desktop back online');
  if (controller.client.needsLinkRecovery(env.host.deviceId)) await controller.openLink();
  await controller.subscribe(['sessions', `session:${sessionId}`]);
  await Promise.all([
    (async () => {
      await controller.subscribe(['sessions']);
      await refreshSidebar(controller, { openSessionId: sessionId, prefetched: options.prefetched });
    })(),
    (async () => {
      await controller.subscribe([`session:${sessionId}`]);
      await Promise.all([task.view.refresh(false, true), controller.invoke('maker:get-pending-interactions', [sessionId])]);
    })(),
  ]);
}

export async function runProfile(env: ScenarioEnv, profile: ControllerProfile, options: { v1Only?: boolean } = {}): Promise<void> {
  liveRow = 0;
  liveClock = FIXTURE_EPOCH + 60_000;
  setStage(env, 'connect');
  let controller = await connect(env, profile);

  setStage(env, 'open_long_task');
  const task = profile.id === 'phone'
    ? await openPhoneTask(controller, LONG_SESSION_ID)
    : await openDesktopTask(controller, LONG_SESSION_ID);
  await settle(env, controller);

  setStage(env, 'live_turn');
  const largeResultAt = await runHostTurn(env.host, LONG_SESSION_ID, 900, LIVE_TURN, { step: () => settle(env, controller) });
  if (largeResultAt === null) throw new Error('live turn did not publish its large result');
  await settle(env, controller);

  setStage(env, 'reconnect');
  if (profile.id === 'phone') await reconnectPhone(env, controller, task, LONG_SESSION_ID);
  else await reconnectDesktop(env, controller, task, LONG_SESSION_ID);
  await settle(env, controller);

  setStage(env, 'teardown');
  task.off();
  controller.close();
  await settle(env, null);


  setStage(env, 'connect_cold');
  controller = await connect(env, profile);
  setStage(env, 'sidebar_refresh');
  await refreshSidebar(controller, {});
  await settle(env, controller);
  if (options.v1Only) {
    setStage(env, 'teardown');
    controller.close();
    await settle(env, null);
    return;
  }

  setStage(env, 'extra_open');
  const extra = profile.id === 'phone'
    ? await openPhoneTask(controller, LONG_SESSION_ID)
    : await openDesktopTask(controller, LONG_SESSION_ID);
  await settle(env, controller);

  setStage(env, 'live_turn_tool_results');
  await runToolResultsTurn(env.host, LONG_SESSION_ID, 903, () => settle(env, controller));
  await settle(env, controller);

  setStage(env, 'expand_work_groups');
  await expandWorkGroups(extra, largeResultAt);
  await settle(env, controller);

  setStage(env, 'live_turn_with_expanded');
  await runHostTurn(env.host, LONG_SESSION_ID, 904, EXPANDED_TURN, { step: () => settle(env, controller) });
  await settle(env, controller);

  setStage(env, 'teardown');
  extra.off();
  controller.close();
  await settle(env, null);
}

const CHANGED_SESSION_ID = fixtureId('tbside', 3);

async function touchSession(host: BaselineHost, sessionId: string, at: number, seed: number): Promise<void> {
  const random = createRandom(seed);
  await host.persist(sessionId, { clientId: fixtureId('v3touch', at % 100_000), role: 'assistant', content: zhProse(random, 300), toolUseId: null, agentMeta: { turnCompleted: true }, createdAt: at });
}

async function phoneBackgroundForeground(env: ScenarioEnv, controller: BaselineController, prefetched: Map<string, string>,
  change: (() => Promise<void>) | null): Promise<void> {
  const core = await loadMobileRecoveryCore();
  const { state, scheduler } = createPhoneRecovery(core, controller, env.host.deviceId, null, async () => undefined);
  const departures = env.host.peerOfflineCount(controller.profile.deviceId);
  if (readHarnessSwitches().phoneStopRetainResultCache) {
    (controller.client.stop as (options?: { retainResultCache?: boolean }) => void).call(controller.client, { retainResultCache: true });
  } else controller.client.stop();
  await until(() => env.host.peerOfflineCount(controller.profile.deviceId) > departures, 'host sees phone offline');
  if (change) await change();
  controller.client.connectAllNow('appstate-active', { overrideCongestionCooldown: true, keepInFlightAttempt: true });
  await until(() => controller.client.getStatus() === 'online', 'phone foreground online');
  scheduler.request(env.host.deviceId);
  await until(() => state.done, 'phone foreground recovery');
  scheduler.pause();
  if (state.reseeds === 0) throw new Error('foreground recovery did not reseed the task list');
  await controller.invoke('sidebar-settings:get-project-aliases', []);
  await refreshSidebar(controller, { prefetched });
}

async function desktopReconcileTick(controller: BaselineController): Promise<void> {
  await controller.invoke('sidebar-settings:get-project-aliases', []);
  await controller.invoke('local-db:sessions:list', [200, 'active', { includePinned: true }]);
  await controller.invoke('local-db:history:query', [{ tool: 'list_sessions', args: { source: 'bot', time_field: 'activity', limit: 200 } }]);
}

export async function runListRepeat(env: ScenarioEnv, profile: ControllerProfile, suffix = ''): Promise<void> {
  const at = FIXTURE_EPOCH + 3_600_000;
  const prefetched = new Map<string, string>();
  setStage(env, `v3_connect${suffix}`);
  const controller = await connect(env, profile);
  setStage(env, `v3_list_first${suffix}`);
  await refreshSidebar(controller, { prefetched });
  await settle(env, controller);
  if (profile.id === 'phone') {
    setStage(env, `foreground_list_unchanged${suffix}`);
    await phoneBackgroundForeground(env, controller, prefetched, null);
    await settle(env, controller);
    setStage(env, `foreground_list_changed${suffix}`);
    await phoneBackgroundForeground(env, controller, prefetched, () => touchSession(env.host, CHANGED_SESSION_ID, at, 905));
    await settle(env, controller);
  } else {
    setStage(env, `v3_tick_first${suffix}`);
    await desktopReconcileTick(controller);
    await settle(env, controller);
    setStage(env, `reconcile_list_unchanged${suffix}`);
    await desktopReconcileTick(controller);
    await settle(env, controller);
    setStage(env, `reconcile_list_changed${suffix}`);
    await touchSession(env.host, CHANGED_SESSION_ID, at, 905);
    await desktopReconcileTick(controller);
    await settle(env, controller);
  }
  setStage(env, 'teardown');
  controller.close();
  await settle(env, null);
}

const EXPANDED_RUNNING_TURN = { ...LONG_TURN, largeResultBytes: 1, textDeltas: 40 };

async function expandRunningGroup(env: ScenarioEnv, task: OpenTask): Promise<void> {
  let key: string | undefined;
  await until(() => {
    key = workLeaves(task.view).find((item) => item.summary.isStreaming)?.key;
    return key !== undefined;
  }, 'running work group on the open view');
  if (task.view.getSnapshot().expanded.has(key!)) throw new Error('running work group is already expanded');
  await expandAndLoad(task.view, key!);
  await until(() => env.meter.idleMs() >= 300, 'expand requests delivered');
}

export async function runV4(env: ScenarioEnv, profile: ControllerProfile): Promise<void> {
  liveRow = 500;
  liveClock = FIXTURE_EPOCH + 7_200_000;
  const prefetched = new Map<string, string>();
  setStage(env, 'v4_connect');
  const controller = await connect(env, profile);
  setStage(env, 'v4_home');
  await refreshSidebar(controller, { prefetched });
  await settle(env, controller);
  setStage(env, 'v4_open');
  const task = profile.id === 'phone'
    ? await openPhoneTask(controller, LONG_SESSION_ID)
    : await openDesktopTask(controller, LONG_SESSION_ID);
  await settle(env, controller);
  const reconnect = profile.id === 'phone' ? reconnectPhone : reconnectDesktop;

  setStage(env, 'reconnect_after_prefetch');
  await reconnect(env, controller, task, LONG_SESSION_ID, {
    offlineWork: () => runHostTurn(env.host, LONG_SESSION_ID, 911, CATCH_UP_TURN), prefetched, requireReseed: true,
  });
  await settle(env, controller);

  setStage(env, 'reconnect_after_prefetch_noskip');
  await reconnect(env, controller, task, LONG_SESSION_ID, {
    offlineWork: () => runHostTurn(env.host, LONG_SESSION_ID, 912, CATCH_UP_TURN), requireReseed: true,
  });
  await settle(env, controller);

  setStage(env, 'reconnect_after_long_turn');
  await reconnect(env, controller, task, LONG_SESSION_ID, {
    offlineWork: () => runToolResultsTurn(env.host, LONG_SESSION_ID, 913), prefetched, requireReseed: true,
  });
  await settle(env, controller);

  setStage(env, 'live_turn_expanded_running');
  await runHostTurn(env.host, LONG_SESSION_ID, 914, EXPANDED_RUNNING_TURN, {
    resolvedContent: true,
    beforeLargeResult: () => expandRunningGroup(env, task),
    step: () => settle(env, controller),
  });
  await settle(env, controller);

  setStage(env, 'teardown');
  task.off();
  controller.close();
  await settle(env, null);
}

const WEAK_NET_RESOURCE_CLIENT = {
  protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION,
  primitives: ['markdown', 'status', 'plugin-capabilities'],
  locale: 'zh-CN',
};

const WEAK_NET_RESOURCE_COLLECTIONS = ['plugins', 'teammates', 'bot-groups'] as const;

async function readComposerCatalog(
  controller: BaselineController,
  knownIcons: Set<string>,
): Promise<GhostComposerEntry[]> {
  if (controller.profile.id === 'desktop') {
    const known = [...knownIcons];
    const entries = await controller.invoke<GhostComposerEntry[]>(GHOST_COMPOSER_LIST_CHANNEL, [
      '/workspace/demo',
      { iconRefs: 1, ...(known.length ? { knownIcons: known } : {}) },
    ]);
    for (const entry of entries) {
      if (entry.iconRef && entry.iconDataUrl) knownIcons.add(entry.iconRef);
    }
    return entries;
  }
  return controller.invoke<GhostComposerEntry[]>(GHOST_COMPOSER_LIST_CHANNEL, ['/workspace/demo']);
}

async function readModelCatalogBurst(controller: BaselineController): Promise<void> {
  const snapshot = await controller.invoke<{ status: string; locations: ControlledModelLocation[] }>(
    CONTROLLED_MODEL_CATALOG_CHANNEL,
    [{ op: 'locations' }],
  );
  const locations = snapshot?.locations ?? [];
  for (const location of locations) {
    await Promise.all([
      controller.invoke(CONTROLLED_MODEL_CATALOG_CHANNEL, [
        { op: 'read', agentDeviceId: location.agentDeviceId, channel: 'maker:provider:list', args: [] },
      ]),
      controller.invoke(CONTROLLED_MODEL_CATALOG_CHANNEL, [
        { op: 'read', agentDeviceId: location.agentDeviceId, channel: PLUGIN_ENGINES_INVOKE.LIST, args: [] },
      ]),
      controller.invoke(CONTROLLED_MODEL_CATALOG_CHANNEL, [
        { op: 'read', agentDeviceId: location.agentDeviceId, channel: 'maker:get-capabilities', args: ['claude-code'] },
      ]),
    ]);
  }
}

async function readRemoteResourceCollections(controller: BaselineController): Promise<void> {
  for (const collectionId of WEAK_NET_RESOURCE_COLLECTIONS) {
    await controller.invoke(REMOTE_RESOURCE_LIST_CHANNEL, [{ client: WEAK_NET_RESOURCE_CLIENT, collectionId }]);
  }
}

async function readProjectAutoIcons(controller: BaselineController, keys: readonly string[]): Promise<void> {
  for (const projectKey of keys) {
    const raw = await controller.invoke<unknown>(PROJECT_AUTO_ICON_CHANNEL, [{ projectKey }]);
    const parsed = parseAutomaticProjectIcon(raw);
    if (!parsed || !parsed.image) throw new Error('expected valid non-empty AutomaticProjectIcon from weak-net fixture');
  }
}

export async function runV5WeakNet(env: ScenarioEnv, profile: ControllerProfile): Promise<void> {
  const knownComposerIcons = new Set<string>();
  setStage(env, 'v5_connect');
  const controller = await connect(env, profile, {
    idleMs: WEAK_NET_SETTLE_IDLE_MS,
    topics: ['sessions', `session:${LONG_SESSION_ID}`],
  });

  setStage(env, 'weak_net_cold_boot');
  await Promise.all([
    controller.invoke('maker:schedule:list-sidebar-index-runs', []),
    readProjectAutoIcons(controller, WEAK_NET_PROJECT_KEYS),
    readComposerCatalog(controller, knownComposerIcons),
    readRemoteResourceCollections(controller),
    (async () => {
      await controller.invoke(REMOTE_DESKTOP_CHANNEL, [{ op: 'capabilities' }]);
      await controller.invoke(REMOTE_DESKTOP_CHANNEL, [{ op: 'screens' }]);
    })(),
    readModelCatalogBurst(controller),
  ]);
  await settle(env, controller, 120_000, WEAK_NET_SETTLE_IDLE_MS);

  setStage(env, 'weak_net_warm_unchanged');
  await Promise.all([
    controller.invoke('maker:schedule:list-sidebar-index-runs', []),
    readProjectAutoIcons(controller, WEAK_NET_PROJECT_KEYS.slice(0, 2)),
    readComposerCatalog(controller, knownComposerIcons),
    readRemoteResourceCollections(controller),
    (async () => {
      await controller.invoke(REMOTE_DESKTOP_CHANNEL, [{ op: 'screens' }]);
      await controller.invoke(REMOTE_DESKTOP_CHANNEL, [{ op: 'screens' }]);
    })(),
    readModelCatalogBurst(controller),
  ]);
  await settle(env, controller, 120_000, WEAK_NET_SETTLE_IDLE_MS);

  env.host.mutateWeakNet(1);
  setStage(env, 'weak_net_warm_changed');
  await Promise.all([
    controller.invoke('maker:schedule:list-sidebar-index-runs', []),
    readProjectAutoIcons(controller, WEAK_NET_PROJECT_KEYS),
    readComposerCatalog(controller, knownComposerIcons),
    readRemoteResourceCollections(controller),
    (async () => {
      for (let tick = 0; tick < 3; tick++) {
        await controller.invoke(REMOTE_DESKTOP_CHANNEL, [{ op: 'screens' }]);
      }
    })(),
    readModelCatalogBurst(controller),
  ]);
  await settle(env, controller, 120_000, WEAK_NET_SETTLE_IDLE_MS);

  setStage(env, 'weak_net_reconnect_retransmit');
  controller.dropNetwork();
  await until(() => controller.client.getStatus() !== 'online', `${profile.id} weak-net offline`);
  env.host.mutateWeakNet(2);
  controller.restoreNetwork();
  await until(() => controller.client.getStatus() === 'online', `${profile.id} weak-net back online`);
  if (controller.client.needsLinkRecovery(env.host.deviceId)) await controller.openLink();
  await controller.subscribe(['sessions', `session:${LONG_SESSION_ID}`]);
  env.shaper?.setDropRule(createDropOnceReliableResultRule([1, 2]));
  try {
    await Promise.all([
      controller.invoke('maker:schedule:list-sidebar-index-runs', []),
      controller.invoke(REMOTE_DESKTOP_CHANNEL, [{ op: 'screens' }]),
    ]);
    await Promise.all([
      controller.invoke(REMOTE_RESOURCE_LIST_CHANNEL, [
        { client: WEAK_NET_RESOURCE_CLIENT, collectionId: 'plugins' },
      ]),
      readComposerCatalog(controller, knownComposerIcons),
      controller.invoke(CONTROLLED_MODEL_CATALOG_CHANNEL, [{ op: 'locations' }]),
    ]);
  } finally {
    env.shaper?.setDropRule(null);
  }
  await settle(env, controller, 120_000, WEAK_NET_SETTLE_IDLE_MS);

  setStage(env, 'teardown');
  controller.close();
  await settle(env, null, 60_000, WEAK_NET_SETTLE_IDLE_MS);
}
