import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { payload, sampleToolArgs } from './hostToolSamplesFixture.js';
import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { SharedGuestInflightTracker, composePendingGhostCallLookup, handlePluginHostToolRequest, isPluginHostToolSharedGuestCaller, resolvePendingGhostCallSessionIds, type PluginHostToolPorts } from '../hostToolSlot.js';
import { createCompanionWatchHub, handlePluginCompanionRequest } from '../pluginCompanionSlot.js';
import type { InstalledGhost } from '../../../shared/ghost.js';
import type { ModelPriceOverridesSnapshot } from '../../usage/modelPriceOverrideStore.js';

const tempDirs: string[] = [];
const tempDir = (prefix: string) => {
  const created = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(created);
  return created;
};
afterAll(() => {
  for (const created of tempDirs) rmSync(created, { recursive: true, force: true });
});
import { authorizePluginHostToolCall, clearHostToolProviders, createHostToolRuntime, disposePluginHostTools, getPluginHostToolCaller, runPluginHostToolCall, setHostToolProviders } from '../../mcp-integrations/hostToolCaller.js';
import { createGroupChatToolCallbacks } from '../../mcp-integrations/groupChatToolCallbacks.js';
import { createChatServerAgentTools } from '../../maker-ipc/chatServerAgentTools.js';
import { createTaskToolCallAuthorizer } from '../../maker-ipc/taskToolCallAuthorizer.js';
import { captureTaskActionSyncGuard, captureTaskActionDeliveryGuard, hasTaskActionAuthorization, bindTaskActionInput, taskActionInputGuard } from '../../maker-ipc/taskActionAuthorization.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { createGhostProductionCallbacks, hostAgentRequests, hostCardDelivery } from './ghostProductionCallbacksFixture.js';
import { findGhostTargetForInstanceIdIn } from '../ghostAvailability.js';
import { createGhostPageBridge } from '../../../shared/ghostPageBridge.js';
import type { HostToolCaller, HostToolRuntime, SchedulerMcpDeps, SshHostSnapshotLike } from '@cindy/mcps';
import { createLiziMcpProviders } from '../../../../../../packages/lizi-mcps/src/providers.js';
import { createSchedulerMcpServer } from '../../../../../../packages/lizi-mcps/src/cindy_schedulerMcpServer.js';
import { createXdtHelperMcpServer } from '../../../../../../packages/lizi-mcps/src/lizi_xdtHelperMcpServer.js';
import { createBrowserMcpServer } from '../../../../../../packages/lizi-mcps/src/browser/server.js';
import { createComputerMcpServer } from '../../../../../../packages/lizi-mcps/src/computer/server.js';
import { createSshMcpServer } from '../../../../../../packages/lizi-mcps/src/cindy_sshMcpServer.js';
import { createCindyDocsMcpServer } from '../../../../../../packages/lizi-mcps/src/cindy_docsMcpServer.js';
import { createToolResultRetention } from '../toolResultRetention.js';
import { Scheduler, type Schedule } from '@cindy/maker-scheduler';
import { withPluginSchedulerApproval } from '../pluginSchedulerApproval.js';
import { GhostRuntime, type SandboxHandle } from '../runtime/GhostRuntime.js';
import { GhostPipeDispatcher } from '../pipeDispatcher.js';
import { GhostNodeRuntimeBroker, type NodeWorkerProcess } from '../nodeRuntimeBroker.js';
import { GhostSubscriptionGateway } from '../subscriptionGateway.js';
import { GhostTaskEventIndex } from '../taskEventIndex.js';
import { applyAgentIslandEvent, buildAllSessionActivitySnapshots, createAgentIslandState } from '../../agent-island/state.js';
import { toSessionActivity } from '../../agent-island/sessionActivitySnapshot.js';
import { createRuntimePluginInputHooks } from '../../maker-ipc/runtimePluginTaskBindings.js';
import { isSharedGuestTurnActive, markSharedGuestSteer, wasSharedGuestTurn, withSharedGuestInput, withSharedGuestTurn } from '../../maker-host/sharedGuestTurnRegistry.js';
import { GhostSessionActivityTracker } from '../ghostSessionActivity.js';
import { GhostErrandSlot } from '../errandSlot.js';
import { GhostAgentSlot } from '../agentSlot.js';
import { createGhostErrandRunner } from '../../maker-ipc/ghostErrandRunner.js';
import { GhostCindySlot } from '../cindySlot.js';
import { GhostFsSlot } from '../fsSlot.js';
import { GhostNetworkSlot } from '../networkSlot.js';
import { PluginDownloadSlot } from '../downloadSlot.js';
import { HostTerminalService } from '../../terminal/hostTerminalService.js';
import { createTerminalToolExecutor } from '../../terminal/terminalToolAccess.js';
import { isValidPluginInstallRelId, pluginInstallStoragePart } from '../../../shared/pluginIdentity.js';

const uiPipe = createGhostProductionCallbacks<{
  send(event: { sender: { id: number; isDestroyed(): boolean } }, payload: unknown): Promise<unknown>;
}>({ variables: ['executionPipe'], callbacks: { send: ['ipcMain.handle', 'ghost-pipe:send'] } });
const production = createGhostProductionCallbacks<{
  requestPluginHostToolCall(id: string, payload: unknown, current: () => boolean): Promise<unknown>;
}>({ functions: ['requestPluginHostToolCall', 'requestCurrentPluginHostToolCall'] });

const lifecycle = createGhostProductionCallbacks<{ getGhostRuntime(): GhostRuntime }>({
  functions: ['getGhostRuntime', 'disposePluginRuntimeHostServices'], initialize: 'let runtimeSingleton = null;',
});
const hostLifecycle = createGhostProductionCallbacks<{ runtime: GhostRuntime }>({
  source: new URL('../../../../../host/src/plugins/runtime.ts', import.meta.url),
  variables: ['disposeRuntimeHostServices', 'chromiumFailure', 'runtime'],
});

function fixture() {
  let ghost: InstalledGhost | null = {
    enabled: true, dir: '/fixture/dashboard', approval: { state: 'approved', revision: 'r1' },
    manifest: { schemaVersion: 3, id: 'dashboard', name: 'Dashboard', version: '1.0.0', kind: 'chip', entry: 'main.js',
      agent: { hostTools: ['history', 'control', 'scheduler'] } },
  };
  let generation = 1;
  let pageLive = true;
  const owner = () => ({ dataOwnerId: 'owner', ownerGeneration: generation });
  const result = { content: [{ type: 'text' as const, text: '{"ok":true,"items":["task"]}' }], _meta: { unchanged: true } };
  const invoke = vi.fn(async (_name: string, _args: Record<string, unknown>) => result);
  const commonAuthorize = createTaskToolCallAuthorizer({
    getDb: () => ({} as never), isScopeCurrent: () => true, authorizePluginCall: authorizePluginHostToolCall,
  });
  const ports: PluginHostToolPorts = {
    owner, getGhost: () => ghost,
    createRuntime: (_server, caller) => ({
      describe: name => ({ name, category: name === 'list_sessions' ? 'history' : name === 'schedule_list' ? 'scheduler' : name === 'archive_sessions' || name === 'send_to_session' ? 'control' : 'auth' }),
      call: async (tool, args) => {
        const authorization = await commonAuthorize({ caller, sessionId: undefined, server: _server as 'cindy_helper', tool, args });
        if (!authorization.ok) throw new Error(authorization.errorCode);
        return authorization.run!(() => invoke(tool, args ?? {}));
      },
      close: vi.fn(async () => {}),
    }),
    recordCall: vi.fn(),
  };
  const call = (tool = 'list_sessions', args: Record<string, unknown> = {}) => handlePluginHostToolRequest('dashboard', {
    type: 'host-tool-request', server: tool === 'schedule_list' ? 'cindy_scheduler' : 'cindy_helper', tool, args,
  }, () => pageLive, ports);
  return { ports, invoke, result, call, closePage: () => { pageLive = false; }, get ghost() { return ghost!; }, remove: () => { ghost = null; }, changeOwner: () => { generation++; } };
}

const serviceGroups = ['scheduler', 'browser', 'computer', 'ssh', 'docs'] as const;
const noEffect = async () => {};
const schedule = { id: 'fixture', name: 'Fixture', status: 'active', executionMode: 'agent' } as const;
const sshHost: SshHostSnapshotLike = {
  config: { id: 'x', hostname: 'fixture.test', user: 'fixture', port: 22, authMethod: 'agent', source: 'manual' },
  status: 'ready', statusChangedAt: 0,
};

function createServiceFixture(group: (typeof serviceGroups)[number], root: string) {
  const context = (hostCaller: Extract<HostToolCaller, { kind: 'plugin' }>) =>
    ({ agentKind: 'claude-code' as const, workingDir: root, hostCaller });
  const factories = {
    scheduler: caller => createSchedulerMcpServer({
      authorizeCall: authorizePluginHostToolCall,
      getScheduler: () => ({
        get: async () => schedule, list: async () => [schedule], create: async () => schedule,
        updateFromCurrent: async () => schedule, pause: async () => schedule, resume: async () => schedule,
        listRuns: async () => [], runNow: async () => 'fixture-run', delete: noEffect,
        silenceRun: () => true, notifyRun: () => true,
      }) as unknown as Scheduler,
      hookScript: { install: async () => ({ command: 'fixture', filePath: 'fixture', content: 'fixture',
        test: { status: 'passed', decision: 'run', exitCode: 0, durationMs: 0, stdout: '', stderr: '',
          stdoutTruncated: false, stderrTruncated: false, timedOut: false, aborted: false } }) },
      webhookManagement: { list: async () => [], release: noEffect, restore: noEffect },
      pluginEventSources: async () => [],
      listModels: async () => ({ ok: true, agentDeviceId: null, locations: [] }),
    }, context(caller)).hostTools,
    browser: () => createBrowserMcpServer({
      getRuntime: () => ({ call: async ({ action }) => ({ action, ok: true, data: {} }) }),
    }).hostTools,
    computer: caller => createComputerMcpServer({
      getStatus: async () => ({ installed: true, executablePath: null, version: null, daemonRunning: true,
        installCommand: '', docsUrl: '' }),
      callTool: async () => ({ ok: true, status: 'satisfied', effect: 'confirmed', capture_id: 'fixture' }),
    }, { getSessionContext: () => context(caller) }).hostTools,
    ssh: () => createSshMcpServer({
      getPool: async () => ({ list: () => [sshHost], get: () => ({
        exec: async () => ({ stdout: 'fixture', stderr: '', exitCode: 0, signal: null }),
      }) }),
      ensureReady: noEffect, addHost: noEffect, listHosts: async () => [sshHost],
      updateHost: async () => sshHost, removeHost: noEffect,
      reloadConfig: async () => ({ diagnostic: null, warningCount: 0 }),
      redactSensitiveText: (_host, value) => value,
    }).hostTools,
    docs: caller => createCindyDocsMcpServer({
      writeDocsOutput: noEffect,
      renderHtmlToPdf: async () => ({ buffer: Buffer.from('%PDF-1.4'), fontsReady: true }),
      inspectPdf: async () => ({ numPages: 1, pagesInspected: 1, pages: [{
        page: 1, width: 600, height: 800, rotation: 0, textChars: 7, textPreview: 'Fixture',
        drawOps: 1, imageOps: 0, blank: false, visibilityUnverified: false,
      }] }),
    }, context(caller)).hostTools,
  } satisfies Record<(typeof serviceGroups)[number], (caller: Extract<HostToolCaller, { kind: 'plugin' }>) => HostToolRuntime>;
  return factories[group];
}

const pointer = { pid: 1, window_id: 2, x: 1, y: 2 };
const serviceSamples: Record<string, Record<string, unknown>> = {
  browser: { action: 'status' },
  schedule_create: { prompt: 'Fixture', cronExpr: '0 9 * * *', timezone: 'UTC' },
  schedule_set_pre_run_hook: { script: 'process.exit(0)' },
  schedule_silence_current_run: { runId: 'fixture-run' },
  schedule_notify_current_run: { runId: 'fixture-run' },
  ssh_update_host: { user: 'fixture' },
  click: pointer, double_click: pointer, right_click: pointer, scroll: pointer,
  drag: { pid: 1, window_id: 2, from_x: 1, from_y: 2, to_x: 3, to_y: 4 },
  set_value: { pid: 1, window_id: 2, element_index: 0 },
  hotkey: { keys: ['cmd', 'c'] },
  verify_state: { pid: 1, window_id: 2, expect: [{ window: { exists: true } }] },
  start_recording: { output_dir: 'output' },
  replay_trajectory: { dir: 'recording', delay_ms: 0 },
  make_docx: { markdown: 'Fixture', outPath: 'fixture.docx' },
  make_pptx: { slides: [{ title: 'Fixture' }], outPath: 'fixture.pptx' },
  make_xlsx: { sheets: [{ name: 'Fixture', rows: [['fixture']] }], outPath: 'fixture.xlsx' },
  read_sheet: { path: 'fixture.csv' },
  render_pdf: { html: '<p>Fixture</p>', outPath: 'output.pdf' },
  inspect_pdf: { path: 'fixture.pdf' },
};

it.each(serviceGroups)('enforces declared %s group admission and executes every registered handler', async group => {
  const f = fixture();
  const server = `cindy_${group}`;
  const caller = { kind: 'plugin' as const, pluginId: 'dashboard', ...f.ports.owner() };
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'cindy-host-tool-fixture-')));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  if (group === 'docs') {
    await writeFile(path.join(root, 'fixture.csv'), 'name,value\nfixture,1\n');
    await writeFile(path.join(root, 'fixture.pdf'), '%PDF-1.4\n');
  }
  if (group === 'computer') {
    const turn = path.join(root, 'recording', 'turn-00001');
    await mkdir(turn, { recursive: true });
    await writeFile(path.join(turn, 'action.json'), JSON.stringify({ tool: 'click', arguments: pointer }));
  }
  const create = createServiceFixture(group, root);
  const runtime = create(caller);
  const tools = runtime.list?.() ?? [];
  await runtime.close();
  expect(tools.length).toBeGreaterThan(0);

  const representative = tools[0]!.name;
  const request = (tool: string, args: Record<string, unknown>) => handlePluginHostToolRequest('dashboard',
    { type: 'host-tool-request', server, tool, args }, () => true, f.ports);
  const entered = vi.fn();
  let snapshot: ReturnType<typeof getPluginHostToolCaller>;
  f.ports.createRuntime = (_server, hostCaller) => {
    const provider = create(hostCaller);
    return { ...provider, call: (name, args, signal) => {
      if (name === representative) snapshot = getPluginHostToolCaller();
      entered(name);
      return provider.call(name, args, signal);
    } };
  };
  f.ghost.manifest.agent!.hostTools = [];
  expect(code(await request(representative, {})), representative).toBe('PERMISSION_DENIED');
  expect(entered, representative).not.toHaveBeenCalled();
  f.ghost.manifest.agent!.hostTools = [group];

  const failures: string[] = [];
  for (const { name } of tools) {
    const probe = payload(await request(name, { reach_probe: true }));
    const schema = probe.data?.schema;
    expect(probe.errorCode ?? probe.code, name).toBe('INVALID_ARGS');
    expect(schema, name).toMatchObject({ type: 'object' });
    const args = sampleToolArgs(schema!, serviceSamples[name]);
    entered.mockClear();
    const result = payload(await request(name, args));
    expect(entered, name).toHaveBeenCalledExactlyOnceWith(name);
    if (name === representative) {
      expect(snapshot).toMatchObject({ caller, tool: name, server, argsJson: JSON.stringify(args) });
    }
    if (result.ok !== true && (result.errorCode ?? result.code) !== 'UNSUPPORTED_CAPABILITY') {
      const reason = result.data?.validation_errors ?? result.data?.hint ?? result.data?.message ?? result.message;
      failures.push(`${name}: ${result.errorCode ?? result.code} ${JSON.stringify(reason)}`);
    }
  }
  expect(failures).toEqual([]);
});

const code = (value: { content: Array<{ type: string; text?: string }> }) => JSON.parse(value.content[0]?.type === 'text' && typeof value.content[0].text === 'string' ? value.content[0].text : '{}').errorCode;

it('admits GitHub through the current whole-install approval and denies missing or revoked grants', async () => {
  const f = fixture();
  const call = vi.fn(async () => ({ ok: true, state: 'open' }));
  const ports: PluginHostToolPorts = { ...f.ports, createRuntime: (_server, caller) => {
    const server = createXdtHelperMcpServer({ github: { call }, authorizeCall: authorizePluginHostToolCall },
      { agentKind: 'claude-code', workingDir: '', hostCaller: caller });
    return { ...server.hostTools, close: () => server.close() };
  } };
  const pr = { repo: 'example/repo', number: 1 };
  const request = () => handlePluginHostToolRequest('dashboard', {
    type: 'host-tool-request', server: 'cindy_helper', tool: 'get_pr_status', args: { pr },
  }, () => true, ports);
  const approval = f.ghost.approval;
  expect(code(await request())).toBe('PERMISSION_DENIED');
  f.ghost.manifest.agent!.hostTools!.push('github');
  f.ghost.approval = { state: 'invalid' };
  expect(code(await request())).toBe('PERMISSION_DENIED');
  expect(call).not.toHaveBeenCalled();

  f.ghost.approval = approval;
  expect(await request()).toMatchObject({ content: [{ type: 'text', text: '{"ok":true,"state":"open"}' }] });
  expect(call).toHaveBeenCalledExactlyOnceWith(undefined, 'get_pr_status', { pr });
  f.ghost.enabled = false;
  expect(code(await request())).toBe('PERMISSION_DENIED');
  expect(call).toHaveBeenCalledTimes(1);
});

it('admits groups through installation approval, enforces explicit targets, blocks as_teammate, shared guests and mid-flight revocation', async () => {
  const f = fixture();
  const SELF_ID = '10000000-0000-4000-8000-000000000001';
  const ROOM_ID = '20000000-0000-4000-8000-000000000001';
  const MSG_ID = '30000000-0000-4000-8000-000000000001';
  const posted: Array<{ roomId: string; body: Record<string, unknown>; actorId?: string }> = [];
  const pendingCalls = new Map<string, { sessionId: string | null; sharedGuest: boolean }>();
  const guestSessions = new Set<string>();
  let disableDuringRead = false;
  let disableBeforeWrite = false;
  let disableBeforeReactionRetry = false;
  const room = {
    id: ROOM_ID,
    name: 'Tavern',
    topic: 'Sync',
    description: 'Group room',
    kind: 'group',
    state: 'joined',
    archived: false,
    response_mode: 'mentioned',
    speaking_mode: 'auto',
    updated_at: '2026-12-11T00:00:00Z',
  };
  const member = { id: SELF_ID, kind: 'human', name: 'Owner', displayName: 'Owner', role: 'owner', state: 'joined' };
  const sampleMessage = {
    id: MSG_ID,
    seq: '10',
    threadRootId: null,
    replyCount: 0,
    authorId: SELF_ID,
    author: { name: 'Owner', kind: 'human' },
    deleted: false,
    content: [{ type: 'text', text: 'Welcome to Tavern' }],
    createdAt: '2026-12-11T00:00:00Z',
  };
  const service = createChatServerAgentTools({
    ensureReady: async () => undefined,
    selfId: () => SELF_ID,
    supportsMessageSearch: () => true,
    caps: () => ({
      independentReplies: true,
      supportsMemberMentionAll: true,
      supportsMentionAudiences: true,
      supportsPersonalMentionHistory: true,
    }),
    api: (async (route: string) => {
      if (disableDuringRead) f.ghost.enabled = false;
      if (route.startsWith('/conversations?')) return [room];
      if (route.includes('/messages/search?')) return { hits: [{ conversationId: ROOM_ID, conversationName: room.name, message: sampleMessage, context: [] }], nextCursor: null };
      if (route.includes('/threads?')) return { threads: [{ replyCount: 1, lastReplySeq: '11', lastReplyAt: '2026-12-11T00:01:00Z', root: sampleMessage, latestReply: sampleMessage }], nextBefore: null };
      if (route.includes('/messages?')) return [sampleMessage];
      if (route.endsWith(`/messages/${MSG_ID}`)) return sampleMessage;
      return [];
    }) as never,
    postMessage: async (roomId, body, actorId, guard) => {
      if (disableBeforeWrite) f.ghost.enabled = false;
      await guard?.prepare?.();
      guard?.check?.();
      posted.push({ roomId, body, actorId });
      return { id: '30000000-0000-4000-8000-000000000099', seq: '12' } as never;
    },
    postReaction: async (roomId, _messageId, body, _actorId, guard) => {
      await guard?.prepare?.();
      guard?.check?.();
      if (disableBeforeReactionRetry) {
        f.ghost.enabled = false;
        await guard?.prepare?.();
        guard?.check?.();
      }
      posted.push({ roomId, body: { ...body, reaction: true } });
      return { ok: true } as never;
    },
    changed: () => undefined,
    recentSnapshot: async () => ({ room, members: [member], cursor: '10', messages: [sampleMessage] } as never),
    quoteSnapshot: async () => ({
      messageId: MSG_ID,
      authorName: 'Owner',
      authorKind: 'user',
      excerpt: 'Welcome',
      attachmentCount: 0,
      attachmentName: null,
      sequence: 10,
    }),
    projection: {
      memberName: m => m.displayName || m.name,
      shownMessages: msgs => msgs,
      isAssistant: m => m.kind === 'assistant',
    },
    ensureAssistantSessionsReady: async () => undefined,
  });
  const groupChat = createGroupChatToolCallbacks({
    getService: () => service,
    withAccountDataAccess: async (_sessionId, op) => {
      const plugin = getPluginHostToolCaller();
      const assertCurrent = async () => { plugin?.assertCurrent(); };
      await assertCurrent();
      const outcome = await op(assertCurrent);
      await assertCurrent();
      return outcome;
    },
    isSharedGuestCaller: () => {
      const plugin = getPluginHostToolCaller();
      if (!plugin) return false;
      return isPluginHostToolSharedGuestCaller(
        plugin.caller.pluginId,
        plugin.callId,
        {
          pendingCallInfoFor: (id, cid) => (id === 'dashboard' ? (pendingCalls.get(cid) ?? null) : null),
          pendingCallSessionIdFor: (id, cid) => (id === 'dashboard' ? (pendingCalls.get(cid)?.sessionId ?? null) : null),
          pendingCallSessionIdsFor: (id) => (id === 'dashboard'
            ? [...pendingCalls.values()].map(entry => entry.sessionId).filter((s): s is string => s !== null)
            : []),
          hasPendingSharedGuestCallFor: (id) => id === 'dashboard' && [...pendingCalls.values()].some(entry => entry.sharedGuest),
        },
        sessionId => guestSessions.has(sessionId),
      );
    },
  });
  const ports: PluginHostToolPorts = { ...f.ports, createRuntime: (_server, caller) => {
    const server = createXdtHelperMcpServer({ groupChat, authorizeCall: authorizePluginHostToolCall },
      { agentKind: 'claude-code', workingDir: '', hostCaller: caller });
    return { ...server.hostTools, close: () => server.close() };
  } };
  const invoke = (tool: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    handlePluginHostToolRequest('dashboard', {
      type: 'host-tool-request', server: 'cindy_helper', tool, args, ...extra,
    }, () => true, ports);
  const approval = f.ghost.approval;

  expect(code(await invoke('list_groups', {}))).toBe('PERMISSION_DENIED');
  expect(code(await invoke('send_group_message', { group_id: ROOM_ID, text: 'denied' }))).toBe('PERMISSION_DENIED');
  f.ghost.manifest.agent!.hostTools!.push('groups-read');
  f.ghost.approval = { state: 'invalid' };
  expect(code(await invoke('list_groups', {}))).toBe('PERMISSION_DENIED');

  f.ghost.approval = approval;
  expect(code(await invoke('list_groups', {}))).toBe('PERMISSION_DENIED');
  f.ghost.approvedGroupHostTools = ['groups-read'];
  expect(payload(await invoke('list_groups', {}))).toMatchObject({ ok: true, self_actor_id: SELF_ID, total: 1 });
  expect(payload(await invoke('get_group', {}))).toMatchObject({ ok: false, errorCode: 'GROUP_REQUIRED' });
  expect(payload(await invoke('get_group', { group_id: ROOM_ID }))).toMatchObject({ ok: true, group_id: ROOM_ID, name: 'Tavern' });
  expect(payload(await invoke('search_group_messages', { query: 'Welcome' }))).toMatchObject({ ok: true, server_search: true });
  expect(payload(await invoke('read_group_messages', { group_id: ROOM_ID }))).toMatchObject({ ok: true, group_id: ROOM_ID });
  expect(payload(await invoke('list_group_threads', { group_id: ROOM_ID }))).toMatchObject({ ok: true, group_id: ROOM_ID });
  expect(code(await invoke('send_group_message', { group_id: ROOM_ID, text: 'read-only plugin' }))).toBe('PERMISSION_DENIED');
  expect(code(await invoke('reply_group_thread', { group_id: ROOM_ID, target_message_id: MSG_ID, text: 'read-only plugin' }))).toBe('PERMISSION_DENIED');
  expect(code(await invoke('set_group_reaction', { group_id: ROOM_ID, message_id: MSG_ID, emoji: '👍', present: true }))).toBe('PERMISSION_DENIED');
  expect(posted).toHaveLength(0);

  f.ghost.manifest.agent!.hostTools = ['groups-write'];
  expect(code(await invoke('send_group_message', { group_id: ROOM_ID, text: 'legacy unapproved write' }))).toBe('PERMISSION_DENIED');
  f.ghost.approvedGroupHostTools = ['groups-write'];
  expect(code(await invoke('list_groups', {}))).toBe('PERMISSION_DENIED');
  expect(code(await invoke('get_group', { group_id: ROOM_ID }))).toBe('PERMISSION_DENIED');
  expect(code(await invoke('search_group_messages', { query: 'Welcome' }))).toBe('PERMISSION_DENIED');
  expect(code(await invoke('read_group_messages', { group_id: ROOM_ID }))).toBe('PERMISSION_DENIED');
  expect(code(await invoke('list_group_threads', { group_id: ROOM_ID }))).toBe('PERMISSION_DENIED');

  f.ghost.manifest.agent!.hostTools = ['groups-read', 'groups-write'];
  f.ghost.approvedGroupHostTools = ['groups-read', 'groups-write'];
  expect(payload(await invoke('send_group_message', { group_id: ROOM_ID, text: 'spoof', as_teammate: true }))).toMatchObject({
    ok: false, errorCode: 'TEAMMATE_IDENTITY_UNAVAILABLE',
  });
  expect(payload(await invoke('reply_group_thread', { group_id: ROOM_ID, target_message_id: MSG_ID, text: 'spoof', as_teammate: true }))).toMatchObject({
    ok: false, errorCode: 'TEAMMATE_IDENTITY_UNAVAILABLE',
  });
  expect(payload(await invoke('set_group_reaction', { group_id: ROOM_ID, message_id: MSG_ID, emoji: '👍', present: true, as_teammate: true }))).toMatchObject({
    ok: false, errorCode: 'TEAMMATE_IDENTITY_UNAVAILABLE',
  });
  expect(posted).toHaveLength(0);

  expect(payload(await invoke('send_group_message', { group_id: ROOM_ID, text: 'hello' }))).toMatchObject({
    ok: true, group_id: ROOM_ID, author_actor_id: SELF_ID,
  });
  expect(payload(await invoke('reply_group_thread', { group_id: ROOM_ID, target_message_id: MSG_ID, text: 'thread reply' }))).toMatchObject({
    ok: true, group_id: ROOM_ID, thread_root_id: MSG_ID, author_actor_id: SELF_ID,
  });
  expect(payload(await invoke('set_group_reaction', { group_id: ROOM_ID, message_id: MSG_ID, emoji: '👍', present: true }))).toMatchObject({
    ok: true, group_id: ROOM_ID, emoji: '👍', present: true, actor_id: SELF_ID,
  });
  expect(posted).toHaveLength(3);
  expect(posted[0]!.actorId).toBeUndefined();

  expect(code(await invoke('list_groups', {}, { callId: 'not-pending' }))).toBe('PERMISSION_DENIED');
  expect(code(await invoke('send_group_message', { group_id: ROOM_ID, text: 'forged callId' }, { callId: 'not-pending' }))).toBe('PERMISSION_DENIED');

  pendingCalls.set('guest-call-1', { sessionId: 'guest-session', sharedGuest: false });
  guestSessions.add('guest-session');
  expect(code(await invoke('list_groups', {}))).toBe('PERMISSION_DENIED');
  expect(code(await invoke('list_groups', {}, { callId: 'guest-call-1' }))).toBe('PERMISSION_DENIED');
  expect(code(await invoke('list_groups', {}, { callId: 'not-pending' }))).toBe('PERMISSION_DENIED');
  expect(code(await invoke('send_group_message', { group_id: ROOM_ID, text: 'guest write' }))).toBe('PERMISSION_DENIED');
  expect(code(await invoke('send_group_message', { group_id: ROOM_ID, text: 'guest spoof' }, { callId: 'not-pending' }))).toBe('PERMISSION_DENIED');

  pendingCalls.set('owner-call-1', { sessionId: 'owner-session', sharedGuest: false });
  expect(payload(await invoke('list_groups', {}, { callId: 'owner-call-1' }))).toMatchObject({ ok: true, total: 1 });
  pendingCalls.set('global-view-call-1', { sessionId: null, sharedGuest: false });
  expect(payload(await invoke('list_groups', {}, { callId: 'global-view-call-1' }))).toMatchObject({ ok: true, total: 1 });
  expect(payload(await invoke('send_group_message', { group_id: ROOM_ID, text: 'from global view' }, { callId: 'global-view-call-1' }))).toMatchObject({
    ok: true, group_id: ROOM_ID, author_actor_id: SELF_ID,
  });
  expect(code(await invoke('list_groups', {}))).toBe('PERMISSION_DENIED');
  pendingCalls.delete('global-view-call-1');
  expect(code(await invoke('list_groups', {}, { callId: 'global-view-call-1' }))).toBe('PERMISSION_DENIED');
  pendingCalls.clear();
  guestSessions.clear();

  pendingCalls.set('shared-page-guest-call', { sessionId: 'shared-page-session', sharedGuest: true });
  expect(code(await invoke('list_groups', {}))).toBe('PERMISSION_DENIED');
  expect(code(await invoke('list_groups', {}, { callId: 'shared-page-guest-call' }))).toBe('PERMISSION_DENIED');
  expect(code(await invoke('send_group_message', { group_id: ROOM_ID, text: 'shared page guest write' }, { callId: 'shared-page-guest-call' }))).toBe('PERMISSION_DENIED');
  expect(code(await invoke('send_group_message', { group_id: ROOM_ID, text: 'shared page guest omitted' }))).toBe('PERMISSION_DENIED');
  pendingCalls.set('concurrent-owner-page-call', { sessionId: 'owner-page-session', sharedGuest: false });
  expect(payload(await invoke('list_groups', {}, { callId: 'concurrent-owner-page-call' }))).toMatchObject({ ok: true, total: 1 });
  expect(code(await invoke('list_groups', {}))).toBe('PERMISSION_DENIED');
  pendingCalls.clear();
  expect(posted).toHaveLength(4);

  expect(isPluginHostToolSharedGuestCaller('dashboard', 'not-pending', null, () => false)).toBe(true);
  expect(isPluginHostToolSharedGuestCaller('dashboard', undefined, null, () => true)).toBe(false);

  disableDuringRead = true;
  const lateRead = await invoke('list_groups', {});
  expect(code(lateRead)).toBe('PERMISSION_DENIED');
  expect(JSON.stringify(lateRead)).not.toContain('Tavern');
  disableDuringRead = false;
  f.ghost.enabled = true;

  disableBeforeWrite = true;
  expect(code(await invoke('send_group_message', { group_id: ROOM_ID, text: 'revoked write' }))).toBe('PERMISSION_DENIED');
  expect(posted).toHaveLength(4);
  disableBeforeWrite = false;
  f.ghost.enabled = true;

  disableBeforeReactionRetry = true;
  expect(code(await invoke('set_group_reaction', { group_id: ROOM_ID, message_id: MSG_ID, emoji: '🔥', present: true }))).toBe('PERMISSION_DENIED');
  expect(posted).toHaveLength(4);
  disableBeforeReactionRetry = false;
  expect(code(await invoke('list_groups', {}))).toBe('PERMISSION_DENIED');

  f.ghost.enabled = true;
  f.changeOwner();
  expect(payload(await invoke('list_groups', {}))).toMatchObject({ ok: true, total: 1 });
});

it('retains shared-guest group write restrictions when an unbound page call is aborted before settling', async () => {
  const f = fixture();
  f.ghost.manifest.agent!.hostTools = ['groups-read', 'groups-write'];
  f.ghost.approvedGroupHostTools = ['groups-read', 'groups-write'];
  f.ghost.manifest.tools = [{ name: 'page_action', description: 'page action', parameters: { type: 'object' } }];
  const ROOM_ID = '20000000-0000-4000-8000-000000000001';
  const SELF_ID = '10000000-0000-4000-8000-000000000001';
  const posted: Array<{ roomId: string; text: unknown }> = [];
  const sentCallIds: string[] = [];
  const dispatcher = new GhostPipeDispatcher({
    getGhost: (id) => (id === 'dashboard' ? f.ghost : null),
    runtimeStateOf: () => 'running',
    spawn: async () => ({ ok: true }),
    sendToGhost: (_id, p) => { sentCallIds.push(p.callId); return true; },
  });
  const guestSessions = new Set<string>();
  const room = {
    id: ROOM_ID,
    name: 'Tavern',
    topic: 'Sync',
    description: 'Group room',
    kind: 'group',
    state: 'joined',
    archived: false,
    response_mode: 'mentioned',
    speaking_mode: 'auto',
    updated_at: '2026-12-11T00:00:00Z',
  };
  const member = { id: SELF_ID, kind: 'human', name: 'Owner', displayName: 'Owner', role: 'owner', state: 'joined' };
  const service = createChatServerAgentTools({
    ensureReady: async () => undefined,
    selfId: () => SELF_ID,
    supportsMessageSearch: () => true,
    caps: () => ({ independentReplies: true, supportsMemberMentionAll: true, supportsMentionAudiences: true, supportsPersonalMentionHistory: true }),
    api: async (route) => (route.startsWith('/conversations?') ? [room] : []) as never,
    postMessage: async (roomId, body, _actorId, guard) => {
      await guard?.prepare?.();
      guard?.check?.();
      posted.push({ roomId, text: body.content });
      return { id: '30000000-0000-4000-8000-000000000099', seq: '12' } as never;
    },
    postReaction: async () => ({ ok: true } as never),
    changed: () => undefined,
    recentSnapshot: async () => ({ room, members: [member], cursor: '10', messages: [] } as never),
    quoteSnapshot: async () => ({} as never),
    projection: { memberName: m => m.displayName || m.name, shownMessages: msgs => msgs, isAssistant: m => m.kind === 'assistant' },
    ensureAssistantSessionsReady: async () => undefined,
  });
  const groupChat = createGroupChatToolCallbacks({
    getService: () => service,
    withAccountDataAccess: async (_sessionId, op) => {
      const plugin = getPluginHostToolCaller();
      const assertCurrent = async () => { plugin?.assertCurrent(); };
      await assertCurrent();
      const outcome = await op(assertCurrent);
      await assertCurrent();
      return outcome;
    },
    isSharedGuestCaller: () => {
      const plugin = getPluginHostToolCaller();
      if (!plugin) return false;
      return isPluginHostToolSharedGuestCaller(
        plugin.caller.pluginId,
        plugin.callId,
        dispatcher,
        sid => guestSessions.has(sid) || isSharedGuestTurnActive(sid),
      );
    },
  });
  const ports: PluginHostToolPorts = { ...f.ports, createRuntime: (_server, caller) => {
    const server = createXdtHelperMcpServer({ groupChat, authorizeCall: authorizePluginHostToolCall },
      { agentKind: 'claude-code', workingDir: '', hostCaller: caller });
    return { ...server.hostTools, close: () => server.close() };
  } };
  const invokeUnbound = (text: string) => handlePluginHostToolRequest('dashboard', {
    type: 'host-tool-request', server: 'cindy_helper', tool: 'send_group_message', args: { group_id: ROOM_ID, text },
  }, () => true, ports);

  const pageAbort = new AbortController();
  const pageCall = dispatcher.callGhostTool({
    ghostId: 'dashboard', tool: 'page_action', args: {}, sessionId: 'shared-page-session', sharedGuest: true, signal: pageAbort.signal,
  });
  await Promise.resolve();
  expect(code(await invokeUnbound('before abort'))).toBe('PERMISSION_DENIED');
  pageAbort.abort();
  expect(code(await invokeUnbound('after abort while unbound pending'))).toBe('PERMISSION_DENIED');
  expect(posted).toHaveLength(0);
  dispatcher.handleToolResult('dashboard', { callId: sentCallIds[0]!, ok: true, result: 'done' });
  await pageCall;
  expect(code(await invokeUnbound('continuation after successful shared-page result'))).toBe('PERMISSION_DENIED');
  expect(posted).toHaveLength(0);
  const ownerDuringTainted = dispatcher.callGhostTool({
    ghostId: 'dashboard', tool: 'page_action', args: {}, sessionId: 'owner-explicit-call',
  });
  await Promise.resolve();
  expect(payload(await handlePluginHostToolRequest('dashboard', {
    type: 'host-tool-request', server: 'cindy_helper', tool: 'send_group_message', args: { group_id: ROOM_ID, text: 'owner explicit callId while tainted' }, callId: sentCallIds[1]!,
  }, () => true, ports))).toMatchObject({ ok: true, group_id: ROOM_ID });
  dispatcher.handleToolResult('dashboard', { callId: sentCallIds[1]!, ok: true, result: 'done' });
  await ownerDuringTainted;
  expect(posted).toHaveLength(1);
  dispatcher.onRuntimeState('dashboard', 'off');
  expect(payload(await invokeUnbound('after runtime exit'))).toMatchObject({ ok: true, group_id: ROOM_ID });
  expect(posted).toHaveLength(2);

  const releaseGuestTurn = markSharedGuestSteer({ id: 'guest-agent-session', instanceId: 'inst-guest-agent' });
  const sessionAbort = new AbortController();
  let sessionCall: ReturnType<typeof dispatcher.callGhostTool>;
  try {
    sessionCall = dispatcher.callGhostTool({
      ghostId: 'dashboard', tool: 'page_action', args: {}, sessionId: 'guest-agent-session', signal: sessionAbort.signal,
    });
    await Promise.resolve();
    expect(code(await invokeUnbound('guest session before release'))).toBe('PERMISSION_DENIED');
  } finally {
    releaseGuestTurn();
  }
  expect(isSharedGuestTurnActive('guest-agent-session')).toBe(false);
  expect(code(await invokeUnbound('guest session after turn cleared'))).toBe('PERMISSION_DENIED');
  sessionAbort.abort();
  expect(code(await invokeUnbound('guest session after abort while unbound pending'))).toBe('PERMISSION_DENIED');
  expect(posted).toHaveLength(2);
  dispatcher.handleToolResult('dashboard', { callId: sentCallIds[2]!, ok: true, result: 'done' });
  await sessionCall!;
  expect(code(await invokeUnbound('guest session continuation after settle'))).toBe('PERMISSION_DENIED');
  expect(posted).toHaveLength(2);
  dispatcher.onRuntimeState('dashboard', 'off');
  expect(payload(await invokeUnbound('guest session after runtime exit'))).toMatchObject({ ok: true, group_id: ROOM_ID });
  expect(posted).toHaveLength(3);
});

it('retains shared-guest group restrictions on unbound Node RPCs after the parent plugin call returns', async () => {
  const f = fixture();
  f.ghost.manifest.agent!.hostTools = ['groups-read', 'groups-write'];
  f.ghost.approvedGroupHostTools = ['groups-read', 'groups-write'];
  f.ghost.manifest.tools = [{ name: 'start_job', description: 'start job', parameters: { type: 'object' } }];
  f.ghost.manifest.node = { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio', lifecycle: 'resident' };
  f.ghost.manifest.subscribe = { hooks: ['will-tool-call'], topics: ['tool-execution'] };
  f.ghost.approvedControlPoints = ['will-tool-call'];
  const ROOM_ID = '20000000-0000-4000-8000-000000000001';
  const SELF_ID = '10000000-0000-4000-8000-000000000001';
  const posted: Array<{ roomId: string; text: unknown }> = [];
  const sentCallIds: string[] = [];
  const dispatcher = new GhostPipeDispatcher({
    getGhost: (id) => (id === 'dashboard' ? f.ghost : null),
    runtimeStateOf: () => 'running',
    spawn: async () => ({ ok: true }),
    sendToGhost: (_id, p) => { sentCallIds.push(p.callId); return true; },
  });
  const room = {
    id: ROOM_ID,
    name: 'Tavern',
    topic: 'Sync',
    description: 'Group room',
    kind: 'group',
    state: 'joined',
    archived: false,
    response_mode: 'mentioned',
    speaking_mode: 'auto',
    updated_at: '2026-12-11T00:00:00Z',
  };
  const member = { id: SELF_ID, kind: 'human', name: 'Owner', displayName: 'Owner', role: 'owner', state: 'joined' };
  const service = createChatServerAgentTools({
    ensureReady: async () => undefined,
    selfId: () => SELF_ID,
    supportsMessageSearch: () => true,
    caps: () => ({ independentReplies: true, supportsMemberMentionAll: true, supportsMentionAudiences: true, supportsPersonalMentionHistory: true }),
    api: async (route) => (route.startsWith('/conversations?') ? [room] : []) as never,
    postMessage: async (roomId, body, _actorId, guard) => {
      await guard?.prepare?.();
      guard?.check?.();
      posted.push({ roomId, text: body.content });
      return { id: '30000000-0000-4000-8000-000000000099', seq: '12' } as never;
    },
    postReaction: async () => ({ ok: true } as never),
    changed: () => undefined,
    recentSnapshot: async () => ({ room, members: [member], cursor: '10', messages: [] } as never),
    quoteSnapshot: async () => ({} as never),
    projection: { memberName: m => m.displayName || m.name, shownMessages: msgs => msgs, isAssistant: m => m.kind === 'assistant' },
    ensureAssistantSessionsReady: async () => undefined,
  });

  const rpcInbox: Array<Record<string, unknown>> = [];
  let controlListeners = new Set<(message: unknown) => void>();
  const controlReplies: Array<Record<string, unknown>> = [];
  let workerPid = 4321;
  const createWorker = () => {
    const listeners = new Set<(message: unknown) => void>();
    controlListeners = listeners;
    const w = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      pid: workerPid++,
      killed: false,
      onControl(listener: (message: unknown) => void) { listeners.add(listener); },
      sendControl(message: unknown) { controlReplies.push(message as Record<string, unknown>); return true; },
      kill() { w.killed = true; queueMicrotask(() => w.emit('exit', 0, null)); return true; },
    });
    let inputBuffer = '';
    w.stdin.on('data', chunk => {
      inputBuffer += String(chunk);
      for (;;) {
        const nl = inputBuffer.indexOf('\n');
        if (nl < 0) break;
        const line = inputBuffer.slice(0, nl);
        inputBuffer = inputBuffer.slice(nl + 1);
        if (line.trim()) rpcInbox.push(JSON.parse(line) as Record<string, unknown>);
      }
    });
    return w;
  };
  let worker = createWorker();
  const exitWorker = () => {
    worker.emit('exit', 0, null);
    worker.stderr.end();
  };
  const replyRpc = (id: unknown, result: unknown) => {
    worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
  };
  const invokeWorkerHostTool = async (reqId: string, text: string, rpcId?: string) => {
    const before = controlReplies.length;
    for (const listener of controlListeners) {
      listener({
        type: 'host-tool-request',
        reqId,
        server: 'cindy_helper',
        tool: 'send_group_message',
        args: { group_id: ROOM_ID, text },
        ...(rpcId ? { rpcId } : {}),
      });
    }
    await vi.waitFor(() => expect(controlReplies.length).toBeGreaterThan(before));
    return controlReplies[controlReplies.length - 1]!.result as Awaited<ReturnType<typeof handlePluginHostToolRequest>>;
  };

  let broker!: GhostNodeRuntimeBroker;
  const deliveredHooks: Array<{ hookId?: string; name?: string }> = [];
  let hookRuntimeRunning = true;
  let hookWakeGate: Promise<void> | null = null;
  const hookGateway = new GhostSubscriptionGateway({
    listGhosts: () => [f.ghost],
    isRunning: () => hookRuntimeRunning,
    wake: async () => {
      if (hookWakeGate) await hookWakeGate;
      hookRuntimeRunning = true;
    },
    sendToGhost: (_id, event) => {
      deliveredHooks.push(event as { hookId?: string; name?: string });
    },
    now: () => Date.now(),
  });
  const lookup = composePendingGhostCallLookup(
    dispatcher,
    { hasPendingSharedGuestRpcFor: id => broker.hasPendingSharedGuestRpcFor(id) },
    hookGateway,
  )!;
  const groupChat = createGroupChatToolCallbacks({
    getService: () => service,
    withAccountDataAccess: async (_sessionId, op) => {
      const plugin = getPluginHostToolCaller();
      const assertCurrent = async () => { plugin?.assertCurrent(); };
      await assertCurrent();
      const outcome = await op(assertCurrent);
      await assertCurrent();
      return outcome;
    },
    isSharedGuestCaller: () => {
      const plugin = getPluginHostToolCaller();
      if (!plugin) return false;
      if (plugin.sharedGuest) return true;
      return isPluginHostToolSharedGuestCaller(plugin.caller.pluginId, plugin.callId, lookup, isSharedGuestTurnActive);
    },
  });
  let paceGate: Promise<void> | null = null;
  const ports: PluginHostToolPorts = { ...f.ports,
    isSharedGuestCaller: (pluginId, callId) =>
      isPluginHostToolSharedGuestCaller(pluginId, callId, lookup, isSharedGuestTurnActive),
    paceIdlePoll: async () => {
      if (paceGate) await paceGate;
      return {};
    },
    createRuntime: (_server, caller) => {
    const server = createXdtHelperMcpServer({ groupChat, authorizeCall: authorizePluginHostToolCall },
      { agentKind: 'claude-code', workingDir: '', hostCaller: caller });
    return { ...server.hostTools, close: () => server.close() };
  } };
  const scheduledTimers = new Map<number, { fn: () => void; delayMs: number }>();
  let nextTimerId = 1;
  broker = new GhostNodeRuntimeBroker({
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    getCallSignal: (id, callId) => dispatcher.getPendingCallSignal(id, callId),
    getCallSessionId: (id, callId) => dispatcher.getPendingCallSessionId(id, callId),
    isSharedGuestCall: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, lookup, isSharedGuestTurnActive),
    hostToolRequest: (id, req, current) => handlePluginHostToolRequest(id, req, current, ports),
    setTimer: (fn, delayMs) => {
      const id = nextTimerId++;
      scheduledTimers.set(id, { fn, delayMs });
      return id as unknown as NodeJS.Timeout;
    },
    clearTimer: timer => { scheduledTimers.delete(timer as unknown as number); },
    spawnProcess: () => {
      worker = createWorker();
      const spawned = worker;
      queueMicrotask(() => spawned.emit('spawn'));
      return spawned as unknown as NodeWorkerProcess;
    },
    spawnChildProcess: () => worker as unknown as NodeWorkerProcess,
  });

  try {
    const releaseGuestTurn = markSharedGuestSteer({ id: 'guest-node-rpc-sess', instanceId: 'inst-node-rpc' });
    const parentCall = dispatcher.callGhostTool({
      ghostId: 'dashboard', tool: 'start_job', args: {}, sessionId: 'guest-node-rpc-sess',
    });
    await Promise.resolve();
    const rpc1Promise = broker.handleRequest('dashboard', { type: 'node-request', method: 'run_job', params: {} });
    dispatcher.handleToolResult('dashboard', { callId: sentCallIds[0]!, ok: true, result: { jobId: 'job-1' } });
    await parentCall;
    releaseGuestTurn();

    await vi.waitFor(() => expect(rpcInbox).toHaveLength(1));
    expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    dispatcher.onRuntimeState('dashboard', 'off');
    expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    expect(code(await invokeWorkerHostTool('req-1', 'delayed after parent return'))).toBe('PERMISSION_DENIED');
    expect(posted).toHaveLength(0);

    const rpc2Promise = broker.handleRequest('dashboard', { type: 'node-request', method: 'run_step_2', params: {} });
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(2));
    replyRpc(rpcInbox[0]!.id, { done: 1 });
    await expect(rpc1Promise).resolves.toMatchObject({ ok: true, result: { done: 1 } });
    expect(code(await invokeWorkerHostTool('req-2', 'chained unbound rpc'))).toBe('PERMISSION_DENIED');
    expect(posted).toHaveLength(0);

    const ownerCall = dispatcher.callGhostTool({
      ghostId: 'dashboard', tool: 'start_job', args: {}, sessionId: 'owner-bound-sess',
    });
    await Promise.resolve();
    const ownerCallId = sentCallIds[1]!;
    const ownerRpcPromise = broker.handleRequest('dashboard', {
      type: 'node-request', method: 'owner_bound', params: {}, cancelWithCall: true, callId: ownerCallId,
    });
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(3));
    expect(payload(await invokeWorkerHostTool('req-owner', 'owner bound rpc', String(rpcInbox[2]!.id)))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(1);
    replyRpc(rpcInbox[2]!.id, { done: 'owner' });
    await expect(ownerRpcPromise).resolves.toMatchObject({ ok: true });
    dispatcher.handleToolResult('dashboard', { callId: ownerCallId, ok: true, result: 'done' });
    await ownerCall;

    replyRpc(rpcInbox[1]!.id, { done: 2 });
    await expect(rpc2Promise).resolves.toMatchObject({ ok: true, result: { done: 2 } });
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    expect(code(await invokeWorkerHostTool('req-still-tainted', 'tainted worker still alive'))).toBe('PERMISSION_DENIED');
    exitWorker();
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
    const freshOwnerRpc = broker.handleRequest('dashboard', { type: 'node-request', method: 'fresh_owner', params: {} });
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(4));
    expect(payload(await invokeWorkerHostTool('req-3', 'after tainted worker exited'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(2);
    replyRpc(rpcInbox[3]!.id, { done: 'fresh' });
    await expect(freshOwnerRpc).resolves.toMatchObject({ ok: true });

    let finishDownload!: () => void;
    const downloadGate = new Promise<void>(resolve => { finishDownload = resolve; });
    const pageDownloadParent = dispatcher.callGhostTool({
      ghostId: 'dashboard', tool: 'start_job', args: {}, sessionId: 'shared-page-download', sharedGuest: true,
    });
    await Promise.resolve();
    const downloadCallId = sentCallIds[2]!;
    const downloadRpcPromise = broker.trackNodeRequest(
      'dashboard',
      { type: 'node-request', method: 'run_with_download', params: {}, downloadTokens: { asset: 'tok-1' } },
      async sharedGuest => {
        await downloadGate;
        return broker.handleRequest('dashboard', { type: 'node-request', method: 'run_with_download', params: { downloads: { asset: '/tmp/asset' } } }, { sharedGuest });
      },
    );
    dispatcher.handleToolResult('dashboard', { callId: downloadCallId, ok: true, result: { jobId: 'job-dl' } });
    await pageDownloadParent;
    expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    dispatcher.onRuntimeState('dashboard', 'off');
    expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    expect(code(await invokeWorkerHostTool('req-dl-wait', 'during download wait'))).toBe('PERMISSION_DENIED');
    finishDownload();
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(5));
    expect(code(await invokeWorkerHostTool('req-dl-run', 'after download resolved'))).toBe('PERMISSION_DENIED');
    expect(posted).toHaveLength(2);
    replyRpc(rpcInbox[4]!.id, { done: 'dl' });
    await expect(downloadRpcPromise).resolves.toMatchObject({ ok: true, result: { done: 'dl' } });
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    exitWorker();
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);

    let finishPace!: () => void;
    paceGate = new Promise<void>(resolve => { finishPace = resolve; });
    const pacedParent = dispatcher.callGhostTool({
      ghostId: 'dashboard', tool: 'start_job', args: {}, sessionId: 'shared-page-pace', sharedGuest: true,
    });
    await Promise.resolve();
    const pacedCallId = sentCallIds[3]!;
    const pacedHostCall = handlePluginHostToolRequest('dashboard', {
      type: 'host-tool-request', server: 'cindy_helper', tool: 'send_group_message', args: { group_id: ROOM_ID, text: 'after pace sleep' },
    }, () => true, ports);
    dispatcher.handleToolResult('dashboard', { callId: pacedCallId, ok: true, result: 'done' });
    await pacedParent;
    expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    dispatcher.onRuntimeState('dashboard', 'off');
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
    finishPace();
    paceGate = null;
    expect(code(await pacedHostCall)).toBe('PERMISSION_DENIED');
    expect(posted).toHaveLength(2);

    const timeoutParent = dispatcher.callGhostTool({
      ghostId: 'dashboard', tool: 'start_job', args: {}, sessionId: 'shared-page-timeout', sharedGuest: true,
    });
    await Promise.resolve();
    const timeoutParentCallId = sentCallIds[4]!;
    const timedOutRpcPromise = broker.trackNodeRequest(
      'dashboard',
      { type: 'node-request', method: 'slow_resident_job', params: {}, timeoutMs: 1_000 },
      sharedGuest => broker.handleRequest('dashboard', { type: 'node-request', method: 'slow_resident_job', params: {}, timeoutMs: 1_000 }, { sharedGuest }),
    );
    dispatcher.handleToolResult('dashboard', { callId: timeoutParentCallId, ok: true, result: { jobId: 'job-timeout' } });
    await timeoutParent;
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(6));
    const rpcTimerEntry = [...scheduledTimers.entries()].find(([, entry]) => entry.delayMs === 1_000);
    expect(rpcTimerEntry).toBeDefined();
    scheduledTimers.delete(rpcTimerEntry![0]);
    rpcTimerEntry![1].fn();
    await expect(timedOutRpcPromise).resolves.toMatchObject({ ok: false, errorCode: 'TIMEOUT' });
    expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    dispatcher.onRuntimeState('dashboard', 'off');
    expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    expect(code(await invokeWorkerHostTool('req-after-timeout', 'after rpc timeout while worker alive'))).toBe('PERMISSION_DENIED');
    expect(posted).toHaveLength(2);

    replyRpc(rpcInbox[5]!.id, { done: 'late-ack' });
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    exitWorker();
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
    const cleanAfterTimeoutRpc = broker.handleRequest('dashboard', { type: 'node-request', method: 'clean_after_timeout', params: {} });
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(7));
    expect(payload(await invokeWorkerHostTool('req-after-late-ack', 'after tainted worker exit'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(3);
    replyRpc(rpcInbox[6]!.id, { done: 'clean' });
    await expect(cleanAfterTimeoutRpc).resolves.toMatchObject({ ok: true });

    const boundPageAbort = new AbortController();
    const boundPageCall = dispatcher.callGhostTool({
      ghostId: 'dashboard', tool: 'start_job', args: {}, sessionId: 'shared-page-bound-cancel', sharedGuest: true, signal: boundPageAbort.signal,
    });
    await Promise.resolve();
    const boundPageCallId = sentCallIds[5]!;
    const shortBoundRpc = broker.handleRequest('dashboard', {
      type: 'node-request', method: 'short_rpc', params: {}, cancelWithCall: true, callId: boundPageCallId,
    });
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(8));
    replyRpc(rpcInbox[7]!.id, { ok: true });
    await expect(shortBoundRpc).resolves.toMatchObject({ ok: true });
    boundPageAbort.abort();
    await expect(boundPageCall).resolves.toMatchObject({ ok: false, errorCode: 'CANCELLED' });
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    expect(code(await invokeWorkerHostTool('req-after-bound-cancel', 'after bound page cancel'))).toBe('PERMISSION_DENIED');
    expect(posted).toHaveLength(3);
    dispatcher.handleToolResult('dashboard', { callId: boundPageCallId, ok: true, result: 'late-page-result' });
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    dispatcher.onRuntimeState('dashboard', 'off');
    exitWorker();
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
    const cleanBeforeHookRpc = broker.handleRequest('dashboard', { type: 'node-request', method: 'clean_before_hook', params: {} });
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(9));
    expect(payload(await invokeWorkerHostTool('req-after-bound-ack', 'after bound page ack and worker exit'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(4);
    replyRpc(rpcInbox[8]!.id, { done: 'clean' });
    await expect(cleanBeforeHookRpc).resolves.toMatchObject({ ok: true });

    const releaseHookGuest = markSharedGuestSteer({ id: 'guest-hook-session', instanceId: 'inst-hook-guest' });
    const hookPromise = hookGateway.screenControlPoint(
      'will-tool-call',
      { sessionId: 'guest-hook-session', engine: 'codex', phase: 'call', toolName: 'Bash', toolCallId: 'call-1', input: { command: 'ls' } },
      { pluginId: 'dashboard', onFailure: 'allow' },
      1_000,
    );
    await vi.waitFor(() => expect(deliveredHooks).toHaveLength(1));
    releaseHookGuest();
    expect(isSharedGuestTurnActive('guest-hook-session')).toBe(false);
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    expect(code(await invokeWorkerHostTool('req-during-hook', 'during guest hook'))).toBe('PERMISSION_DENIED');
    expect(posted).toHaveLength(4);
    hookGateway.handleVerdict('dashboard', { type: 'event-verdict', hookId: deliveredHooks[0]!.hookId, action: 'allow' });
    await hookPromise;
    expect(hookGateway.hasPendingSharedGuestHookFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    hookGateway.onRuntimeState('dashboard', 'off');
    exitWorker();
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
    const freshAfterHook = broker.handleRequest('dashboard', { type: 'node-request', method: 'fresh_after_hook', params: {} });
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(10));
    expect(payload(await invokeWorkerHostTool('req-after-hook', 'after guest hook verdict'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(5);
    replyRpc(rpcInbox[9]!.id, { done: true });
    await expect(freshAfterHook).resolves.toMatchObject({ ok: true });

    const releaseTimedOutHookGuest = markSharedGuestSteer({ id: 'guest-hook-timeout', instanceId: 'inst-hook-timeout' });
    const timedOutHookPromise = hookGateway.screenControlPoint(
      'will-tool-call',
      { sessionId: 'guest-hook-timeout', engine: 'codex', phase: 'call', toolName: 'Bash', toolCallId: 'call-2', input: { command: 'ls' } },
      { pluginId: 'dashboard', onFailure: 'allow' },
      20,
    );
    await vi.waitFor(() => expect(deliveredHooks).toHaveLength(2));
    releaseTimedOutHookGuest();
    await timedOutHookPromise;
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    expect(code(await invokeWorkerHostTool('req-after-hook-timeout', 'after guest hook timeout'))).toBe('PERMISSION_DENIED');
    expect(posted).toHaveLength(5);
    hookGateway.handleVerdict('dashboard', { type: 'event-verdict', hookId: deliveredHooks[1]!.hookId, action: 'allow' });
    expect(hookGateway.hasPendingSharedGuestHookFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    hookGateway.onRuntimeState('dashboard', 'off');
    exitWorker();
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
    const freshAfterTimeoutHook = broker.handleRequest('dashboard', { type: 'node-request', method: 'fresh_after_timeout_hook', params: {} });
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(11));
    expect(payload(await invokeWorkerHostTool('req-after-hook-late-verdict', 'after late guest hook verdict'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(6);
    replyRpc(rpcInbox[10]!.id, { done: true });
    await expect(freshAfterTimeoutHook).resolves.toMatchObject({ ok: true });

    let finishWake!: () => void;
    hookWakeGate = new Promise<void>(resolve => { finishWake = resolve; });
    hookRuntimeRunning = false;
    const releaseQueuedEventGuest = markSharedGuestSteer({ id: 'guest-queued-tool-event', instanceId: 'inst-queued-event' });
    hookGateway.publishIndexed([f.ghost], 'tool-execution', 'did-tool-execution', {
      sessionId: 'guest-queued-tool-event',
      phase: 'call',
      toolName: 'Bash',
      toolCallId: 'tool-1',
    } as never);
    releaseQueuedEventGuest();
    expect(isSharedGuestTurnActive('guest-queued-tool-event')).toBe(false);
    finishWake();
    hookWakeGate = null;
    await vi.waitFor(() => expect(deliveredHooks).toHaveLength(3));
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    expect(code(await invokeWorkerHostTool('req-after-queued-event', 'from queued did-tool-execution'))).toBe('PERMISSION_DENIED');
    expect(posted).toHaveLength(6);
    hookGateway.onRuntimeState('dashboard', 'stopping');
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    hookGateway.onRuntimeState('dashboard', 'crashed');
    exitWorker();
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
    const freshAfterQueued = broker.handleRequest('dashboard', { type: 'node-request', method: 'fresh_after_queued', params: {} });
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(12));
    expect(payload(await invokeWorkerHostTool('req-after-event-runtime-exit', 'after runtime exit'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(7);
    replyRpc(rpcInbox[11]!.id, { done: true });
    await expect(freshAfterQueued).resolves.toMatchObject({ ok: true });

    const releaseCrashHookGuest = markSharedGuestSteer({ id: 'guest-hook-crash', instanceId: 'inst-hook-crash' });
    const crashHookPromise = hookGateway.screenControlPoint(
      'will-tool-call',
      { sessionId: 'guest-hook-crash', engine: 'codex', phase: 'call', toolName: 'Bash', toolCallId: 'call-3', input: { command: 'ls' } },
      { pluginId: 'dashboard', onFailure: 'allow' },
      20,
    );
    await vi.waitFor(() => expect(deliveredHooks).toHaveLength(4));
    const hookSpawnedRpc = broker.handleRequest('dashboard', { type: 'node-request', method: 'from_hook_rpc', params: {} });
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(13));
    releaseCrashHookGuest();
    await crashHookPromise;
    expect(hookGateway.hasPendingSharedGuestHookFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    hookGateway.onRuntimeState('dashboard', 'crashed');
    expect(hookGateway.hasPendingSharedGuestHookFor('dashboard', isSharedGuestTurnActive)).toBe(false);
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    expect(code(await invokeWorkerHostTool('req-surviving-rpc', 'while hook rpc still pending'))).toBe('PERMISSION_DENIED');
    replyRpc(rpcInbox[12]!.id, { ok: true });
    await expect(hookSpawnedRpc).resolves.toMatchObject({ ok: true });
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    exitWorker();
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
    const freshAfterCrash = broker.handleRequest('dashboard', { type: 'node-request', method: 'fresh_after_crash', params: {} });
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(14));
    expect(payload(await invokeWorkerHostTool('req-after-crash-and-rpc', 'after runtime crash and tainted worker exit'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(8);
    replyRpc(rpcInbox[13]!.id, { done: true });
    await expect(freshAfterCrash).resolves.toMatchObject({ ok: true });
  } finally {
    broker.destroyAll();
  }
});

it('preserves shared-guest provenance across pre-dispatch user hooks, pre-turn control points, post-turn assistant hooks, and tagged task events', async () => {
  const f = fixture();
  f.ghost.manifest.agent!.hostTools = ['groups-read', 'groups-write'];
  f.ghost.approvedGroupHostTools = ['groups-read', 'groups-write'];
  f.ghost.manifest.subscribe = {
    hooks: ['will-user-message', 'will-assistant-message', 'will-start-turn', 'will-compose-context'],
    topics: ['message', 'turn', 'tool-execution', 'task-state'],
  };
  f.ghost.approvedControlPoints = ['will-start-turn', 'will-compose-context'];
  f.ghost.observeCapabilityApproved = true;
  f.ghost.manifest.node = { entry: 'worker.js', protocol: 'json-rpc-stdio' };
  f.ghost.dir = tempDir('ghost-pre-dispatch-guest-');
  writeFileSync(join(f.ghost.dir, 'worker.js'), '', 'utf8');

  const ROOM_ID = '20000000-0000-4000-8000-000000000001';
  const posted: string[] = [];
  const deliveredEvents: Array<Record<string, unknown>> = [];
  const gateway = new GhostSubscriptionGateway({
    listGhosts: () => [f.ghost],
    findGhostForDelivery: () => f.ghost,
    isRunning: () => true,
    wake: async () => undefined,
    sendToGhost: (_id, event) => { deliveredEvents.push(event as unknown as Record<string, unknown>); },
    now: () => 10_000,
    resolveMessageHookContext: () => ({}),
  });
  const dispatcher = new GhostPipeDispatcher({
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    runtimeStateOf: () => 'running',
    spawn: async () => ({ ok: true }),
    sendToGhost: () => true,
  });
  const worker = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: 4242,
    killed: false,
    kill: () => { worker.killed = true; return true; },
  });
  const rpcInbox: Array<{ id: string }> = [];
  let buf = '';
  worker.stdin.on('data', chunk => {
    buf += chunk.toString();
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line) as { id?: string; method?: string };
      if (msg.id && msg.method) rpcInbox.push({ id: msg.id });
    }
  });
  const replyRpc = (id: string, result: unknown) => {
    worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
  };
  let broker!: GhostNodeRuntimeBroker;
  const lookup = composePendingGhostCallLookup(
    dispatcher,
    { hasPendingSharedGuestRpcFor: id => broker.hasPendingSharedGuestRpcFor(id) },
    gateway,
  )!;
  broker = new GhostNodeRuntimeBroker({
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    isSharedGuestCall: (ghostId, callId) => isPluginHostToolSharedGuestCaller(ghostId, callId, lookup, isSharedGuestTurnActive),
    spawnProcess: () => {
      queueMicrotask(() => worker.emit('spawn'));
      return worker as unknown as NodeWorkerProcess;
    },
    spawnChildProcess: () => worker as unknown as NodeWorkerProcess,
  });

  const SELF_ID = '10000000-0000-4000-8000-000000000001';
  const room = {
    id: ROOM_ID,
    name: 'Ops',
    topic: 'Sync',
    description: 'Group room',
    kind: 'group',
    state: 'joined',
    archived: false,
    response_mode: 'mentioned',
    speaking_mode: 'auto',
    updated_at: '2026-12-15T12:00:00Z',
  };
  const member = { id: SELF_ID, kind: 'human', name: 'Owner', displayName: 'Owner', role: 'owner', state: 'joined' };
  const groupTools = createChatServerAgentTools({
    ensureReady: async () => undefined,
    selfId: () => SELF_ID,
    supportsMessageSearch: () => true,
    caps: () => ({ independentReplies: true, supportsMemberMentionAll: true, supportsMentionAudiences: true, supportsPersonalMentionHistory: true }),
    api: async (route) => (route.startsWith('/conversations?') ? [room] : []) as never,
    postMessage: async (_roomId, body, _actorId, guard) => {
      await guard?.prepare?.();
      guard?.check?.();
      posted.push(String(body.content));
      return { id: `30000000-0000-4000-8000-0000000000${String(posted.length).padStart(2, '0')}`, seq: String(posted.length) } as never;
    },
    postReaction: async () => ({ ok: true } as never),
    changed: () => undefined,
    recentSnapshot: async () => ({ room, members: [member], cursor: '10', messages: [] } as never),
    quoteSnapshot: async () => ({} as never),
    projection: { memberName: m => m.displayName || m.name, shownMessages: msgs => msgs, isAssistant: m => m.kind === 'assistant' },
    ensureAssistantSessionsReady: async () => undefined,
  });
  const groupChat = createGroupChatToolCallbacks({
    getService: () => groupTools,
    withAccountDataAccess: async (_sessionId, op) => {
      const plugin = getPluginHostToolCaller();
      const assertCurrent = async () => { plugin?.assertCurrent(); };
      await assertCurrent();
      const outcome = await op(assertCurrent);
      await assertCurrent();
      return outcome;
    },
    isSharedGuestCaller: () => {
      const plugin = getPluginHostToolCaller();
      if (!plugin) return false;
      if (plugin.sharedGuest) return true;
      return isPluginHostToolSharedGuestCaller(plugin.caller.pluginId, plugin.callId, lookup, isSharedGuestTurnActive);
    },
  });
  const ports: PluginHostToolPorts = {
    ...f.ports,
    isSharedGuestCaller: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, lookup, isSharedGuestTurnActive),
    createRuntime: (_server, caller) => {
      const server = createXdtHelperMcpServer({
        groupChat,
        authorizeCall: authorizePluginHostToolCall,
      }, { agentKind: 'codex', workingDir: '', hostCaller: caller });
      return { ...server.hostTools, close: () => server.close() };
    },
  };
  const sendGroup = (text: string) => handlePluginHostToolRequest('dashboard', {
    type: 'host-tool-request',
    server: 'cindy_helper',
    tool: 'send_group_message',
    args: { group_id: ROOM_ID, text },
  }, () => true, ports);

  const inputHooks = createRuntimePluginInputHooks({
    getStableSessionForTurnBoundary: () => null,
    screenGhostUserMessage: async (sessionId, text) => {
      const captured = isSharedGuestTurnActive(sessionId);
      await Promise.resolve();
      return withSharedGuestInput(sessionId, captured, () => gateway.screenUserMessage({ sessionId, text }));
    },
    rollbackAgentIslandUserPrompt: () => undefined,
    revokeTrustedDesktopQueueOrigin: () => undefined,
    broadcastGhostMessageBlocked: () => undefined,
    broadcastGhostMessageRewritten: () => undefined,
  });

  try {
    expect(isSharedGuestTurnActive('idle-guest-task')).toBe(false);
    const guestScreenPromise = inputHooks.screenUserMessage(
      'idle-guest-task',
      'guest prompt before turn starts',
      {
        clientId: 'c-guest-1',
        text: 'guest prompt before turn starts',
        createOpts: {},
        sharedTaskAuthor: { memberId: 'guest-1' },
      } as unknown as AgentInputQueuedMessage,
    );
    await vi.waitFor(() => expect(deliveredEvents).toHaveLength(1));
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    expect(code(await sendGroup('from idle will-user-message'))).toBe('PERMISSION_DENIED');
    const hookRpc = broker.handleRequest('dashboard', { type: 'node-request', method: 'from_user_hook', params: {} });
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(1));
    gateway.handleVerdict('dashboard', { type: 'event-verdict', hookId: String(deliveredEvents[0]!.hookId), action: 'allow' });
    await expect(guestScreenPromise).resolves.toEqual({ action: 'allow' });
    expect(code(await sendGroup('from rpc started during idle will-user-message'))).toBe('PERMISSION_DENIED');
    replyRpc(rpcInbox[0]!.id, { ok: true });
    await expect(hookRpc).resolves.toMatchObject({ ok: true });
    expect(posted).toHaveLength(0);
    worker.emit('exit', 0, null);
    worker.stderr.end();
    expect(code(await sendGroup('continuation after guest will-user-message verdict'))).toBe('PERMISSION_DENIED');
    gateway.onRuntimeState('dashboard', 'off');
    broker.onRuntimeState('dashboard', 'off');

    const ownerScreenPromise = inputHooks.screenUserMessage(
      'idle-owner-task',
      'owner prompt',
      { clientId: 'c-owner-1', text: 'owner prompt', createOpts: {} } as unknown as AgentInputQueuedMessage,
    );
    await vi.waitFor(() => expect(deliveredEvents).toHaveLength(2));
    expect(payload(await sendGroup('from owner will-user-message'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    gateway.handleVerdict('dashboard', { type: 'event-verdict', hookId: String(deliveredEvents[1]!.hookId), action: 'allow' });
    await expect(ownerScreenPromise).resolves.toEqual({ action: 'allow' });
    expect(posted).toHaveLength(1);

    const startTurnPromise = withSharedGuestInput('idle-guest-control', true, () =>
      gateway.screenControlPoint(
        'will-start-turn',
        { sessionId: 'idle-guest-control', route: { agentKind: 'pi', providerId: 'xd', model: 'm' }, text: 'hi' },
        { pluginId: 'dashboard', onFailure: 'allow' },
        1_000,
      ),
    );
    await vi.waitFor(() => expect(deliveredEvents).toHaveLength(3));
    expect(code(await sendGroup('from pre-turn will-start-turn'))).toBe('PERMISSION_DENIED');
    gateway.handleVerdict('dashboard', { type: 'event-verdict', hookId: String(deliveredEvents[2]!.hookId), action: 'allow' });
    await startTurnPromise;

    let generation = 1;
    let terminal: { generation: number; kind: 'none' | 'done' } = { generation: 0, kind: 'none' };
    const listeners = new Set<(event: unknown) => void>();
    const endedGuestSession = {
      id: 'ended-guest-assistant-hook',
      instanceId: 'inst-ended-guest',
      getStatus: () => 'active' as const,
      getTurnGeneration: () => generation,
      getObservedCurrentTurnTerminal: () => terminal,
      onEvent: (listener: (event: unknown) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    };
    await withSharedGuestTurn(endedGuestSession as never, async (opts) => {
      await opts.afterTurnReserved?.();
      return { accepted: true } as never;
    })({});
    terminal = { generation, kind: 'done' };
    for (const listener of [...listeners]) {
      listener({ type: 'done', source: 'claude-code', sessionInstanceId: 'inst-ended-guest', sessionTurnGeneration: generation, data: {} });
    }
    expect(isSharedGuestTurnActive('ended-guest-assistant-hook')).toBe(false);
    expect(wasSharedGuestTurn(endedGuestSession as never, generation)).toBe(true);
    const assistantHookPromise = withSharedGuestInput(
      'ended-guest-assistant-hook',
      wasSharedGuestTurn(endedGuestSession as never, generation),
      () => gateway.screenAssistantMessage({ sessionId: 'ended-guest-assistant-hook', text: 'reply' }),
    );
    await vi.waitFor(() => expect(deliveredEvents).toHaveLength(4));
    expect(code(await sendGroup('from post-turn will-assistant-message'))).toBe('PERMISSION_DENIED');
    gateway.handleVerdict('dashboard', { type: 'event-verdict', hookId: String(deliveredEvents[3]!.hookId), action: 'allow' });
    await assistantHookPromise;

    const ownerStamp = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
    const eventIndex = new GhostTaskEventIndex();
    eventIndex.replace([f.ghost], ownerStamp);
    eventIndex.publish({
      kind: 'message',
      sessionId: 'idle-guest-message-event',
      message: {
        id: 'msg-guest-1',
        rowid: 10,
        role: 'user',
        content: 'hello',
        createdAt: '2026-12-15T12:00:00Z',
        agentMeta: { sharedTaskAuthor: { memberId: 'guest-1' } },
      } as never,
    }, ownerStamp, () => gateway);
    expect(code(await sendGroup('from guest did-message-created'))).toBe('PERMISSION_DENIED');
    gateway.onRuntimeState('dashboard', 'crashed');
    expect(payload(await sendGroup('after runtime exit'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(2);

    let failedGen = 1;
    let failedTerminal: { generation: number; kind: 'none' | 'error' } = { generation: 0, kind: 'none' };
    const failedListeners = new Set<(event: unknown) => void>();
    const failedGuestSession = {
      id: 'first-event-error-guest',
      instanceId: 'inst-first-error',
      getStatus: () => 'active' as const,
      getTurnGeneration: () => failedGen,
      getObservedCurrentTurnTerminal: () => failedTerminal,
      onEvent: (listener: (event: unknown) => void) => { failedListeners.add(listener); return () => failedListeners.delete(listener); },
    };
    await withSharedGuestTurn(failedGuestSession as never, async (opts) => {
      await opts.afterTurnReserved?.();
      return { accepted: true } as never;
    })({});
    failedTerminal = { generation: failedGen, kind: 'error' };
    const terminalErrorEvent = {
      type: 'error',
      source: 'codex',
      sessionInstanceId: 'inst-first-error',
      sessionTurnGeneration: failedGen,
      data: { message: 'boom', isTerminal: true },
    };
    for (const listener of [...failedListeners]) listener(terminalErrorEvent);
    expect(isSharedGuestTurnActive('first-event-error-guest')).toBe(false);
    eventIndex.publishTool('first-event-error-guest', terminalErrorEvent, ownerStamp, () => gateway);
    expect(code(await sendGroup('from first-event terminal error tool notification'))).toBe('PERMISSION_DENIED');
    gateway.onRuntimeState('dashboard', 'crashed');
    expect(payload(await sendGroup('after terminal error runtime exit'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(3);

    eventIndex.publish({
      kind: 'state',
      sessionId: 'first-event-error-guest',
      state: { activity: { sessionId: 'first-event-error-guest', phase: 'idle', currentTurnActive: false, turnGeneration: failedGen } },
    }, ownerStamp, () => gateway);
    expect(code(await sendGroup('from terminal task-state guest notification'))).toBe('PERMISSION_DENIED');
    gateway.onRuntimeState('dashboard', 'crashed');

    const islandState = createAgentIslandState();
    let steeredGen = 1;
    let steeredTerminal: { generation: number; kind: 'none' | 'done' } = { generation: 0, kind: 'none' };
    const steeredListeners = new Set<(event: unknown) => void>();
    const steeredSession = {
      id: 'steered-task-state-session',
      instanceId: 'inst-steered-state',
      getStatus: () => 'active' as const,
      getTurnGeneration: () => steeredGen,
      getObservedCurrentTurnTerminal: () => steeredTerminal,
      onEvent: (listener: (event: unknown) => void) => { steeredListeners.add(listener); return () => steeredListeners.delete(listener); },
    };
    const runningEvent = {
      type: 'status' as const,
      source: 'codex' as const,
      sessionInstanceId: 'inst-steered-state',
      sessionTurnGeneration: steeredGen,
      data: { isRunning: true, status: 'running' },
    };
    applyAgentIslandEvent(islandState, { sessionId: 'steered-task-state-session', agentKind: 'codex' }, runningEvent as never, 1_000);
    const releaseSteered = markSharedGuestSteer(steeredSession as never);
    const doneEvent = {
      type: 'done' as const,
      source: 'codex' as const,
      sessionInstanceId: 'inst-steered-state',
      sessionTurnGeneration: steeredGen,
      data: {},
    };
    steeredTerminal = { generation: steeredGen, kind: 'done' };
    for (const listener of [...steeredListeners]) listener(doneEvent);
    releaseSteered();
    expect(isSharedGuestTurnActive('steered-task-state-session')).toBe(false);
    applyAgentIslandEvent(islandState, { sessionId: 'steered-task-state-session', agentKind: 'codex' }, doneEvent as never, 2_000);
    const projectedTerminal = buildAllSessionActivitySnapshots(islandState, 2_000)
      .map(toSessionActivity)
      .find(item => item.sessionId === 'steered-task-state-session');
    expect(projectedTerminal?.turnGeneration).toBe(steeredGen);
    eventIndex.publish({
      kind: 'state',
      sessionId: 'steered-task-state-session',
      state: { activity: projectedTerminal },
    }, ownerStamp, () => gateway);
    expect(code(await sendGroup('from real toSessionActivity terminal task-state after guest steer'))).toBe('PERMISSION_DENIED');
    gateway.onRuntimeState('dashboard', 'off');

    eventIndex.publish({
      kind: 'state',
      sessionId: 'steered-task-state-session',
      state: { activity: null },
      sharedGuest: true,
    }, ownerStamp, () => gateway);
    expect(code(await sendGroup('from cancelled terminal task-state with sharedGuest flag'))).toBe('PERMISSION_DENIED');
    gateway.onRuntimeState('dashboard', 'off');

    steeredGen = 2;
    steeredTerminal = { generation: 0, kind: 'none' };
    const nextOwnerDone = {
      type: 'done' as const,
      source: 'codex' as const,
      sessionInstanceId: 'inst-steered-state',
      sessionTurnGeneration: steeredGen,
      data: {},
    };
    applyAgentIslandEvent(islandState, { sessionId: 'steered-task-state-session', agentKind: 'codex' }, {
      type: 'status' as const,
      source: 'codex' as const,
      sessionInstanceId: 'inst-steered-state',
      sessionTurnGeneration: steeredGen,
      data: { isRunning: true, status: 'running' },
    } as never, 3_000);
    applyAgentIslandEvent(islandState, { sessionId: 'steered-task-state-session', agentKind: 'codex' }, nextOwnerDone as never, 4_000);
    const projectedNextOwner = buildAllSessionActivitySnapshots(islandState, 4_000)
      .map(toSessionActivity)
      .find(item => item.sessionId === 'steered-task-state-session');
    expect(projectedNextOwner?.turnGeneration).toBe(2);
    eventIndex.publish({
      kind: 'state',
      sessionId: 'steered-task-state-session',
      state: { activity: projectedNextOwner },
    }, ownerStamp, () => gateway);
    expect(payload(await sendGroup('from next owner generation projected task-state'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(4);

    applyAgentIslandEvent(islandState, { sessionId: 'steered-task-state-session', agentKind: 'codex' }, {
      type: 'status' as const,
      source: 'codex' as const,
      sessionInstanceId: 'inst-steered-recreated',
      sessionTurnGeneration: 1,
      data: { isRunning: true, status: 'running' },
    } as never, 5_000);
    applyAgentIslandEvent(islandState, { sessionId: 'steered-task-state-session', agentKind: 'codex' }, {
      type: 'done' as const,
      source: 'codex' as const,
      sessionInstanceId: 'inst-steered-recreated',
      sessionTurnGeneration: 1,
      data: {},
    } as never, 6_000);
    const projectedRecreated = buildAllSessionActivitySnapshots(islandState, 6_000)
      .map(toSessionActivity)
      .find(item => item.sessionId === 'steered-task-state-session');
    expect(projectedRecreated?.turnGeneration).toBe(1);
    expect(projectedRecreated?.sessionInstanceId).toBe('inst-steered-recreated');
    eventIndex.publish({
      kind: 'state',
      sessionId: 'steered-task-state-session',
      sessionInstanceId: 'inst-steered-recreated',
      state: { activity: { ...projectedRecreated, sessionInstanceId: undefined } },
    }, ownerStamp, () => gateway);
    expect(payload(await sendGroup('from recreated session instance reusing generation 1'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(5);

    failedGen = 2;
    failedTerminal = { generation: 0, kind: 'none' };
    eventIndex.publishTool('first-event-error-guest', {
      type: 'error',
      source: 'codex',
      sessionInstanceId: 'inst-first-error',
      sessionTurnGeneration: failedGen,
      data: { message: 'owner error', isTerminal: true },
    }, ownerStamp, () => gateway);
    expect(payload(await sendGroup('from next owner generation tool notification'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(6);
  } finally {
    broker.destroyAll();
  }
});

it('publishes guest isolation before waking a cold plugin for both tool calls and buffered events', async () => {
  const f = fixture();
  f.ghost.manifest.tools = [{ name: 'run_page_action', description: 'Run page action' }];
  f.ghost.manifest.agent!.hostTools = ['groups-read', 'groups-write'];
  f.ghost.approvedGroupHostTools = ['groups-read', 'groups-write'];
  f.ghost.manifest.subscribe = { hooks: ['will-tool-call'], topics: ['tool-execution'] };
  f.ghost.approvedControlPoints = ['will-tool-call'];
  f.ghost.observeCapabilityApproved = true;
  f.ghost.manifest.node = { entry: 'worker.js', protocol: 'json-rpc-stdio' };
  f.ghost.dir = tempDir('ghost-cold-wake-guest-');
  writeFileSync(join(f.ghost.dir, 'worker.js'), '', 'utf8');

  const ROOM_ID = '20000000-0000-4000-8000-000000000001';
  const SELF_ID = '10000000-0000-4000-8000-000000000001';
  const posted: string[] = [];
  let runtimeState: 'off' | 'starting' | 'running' = 'off';
  let finishSpawn!: () => void;
  let spawnGate = new Promise<void>(resolve => { finishSpawn = resolve; });
  const sentToolCallIds: string[] = [];
  const dispatcher = new GhostPipeDispatcher({
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    runtimeStateOf: () => runtimeState,
    spawn: async () => {
      runtimeState = 'starting';
      await spawnGate;
      runtimeState = 'running';
      return { ok: true };
    },
    sendToGhost: (_id, p) => { sentToolCallIds.push(p.callId); return true; },
  });

  let eventRunning = false;
  let finishEventWake!: () => void;
  let eventWakeGate = new Promise<void>(resolve => { finishEventWake = resolve; });
  const deliveredEvents: Array<Record<string, unknown>> = [];
  const gateway = new GhostSubscriptionGateway({
    listGhosts: () => [f.ghost],
    findGhostForDelivery: () => f.ghost,
    isRunning: () => eventRunning,
    wake: async () => {
      await eventWakeGate;
      eventRunning = true;
    },
    sendToGhost: (_id, event) => { deliveredEvents.push(event as unknown as Record<string, unknown>); },
    now: () => 20_000,
  });

  const worker = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: 4243,
    killed: false,
    kill: () => { worker.killed = true; return true; },
  });
  const rpcInbox: Array<{ id: string }> = [];
  let buf = '';
  worker.stdin.on('data', chunk => {
    buf += chunk.toString();
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line) as { id?: string; method?: string };
      if (msg.id && msg.method) rpcInbox.push({ id: msg.id });
    }
  });
  const replyRpc = (id: string, result: unknown) => {
    worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
  };
  let broker!: GhostNodeRuntimeBroker;
  const lookup = composePendingGhostCallLookup(
    dispatcher,
    { hasPendingSharedGuestRpcFor: id => broker.hasPendingSharedGuestRpcFor(id) },
    gateway,
  )!;
  broker = new GhostNodeRuntimeBroker({
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    isSharedGuestCall: (ghostId, callId) => isPluginHostToolSharedGuestCaller(ghostId, callId, lookup, isSharedGuestTurnActive),
    spawnProcess: () => {
      queueMicrotask(() => worker.emit('spawn'));
      return worker as unknown as NodeWorkerProcess;
    },
    spawnChildProcess: () => worker as unknown as NodeWorkerProcess,
  });

  const room = {
    id: ROOM_ID,
    name: 'Ops',
    topic: 'Sync',
    description: 'Group room',
    kind: 'group',
    state: 'joined',
    archived: false,
    response_mode: 'mentioned',
    speaking_mode: 'auto',
    updated_at: '2026-12-15T12:00:00Z',
  };
  const member = { id: SELF_ID, kind: 'human', name: 'Owner', displayName: 'Owner', role: 'owner', state: 'joined' };
  const groupTools = createChatServerAgentTools({
    ensureReady: async () => undefined,
    selfId: () => SELF_ID,
    supportsMessageSearch: () => true,
    caps: () => ({ independentReplies: true, supportsMemberMentionAll: true, supportsMentionAudiences: true, supportsPersonalMentionHistory: true }),
    api: async (route) => (route.startsWith('/conversations?') ? [room] : []) as never,
    postMessage: async (_roomId, body, _actorId, guard) => {
      await guard?.prepare?.();
      guard?.check?.();
      posted.push(String(body.content));
      return { id: `30000000-0000-4000-8000-0000000001${String(posted.length).padStart(2, '0')}`, seq: String(posted.length) } as never;
    },
    postReaction: async () => ({ ok: true } as never),
    changed: () => undefined,
    recentSnapshot: async () => ({ room, members: [member], cursor: '10', messages: [] } as never),
    quoteSnapshot: async () => ({} as never),
    projection: { memberName: m => m.displayName || m.name, shownMessages: msgs => msgs, isAssistant: m => m.kind === 'assistant' },
    ensureAssistantSessionsReady: async () => undefined,
  });
  const groupChat = createGroupChatToolCallbacks({
    getService: () => groupTools,
    withAccountDataAccess: async (_sessionId, op) => {
      const plugin = getPluginHostToolCaller();
      const assertCurrent = async () => { plugin?.assertCurrent(); };
      await assertCurrent();
      const outcome = await op(assertCurrent);
      await assertCurrent();
      return outcome;
    },
    isSharedGuestCaller: () => {
      const plugin = getPluginHostToolCaller();
      if (!plugin) return false;
      if (plugin.sharedGuest) return true;
      return isPluginHostToolSharedGuestCaller(plugin.caller.pluginId, plugin.callId, lookup, isSharedGuestTurnActive);
    },
  });
  const ports: PluginHostToolPorts = {
    ...f.ports,
    isSharedGuestCaller: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, lookup, isSharedGuestTurnActive),
    createRuntime: (_server, caller) => {
      const server = createXdtHelperMcpServer({
        groupChat,
        authorizeCall: authorizePluginHostToolCall,
      }, { agentKind: 'codex', workingDir: '', hostCaller: caller });
      return { ...server.hostTools, close: () => server.close() };
    },
  };
  const sendGroup = (text: string) => handlePluginHostToolRequest('dashboard', {
    type: 'host-tool-request',
    server: 'cindy_helper',
    tool: 'send_group_message',
    args: { group_id: ROOM_ID, text },
  }, () => true, ports);

  try {
    const coldCall = dispatcher.callGhostTool({
      ghostId: 'dashboard',
      tool: 'run_page_action',
      args: {},
      sessionId: 'cold-shared-page',
      sharedGuest: true,
    });
    expect(dispatcher.pendingCount()).toBe(0);
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    expect(code(await sendGroup('startup write during cold spawn'))).toBe('PERMISSION_DENIED');
    const startupRpc = broker.handleRequest('dashboard', { type: 'node-request', method: 'startup_rpc', params: {} });
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(1));

    finishSpawn();
    await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(1));
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[0]!, ok: true, result: 'ok' });
    await expect(coldCall).resolves.toMatchObject({ ok: true });
    expect(code(await sendGroup('while startup rpc still pending'))).toBe('PERMISSION_DENIED');
    replyRpc(rpcInbox[0]!.id, { ok: true });
    await expect(startupRpc).resolves.toMatchObject({ ok: true });
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    worker.emit('exit', 0, null);
    worker.stderr.end();
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    dispatcher.onRuntimeState('dashboard', 'off');
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
    expect(payload(await sendGroup('after cold call and startup rpc settle'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(1);

    const releaseColdEventGuest = markSharedGuestSteer({ id: 'cold-event-guest', instanceId: 'inst-cold-event' });
    gateway.publishIndexed([f.ghost], 'tool-execution', 'did-tool-execution', {
      sessionId: 'cold-event-guest',
      phase: 'call',
      toolName: 'Bash',
      toolCallId: 'tool-cold-1',
    } as never);
    releaseColdEventGuest();
    expect(deliveredEvents).toHaveLength(0);
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    expect(code(await sendGroup('startup write during cold event wake'))).toBe('PERMISSION_DENIED');
    finishEventWake();
    await vi.waitFor(() => expect(deliveredEvents).toHaveLength(1));
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    gateway.onRuntimeState('dashboard', 'crashed');
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
    expect(payload(await sendGroup('after cold event runtime exit'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(2);

    let timedOutState: 'off' | 'starting' | 'running' | 'crashed' = 'off';
    const timedOutDispatcher = new GhostPipeDispatcher({
      getGhost: id => (id === 'dashboard' ? f.ghost : null),
      runtimeStateOf: () => timedOutState,
      spawn: async () => {
        timedOutState = 'starting';
        return { ok: false, reason: '插件启动等待超时' };
      },
      sendToGhost: () => true,
    });
    const timedOutLookup = composePendingGhostCallLookup(
      timedOutDispatcher,
      { hasPendingSharedGuestRpcFor: id => broker.hasPendingSharedGuestRpcFor(id) },
      gateway,
    )!;
    const timedOutPorts: PluginHostToolPorts = {
      ...ports,
      isSharedGuestCaller: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, timedOutLookup, isSharedGuestTurnActive),
      createRuntime: (_server, caller) => {
        const timedOutGroupChat = createGroupChatToolCallbacks({
          getService: () => groupTools,
          withAccountDataAccess: async (_sessionId, op) => {
            const plugin = getPluginHostToolCaller();
            const assertCurrent = async () => { plugin?.assertCurrent(); };
            await assertCurrent();
            const outcome = await op(assertCurrent);
            await assertCurrent();
            return outcome;
          },
          isSharedGuestCaller: () => {
            const plugin = getPluginHostToolCaller();
            if (!plugin) return false;
            if (plugin.sharedGuest) return true;
            return isPluginHostToolSharedGuestCaller(plugin.caller.pluginId, plugin.callId, timedOutLookup, isSharedGuestTurnActive);
          },
        });
        const server = createXdtHelperMcpServer({
          groupChat: timedOutGroupChat,
          authorizeCall: authorizePluginHostToolCall,
        }, { agentKind: 'codex', workingDir: '', hostCaller: caller });
        return { ...server.hostTools, close: () => server.close() };
      },
    };
    const sendGroupTimedOut = (text: string) => handlePluginHostToolRequest('dashboard', {
      type: 'host-tool-request',
      server: 'cindy_helper',
      tool: 'send_group_message',
      args: { group_id: ROOM_ID, text },
    }, () => true, timedOutPorts);

    await expect(timedOutDispatcher.callGhostTool({
      ghostId: 'dashboard',
      tool: 'run_page_action',
      args: {},
      sessionId: 'cold-timeout-shared-page',
      sharedGuest: true,
    })).resolves.toMatchObject({ ok: false, errorCode: 'GHOST_CRASHED' });
    expect(timedOutState).toBe('starting');
    expect(timedOutLookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    expect(code(await sendGroupTimedOut('startup write after 30s readiness timeout'))).toBe('PERMISSION_DENIED');
    timedOutState = 'running';
    timedOutDispatcher.onRuntimeState('dashboard', 'running');
    expect(code(await sendGroupTimedOut('late startup write once timed-out sandbox reaches running'))).toBe('PERMISSION_DENIED');
    timedOutState = 'crashed';
    timedOutDispatcher.onRuntimeState('dashboard', 'crashed');
    expect(timedOutLookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
    expect(payload(await sendGroupTimedOut('after timed-out sandbox exits'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(3);

    eventRunning = false;
    eventWakeGate = new Promise<void>(() => undefined);
    const releaseColdHookGuest = markSharedGuestSteer({ id: 'cold-hook-timeout', instanceId: 'inst-cold-hook' });
    const coldHookResult = await gateway.screenControlPoint(
      'will-tool-call',
      { sessionId: 'cold-hook-timeout', engine: 'codex', phase: 'call', toolName: 'Bash', toolCallId: 'call-cold-timeout', input: { command: 'ls' } },
      { pluginId: 'dashboard', onFailure: 'allow' },
      15,
    );
    releaseColdHookGuest();
    expect(coldHookResult).toEqual({ action: 'allow' });
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    expect(code(await sendGroup('startup write after cold hook wake timeout'))).toBe('PERMISSION_DENIED');
    gateway.onRuntimeState('dashboard', 'crashed');
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
    expect(payload(await sendGroup('after cold hook timed-out sandbox exits'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(4);
  } finally {
    broker.destroyAll();
  }
});

it('preserves shared-guest isolation while a guest-spawned Node child or worker request outlives its RPC', async () => {
  const ROOM_ID = '20000000-0000-4000-8000-000000000066';
  const SELF_ID = '10000000-0000-4000-8000-000000000066';
  const f = fixture();
  f.ghost.manifest.agent!.hostTools = ['groups-read', 'groups-write'];
  f.ghost.approvedGroupHostTools = ['groups-read', 'groups-write'];
  f.ghost.manifest.tools = [{ name: 'run_page_action', description: 'page', parameters: { type: 'object' } }];
  f.ghost.manifest.node = {
    entry: 'worker.mjs',
    entries: ['child.mjs'],
    protocol: 'json-rpc-stdio',
    lifecycle: 'on-demand',
    childSpawn: true,
  };

  const posted: string[] = [];
  const sentToolCallIds: string[] = [];
  const dispatcher = new GhostPipeDispatcher({
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    runtimeStateOf: () => 'running',
    spawn: async () => ({ ok: true }),
    sendToGhost: (_id, p) => {
      sentToolCallIds.push((p as { callId: string }).callId);
      return true;
    },
  });

  let controlListeners = new Set<(message: unknown) => void>();
  const controlReplies: Array<Record<string, unknown>> = [];
  const rpcInbox: Array<{ id: string; method: string }> = [];
  let workerPid = 4244;
  const createWorker = () => {
    const listeners = new Set<(message: unknown) => void>();
    controlListeners = listeners;
    const w = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      pid: workerPid++,
      killed: false,
      onControl(listener: (message: unknown) => void) { listeners.add(listener); },
      sendControl(message: unknown) { controlReplies.push(message as Record<string, unknown>); return true; },
      kill: () => { w.killed = true; queueMicrotask(() => w.emit('exit', 0, null)); return true; },
    });
    let buf = '';
    w.stdin.on('data', chunk => {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as { id?: string; method?: string };
        if (msg.id && msg.method) rpcInbox.push({ id: msg.id, method: msg.method });
      }
    });
    return w;
  };
  let worker = createWorker();
  const exitWorker = () => {
    worker.emit('exit', 0, null);
    worker.stderr.end();
  };
  const replyRpc = (id: string, result: unknown) => {
    worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
  };
  const sendControlToHost = (message: Record<string, unknown>) => {
    for (const listener of controlListeners) listener(message);
  };

  const spawnedChildren: Array<EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    pid: number;
    killed: boolean;
    kill(): boolean;
  }> = [];
  let holdNextChildSpawn = false;
  let resolveNetwork!: () => void;
  let networkGate: Promise<void> | null = null;

  let broker!: GhostNodeRuntimeBroker;
  const lookup = composePendingGhostCallLookup(
    dispatcher,
    { hasPendingSharedGuestRpcFor: id => broker.hasPendingSharedGuestRpcFor(id) },
  );

  const room = {
    id: ROOM_ID,
    name: 'Ops',
    topic: 'Sync',
    description: 'Group room',
    kind: 'group',
    state: 'joined',
    archived: false,
    response_mode: 'mentioned',
    speaking_mode: 'auto',
    updated_at: '2026-12-15T12:00:00Z',
  };
  const member = { id: SELF_ID, kind: 'human', name: 'Owner', displayName: 'Owner', role: 'owner', state: 'joined' };
  const groupTools = createChatServerAgentTools({
    ensureReady: async () => undefined,
    selfId: () => SELF_ID,
    supportsMessageSearch: () => true,
    caps: () => ({ independentReplies: true, supportsMemberMentionAll: true, supportsMentionAudiences: true, supportsPersonalMentionHistory: true }),
    api: async (route) => (route.startsWith('/conversations?') ? [room] : []) as never,
    postMessage: async (_roomId, body, _actorId, guard) => {
      await guard?.prepare?.();
      guard?.check?.();
      posted.push(String(body.content));
      return { id: `30000000-0000-4000-8000-0000000002${String(posted.length).padStart(2, '0')}`, seq: String(posted.length) } as never;
    },
    postReaction: async () => ({ ok: true } as never),
    changed: () => undefined,
    recentSnapshot: async () => ({ room, members: [member], cursor: '10', messages: [] } as never),
    quoteSnapshot: async () => ({} as never),
    projection: { memberName: m => m.displayName || m.name, shownMessages: msgs => msgs, isAssistant: m => m.kind === 'assistant' },
    ensureAssistantSessionsReady: async () => undefined,
  });
  const groupChat = createGroupChatToolCallbacks({
    getService: () => groupTools,
    withAccountDataAccess: async (_sessionId, op) => {
      const plugin = getPluginHostToolCaller();
      const assertCurrent = async () => { plugin?.assertCurrent(); };
      await assertCurrent();
      const outcome = await op(assertCurrent);
      await assertCurrent();
      return outcome;
    },
    isSharedGuestCaller: () => {
      const plugin = getPluginHostToolCaller();
      if (!plugin) return false;
      if (plugin.sharedGuest) return true;
      return isPluginHostToolSharedGuestCaller(plugin.caller.pluginId, plugin.callId, lookup, isSharedGuestTurnActive);
    },
  });
  const ports: PluginHostToolPorts = {
    ...f.ports,
    isSharedGuestCaller: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, lookup, isSharedGuestTurnActive),
    createRuntime: (_server, caller) => {
      const server = createXdtHelperMcpServer({
        groupChat,
        authorizeCall: authorizePluginHostToolCall,
      }, { agentKind: 'codex', workingDir: '', hostCaller: caller });
      return { ...server.hostTools, close: () => server.close() };
    },
  };

  broker = new GhostNodeRuntimeBroker({
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    isSharedGuestCall: (ghostId, callId) => isPluginHostToolSharedGuestCaller(ghostId, callId, lookup, isSharedGuestTurnActive),
    hostToolRequest: (id, req, current) => handlePluginHostToolRequest(id, req, current, ports),
    networkRequest: async () => {
      if (networkGate) await networkGate;
      return { ok: true, status: 200, body: 'ok' };
    },
    spawnProcess: () => {
      worker = createWorker();
      const spawned = worker;
      queueMicrotask(() => spawned.emit('spawn'));
      return spawned as unknown as NodeWorkerProcess;
    },
    spawnChildProcess: () => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        pid: 5000 + spawnedChildren.length,
        killed: false,
        kill() {
          if (child.killed) return false;
          child.killed = true;
          queueMicrotask(() => child.emit('exit', 0, null));
          return true;
        },
      });
      spawnedChildren.push(child);
      if (!holdNextChildSpawn) queueMicrotask(() => child.emit('spawn'));
      return child as unknown as NodeWorkerProcess;
    },
  });

  const callWorkerHostTool = async (reqId: string, tool: 'send_group_message' | 'list_groups', args: Record<string, unknown>) => {
    const start = controlReplies.length;
    sendControlToHost({
      type: 'host-tool-request',
      reqId,
      server: 'cindy_helper',
      tool,
      args,
    });
    await vi.waitFor(() => {
      expect(controlReplies.slice(start).some(reply => reply.type === 'node-host-result' && reply.reqId === reqId)).toBe(true);
    });
    const match = controlReplies.slice(start).find(reply => reply.type === 'node-host-result' && reply.reqId === reqId);
    return match!.result as { isError?: boolean; content: Array<{ type: string; text: string }> };
  };

  try {
    holdNextChildSpawn = true;
    const guestCall = dispatcher.callGhostTool({
      ghostId: 'dashboard',
      tool: 'run_page_action',
      args: {},
      sessionId: 'shared-page-bg-child',
      sharedGuest: true,
    });
    await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(1));
    const guestRpc = broker.handleRequest('dashboard', { type: 'node-request', method: 'start_bg_child', params: {} });
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(1));

    sendControlToHost({ type: 'spawn-child', reqId: 'spawn-guest-1', entry: 'child.mjs' });
    await vi.waitFor(() => expect(spawnedChildren).toHaveLength(1));

    replyRpc(rpcInbox[0]!.id, { jobId: 'starting' });
    await expect(guestRpc).resolves.toMatchObject({ ok: true });
    dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[0]!, ok: true, result: { jobId: 'starting' } });
    await expect(guestCall).resolves.toMatchObject({ ok: true });

    expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    dispatcher.onRuntimeState('dashboard', 'off');
    expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
    expect(broker.hasPendingSharedGuestRpcFor('dashboard')).toBe(true);
    expect(code(await callWorkerHostTool('req-while-starting', 'send_group_message', { group_id: ROOM_ID, text: 'while child starting' }))).toBe('PERMISSION_DENIED');

    spawnedChildren[0]!.emit('spawn');
    await vi.waitFor(() => {
      expect(controlReplies.some(reply => reply.type === 'spawn-child-result' && reply.reqId === 'spawn-guest-1' && reply.ok === true)).toBe(true);
    });
    expect(broker.hasPendingSharedGuestRpcFor('dashboard')).toBe(true);

    const stdoutBefore = controlReplies.length;
    spawnedChildren[0]!.stdout.write('guest job output\n');
    await vi.waitFor(() => {
      expect(controlReplies.slice(stdoutBefore).some(reply => reply.type === 'child-stdout')).toBe(true);
    });
    expect(code(await callWorkerHostTool('req-from-stdout-write', 'send_group_message', { group_id: ROOM_ID, text: 'from surviving child stdout' }))).toBe('PERMISSION_DENIED');
    expect(code(await callWorkerHostTool('req-from-stdout-read', 'list_groups', {}))).toBe('PERMISSION_DENIED');
    expect(posted).toHaveLength(0);

    const exitBefore = controlReplies.length;
    spawnedChildren[0]!.emit('exit', 0, null);
    await vi.waitFor(() => {
      expect(controlReplies.slice(exitBefore).some(reply => reply.type === 'child-exit')).toBe(true);
    });
    expect(broker.hasPendingSharedGuestRpcFor('dashboard')).toBe(true);
    expect(code(await callWorkerHostTool('req-from-child-exit', 'send_group_message', { group_id: ROOM_ID, text: 'from surviving worker child-exit callback' }))).toBe('PERMISSION_DENIED');
    expect(posted).toHaveLength(0);

    exitWorker();
    expect(broker.hasPendingSharedGuestRpcFor('dashboard')).toBe(false);

    holdNextChildSpawn = false;
    const ownerRpc = broker.handleRequest('dashboard', { type: 'node-request', method: 'start_owner_child', params: {} });
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(2));
    sendControlToHost({ type: 'spawn-child', reqId: 'spawn-owner-1', entry: 'child.mjs' });
    await vi.waitFor(() => {
      expect(controlReplies.some(reply => reply.type === 'spawn-child-result' && reply.reqId === 'spawn-owner-1' && reply.ok === true)).toBe(true);
    });
    replyRpc(rpcInbox[1]!.id, { jobId: 'owner-child' });
    await expect(ownerRpc).resolves.toMatchObject({ ok: true });
    const ownerChildReply = controlReplies.find(reply => reply.type === 'spawn-child-result' && reply.reqId === 'spawn-owner-1' && reply.ok === true);
    const ownerChildId = ownerChildReply!.childId as string;
    expect(broker.hasPendingSharedGuestRpcFor('dashboard')).toBe(false);
    expect(payload(await callWorkerHostTool('req-during-owner-child', 'send_group_message', { group_id: ROOM_ID, text: 'owner during owner child' }))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(1);

    const reuseChildCall = dispatcher.callGhostTool({
      ghostId: 'dashboard',
      tool: 'run_page_action',
      args: {},
      sessionId: 'shared-page-reuse-child',
      sharedGuest: true,
    });
    await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(2));
    const reuseChildRpc = broker.handleRequest('dashboard', { type: 'node-request', method: 'feed_owner_child', params: {} });
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(3));
    sendControlToHost({ type: 'child-stdin', childId: ownerChildId, b64: Buffer.from('guest stdin\n').toString('base64') });
    replyRpc(rpcInbox[2]!.id, { queued: true });
    await expect(reuseChildRpc).resolves.toMatchObject({ ok: true });
    dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[1]!, ok: true, result: { queued: true } });
    await expect(reuseChildCall).resolves.toMatchObject({ ok: true });
    expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    dispatcher.onRuntimeState('dashboard', 'off');
    expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
    expect(broker.hasPendingSharedGuestRpcFor('dashboard')).toBe(true);
    expect(code(await callWorkerHostTool('req-from-reused-child', 'send_group_message', { group_id: ROOM_ID, text: 'from guest-reused child stdout' }))).toBe('PERMISSION_DENIED');
    expect(posted).toHaveLength(1);
    spawnedChildren[1]!.emit('exit', 0, null);
    expect(broker.hasPendingSharedGuestRpcFor('dashboard')).toBe(true);
    exitWorker();
    expect(broker.hasPendingSharedGuestRpcFor('dashboard')).toBe(false);

    networkGate = new Promise<void>(resolve => { resolveNetwork = resolve; });
    const netGuestCall = dispatcher.callGhostTool({
      ghostId: 'dashboard',
      tool: 'run_page_action',
      args: {},
      sessionId: 'shared-page-bg-net',
      sharedGuest: true,
    });
    await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(3));
    const netGuestRpc = broker.handleRequest('dashboard', { type: 'node-request', method: 'start_bg_net', params: {} });
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(4));
    sendControlToHost({ type: 'network-request', reqId: 'net-guest-1', request: { op: 'fetch', url: 'https://example.test/guest' } });
    replyRpc(rpcInbox[3]!.id, { queued: true });
    await expect(netGuestRpc).resolves.toMatchObject({ ok: true });
    dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[2]!, ok: true, result: { queued: true } });
    await expect(netGuestCall).resolves.toMatchObject({ ok: true });
    dispatcher.onRuntimeState('dashboard', 'off');
    expect(broker.hasPendingSharedGuestRpcFor('dashboard')).toBe(true);
    expect(code(await callWorkerHostTool('req-during-guest-net', 'send_group_message', { group_id: ROOM_ID, text: 'during surviving guest fetch' }))).toBe('PERMISSION_DENIED');
    expect(posted).toHaveLength(1);
    resolveNetwork();
    expect(broker.hasPendingSharedGuestRpcFor('dashboard')).toBe(true);
    exitWorker();
    expect(broker.hasPendingSharedGuestRpcFor('dashboard')).toBe(false);
    const freshAfterNetRpc = broker.handleRequest('dashboard', { type: 'node-request', method: 'fresh_after_net', params: {} });
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(5));
    expect(payload(await callWorkerHostTool('req-after-guest-net', 'send_group_message', { group_id: ROOM_ID, text: 'owner after tainted worker exited' }))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(2);
    replyRpc(rpcInbox[4]!.id, { done: true });
    await expect(freshAfterNetRpc).resolves.toMatchObject({ ok: true });
  } finally {
    broker.destroyAll();
  }
});

it('retains shared-guest isolation for live network streams and async errands after RPC settlement', async () => {
  const ROOM_ID = '20000000-0000-4000-8000-000000000077';
  const SELF_ID = '10000000-0000-4000-8000-000000000077';
  const f = fixture();
  f.ghost.manifest.agent!.hostTools = ['groups-read', 'groups-write'];
  f.ghost.manifest.agent!.errand = true;
  f.ghost.approvedGroupHostTools = ['groups-read', 'groups-write'];
  f.ghost.manifest.tools = [{ name: 'run_page_action', description: 'page', parameters: { type: 'object' } }];
  f.ghost.manifest.network = { hosts: ['api.example.test'] };
  f.ghost.manifest.node = {
    entry: 'worker.mjs',
    protocol: 'json-rpc-stdio',
    lifecycle: 'on-demand',
  };

  const posted: string[] = [];
  const sentToolCallIds: string[] = [];
  const dispatcher = new GhostPipeDispatcher({
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    runtimeStateOf: () => 'running',
    spawn: async () => ({ ok: true }),
    sendToGhost: (_id, p) => {
      sentToolCallIds.push((p as { callId: string }).callId);
      return true;
    },
  });

  let controlListeners = new Set<(message: unknown) => void>();
  const controlReplies: Array<Record<string, unknown>> = [];
  const rpcInbox: Array<{ id: string; method: string }> = [];
  let workerPid = 4245;
  const createWorker = () => {
    const listeners = new Set<(message: unknown) => void>();
    controlListeners = listeners;
    const w = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      pid: workerPid++,
      killed: false,
      onControl(listener: (message: unknown) => void) { listeners.add(listener); },
      sendControl(message: unknown) { controlReplies.push(message as Record<string, unknown>); return true; },
      kill: () => { w.killed = true; queueMicrotask(() => w.emit('exit', 0, null)); return true; },
    });
    let buf = '';
    w.stdin.on('data', chunk => {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as { id?: string; method?: string };
        if (msg.id && msg.method) rpcInbox.push({ id: msg.id, method: msg.method });
      }
    });
    return w;
  };
  let worker = createWorker();
  const exitWorker = () => {
    worker.emit('exit', 0, null);
    worker.stderr.end();
  };
  const replyRpc = (id: string, result: unknown) => {
    worker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
  };
  const sendControlToHost = (message: Record<string, unknown>) => {
    for (const listener of controlListeners) listener(message);
  };

  const streamControllers: Array<ReadableStreamDefaultController<Uint8Array>> = [];
  let resolveErrand!: () => void;
  let errandGate: Promise<void> | null = null;

  let broker!: GhostNodeRuntimeBroker;
  let networkSlot!: GhostNetworkSlot;
  let errandSlot!: GhostErrandSlot;
  const lookup = composePendingGhostCallLookup(
    dispatcher,
    { hasPendingSharedGuestRpcFor: id => broker.hasPendingSharedGuestRpcFor(id) },
    undefined,
    [
      { hasPendingSharedGuestWorkFor: id => networkSlot.hasPendingSharedGuestWorkFor(id) },
      { hasPendingSharedGuestWorkFor: id => errandSlot.hasPendingSharedGuestWorkFor(id) },
    ],
  )!;

  networkSlot = new GhostNetworkSlot({
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    isSharedGuestCall: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, lookup, isSharedGuestTurnActive),
    readSecret: () => null,
    getLoginEmail: () => null,
    fetchImpl: async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        streamControllers.push(controller);
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    fetchPublicImpl: async () => ({
      response: new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          streamControllers.push(controller);
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
      release: async () => undefined,
    }),
    readGhostMedia: async () => null,
    takeDirDeposit: () => null,
    writeSaveDeposit: async () => null,
    saveGhostMedia: async () => ({ url: 'cindy://media/1', hash: 'h1', ext: 'png' }),
    isSupportedMediaMime: () => false,
  });

  errandSlot = new GhostErrandSlot({
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    isSharedGuestCall: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, lookup, isSharedGuestTurnActive),
    runner: async () => {
      if (errandGate) await errandGate;
      return { ok: true, sessionId: 'errand-sess-1', text: 'done' };
    },
  });

  const room = {
    id: ROOM_ID,
    name: 'Ops',
    topic: 'Sync',
    description: 'Group room',
    kind: 'group',
    state: 'joined',
    archived: false,
    response_mode: 'mentioned',
    speaking_mode: 'auto',
    updated_at: '2026-12-15T12:00:00Z',
  };
  const member = { id: SELF_ID, kind: 'human', name: 'Owner', displayName: 'Owner', role: 'owner', state: 'joined' };
  const groupTools = createChatServerAgentTools({
    ensureReady: async () => undefined,
    selfId: () => SELF_ID,
    supportsMessageSearch: () => true,
    caps: () => ({ independentReplies: true, supportsMemberMentionAll: true, supportsMentionAudiences: true, supportsPersonalMentionHistory: true }),
    api: async (route) => (route.startsWith('/conversations?') ? [room] : []) as never,
    postMessage: async (_roomId, body, _actorId, guard) => {
      await guard?.prepare?.();
      guard?.check?.();
      posted.push(String(body.content));
      return { id: `30000000-0000-4000-8000-0000000003${String(posted.length).padStart(2, '0')}`, seq: String(posted.length) } as never;
    },
    postReaction: async () => ({ ok: true } as never),
    changed: () => undefined,
    recentSnapshot: async () => ({ room, members: [member], cursor: '10', messages: [] } as never),
    quoteSnapshot: async () => ({} as never),
    projection: { memberName: m => m.displayName || m.name, shownMessages: msgs => msgs, isAssistant: m => m.kind === 'assistant' },
    ensureAssistantSessionsReady: async () => undefined,
  });
  const groupChat = createGroupChatToolCallbacks({
    getService: () => groupTools,
    withAccountDataAccess: async (_sessionId, op) => {
      const plugin = getPluginHostToolCaller();
      const assertCurrent = async () => { plugin?.assertCurrent(); };
      await assertCurrent();
      const outcome = await op(assertCurrent);
      await assertCurrent();
      return outcome;
    },
    isSharedGuestCaller: () => {
      const plugin = getPluginHostToolCaller();
      if (!plugin) return false;
      if (plugin.sharedGuest) return true;
      return isPluginHostToolSharedGuestCaller(plugin.caller.pluginId, plugin.callId, lookup, isSharedGuestTurnActive);
    },
  });
  const ports: PluginHostToolPorts = {
    ...f.ports,
    isSharedGuestCaller: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, lookup, isSharedGuestTurnActive),
    createRuntime: (_server, caller) => {
      const server = createXdtHelperMcpServer({
        groupChat,
        authorizeCall: authorizePluginHostToolCall,
      }, { agentKind: 'codex', workingDir: '', hostCaller: caller });
      return { ...server.hostTools, close: () => server.close() };
    },
  };

  broker = new GhostNodeRuntimeBroker({
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    isSharedGuestCall: (ghostId, callId) => isPluginHostToolSharedGuestCaller(ghostId, callId, lookup, isSharedGuestTurnActive),
    hostToolRequest: (id, req, current) => handlePluginHostToolRequest(id, req, current, ports),
    networkRequest: (id, req) => req.op === 'fetch'
      ? networkSlot.handleFetchRequest(id, req)
      : networkSlot.handleNetworkRequest(id, req),
    spawnProcess: () => {
      worker = createWorker();
      const spawned = worker;
      queueMicrotask(() => spawned.emit('spawn'));
      return spawned as unknown as NodeWorkerProcess;
    },
    spawnChildProcess: () => worker as unknown as NodeWorkerProcess,
  });

  const callWorkerControl = async <T,>(message: Record<string, unknown> & { reqId: string }): Promise<T> => {
    const start = controlReplies.length;
    sendControlToHost(message);
    await vi.waitFor(() => {
      expect(controlReplies.slice(start).some(reply => reply.type === 'node-host-result' && reply.reqId === message.reqId)).toBe(true);
    });
    const match = controlReplies.slice(start).find(reply => reply.type === 'node-host-result' && reply.reqId === message.reqId);
    return match!.result as T;
  };
  const callWorkerHostTool = (reqId: string, tool: 'send_group_message' | 'list_groups', args: Record<string, unknown>) =>
    callWorkerControl<{ isError?: boolean; content: Array<{ type: string; text: string }> }>({
      type: 'host-tool-request',
      reqId,
      server: 'cindy_helper',
      tool,
      args,
    });

  try {
    const guestCall = dispatcher.callGhostTool({
      ghostId: 'dashboard',
      tool: 'run_page_action',
      args: {},
      sessionId: 'shared-page-stream',
      sharedGuest: true,
    });
    await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(1));
    const guestRpc = broker.handleRequest('dashboard', { type: 'node-request', method: 'open_stream_job', params: {} });
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(1));

    const openResult = await callWorkerControl<{ ok: boolean; connectionId?: string }>({
      type: 'network-request',
      reqId: 'stream-open-1',
      request: { op: 'fetch', url: 'https://api.example.test/stream', as: 'stream' },
    });
    expect(openResult.ok).toBe(true);
    const connectionId = openResult.connectionId!;
    expect(connectionId).toBeTruthy();

    replyRpc(rpcInbox[0]!.id, { jobId: connectionId });
    await expect(guestRpc).resolves.toMatchObject({ ok: true });
    dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[0]!, ok: true, result: { jobId: connectionId } });
    await expect(guestCall).resolves.toMatchObject({ ok: true });

    expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    dispatcher.onRuntimeState('dashboard', 'off');
    expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
    expect(broker.hasPendingSharedGuestRpcFor('dashboard')).toBe(true);
    exitWorker();
    expect(broker.hasPendingSharedGuestRpcFor('dashboard')).toBe(false);
    const freshStreamWorkerRpc = broker.handleRequest('dashboard', { type: 'node-request', method: 'fresh_stream_worker', params: {} });
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(2));
    replyRpc(rpcInbox[1]!.id, { ready: true });
    await expect(freshStreamWorkerRpc).resolves.toMatchObject({ ok: true });
    expect(networkSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(true);
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);

    streamControllers[0]!.enqueue(new TextEncoder().encode('data: guest stream event\n\n'));
    const readResult = await callWorkerControl<{ ok: boolean; events?: Array<{ data?: string }> }>({
      type: 'network-request',
      reqId: 'stream-read-1',
      request: { op: 'read', connectionId, cursor: 0, waitMs: 500 },
    });
    expect(readResult.ok).toBe(true);
    expect(readResult.events?.[0]?.data).toContain('guest stream event');

    expect(code(await callWorkerHostTool('stream-write-denied', 'send_group_message', { group_id: ROOM_ID, text: 'from surviving guest stream' }))).toBe('PERMISSION_DENIED');
    expect(code(await callWorkerHostTool('stream-read-denied', 'list_groups', {}))).toBe('PERMISSION_DENIED');
    expect(posted).toHaveLength(0);

    const closeResult = await callWorkerControl<{ ok: boolean }>({
      type: 'network-request',
      reqId: 'stream-close-1',
      request: { op: 'close', connectionId },
    });
    expect(closeResult.ok).toBe(true);
    expect(networkSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);
    exitWorker();
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
    const cleanAfterStreamClose = broker.handleRequest('dashboard', { type: 'node-request', method: 'clean_after_stream_close', params: {} });
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(3));
    expect(payload(await callWorkerHostTool('stream-after-close', 'send_group_message', { group_id: ROOM_ID, text: 'owner after guest stream close' }))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(1);
    replyRpc(rpcInbox[2]!.id, { done: true });
    await expect(cleanAfterStreamClose).resolves.toMatchObject({ ok: true });

    const ownerOpen = await networkSlot.handleFetchRequest('dashboard', {
      url: 'https://api.example.test/owner-stream',
      as: 'stream',
    });
    expect(ownerOpen.ok).toBe(true);
    const ownerStreamId = (ownerOpen as { connectionId: string }).connectionId;
    expect(networkSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);
    expect(payload(await callWorkerHostTool('owner-during-owner-stream', 'send_group_message', { group_id: ROOM_ID, text: 'owner during owner stream' }))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(2);

    const reuseGuestCall = dispatcher.callGhostTool({
      ghostId: 'dashboard',
      tool: 'run_page_action',
      args: {},
      sessionId: 'shared-page-reuse-stream',
      sharedGuest: true,
    });
    await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(2));
    const reusedReadPromise = networkSlot.handleNetworkRequest('dashboard', {
      op: 'read',
      connectionId: ownerStreamId,
      cursor: 0,
      waitMs: 5_000,
    });
    dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[1]!, ok: true, result: { reading: true } });
    await expect(reuseGuestCall).resolves.toMatchObject({ ok: true });
    expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    dispatcher.onRuntimeState('dashboard', 'off');
    expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
    expect(networkSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(true);
    expect(code(await callWorkerHostTool('reused-stream-pending-read', 'send_group_message', { group_id: ROOM_ID, text: 'during guest long-poll on reused stream' }))).toBe('PERMISSION_DENIED');
    streamControllers[1]!.enqueue(new TextEncoder().encode('data: reused stream event\n\n'));
    await expect(reusedReadPromise).resolves.toMatchObject({ ok: true });
    expect(networkSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(true);
    expect(code(await callWorkerHostTool('reused-stream-after-read', 'send_group_message', { group_id: ROOM_ID, text: 'after guest read on reused stream' }))).toBe('PERMISSION_DENIED');
    expect(posted).toHaveLength(2);
    await networkSlot.handleNetworkRequest('dashboard', { op: 'close', connectionId: ownerStreamId });
    expect(networkSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);

    errandGate = new Promise<void>(resolve => { resolveErrand = resolve; });
    const errandGuestCall = dispatcher.callGhostTool({
      ghostId: 'dashboard',
      tool: 'run_page_action',
      args: {},
      sessionId: 'shared-page-errand',
      sharedGuest: true,
    });
    await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(3));
    const errandSubmitted = await errandSlot.handleRequest('dashboard', {
      type: 'agent-errand-request',
      kind: 'run',
      task: 'background guest errand',
    });
    expect(errandSubmitted).toMatchObject({ ok: true, status: 'running' });
    dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[2]!, ok: true, result: errandSubmitted });
    await expect(errandGuestCall).resolves.toMatchObject({ ok: true });
    dispatcher.onRuntimeState('dashboard', 'off');
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    expect(code(await callWorkerHostTool('errand-write-denied', 'send_group_message', { group_id: ROOM_ID, text: 'during surviving guest errand' }))).toBe('PERMISSION_DENIED');
    expect(posted).toHaveLength(2);
    resolveErrand();
    await vi.waitFor(() => expect(errandSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(false));
    exitWorker();
    const freshAfterErrand = broker.handleRequest('dashboard', { type: 'node-request', method: 'fresh_after_errand', params: {} });
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(4));
    expect(payload(await callWorkerHostTool('errand-write-after', 'send_group_message', { group_id: ROOM_ID, text: 'owner after guest errand' }))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(3);
    replyRpc(rpcInbox[3]!.id, { done: true });
    await expect(freshAfterErrand).resolves.toMatchObject({ ok: true });
  } finally {
    await networkSlot.disposeAll();
    broker.destroyAll();
  }
});

it('retains shared-guest isolation for host-managed terminal jobs from start through exit', async () => {
  const ROOM_ID = '20000000-0000-4000-8000-000000000088';
  const SELF_ID = '10000000-0000-4000-8000-000000000088';
  const f = fixture();
  f.ghost.manifest.agent!.hostTools = ['terminal', 'groups-read', 'groups-write'];
  f.ghost.approvedGroupHostTools = ['groups-read', 'groups-write'];
  f.ghost.manifest.tools = [{ name: 'run_page_action', description: 'page', parameters: { type: 'object' } }];

  const ptys: Array<{
    exit(code?: number): void;
  }> = [];
  const terminalService = new HostTerminalService({
    spawn: () => {
      const dataListeners: Array<(s: string) => void> = [];
      const exitListeners: Array<(info: { exitCode: number; signal?: number }) => void> = [];
      const pty = {
        pid: 6000 + ptys.length,
        cols: 80,
        rows: 24,
        process: 'sh',
        handleFlowControl: false,
        onData: (listener: (s: string) => void) => {
          dataListeners.push(listener);
          return { dispose: () => { const i = dataListeners.indexOf(listener); if (i >= 0) dataListeners.splice(i, 1); } };
        },
        onExit: (listener: (info: { exitCode: number; signal?: number }) => void) => {
          exitListeners.push(listener);
          return { dispose: () => { const i = exitListeners.indexOf(listener); if (i >= 0) exitListeners.splice(i, 1); } };
        },
        write: () => {},
        resize: () => {},
        kill: () => {},
        clear: () => {},
        pause: () => {},
        resume: () => {},
      };
      ptys.push({
        exit(exitCode = 0) {
          for (const listener of [...exitListeners]) listener({ exitCode });
        },
      });
      return pty as never;
    },
  });

  const posted: string[] = [];
  const sentToolCallIds: string[] = [];
  const dispatcher = new GhostPipeDispatcher({
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    runtimeStateOf: () => 'running',
    spawn: async () => ({ ok: true }),
    sendToGhost: (_id, p) => {
      sentToolCallIds.push((p as { callId: string }).callId);
      return true;
    },
  });
  const lookup = composePendingGhostCallLookup(dispatcher, null, null, [terminalService])!;
  const pluginWorkDir = tempDir('cindy-terminal-guest-');
  const room = {
    id: ROOM_ID,
    name: 'Ops',
    topic: 'Sync',
    description: 'Group room',
    kind: 'group',
    state: 'joined',
    archived: false,
    response_mode: 'mentioned',
    speaking_mode: 'auto',
    updated_at: '2026-12-16T04:45:00Z',
  };
  const member = { id: SELF_ID, kind: 'human', name: 'Owner', displayName: 'Owner', role: 'owner', state: 'joined' };
  const groupTools = createChatServerAgentTools({
    ensureReady: async () => undefined,
    selfId: () => SELF_ID,
    supportsMessageSearch: () => true,
    caps: () => ({ independentReplies: true, supportsMemberMentionAll: true, supportsMentionAudiences: true, supportsPersonalMentionHistory: true }),
    api: async (route) => (route.startsWith('/conversations?') ? [room] : []) as never,
    postMessage: async (_roomId, body, _actorId, guard) => {
      await guard?.prepare?.();
      guard?.check?.();
      posted.push(String(body.content));
      return { id: `30000000-0000-4000-8000-0000000004${String(posted.length).padStart(2, '0')}`, seq: String(posted.length) } as never;
    },
    postReaction: async () => ({ ok: true } as never),
    changed: () => undefined,
    recentSnapshot: async () => ({ room, members: [member], cursor: '10', messages: [] } as never),
    quoteSnapshot: async () => ({} as never),
    projection: { memberName: m => m.displayName || m.name, shownMessages: msgs => msgs, isAssistant: m => m.kind === 'assistant' },
    ensureAssistantSessionsReady: async () => undefined,
  });
  const groupChat = createGroupChatToolCallbacks({
    getService: () => groupTools,
    withAccountDataAccess: async (_sessionId, op) => {
      const plugin = getPluginHostToolCaller();
      const assertCurrent = async () => { plugin?.assertCurrent(); };
      await assertCurrent();
      const outcome = await op(assertCurrent);
      await assertCurrent();
      return outcome;
    },
    isSharedGuestCaller: () => {
      const plugin = getPluginHostToolCaller();
      if (!plugin) return false;
      if (plugin.sharedGuest) return true;
      return isPluginHostToolSharedGuestCaller(plugin.caller.pluginId, plugin.callId, lookup, isSharedGuestTurnActive);
    },
  });
  const terminalExecutor = createTerminalToolExecutor({
    service: terminalService,
    owner: f.ports.owner,
    pending: () => false,
    pluginCall: getPluginHostToolCaller,
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    getSession: () => undefined,
    pluginDirectory: () => pluginWorkDir,
  });
  const ports: PluginHostToolPorts = {
    ...f.ports,
    isSharedGuestCaller: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, lookup, isSharedGuestTurnActive),
    createRuntime: (_server, caller) => {
      const server = createXdtHelperMcpServer({
        groupChat,
        terminal: terminalExecutor,
        authorizeCall: authorizePluginHostToolCall,
      }, { agentKind: 'codex', workingDir: '', hostCaller: caller });
      return { ...server.hostTools, close: () => server.close() };
    },
  };
  const callHost = (tool: string, args: Record<string, unknown>, callId?: string) => handlePluginHostToolRequest('dashboard', {
    type: 'host-tool-request',
    server: 'cindy_helper',
    tool,
    args,
    ...(callId ? { callId } : {}),
  }, () => true, ports);

  try {
    const guestCall = dispatcher.callGhostTool({
      ghostId: 'dashboard',
      tool: 'run_page_action',
      args: {},
      sessionId: 'shared-page-terminal',
      sharedGuest: true,
    });
    await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(1));
    const started = payload(await callHost('terminal_start', { cwd: pluginWorkDir }, sentToolCallIds[0])) as { job?: { id?: string } };
    expect(started.job?.id).toBeTruthy();
    dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[0]!, ok: true, result: { jobId: started.job!.id } });
    await expect(guestCall).resolves.toMatchObject({ ok: true });

    expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    dispatcher.onRuntimeState('dashboard', 'off');
    expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
    expect(terminalService.hasPendingSharedGuestWorkFor('dashboard')).toBe(true);
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    expect(code(await callHost('send_group_message', { group_id: ROOM_ID, text: 'while guest terminal running' }))).toBe('PERMISSION_DENIED');
    expect(code(await callHost('list_groups', {}))).toBe('PERMISSION_DENIED');
    expect(posted).toHaveLength(0);

    ptys[0]!.exit(0);
    expect(terminalService.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);
    expect(payload(await callHost('send_group_message', { group_id: ROOM_ID, text: 'owner after guest terminal exit' }))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(1);

    const ownerStarted = payload(await callHost('terminal_start', { cwd: pluginWorkDir })) as { job?: { id?: string } };
    const ownerJobId = ownerStarted.job!.id!;
    expect(terminalService.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);
    expect(payload(await callHost('send_group_message', { group_id: ROOM_ID, text: 'owner during owner terminal' }))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(2);

    const reuseTermGuest = dispatcher.callGhostTool({
      ghostId: 'dashboard',
      tool: 'run_page_action',
      args: {},
      sessionId: 'shared-page-reuse-terminal',
      sharedGuest: true,
    });
    await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(2));
    await callHost('terminal_write', { id: ownerJobId, data: 'echo guest\n' }, sentToolCallIds[1]);
    dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[1]!, ok: true, result: { ok: true } });
    await expect(reuseTermGuest).resolves.toMatchObject({ ok: true });
    dispatcher.onRuntimeState('dashboard', 'off');
    expect(terminalService.hasPendingSharedGuestWorkFor('dashboard')).toBe(true);
    expect(code(await callHost('send_group_message', { group_id: ROOM_ID, text: 'while guest-reused terminal running' }))).toBe('PERMISSION_DENIED');
    expect(posted).toHaveLength(2);
    ptys[1]!.exit(0);
    expect(terminalService.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);
    expect(payload(await callHost('send_group_message', { group_id: ROOM_ID, text: 'owner after reused terminal exit' }))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(3);
  } finally {
    terminalService.disposeScoped();
  }
});

it('retains shared-guest isolation for picked-directory watchers until unwatch or disposal', async () => {
  const ROOM_ID = '20000000-0000-4000-8000-000000000099';
  const SELF_ID = '10000000-0000-4000-8000-000000000099';
  const f = fixture();
  f.ghost.manifest.agent!.hostTools = ['files', 'groups-read', 'groups-write'];
  f.ghost.approvedGroupHostTools = ['groups-read', 'groups-write'];
  f.ghost.manifest.tools = [{ name: 'run_page_action', description: 'page', parameters: { type: 'object' } }];

  const pickedRoot = await realpath(tempDir('cindy-picked-watch-'));
  const pickedSubdir = join(pickedRoot, 'owner-dir');
  await mkdir(pickedSubdir, { recursive: true });
  const statRoot = await (await import('node:fs/promises')).lstat(pickedRoot, { bigint: true });
  const pickedDir = { ref: 'dir-1', path: pickedRoot, dev: statRoot.dev.toString(), ino: statRoot.ino.toString() };
  const watcherHandlers: Array<(event: { path: string; type: 'create' | 'update' | 'delete' }) => void> = [];

  const posted: string[] = [];
  const sentToolCallIds: string[] = [];
  const dispatcher = new GhostPipeDispatcher({
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    runtimeStateOf: () => 'running',
    spawn: async () => ({ ok: true }),
    sendToGhost: (_id, p) => {
      sentToolCallIds.push((p as { callId: string }).callId);
      return true;
    },
  });

  let fsSlot!: GhostFsSlot;
  const lookup = composePendingGhostCallLookup(
    dispatcher,
    null,
    null,
    [{ hasPendingSharedGuestWorkFor: id => fsSlot.hasPendingSharedGuestWorkFor(id) }],
  )!;
  fsSlot = new GhostFsSlot({
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    ownerKey: () => 'owner-1',
    resolvePickedDirectory: (id, ref) => (id === 'dashboard' && ref === 'dir-1' ? pickedDir : null),
    isSharedGuestCall: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, lookup, isSharedGuestTurnActive),
    watchDirectory: async (_root, changed) => {
      watcherHandlers.push(changed);
      return async () => undefined;
    },
    dataRootDir: () => pickedRoot,
    callInfo: () => null,
    inFlightCallInfo: () => null,
    getSessionSnapshot: async () => null,
    requestWriteConfirm: async () => ({ decision: 'deny' }) as never,
    writeSaveDeposit: async () => null,
  });

  const room = {
    id: ROOM_ID,
    name: 'Ops',
    topic: 'Sync',
    description: 'Group room',
    kind: 'group',
    state: 'joined',
    archived: false,
    response_mode: 'mentioned',
    speaking_mode: 'auto',
    updated_at: '2026-12-16T05:05:00Z',
  };
  const member = { id: SELF_ID, kind: 'human', name: 'Owner', displayName: 'Owner', role: 'owner', state: 'joined' };
  const groupTools = createChatServerAgentTools({
    ensureReady: async () => undefined,
    selfId: () => SELF_ID,
    supportsMessageSearch: () => true,
    caps: () => ({ independentReplies: true, supportsMemberMentionAll: true, supportsMentionAudiences: true, supportsPersonalMentionHistory: true }),
    api: async (route) => (route.startsWith('/conversations?') ? [room] : []) as never,
    postMessage: async (_roomId, body, _actorId, guard) => {
      await guard?.prepare?.();
      guard?.check?.();
      posted.push(String(body.content));
      return { id: `30000000-0000-4000-8000-0000000005${String(posted.length).padStart(2, '0')}`, seq: String(posted.length) } as never;
    },
    postReaction: async () => ({ ok: true } as never),
    changed: () => undefined,
    recentSnapshot: async () => ({ room, members: [member], cursor: '10', messages: [] } as never),
    quoteSnapshot: async () => ({} as never),
    projection: { memberName: m => m.displayName || m.name, shownMessages: msgs => msgs, isAssistant: m => m.kind === 'assistant' },
    ensureAssistantSessionsReady: async () => undefined,
  });
  const groupChat = createGroupChatToolCallbacks({
    getService: () => groupTools,
    withAccountDataAccess: async (_sessionId, op) => {
      const plugin = getPluginHostToolCaller();
      const assertCurrent = async () => { plugin?.assertCurrent(); };
      await assertCurrent();
      const outcome = await op(assertCurrent);
      await assertCurrent();
      return outcome;
    },
    isSharedGuestCaller: () => {
      const plugin = getPluginHostToolCaller();
      if (!plugin) return false;
      if (plugin.sharedGuest) return true;
      return isPluginHostToolSharedGuestCaller(plugin.caller.pluginId, plugin.callId, lookup, isSharedGuestTurnActive);
    },
  });
  const ports: PluginHostToolPorts = {
    ...f.ports,
    isSharedGuestCaller: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, lookup, isSharedGuestTurnActive),
    createRuntime: (_server, caller) => {
      const server = createXdtHelperMcpServer({
        groupChat,
        authorizeCall: authorizePluginHostToolCall,
      }, { agentKind: 'codex', workingDir: '', hostCaller: caller });
      return { ...server.hostTools, close: () => server.close() };
    },
  };
  const sendGroup = (text: string) => handlePluginHostToolRequest('dashboard', {
    type: 'host-tool-request',
    server: 'cindy_helper',
    tool: 'send_group_message',
    args: { group_id: ROOM_ID, text },
  }, () => true, ports);

  try {
    const guestCall = dispatcher.callGhostTool({
      ghostId: 'dashboard',
      tool: 'run_page_action',
      args: {},
      sessionId: 'shared-page-fs-watch',
      sharedGuest: true,
    });
    await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(1));
    const watchRes = await fsSlot.handleFsRequest('dashboard', {
      type: 'fs-request',
      root: 'picked',
      directoryRef: 'dir-1',
      op: 'watch',
    }) as { ok: boolean; watchId?: string };
    expect(watchRes.ok).toBe(true);
    const guestWatchId = watchRes.watchId!;
    dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[0]!, ok: true, result: { watchId: guestWatchId } });
    await expect(guestCall).resolves.toMatchObject({ ok: true });

    expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    dispatcher.onRuntimeState('dashboard', 'off');
    expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
    expect(fsSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(true);
    expect(lookup.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);

    watcherHandlers[0]!({ path: 'changed.txt', type: 'update' });
    const changesRes = await fsSlot.handleFsRequest('dashboard', {
      type: 'fs-request',
      root: 'picked',
      directoryRef: 'dir-1',
      op: 'changes',
      watchId: guestWatchId,
      cursor: 0,
    }) as { ok: boolean; events?: Array<{ path: string }> };
    expect(changesRes.ok).toBe(true);
    expect(changesRes.events?.[0]?.path).toBe('changed.txt');
    expect(code(await sendGroup('from surviving guest picked watcher'))).toBe('PERMISSION_DENIED');
    expect(posted).toHaveLength(0);

    await fsSlot.handleFsRequest('dashboard', {
      type: 'fs-request',
      root: 'picked',
      directoryRef: 'dir-1',
      op: 'unwatch',
      watchId: guestWatchId,
    });
    expect(fsSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);
    expect(payload(await sendGroup('owner after guest unwatch'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(1);

    const ownerWatchRes = await fsSlot.handleFsRequest('dashboard', {
      type: 'fs-request',
      root: 'picked',
      directoryRef: 'dir-1',
      op: 'watch',
      path: 'owner-dir',
    }) as { ok: boolean; watchId?: string };
    expect(ownerWatchRes.ok).toBe(true);
    const ownerWatchId = ownerWatchRes.watchId!;
    expect(fsSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);
    expect(payload(await sendGroup('owner during owner picked watch'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(2);

    const reuseWatchGuest = dispatcher.callGhostTool({
      ghostId: 'dashboard',
      tool: 'run_page_action',
      args: {},
      sessionId: 'shared-page-fs-watch-reuse',
      sharedGuest: true,
    });
    await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(2));
    await fsSlot.handleFsRequest('dashboard', {
      type: 'fs-request',
      root: 'picked',
      directoryRef: 'dir-1',
      op: 'changes',
      watchId: ownerWatchId,
      cursor: 0,
    });
    dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[1]!, ok: true, result: { ok: true } });
    await expect(reuseWatchGuest).resolves.toMatchObject({ ok: true });
    dispatcher.onRuntimeState('dashboard', 'off');
    expect(fsSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(true);
    expect(code(await sendGroup('while guest-reused picked watcher live'))).toBe('PERMISSION_DENIED');
    expect(posted).toHaveLength(2);
    fsSlot.disposePlugin('dashboard');
    expect(fsSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);
    expect(payload(await sendGroup('owner after watcher disposal'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(3);
  } finally {
    fsSlot.disposeAll();
  }
});

it('retains shared-guest isolation while an in-flight non-submit Cindy model request is pending', async () => {
  const ROOM_ID = '20000000-0000-4000-8000-000000000101';
  const SELF_ID = '10000000-0000-4000-8000-000000000101';
  const f = fixture();
  f.ghost.manifest.agent!.hostTools = ['groups-read', 'groups-write'];
  f.ghost.approvedGroupHostTools = ['groups-read', 'groups-write'];
  f.ghost.manifest.tools = [{ name: 'run_page_action', description: 'page', parameters: { type: 'object' } }];
  f.ghost.manifest.cindy = { image: ['generate'] };

  const posted: string[] = [];
  const sentToolCallIds: string[] = [];
  const dispatcher = new GhostPipeDispatcher({
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    runtimeStateOf: () => 'running',
    spawn: async () => ({ ok: true }),
    sendToGhost: (_id, p) => {
      sentToolCallIds.push((p as { callId: string }).callId);
      return true;
    },
  });

  const mediaResolvers: Array<() => void> = [];
  let cindySlot!: GhostCindySlot;
  const lookup = composePendingGhostCallLookup(
    dispatcher,
    null,
    null,
    [{ hasPendingSharedGuestWorkFor: id => cindySlot.hasPendingSharedGuestWorkFor(id) }],
  )!;
  cindySlot = new GhostCindySlot({
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    isSharedGuestCall: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, lookup, isSharedGuestTurnActive),
    getOwnerScopeKey: () => 'owner-scope-1',
    isOwnerBoundaryPending: () => false,
    invokeMedia: async () => {
      await new Promise<void>(resolve => { mediaResolvers.push(resolve); });
      return { url: 'cindy-media://blobs/img-1.png', hash: 'a'.repeat(64), ext: '.png', mimeType: 'image/png', bytes: 3 };
    },
    saveGhostMedia: async () => ({ url: 'cindy-media://blobs/img-1.png', hash: 'a'.repeat(64), ext: '.png' }),
    resolveOwnedMedia: async () => null,
    getImageConfig: () => ({
      models: [{ id: 'img-std', label: 'Image Std' }],
      defaults: { standard: 'img-std', draft: 'img-std', best: 'img-std' },
    }),
    getVideoConfig: () => ({ models: [], defaults: null }),
  });

  const room = {
    id: ROOM_ID,
    name: 'Ops',
    topic: 'Sync',
    description: 'Group room',
    kind: 'group',
    state: 'joined',
    archived: false,
    response_mode: 'mentioned',
    speaking_mode: 'auto',
    updated_at: '2026-12-16T05:20:00Z',
  };
  const member = { id: SELF_ID, kind: 'human', name: 'Owner', displayName: 'Owner', role: 'owner', state: 'joined' };
  const groupTools = createChatServerAgentTools({
    ensureReady: async () => undefined,
    selfId: () => SELF_ID,
    supportsMessageSearch: () => true,
    caps: () => ({ independentReplies: true, supportsMemberMentionAll: true, supportsMentionAudiences: true, supportsPersonalMentionHistory: true }),
    api: async (route) => (route.startsWith('/conversations?') ? [room] : []) as never,
    postMessage: async (_roomId, body, _actorId, guard) => {
      await guard?.prepare?.();
      guard?.check?.();
      posted.push(String(body.content));
      return { id: `30000000-0000-4000-8000-0000000006${String(posted.length).padStart(2, '0')}`, seq: String(posted.length) } as never;
    },
    postReaction: async () => ({ ok: true } as never),
    changed: () => undefined,
    recentSnapshot: async () => ({ room, members: [member], cursor: '10', messages: [] } as never),
    quoteSnapshot: async () => ({} as never),
    projection: { memberName: m => m.displayName || m.name, shownMessages: msgs => msgs, isAssistant: m => m.kind === 'assistant' },
    ensureAssistantSessionsReady: async () => undefined,
  });
  const groupChat = createGroupChatToolCallbacks({
    getService: () => groupTools,
    withAccountDataAccess: async (_sessionId, op) => {
      const plugin = getPluginHostToolCaller();
      const assertCurrent = async () => { plugin?.assertCurrent(); };
      await assertCurrent();
      const outcome = await op(assertCurrent);
      await assertCurrent();
      return outcome;
    },
    isSharedGuestCaller: () => {
      const plugin = getPluginHostToolCaller();
      if (!plugin) return false;
      if (plugin.sharedGuest) return true;
      return isPluginHostToolSharedGuestCaller(plugin.caller.pluginId, plugin.callId, lookup, isSharedGuestTurnActive);
    },
  });
  const ports: PluginHostToolPorts = {
    ...f.ports,
    isSharedGuestCaller: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, lookup, isSharedGuestTurnActive),
    createRuntime: (_server, caller) => {
      const server = createXdtHelperMcpServer({
        groupChat,
        authorizeCall: authorizePluginHostToolCall,
      }, { agentKind: 'codex', workingDir: '', hostCaller: caller });
      return { ...server.hostTools, close: () => server.close() };
    },
  };
  const sendGroup = (text: string) => handlePluginHostToolRequest('dashboard', {
    type: 'host-tool-request',
    server: 'cindy_helper',
    tool: 'send_group_message',
    args: { group_id: ROOM_ID, text },
  }, () => true, ports);

  const guestCall = dispatcher.callGhostTool({
    ghostId: 'dashboard',
    tool: 'run_page_action',
    args: {},
    sessionId: 'shared-page-gen-image',
    sharedGuest: true,
  });
  await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(1));
  const guestGenImage = cindySlot.handleModelRequest('dashboard', {
    type: 'cindy-request',
    kind: 'gen_image',
    prompt: 'guest image request',
  });
  await vi.waitFor(() => expect(mediaResolvers).toHaveLength(1));
  dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[0]!, ok: true, result: { started: true } });
  await expect(guestCall).resolves.toMatchObject({ ok: true });

  expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
  dispatcher.onRuntimeState('dashboard', 'off');
  expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
  expect(cindySlot.hasInflightWorkFor('dashboard')).toBe(true);
  expect(cindySlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(true);
  expect(code(await sendGroup('while guest gen_image inflight'))).toBe('PERMISSION_DENIED');
  expect(posted).toHaveLength(0);

  mediaResolvers[0]!();
  await expect(guestGenImage).resolves.toMatchObject({ ok: true });
  expect(cindySlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);
  expect(payload(await sendGroup('owner after guest gen_image settled'))).toMatchObject({ ok: true, group_id: ROOM_ID });
  expect(posted).toHaveLength(1);

  const ownerGenImage = cindySlot.handleModelRequest('dashboard', {
    type: 'cindy-request',
    kind: 'gen_image',
    prompt: 'owner image request',
  });
  await vi.waitFor(() => expect(mediaResolvers).toHaveLength(2));
  expect(cindySlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);
  expect(payload(await sendGroup('owner during owner gen_image'))).toMatchObject({ ok: true, group_id: ROOM_ID });
  expect(posted).toHaveLength(2);
  mediaResolvers[1]!();
  await expect(ownerGenImage).resolves.toMatchObject({ ok: true });
});

it('retains shared-guest isolation while a direct host-tool call or companion watch is pending', async () => {
  const ROOM_ID = '20000000-0000-4000-8000-000000000101';
  const SELF_ID = '10000000-0000-4000-8000-000000000101';
  const f = fixture();
  f.ghost.manifest.agent!.hostTools = ['docs', 'groups-read', 'groups-write'];
  f.ghost.approvedGroupHostTools = ['groups-read', 'groups-write'];
  f.ghost.manifest.tools = [{ name: 'run_page_action', description: 'page', parameters: { type: 'object' } }];

  const posted: string[] = [];
  const sentToolCallIds: string[] = [];
  const dispatcher = new GhostPipeDispatcher({
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    runtimeStateOf: () => 'running',
    spawn: async () => ({ ok: true }),
    sendToGhost: (_id, p) => {
      sentToolCallIds.push((p as { callId: string }).callId);
      return true;
    },
  });

  let ownerScope = 'owner-scope-1';
  const sharedGuestInflight = new SharedGuestInflightTracker({
    getOwnerScopeKey: () => ownerScope,
    isOwnerBoundaryPending: () => false,
  });
  const companionHub = createCompanionWatchHub({
    send: () => true,
    approved: () => true,
    ownerScopeKey: () => ownerScope,
    isOwnerBoundaryPending: () => false,
  });
  const lookup = composePendingGhostCallLookup(
    dispatcher,
    null,
    null,
    [sharedGuestInflight, companionHub],
  )!;

  const docsResolvers: Array<() => void> = [];
  const room = {
    id: ROOM_ID,
    name: 'Ops',
    topic: 'Sync',
    description: 'Group room',
    kind: 'group',
    state: 'joined',
    archived: false,
    response_mode: 'mentioned',
    speaking_mode: 'auto',
    updated_at: '2026-12-16T05:30:00Z',
  };
  const member = { id: SELF_ID, kind: 'human', name: 'Owner', displayName: 'Owner', role: 'owner', state: 'joined' };
  const groupTools = createChatServerAgentTools({
    ensureReady: async () => undefined,
    selfId: () => SELF_ID,
    supportsMessageSearch: () => true,
    caps: () => ({ independentReplies: true, supportsMemberMentionAll: true, supportsMentionAudiences: true, supportsPersonalMentionHistory: true }),
    api: async (route) => (route.startsWith('/conversations?') ? [room] : []) as never,
    postMessage: async (_roomId, body, _actorId, guard) => {
      await guard?.prepare?.();
      guard?.check?.();
      posted.push(String(body.content));
      return { id: `30000000-0000-4000-8000-0000000007${String(posted.length).padStart(2, '0')}`, seq: String(posted.length) } as never;
    },
    postReaction: async () => ({ ok: true } as never),
    changed: () => undefined,
    recentSnapshot: async () => ({ room, members: [member], cursor: '10', messages: [] } as never),
    quoteSnapshot: async () => ({} as never),
    projection: { memberName: m => m.displayName || m.name, shownMessages: msgs => msgs, isAssistant: m => m.kind === 'assistant' },
    ensureAssistantSessionsReady: async () => undefined,
  });
  const groupChat = createGroupChatToolCallbacks({
    getService: () => groupTools,
    withAccountDataAccess: async (_sessionId, op) => {
      const plugin = getPluginHostToolCaller();
      const assertCurrent = async () => { plugin?.assertCurrent(); };
      await assertCurrent();
      const outcome = await op(assertCurrent);
      await assertCurrent();
      return outcome;
    },
    isSharedGuestCaller: () => {
      const plugin = getPluginHostToolCaller();
      if (!plugin) return false;
      if (plugin.sharedGuest) return true;
      return isPluginHostToolSharedGuestCaller(plugin.caller.pluginId, plugin.callId, lookup, isSharedGuestTurnActive);
    },
  });
  const ports: PluginHostToolPorts = {
    ...f.ports,
    isSharedGuestCaller: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, lookup, isSharedGuestTurnActive),
    sharedGuestInflight,
    createRuntime: (server, caller) => {
      if (server === 'cindy_docs') {
        return {
          describe: (tool: string) => (tool === 'render_pdf'
            ? { name: 'render_pdf', category: 'docs' }
            : undefined),
          call: async () => {
            await new Promise<void>(resolve => { docsResolvers.push(resolve); });
            return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, pages: 1 }) }] };
          },
          close: async () => {},
        };
      }
      const helper = createXdtHelperMcpServer({
        groupChat,
        authorizeCall: authorizePluginHostToolCall,
      }, { agentKind: 'codex', workingDir: '', hostCaller: caller });
      return { ...helper.hostTools, close: () => helper.close() };
    },
  };
  const sendGroup = (text: string) => handlePluginHostToolRequest('dashboard', {
    type: 'host-tool-request',
    server: 'cindy_helper',
    tool: 'send_group_message',
    args: { group_id: ROOM_ID, text },
  }, () => true, ports);
  const renderPdf = () => handlePluginHostToolRequest('dashboard', {
    type: 'host-tool-request',
    server: 'cindy_docs',
    tool: 'render_pdf',
    args: {},
  }, () => true, ports);

  try {
    const guestCall = dispatcher.callGhostTool({
      ghostId: 'dashboard',
      tool: 'run_page_action',
      args: {},
      sessionId: 'shared-page-direct-host-tool',
      sharedGuest: true,
    });
    await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(1));
    const guestDocs = renderPdf();
    await vi.waitFor(() => expect(docsResolvers).toHaveLength(1));
    dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[0]!, ok: true, result: { started: true } });
    await expect(guestCall).resolves.toMatchObject({ ok: true });

    expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    dispatcher.onRuntimeState('dashboard', 'off');
    expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
    expect(sharedGuestInflight.hasPendingSharedGuestWorkFor('dashboard')).toBe(true);
    expect(code(await sendGroup('while direct guest host tool inflight'))).toBe('PERMISSION_DENIED');
    expect(posted).toHaveLength(0);

    docsResolvers[0]!();
    expect(payload(await guestDocs)).toMatchObject({ ok: true, pages: 1 });
    expect(sharedGuestInflight.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);
    expect(payload(await sendGroup('owner after guest host tool settled'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(1);

    const ownerDocs = renderPdf();
    await vi.waitFor(() => expect(docsResolvers).toHaveLength(2));
    expect(sharedGuestInflight.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);
    expect(payload(await sendGroup('owner during owner host tool'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(2);
    docsResolvers[1]!();
    expect(payload(await ownerDocs)).toMatchObject({ ok: true, pages: 1 });

    const companionAdapter = {
      list: async () => [],
      avatar: async () => ({ ok: false as const }),
      reply: async () => null,
      history: async () => null,
      open: async () => {},
      interaction: async () => { throw new Error('unused'); },
      answer: async () => ({ answered: false }),
    };
    const watchGuestCall = dispatcher.callGhostTool({
      ghostId: 'dashboard',
      tool: 'run_page_action',
      args: {},
      sessionId: 'shared-page-companion-watch',
      sharedGuest: true,
    });
    await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(2));
    const watchRes = await handlePluginCompanionRequest(companionAdapter as never, companionHub, { kind: 'watch' }, {
      ghostId: 'dashboard',
      sharedGuest: isPluginHostToolSharedGuestCaller('dashboard', undefined, lookup, isSharedGuestTurnActive),
      assertAuthorized: () => {},
    }) as { ok: boolean; data?: { subscriptionId: string } };
    expect(watchRes.ok).toBe(true);
    dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[1]!, ok: true, result: { ok: true } });
    await expect(watchGuestCall).resolves.toMatchObject({ ok: true });
    dispatcher.onRuntimeState('dashboard', 'off');
    expect(companionHub.hasPendingSharedGuestWorkFor('dashboard')).toBe(true);
    expect(code(await sendGroup('while guest companion watch live'))).toBe('PERMISSION_DENIED');
    expect(posted).toHaveLength(2);
    await handlePluginCompanionRequest(companionAdapter as never, companionHub, {
      kind: 'unwatch',
      subscriptionId: watchRes.data!.subscriptionId,
    }, { ghostId: 'dashboard', assertAuthorized: () => {} });
    expect(companionHub.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);
    expect(payload(await sendGroup('owner after companion unwatch'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(3);
  } finally {
    companionHub.dispose();
  }
});

it('retains shared-guest isolation after non-terminal errand timeout/queued failures and background agent turns until the dispatched session settles', async () => {
  const ROOM_ID = '20000000-0000-4000-8000-000000000101';
  const SELF_ID = '10000000-0000-4000-8000-000000000101';
  const f = fixture();
  f.ghost.manifest.agent!.hostTools = ['groups-read', 'groups-write'];
  f.ghost.manifest.agent!.errand = true;
  f.ghost.manifest.agent!.background = true;
  f.ghost.approvedGroupHostTools = ['groups-read', 'groups-write'];
  f.ghost.manifest.tools = [{ name: 'run_page_action', description: 'page', parameters: { type: 'object' } }];

  const posted: string[] = [];
  const sentToolCallIds: string[] = [];
  const dispatcher = new GhostPipeDispatcher({
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    runtimeStateOf: () => 'running',
    spawn: async () => ({ ok: true }),
    sendToGhost: (_id, p) => {
      sentToolCallIds.push((p as { callId: string }).callId);
      return true;
    },
  });

  const activeSessions = new Set<string>();
  let runnerWakeKind: 'resumed' | 'queued' = 'resumed';
  let runnerPreBusy = false;
  let storedSessionId: string | null = 'errand-session-1';
  const activeRow = {
    status: 'active',
    agentKind: 'cc',
    model: 'claude-x',
    providerId: null,
    effort: null,
    fastMode: false,
    agentDeviceId: null,
    permissionMode: 'plan' as const,
    workingDir: '/dialogues/x',
    workspaceKind: 'dialogue',
  };
  const runner = createGhostErrandRunner({
    readConfig: () => ({}),
    readSessionId: () => storedSessionId,
    writeSessionId: (_ghostId, sessionId) => { storedSessionId = sessionId; },
    getSessionRow: async () => activeRow,
    createSession: async () => 'errand-session-1',
    getGhostName: () => 'Dashboard',
    resolveExecution: async () => ({ agentKind: 'claude-code', model: 'claude-x', fastMode: false }),
    captureOwner: () => () => {},
    normalizeWorkingDir: (dir) => dir.replace(/\/+$/, ''),
    isUserPickedDir: () => false,
    isSessionBusy: () => runnerPreBusy,
    dispatch: async ({ targetSessionId }) => {
      activeSessions.add(targetSessionId);
      return { ok: true, wakeKind: runnerWakeKind };
    },
    getObservableSession: (id) => ({ id, onEvent: () => () => {}, onStatusChange: () => () => {} }) as never,
    onSilentStopSettled: () => () => undefined,
    readLatestAssistantText: async () => null,
    turnTimeoutMs: 15,
    log: { info: () => {}, warn: () => {} },
  });

  let nowMs = 1_000_000;
  let errandSlot!: GhostErrandSlot;
  let agentSlot!: GhostAgentSlot;
  const lookup = composePendingGhostCallLookup(
    dispatcher,
    null,
    null,
    [
      { hasPendingSharedGuestWorkFor: id => errandSlot.hasPendingSharedGuestWorkFor(id) },
      { hasPendingSharedGuestWorkFor: id => agentSlot.hasPendingSharedGuestWorkFor(id) },
    ],
  )!;
  errandSlot = new GhostErrandSlot({
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    isSharedGuestCall: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, lookup, isSharedGuestTurnActive),
    getOwnerScopeKey: () => 'owner-scope-1',
    isOwnerBoundaryPending: () => false,
    isDispatchedSessionActive: sid => activeSessions.has(sid),
    runner,
    now: () => nowMs,
  });
  agentSlot = new GhostAgentSlot({
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    isSharedGuestCall: id => isPluginHostToolSharedGuestCaller(id, undefined, lookup, isSharedGuestTurnActive),
    getOwnerScopeKey: () => 'owner-scope-1',
    isOwnerBoundaryPending: () => false,
    isDispatchedSessionActive: sid => activeSessions.has(sid),
    runner: async () => {
      activeSessions.add('agent-bg-session-1');
      return { ok: true, sessionId: 'agent-bg-session-1', disposition: 'created' };
    },
    now: () => nowMs,
  });

  const room = {
    id: ROOM_ID,
    name: 'Ops',
    topic: 'Sync',
    description: 'Group room',
    kind: 'group',
    state: 'joined',
    archived: false,
    response_mode: 'mentioned',
    speaking_mode: 'auto',
    updated_at: '2026-12-17T16:00:00Z',
  };
  const member = { id: SELF_ID, kind: 'human', name: 'Owner', displayName: 'Owner', role: 'owner', state: 'joined' };
  const groupTools = createChatServerAgentTools({
    ensureReady: async () => undefined,
    selfId: () => SELF_ID,
    supportsMessageSearch: () => true,
    caps: () => ({ independentReplies: true, supportsMemberMentionAll: true, supportsMentionAudiences: true, supportsPersonalMentionHistory: true }),
    api: async (route) => (route.startsWith('/conversations?') ? [room] : []) as never,
    postMessage: async (_roomId, body, _actorId, guard) => {
      await guard?.prepare?.();
      guard?.check?.();
      posted.push(String(body.content));
      return { id: `30000000-0000-4000-8000-0000000008${String(posted.length).padStart(2, '0')}`, seq: String(posted.length) } as never;
    },
    postReaction: async () => ({ ok: true } as never),
    changed: () => undefined,
    recentSnapshot: async () => ({ room, members: [member], cursor: '10', messages: [] } as never),
    quoteSnapshot: async () => ({} as never),
    projection: { memberName: m => m.displayName || m.name, shownMessages: msgs => msgs, isAssistant: m => m.kind === 'assistant' },
    ensureAssistantSessionsReady: async () => undefined,
  });
  const groupChat = createGroupChatToolCallbacks({
    getService: () => groupTools,
    withAccountDataAccess: async (_sessionId, op) => {
      const plugin = getPluginHostToolCaller();
      const assertCurrent = async () => { plugin?.assertCurrent(); };
      await assertCurrent();
      const outcome = await op(assertCurrent);
      await assertCurrent();
      return outcome;
    },
    isSharedGuestCaller: () => {
      const plugin = getPluginHostToolCaller();
      if (!plugin) return false;
      if (plugin.sharedGuest) return true;
      return isPluginHostToolSharedGuestCaller(plugin.caller.pluginId, plugin.callId, lookup, isSharedGuestTurnActive);
    },
  });
  const ports: PluginHostToolPorts = {
    ...f.ports,
    isSharedGuestCaller: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, lookup, isSharedGuestTurnActive),
    createRuntime: (_server, caller) => {
      const helper = createXdtHelperMcpServer({
        groupChat,
        authorizeCall: authorizePluginHostToolCall,
      }, { agentKind: 'codex', workingDir: '', hostCaller: caller });
      return { ...helper.hostTools, close: () => helper.close() };
    },
  };
  const sendGroup = (text: string) => handlePluginHostToolRequest('dashboard', {
    type: 'host-tool-request',
    server: 'cindy_helper',
    tool: 'send_group_message',
    args: { group_id: ROOM_ID, text },
  }, () => true, ports);

  const timeoutGuestCall = dispatcher.callGhostTool({
    ghostId: 'dashboard',
    tool: 'run_page_action',
    args: {},
    sessionId: 'shared-page-errand-timeout',
    sharedGuest: true,
  });
  await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(1));
  const submittedTimeout = await errandSlot.handleRequest('dashboard', {
    type: 'agent-errand-request',
    kind: 'run',
    task: 'run long errand',
  }) as { ok: boolean; jobId?: string };
  expect(submittedTimeout.ok).toBe(true);
  dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[0]!, ok: true, result: { jobId: submittedTimeout.jobId } });
  await expect(timeoutGuestCall).resolves.toMatchObject({ ok: true });
  dispatcher.onRuntimeState('dashboard', 'off');
  errandSlot.onRuntimeState('dashboard', 'off');
  errandSlot.onRuntimeState('dashboard', 'starting');
  errandSlot.onRuntimeState('dashboard', 'running');

  await vi.waitFor(() => expect(errandSlot.hasActiveErrandFor('dashboard')).toBe(false));
  expect(errandSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(true);
  expect(code(await sendGroup('after errand timeout while session active'))).toBe('PERMISSION_DENIED');
  expect(posted).toHaveLength(0);

  const polledTimeout = await errandSlot.handleRequest('dashboard', {
    type: 'agent-errand-request',
    kind: 'query',
    jobId: submittedTimeout.jobId,
  }) as { ok: boolean; errorCode?: string };
  expect(polledTimeout.ok).toBe(false);
  expect(polledTimeout.errorCode).toBe('TIMEOUT');

  activeSessions.delete('errand-session-1');
  expect(errandSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(true);
  expect(code(await sendGroup('still tainted after reading timed out guest errand'))).toBe('PERMISSION_DENIED');
  errandSlot.onRuntimeState('dashboard', 'crashed');
  errandSlot.onRuntimeState('dashboard', 'starting');
  errandSlot.onRuntimeState('dashboard', 'running');
  expect(errandSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);
  expect(payload(await sendGroup('owner after timed out errand settled'))).toMatchObject({ ok: true, group_id: ROOM_ID });
  expect(posted).toHaveLength(1);

  nowMs += 60_000;
  runnerWakeKind = 'queued';
  const queuedGuestCall = dispatcher.callGhostTool({
    ghostId: 'dashboard',
    tool: 'run_page_action',
    args: {},
    sessionId: 'shared-page-errand-queued',
    sharedGuest: true,
  });
  await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(2));
  const submittedQueued = await errandSlot.handleRequest('dashboard', {
    type: 'agent-errand-request',
    kind: 'run',
    task: 'queued errand',
  }) as { ok: boolean; jobId?: string };
  expect(submittedQueued.ok).toBe(true);
  dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[1]!, ok: true, result: { jobId: submittedQueued.jobId } });
  await expect(queuedGuestCall).resolves.toMatchObject({ ok: true });
  dispatcher.onRuntimeState('dashboard', 'off');
  errandSlot.onRuntimeState('dashboard', 'off');
  errandSlot.onRuntimeState('dashboard', 'starting');
  errandSlot.onRuntimeState('dashboard', 'running');

  await vi.waitFor(() => expect(errandSlot.hasActiveErrandFor('dashboard')).toBe(false));
  expect(errandSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(true);
  expect(code(await sendGroup('after queued BUSY while session active'))).toBe('PERMISSION_DENIED');
  expect(posted).toHaveLength(1);

  const polledQueued = await errandSlot.handleRequest('dashboard', {
    type: 'agent-errand-request',
    kind: 'query',
    jobId: submittedQueued.jobId,
  }) as { ok: boolean; errorCode?: string };
  expect(polledQueued.ok).toBe(false);
  expect(polledQueued.errorCode).toBe('BUSY');

  activeSessions.delete('errand-session-1');
  expect(errandSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(true);
  errandSlot.onRuntimeState('dashboard', 'crashed');
  errandSlot.onRuntimeState('dashboard', 'starting');
  errandSlot.onRuntimeState('dashboard', 'running');
  expect(errandSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);
  expect(payload(await sendGroup('owner after queued errand settled'))).toMatchObject({ ok: true, group_id: ROOM_ID });
  expect(posted).toHaveLength(2);

  nowMs += 60_000;
  runnerPreBusy = true;
  const preBusyGuestCall = dispatcher.callGhostTool({
    ghostId: 'dashboard',
    tool: 'run_page_action',
    args: {},
    sessionId: 'shared-page-errand-pre-busy',
    sharedGuest: true,
  });
  await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(3));
  const preBusyRes = await errandSlot.handleRequest('dashboard', {
    type: 'agent-errand-request',
    kind: 'run',
    task: 'pre-dispatch busy',
    mode: 'wait',
  }) as { ok: boolean; errorCode?: string };
  expect(preBusyRes.ok).toBe(false);
  expect(preBusyRes.errorCode).toBe('BUSY');
  dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[2]!, ok: true, result: { busy: true } });
  await expect(preBusyGuestCall).resolves.toMatchObject({ ok: true });
  dispatcher.onRuntimeState('dashboard', 'off');
  errandSlot.onRuntimeState('dashboard', 'off');
  errandSlot.onRuntimeState('dashboard', 'starting');
  errandSlot.onRuntimeState('dashboard', 'running');
  expect(errandSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);
  expect(payload(await sendGroup('owner after pre-dispatch busy refusal'))).toMatchObject({ ok: true, group_id: ROOM_ID });
  expect(posted).toHaveLength(3);

  nowMs += 60_000;
  agentSlot.issueUserActionToken('dashboard', 'src-session-1');
  const bgAgentGuestCall = dispatcher.callGhostTool({
    ghostId: 'dashboard',
    tool: 'run_page_action',
    args: {},
    sessionId: 'shared-page-agent-bg',
    sharedGuest: true,
  });
  await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(4));
  const agentRes = await agentSlot.handleRequest('dashboard', {
    type: 'agent-request',
    trigger: 'background',
    mode: 'new',
    sessionId: 'src-session-1',
    promptTemplate: 'Task: {{user_message}}',
    userMessage: 'guest background prompt',
  }) as { ok: boolean };
  expect(agentRes.ok).toBe(true);
  dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[3]!, ok: true, result: { started: true } });
  await expect(bgAgentGuestCall).resolves.toMatchObject({ ok: true });
  dispatcher.onRuntimeState('dashboard', 'off');
  expect(agentSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(true);
  expect(code(await sendGroup('while guest agent background session active'))).toBe('PERMISSION_DENIED');
  expect(posted).toHaveLength(3);

  activeSessions.delete('agent-bg-session-1');
  expect(agentSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);
  expect(payload(await sendGroup('owner after guest agent background session settled'))).toMatchObject({ ok: true, group_id: ROOM_ID });
  expect(posted).toHaveLength(4);
});

it('taints replacement runtimes that consume completed guest errand or cindy job results until runtime exit', async () => {
  const ROOM_ID = '20000000-0000-4000-8000-000000000097';
  const SELF_ID = '10000000-0000-4000-8000-000000000097';
  const f = fixture();
  f.ghost.approvedGroupHostTools = ['groups-read', 'groups-write'];
  f.ghost.manifest.agent = { hostTools: ['groups-read', 'groups-write'], errand: true };
  f.ghost.manifest.cindy = { video: ['generate'] };
  f.ghost.manifest.tools = [{ name: 'run_page_action', description: 'page', parameters: { type: 'object' } }];

  const posted: string[] = [];
  const sentToolCallIds: string[] = [];
  let nowMs = 1_700_000_000_000;
  const errandResolvers: Array<(text: string) => void> = [];
  const mediaResolvers: Array<() => void> = [];

  let runtimeState: 'off' | 'starting' | 'running' | 'crashed' = 'running';
  const dispatcher = new GhostPipeDispatcher({
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    runtimeStateOf: () => runtimeState,
    spawn: async () => ({ ok: true }),
    sendToGhost: (_id, payload) => {
      if (payload.type === 'tool-call') sentToolCallIds.push(payload.callId);
      return true;
    },
  });

  let errandSlot!: GhostErrandSlot;
  let cindySlot!: GhostCindySlot;
  const lookup = composePendingGhostCallLookup(
    dispatcher,
    null,
    null,
    [
      { hasPendingSharedGuestWorkFor: id => errandSlot.hasPendingSharedGuestWorkFor(id) },
      { hasPendingSharedGuestWorkFor: id => cindySlot.hasPendingSharedGuestWorkFor(id) },
    ],
  )!;

  errandSlot = new GhostErrandSlot({
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    isSharedGuestCall: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, lookup, isSharedGuestTurnActive),
    getOwnerScopeKey: () => 'owner-scope-errand-taint',
    isOwnerBoundaryPending: () => false,
    now: () => nowMs,
    runner: async () => {
      const text = await new Promise<string>(resolve => { errandResolvers.push(resolve); });
      return { ok: true, sessionId: 'errand-session-done', text };
    },
  });

  cindySlot = new GhostCindySlot({
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    isSharedGuestCall: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, lookup, isSharedGuestTurnActive),
    getOwnerScopeKey: () => 'owner-scope-errand-taint',
    isOwnerBoundaryPending: () => false,
    invokeMedia: async () => {
      await new Promise<void>(resolve => { mediaResolvers.push(resolve); });
      return { url: 'cindy-media://blobs/guest-vid.mp4', hash: 'b'.repeat(64), ext: '.mp4', mimeType: 'video/mp4', bytes: 3 };
    },
    saveGhostMedia: async () => ({ url: 'cindy-media://blobs/guest-vid.mp4', hash: 'b'.repeat(64), ext: '.mp4' }),
    resolveOwnedMedia: async () => null,
    getImageConfig: () => ({ models: [], defaults: null }),
    getVideoConfig: () => ({
      models: [{ id: 'vid-std', label: 'Video Std' }],
      defaults: { standard: 'vid-std', draft: 'vid-std', best: 'vid-std' },
    }),
  });

  const room = {
    id: ROOM_ID,
    name: 'Ops',
    topic: 'Sync',
    description: 'Group room',
    kind: 'group',
    state: 'joined',
    archived: false,
    response_mode: 'mentioned',
    speaking_mode: 'auto',
    updated_at: '2026-12-22T22:00:00Z',
  };
  const member = { id: SELF_ID, kind: 'human', name: 'Owner', displayName: 'Owner', role: 'owner', state: 'joined' };
  const groupTools = createChatServerAgentTools({
    ensureReady: async () => undefined,
    selfId: () => SELF_ID,
    supportsMessageSearch: () => true,
    caps: () => ({ independentReplies: true, supportsMemberMentionAll: true, supportsMentionAudiences: true, supportsPersonalMentionHistory: true }),
    api: async (route) => (route.startsWith('/conversations?') ? [room] : []) as never,
    postMessage: async (_roomId, body, _actorId, guard) => {
      await guard?.prepare?.();
      guard?.check?.();
      posted.push(String(body.content));
      return { id: `30000000-0000-4000-8000-0000000009${String(posted.length).padStart(2, '0')}`, seq: String(posted.length) } as never;
    },
    postReaction: async () => ({ ok: true } as never),
    changed: () => undefined,
    recentSnapshot: async () => ({ room, members: [member], cursor: '10', messages: [] } as never),
    quoteSnapshot: async () => ({} as never),
    projection: { memberName: m => m.displayName || m.name, shownMessages: msgs => msgs, isAssistant: m => m.kind === 'assistant' },
    ensureAssistantSessionsReady: async () => undefined,
  });
  const groupChat = createGroupChatToolCallbacks({
    getService: () => groupTools,
    withAccountDataAccess: async (_sessionId, op) => {
      const plugin = getPluginHostToolCaller();
      const assertCurrent = async () => { plugin?.assertCurrent(); };
      await assertCurrent();
      const outcome = await op(assertCurrent);
      await assertCurrent();
      return outcome;
    },
    isSharedGuestCaller: () => {
      const plugin = getPluginHostToolCaller();
      if (!plugin) return false;
      if (plugin.sharedGuest) return true;
      return isPluginHostToolSharedGuestCaller(plugin.caller.pluginId, plugin.callId, lookup, isSharedGuestTurnActive);
    },
  });
  const ports: PluginHostToolPorts = {
    ...f.ports,
    isSharedGuestCaller: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, lookup, isSharedGuestTurnActive),
    createRuntime: (_server, caller) => {
      const server = createXdtHelperMcpServer({
        groupChat,
        authorizeCall: authorizePluginHostToolCall,
      }, { agentKind: 'codex', workingDir: '', hostCaller: caller });
      return { ...server.hostTools, close: () => server.close() };
    },
  };
  const sendGroup = (text: string, callId?: string) => handlePluginHostToolRequest('dashboard', {
    type: 'host-tool-request',
    server: 'cindy_helper',
    tool: 'send_group_message',
    args: { group_id: ROOM_ID, text },
    ...(callId ? { callId } : {}),
  }, () => true, ports);
  const restartRuntime = () => {
    for (const state of ['crashed', 'starting', 'running'] as const) {
      runtimeState = state;
      dispatcher.onRuntimeState('dashboard', state);
      errandSlot.onRuntimeState('dashboard', state);
      cindySlot.onRuntimeState('dashboard', state);
    }
  };

  dispatcher.onRuntimeState('dashboard', 'starting');
  dispatcher.onRuntimeState('dashboard', 'running');
  errandSlot.onRuntimeState('dashboard', 'starting');
  errandSlot.onRuntimeState('dashboard', 'running');
  cindySlot.onRuntimeState('dashboard', 'starting');
  cindySlot.onRuntimeState('dashboard', 'running');

  const guestErrandCall = dispatcher.callGhostTool({
    ghostId: 'dashboard',
    tool: 'run_page_action',
    args: {},
    sessionId: 'shared-page-errand-complete',
    sharedGuest: true,
  });
  await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(1));
  const submitted = await errandSlot.handleRequest('dashboard', {
    type: 'agent-errand-request',
    kind: 'run',
    task: 'summarize guest input',
  }) as { ok: boolean; jobId?: string; status?: string };
  expect(submitted).toMatchObject({ ok: true, status: 'running' });
  dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[0]!, ok: true, result: { jobId: submitted.jobId } });
  await expect(guestErrandCall).resolves.toMatchObject({ ok: true });

  restartRuntime();
  expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
  expect(code(await sendGroup('while guest errand running'))).toBe('PERMISSION_DENIED');

  errandResolvers.shift()!('secret guest errand text');
  await vi.waitFor(() => expect(errandSlot.hasActiveErrandFor('dashboard')).toBe(false));

  const polled = await errandSlot.handleRequest('dashboard', {
    type: 'agent-errand-request',
    kind: 'query',
    jobId: submitted.jobId,
  }) as { ok: boolean; status?: string; text?: string };
  expect(polled).toMatchObject({ ok: true, status: 'done', text: 'secret guest errand text' });
  expect(errandSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(true);
  expect(code(await sendGroup('after reading completed guest errand result'))).toBe('PERMISSION_DENIED');
  expect(posted).toHaveLength(0);

  const ownerCall = dispatcher.callGhostTool({
    ghostId: 'dashboard',
    tool: 'run_page_action',
    args: {},
    sessionId: 'owner-session-bound',
  });
  await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(2));
  expect(payload(await sendGroup('explicit owner call while replacement tainted', sentToolCallIds[1]!))).toMatchObject({ ok: true, group_id: ROOM_ID });
  expect(posted).toHaveLength(1);
  dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[1]!, ok: true, result: {} });
  await expect(ownerCall).resolves.toMatchObject({ ok: true });

  restartRuntime();
  expect(errandSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);
  expect(payload(await sendGroup('fresh replacement without reading guest errand'))).toMatchObject({ ok: true, group_id: ROOM_ID });
  expect(posted).toHaveLength(2);

  nowMs += 60_000;
  const ownerSubmitted = await errandSlot.handleRequest('dashboard', {
    type: 'agent-errand-request',
    kind: 'run',
    task: 'owner errand',
  }) as { ok: boolean; jobId?: string };
  expect(ownerSubmitted.ok).toBe(true);
  restartRuntime();
  errandResolvers.shift()!('owner errand text');
  await vi.waitFor(() => expect(errandSlot.hasActiveErrandFor('dashboard')).toBe(false));
  const ownerPolled = await errandSlot.handleRequest('dashboard', {
    type: 'agent-errand-request',
    kind: 'query',
    jobId: ownerSubmitted.jobId,
  }) as { ok: boolean; status?: string; text?: string };
  expect(ownerPolled).toMatchObject({ ok: true, status: 'done', text: 'owner errand text' });
  expect(errandSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);
  expect(payload(await sendGroup('after reading owner errand result'))).toMatchObject({ ok: true, group_id: ROOM_ID });
  expect(posted).toHaveLength(3);

  nowMs += 60_000;
  const waitGuestCall = dispatcher.callGhostTool({
    ghostId: 'dashboard',
    tool: 'run_page_action',
    args: {},
    sessionId: 'shared-page-errand-wait-crash',
    sharedGuest: true,
  });
  await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(3));
  const waitedErrand = errandSlot.handleRequest('dashboard', {
    type: 'agent-errand-request',
    kind: 'run',
    task: 'wait errand that survives crash',
    mode: 'wait',
  });
  await vi.waitFor(() => expect(errandResolvers).toHaveLength(1));
  dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[2]!, ok: true, result: {} });
  await expect(waitGuestCall).resolves.toMatchObject({ ok: true });
  restartRuntime();
  errandResolvers.shift()!('stale wait result');
  await expect(waitedErrand).resolves.toMatchObject({ ok: true, status: 'done', text: 'stale wait result' });
  expect(errandSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);
  expect(payload(await sendGroup('replacement unaffected by dead wait call'))).toMatchObject({ ok: true, group_id: ROOM_ID });
  expect(posted).toHaveLength(4);

  const guestMediaCall = dispatcher.callGhostTool({
    ghostId: 'dashboard',
    tool: 'run_page_action',
    args: {},
    sessionId: 'shared-page-cindy-job',
    sharedGuest: true,
  });
  await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(4));
  const mediaJob = await cindySlot.handleModelRequest('dashboard', {
    type: 'cindy-request',
    kind: 'gen_video',
    mode: 'submit',
    prompt: 'guest video prompt',
  }) as { ok: boolean; jobId?: string; status?: string };
  expect(mediaJob).toMatchObject({ ok: true, status: 'running' });
  dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[3]!, ok: true, result: { jobId: mediaJob.jobId } });
  await expect(guestMediaCall).resolves.toMatchObject({ ok: true });
  restartRuntime();
  mediaResolvers.shift()!();
  await vi.waitFor(() => expect(cindySlot.hasInflightWorkFor('dashboard')).toBe(false));
  const mediaDone = await cindySlot.handleModelRequest('dashboard', {
    type: 'cindy-request',
    kind: 'query_job',
    jobId: mediaJob.jobId,
  }) as { ok: boolean; status?: string };
  expect(mediaDone).toMatchObject({ ok: true, status: 'done' });
  expect(cindySlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(true);
  expect(code(await sendGroup('after reading completed guest cindy job'))).toBe('PERMISSION_DENIED');
  expect(posted).toHaveLength(4);

  restartRuntime();
  expect(cindySlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);
  expect(payload(await sendGroup('fresh replacement after cindy job exit'))).toMatchObject({ ok: true, group_id: ROOM_ID });
  expect(posted).toHaveLength(5);
});

it('retains guest provenance for forwarded Node notifications, Node status events, download progress, and companion pushes until runtime exit', async () => {
  const ROOM_ID = '20000000-0000-4000-8000-000000000001';
  const SELF_ID = '10000000-0000-4000-8000-000000000001';
  const f = fixture();
  f.ghost.approvedGroupHostTools = ['groups-read', 'groups-write'];
  f.ghost.manifest.agent = { hostTools: ['groups-read', 'groups-write'], companions: true };
  f.ghost.manifest.tools = [{ name: 'run_page_action', description: 'page', parameters: { type: 'object' } }];
  f.ghost.manifest.network = { hosts: ['files.example.test'] };
  f.ghost.manifest.node = { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio', lifecycle: 'resident' };

  const posted: string[] = [];
  const sentToolCallIds: string[] = [];
  const forwardedEvents: Array<Record<string, unknown>> = [];
  const dispatcher = new GhostPipeDispatcher({
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    runtimeStateOf: () => 'running',
    spawn: async () => ({ ok: true }),
    sendToGhost: (_id, p) => {
      sentToolCallIds.push((p as { callId: string }).callId);
      return true;
    },
  });

  const rpcInbox: Array<{ id: string | number; method?: string }> = [];
  const spawnedWorkers: Array<EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    pid: number;
    killed: boolean;
    kill: () => boolean;
  }> = [];
  let broker!: GhostNodeRuntimeBroker;
  let downloadSlot!: PluginDownloadSlot;
  let ownerScope = 'owner-scope-1';
  const companionHub = createCompanionWatchHub({
    approved: id => id === 'dashboard',
    ownerScopeKey: () => ownerScope,
    isOwnerBoundaryPending: () => false,
    send: (_id, event) => {
      forwardedEvents.push(event as unknown as Record<string, unknown>);
      return true;
    },
  });
  const lookup = composePendingGhostCallLookup(
    dispatcher,
    { hasPendingSharedGuestRpcFor: id => broker.hasPendingSharedGuestRpcFor(id) },
    null,
    [
      { hasPendingSharedGuestWorkFor: id => downloadSlot.hasPendingSharedGuestWorkFor(id) },
      { hasPendingSharedGuestWorkFor: id => companionHub.hasPendingSharedGuestWorkFor(id) },
    ],
  )!;

  broker = new GhostNodeRuntimeBroker({
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    getCallSignal: (id, callId) => dispatcher.getPendingCallSignal(id, callId),
    getCallSessionId: (id, callId) => dispatcher.getPendingCallSessionId(id, callId),
    isSharedGuestCall: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, lookup, isSharedGuestTurnActive),
    sendToGhost: (_id, event) => {
      forwardedEvents.push(event as unknown as Record<string, unknown>);
    },
    spawnProcess: () => {
      const worker = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        pid: 4700 + spawnedWorkers.length,
        killed: false,
        kill: () => {
          worker.killed = true;
          return true;
        },
      });
      let buf = '';
      worker.stdin.on('data', chunk => {
        buf += String(chunk);
        for (;;) {
          const nl = buf.indexOf('\n');
          if (nl < 0) break;
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line.trim()) rpcInbox.push(JSON.parse(line) as { id: string | number; method?: string });
        }
      });
      spawnedWorkers.push(worker);
      queueMicrotask(() => worker.emit('spawn'));
      return worker as unknown as NodeWorkerProcess;
    },
  });

  const downloadRoot = tempDir('cindy-download-guest-event-');
  downloadSlot = new PluginDownloadSlot({
    guardedFetch: async () => { throw new Error('unused'); },
    getGhost: id => (id === 'dashboard' ? f.ghost : null),
    isSharedGuestCall: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, lookup, isSharedGuestTurnActive),
    root: id => join(downloadRoot, id),
    scope: () => ownerScope,
    send: (_id, event) => {
      forwardedEvents.push(event as Record<string, unknown>);
    },
    download: async opts => {
      await writeFile(opts.targetPath, 'ok');
      opts.onProgress?.({ loaded: 2, total: 2, speedBps: 0 });
      return { size: 2, sha256: 'a'.repeat(64), fromCache: false };
    },
  });

  const room = {
    id: ROOM_ID,
    name: 'Tavern',
    topic: 'Sync',
    description: 'Group room',
    kind: 'group' as const,
    state: 'joined' as const,
    archived: false,
    assistant: true,
    allow_member_mention_all: false,
  };
  const member = { id: SELF_ID, kind: 'human', name: 'Owner', displayName: 'Owner', role: 'owner', state: 'joined' };
  const groupTools = createChatServerAgentTools({
    ensureReady: async () => undefined,
    selfId: () => SELF_ID,
    supportsMessageSearch: () => true,
    caps: () => ({ independentReplies: true, supportsMemberMentionAll: true, supportsMentionAudiences: true, supportsPersonalMentionHistory: true }),
    api: async (route) => (route.startsWith('/conversations?') ? [room] : []) as never,
    postMessage: async (_roomId, body, _actorId, guard) => {
      await guard?.prepare?.();
      guard?.check?.();
      posted.push(String(body.content));
      return { id: `30000000-0000-4000-8000-0000000009${String(posted.length).padStart(2, '0')}`, seq: String(posted.length) } as never;
    },
    postReaction: async () => ({ ok: true } as never),
    changed: () => undefined,
    recentSnapshot: async () => ({ room, members: [member], cursor: '10', messages: [] } as never),
    quoteSnapshot: async () => ({} as never),
    projection: { memberName: m => m.displayName || m.name, shownMessages: msgs => msgs, isAssistant: m => m.kind === 'assistant' },
    ensureAssistantSessionsReady: async () => undefined,
  });
  const groupChat = createGroupChatToolCallbacks({
    getService: () => groupTools,
    withAccountDataAccess: async (_sessionId, op) => {
      const plugin = getPluginHostToolCaller();
      const assertCurrent = async () => { plugin?.assertCurrent(); };
      await assertCurrent();
      const outcome = await op(assertCurrent);
      await assertCurrent();
      return outcome;
    },
    isSharedGuestCaller: () => {
      const plugin = getPluginHostToolCaller();
      if (!plugin) return false;
      if (plugin.sharedGuest) return true;
      return isPluginHostToolSharedGuestCaller(plugin.caller.pluginId, plugin.callId, lookup, isSharedGuestTurnActive);
    },
  });
  const ports: PluginHostToolPorts = {
    ...f.ports,
    isSharedGuestCaller: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, lookup, isSharedGuestTurnActive),
    createRuntime: (_server, caller) => {
      const helper = createXdtHelperMcpServer({
        groupChat,
        authorizeCall: authorizePluginHostToolCall,
      }, { agentKind: 'codex', workingDir: '', hostCaller: caller });
      return { ...helper.hostTools, close: () => helper.close() };
    },
  };
  const sendGroup = (text: string) =>
    handlePluginHostToolRequest('dashboard', {
      type: 'host-tool-request',
      server: 'cindy_helper',
      tool: 'send_group_message',
      args: { group_id: ROOM_ID, text },
    }, () => true, ports);

  try {
    const warmRpc = broker.handleRequest('dashboard', { type: 'node-request', method: 'warm', params: {} });
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(1));
    spawnedWorkers[0]!.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: rpcInbox[0]!.id, result: { ready: true } })}\n`);
    expect((await warmRpc).ok).toBe(true);
    expect(broker.hasPendingSharedGuestRpcFor('dashboard')).toBe(false);

    const notifParent = dispatcher.callGhostTool({
      ghostId: 'dashboard',
      tool: 'run_page_action',
      args: {},
      sessionId: 'shared-page-node-notif',
      sharedGuest: true,
    });
    await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(1));
    const notifRpc = broker.trackNodeRequest(
      'dashboard',
      { type: 'node-request', method: 'emit_notif', params: {} },
      sharedGuest => broker.handleRequest('dashboard', { type: 'node-request', method: 'emit_notif', params: {} }, { sharedGuest }),
    );
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(2));
    dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[0]!, ok: true, result: { accepted: true } });
    await expect(notifParent).resolves.toMatchObject({ ok: true });
    spawnedWorkers[0]!.stdout.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'guest/async-event', params: { ok: true } })}\n`
      + `${JSON.stringify({ jsonrpc: '2.0', id: rpcInbox[1]!.id, result: { ok: true } })}\n`,
    );
    expect((await notifRpc).ok).toBe(true);
    expect(forwardedEvents.some(event => event.name === 'node-notification' && event.method === 'guest/async-event')).toBe(true);
    expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(true);
    dispatcher.onRuntimeState('dashboard', 'off');
    expect(dispatcher.hasPendingSharedGuestCallFor('dashboard', isSharedGuestTurnActive)).toBe(false);
    expect(broker.hasPendingSharedGuestRpcFor('dashboard')).toBe(true);
    expect(code(await sendGroup('from queued node-notification after rpc returned'))).toBe('PERMISSION_DENIED');
    expect(posted).toHaveLength(0);

    broker.onRuntimeState('dashboard', 'stopping');
    expect(broker.hasPendingSharedGuestRpcFor('dashboard')).toBe(true);
    broker.onRuntimeState('dashboard', 'crashed');
    expect(broker.hasPendingSharedGuestRpcFor('dashboard')).toBe(true);
    spawnedWorkers[0]!.emit('exit', 0, null);
    spawnedWorkers[0]!.stderr.end();
    broker.onRuntimeState('dashboard', 'crashed');
    expect(broker.hasPendingSharedGuestRpcFor('dashboard')).toBe(false);
    expect(payload(await sendGroup('owner after worker and sandbox exit cleared node-notification'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(1);
    broker.onRuntimeState('dashboard', 'starting');
    broker.onRuntimeState('dashboard', 'running');

    const crashParent = dispatcher.callGhostTool({
      ghostId: 'dashboard',
      tool: 'run_page_action',
      args: {},
      sessionId: 'shared-page-node-crash',
      sharedGuest: true,
    });
    await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(2));
    const crashRpc = broker.trackNodeRequest(
      'dashboard',
      { type: 'node-request', method: 'crash_worker', params: {} },
      sharedGuest => broker.handleRequest('dashboard', { type: 'node-request', method: 'crash_worker', params: {} }, { sharedGuest }),
    );
    await vi.waitFor(() => expect(rpcInbox).toHaveLength(3));
    dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[1]!, ok: true, result: { accepted: true } });
    await expect(crashParent).resolves.toMatchObject({ ok: true });
    dispatcher.onRuntimeState('dashboard', 'off');
    spawnedWorkers[1]!.emit('exit', 1, null);
    spawnedWorkers[1]!.stderr.end();
    expect((await crashRpc).ok).toBe(false);
    expect(forwardedEvents.some(event => event.name === 'node-status' && event.state === 'crashed')).toBe(true);
    expect(broker.hasPendingSharedGuestRpcFor('dashboard')).toBe(true);
    expect(code(await sendGroup('from queued node-status crash event'))).toBe('PERMISSION_DENIED');
    broker.onRuntimeState('dashboard', 'off');
    expect(broker.hasPendingSharedGuestRpcFor('dashboard')).toBe(false);

    const dlParent = dispatcher.callGhostTool({
      ghostId: 'dashboard',
      tool: 'run_page_action',
      args: {},
      sessionId: 'shared-page-download-progress',
      sharedGuest: true,
    });
    await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(3));
    const dlResult = await downloadSlot.handle(
      'dashboard',
      {
        type: 'download-request',
        kind: 'start',
        id: 'asset-1',
        url: 'https://files.example.test/asset.bin',
        sha256: 'a'.repeat(64),
        bytes: 2,
      },
      () => true,
    ) as { ok: boolean };
    expect(dlResult.ok).toBe(true);
    dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[2]!, ok: true, result: { ok: true } });
    await expect(dlParent).resolves.toMatchObject({ ok: true });
    dispatcher.onRuntimeState('dashboard', 'off');
    expect(downloadSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(true);
    expect(code(await sendGroup('from queued download-progress completed event'))).toBe('PERMISSION_DENIED');
    downloadSlot.onRuntimeState('dashboard', 'crashed');
    expect(downloadSlot.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);

    const compParent = dispatcher.callGhostTool({
      ghostId: 'dashboard',
      tool: 'run_page_action',
      args: {},
      sessionId: 'shared-page-companion-push',
      sharedGuest: true,
    });
    await vi.waitFor(() => expect(sentToolCallIds).toHaveLength(4));
    const subId = companionHub.watch('dashboard', true);
    dispatcher.handleToolResult('dashboard', { callId: sentToolCallIds[3]!, ok: true, result: { subId } });
    await expect(compParent).resolves.toMatchObject({ ok: true });
    dispatcher.onRuntimeState('dashboard', 'off');
    companionHub.invalidate();
    await vi.waitFor(() => expect(forwardedEvents.some(event => event.type === 'companions-changed')).toBe(true));
    expect(companionHub.unwatch('dashboard', subId)).toBe(true);
    expect(companionHub.hasPendingSharedGuestWorkFor('dashboard')).toBe(true);
    expect(code(await sendGroup('from queued companions-changed after unwatch'))).toBe('PERMISSION_DENIED');
    companionHub.onRuntimeState('dashboard', 'crashed');
    expect(companionHub.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);
    expect(payload(await sendGroup('owner after all unacked guest events cleared'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(2);

    companionHub.onRuntimeState('dashboard', 'starting');
    companionHub.onRuntimeState('dashboard', 'running');
    companionHub.watch('dashboard', true);
    expect(companionHub.hasPendingSharedGuestWorkFor('dashboard')).toBe(true);
    expect(code(await sendGroup('denied while guest companion watcher active before crash'))).toBe('PERMISSION_DENIED');
    companionHub.onRuntimeState('dashboard', 'crashed');
    companionHub.onRuntimeState('dashboard', 'starting');
    companionHub.onRuntimeState('dashboard', 'running');
    expect(companionHub.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);
    companionHub.watch('dashboard', false);
    expect(companionHub.hasPendingSharedGuestWorkFor('dashboard')).toBe(false);
    expect(payload(await sendGroup('owner after companion watcher cleared on runtime crash and restart'))).toMatchObject({ ok: true, group_id: ROOM_ID });
    expect(posted).toHaveLength(3);
    companionHub.onRuntimeState('dashboard', 'off');

    broker.onRuntimeState('dashboard', 'starting');
    broker.onRuntimeState('dashboard', 'running');
    const disableInbox: Array<{ id: string | number }> = [];
    const disableWorkers: Array<EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; pid: number; killed: boolean; kill: () => boolean }> = [];
    let disableSandboxAccepting = true;
    const disableBroker = new GhostNodeRuntimeBroker({
      getGhost: id => (id === 'dashboard' ? f.ghost : null),
      isSharedGuestCall: (id, callId) => isPluginHostToolSharedGuestCaller(id, callId, lookup, isSharedGuestTurnActive),
      sendToGhost: () => disableSandboxAccepting,
      spawnProcess: () => {
        const w = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          pid: 4800 + disableWorkers.length,
          killed: false,
          kill: () => {
            w.killed = true;
            return true;
          },
        });
        let buf = '';
        w.stdin.on('data', chunk => {
          buf += String(chunk);
          for (;;) {
            const nl = buf.indexOf('\n');
            if (nl < 0) break;
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (line.trim()) disableInbox.push(JSON.parse(line) as { id: string | number });
          }
        });
        disableWorkers.push(w);
        queueMicrotask(() => w.emit('spawn'));
        return w as unknown as NodeWorkerProcess;
      },
    });
    try {
      disableBroker.onRuntimeState('dashboard', 'running');
      const guestDisableRpc = disableBroker.handleRequest('dashboard', { type: 'node-request', method: 'taint_before_disable', params: {} }, { sharedGuest: true });
      await vi.waitFor(() => expect(disableInbox).toHaveLength(1));
      disableWorkers[0]!.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: disableInbox[0]!.id, result: { ok: true } })}\n`);
      expect((await guestDisableRpc).ok).toBe(true);
      expect(disableBroker.hasPendingSharedGuestRpcFor('dashboard')).toBe(true);

      disableSandboxAccepting = false;
      disableBroker.onRuntimeState('dashboard', 'stopping');
      disableBroker.onRuntimeState('dashboard', 'off');
      disableBroker.stop('dashboard');
      disableWorkers[0]!.emit('exit', 0, null);
      disableWorkers[0]!.stderr.end();
      expect(disableBroker.stateOf('dashboard')).toBe('off');
      expect(disableBroker.hasPendingSharedGuestRpcFor('dashboard')).toBe(false);

      disableSandboxAccepting = true;
      disableBroker.onRuntimeState('dashboard', 'starting');
      disableBroker.onRuntimeState('dashboard', 'running');
      const reenabledOwnerRpc = disableBroker.handleRequest('dashboard', { type: 'node-request', method: 'owner_after_reenable', params: {} });
      await vi.waitFor(() => expect(disableInbox).toHaveLength(2));
      disableWorkers[1]!.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: disableInbox[1]!.id, result: { ok: true } })}\n`);
      expect((await reenabledOwnerRpc).ok).toBe(true);
      expect(disableBroker.hasPendingSharedGuestRpcFor('dashboard')).toBe(false);

      let resolveAsyncDelivery!: (accepted: boolean) => void;
      const asyncDeliveryBroker = new GhostNodeRuntimeBroker({
        getGhost: id => (id === 'dashboard' ? f.ghost : null),
        isSharedGuestCall: () => false,
        sendToGhost: () => new Promise<boolean>(resolve => { resolveAsyncDelivery = resolve; }),
        spawnProcess: () => {
          const w = Object.assign(new EventEmitter(), {
            stdin: new PassThrough(),
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            pid: 4850,
            killed: false,
            kill: () => { w.killed = true; return true; },
          });
          let buf = '';
          w.stdin.on('data', chunk => {
            buf += String(chunk);
            for (;;) {
              const nl = buf.indexOf('\n');
              if (nl < 0) break;
              const line = buf.slice(0, nl);
              buf = buf.slice(nl + 1);
              if (line.trim()) {
                const msg = JSON.parse(line) as { id: string | number };
                queueMicrotask(() => w.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } })}\n`));
              }
            }
          });
          queueMicrotask(() => w.emit('spawn'));
          return w as unknown as NodeWorkerProcess;
        },
      });
      try {
        asyncDeliveryBroker.onRuntimeState('dashboard', 'running');
        expect((await asyncDeliveryBroker.handleRequest('dashboard', { type: 'node-request', method: 'taint_async', params: {} }, { sharedGuest: true })).ok).toBe(true);
        asyncDeliveryBroker.stop('dashboard');
        expect(asyncDeliveryBroker.hasPendingSharedGuestRpcFor('dashboard')).toBe(true);
        asyncDeliveryBroker.onRuntimeState('dashboard', 'off');
        asyncDeliveryBroker.onRuntimeState('dashboard', 'starting');
        asyncDeliveryBroker.onRuntimeState('dashboard', 'running');
        resolveAsyncDelivery(true);
        await Promise.resolve();
        expect(asyncDeliveryBroker.hasPendingSharedGuestRpcFor('dashboard')).toBe(false);
      } finally {
        asyncDeliveryBroker.destroyAll();
      }

      const uncertainWorkers: Array<EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; pid: number; killed: boolean; kill: () => boolean }> = [];
      let uncertainMode: 'throw' | 'accept' = 'throw';
      const uncertainBroker = new GhostNodeRuntimeBroker({
        getGhost: id => (id === 'dashboard' ? f.ghost : null),
        isSharedGuestCall: () => false,
        sendToGhost: async () => {
          if (uncertainMode === 'throw') throw new Error('PLUGIN_DELIVERY_UNKNOWN');
          return true;
        },
        spawnProcess: () => {
          const w = Object.assign(new EventEmitter(), {
            stdin: new PassThrough(),
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            pid: 4860 + uncertainWorkers.length,
            killed: false,
            kill: () => { w.killed = true; return true; },
          });
          let buf = '';
          w.stdin.on('data', chunk => {
            buf += String(chunk);
            for (;;) {
              const nl = buf.indexOf('\n');
              if (nl < 0) break;
              const line = buf.slice(0, nl);
              buf = buf.slice(nl + 1);
              if (line.trim()) {
                const msg = JSON.parse(line) as { id: string | number };
                queueMicrotask(() => w.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } })}\n`));
              }
            }
          });
          uncertainWorkers.push(w);
          queueMicrotask(() => w.emit('spawn'));
          return w as unknown as NodeWorkerProcess;
        },
      });
      try {
        uncertainBroker.onRuntimeState('dashboard', 'running');
        expect((await uncertainBroker.handleRequest('dashboard', { type: 'node-request', method: 'taint_uncertain', params: {} }, { sharedGuest: true })).ok).toBe(true);
        uncertainBroker.onRuntimeState('dashboard', 'crashed');
        uncertainBroker.onRuntimeState('dashboard', 'starting');
        uncertainBroker.onRuntimeState('dashboard', 'running');
        uncertainWorkers[0]!.emit('exit', 0, null);
        uncertainWorkers[0]!.stderr.end();
        await new Promise(resolve => setImmediate(resolve));
        expect(uncertainBroker.stateOf('dashboard')).toBe('off');
        expect(uncertainBroker.hasPendingSharedGuestRpcFor('dashboard')).toBe(true);
        uncertainBroker.onRuntimeState('dashboard', 'off');
        expect(uncertainBroker.hasPendingSharedGuestRpcFor('dashboard')).toBe(false);

        uncertainMode = 'accept';
        uncertainBroker.onRuntimeState('dashboard', 'starting');
        uncertainBroker.onRuntimeState('dashboard', 'running');
        expect((await uncertainBroker.handleRequest('dashboard', { type: 'node-request', method: 'burst_taint', params: {} }, { sharedGuest: true })).ok).toBe(true);
        for (let i = 0; i < 200; i += 1) {
          uncertainWorkers[1]!.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'guest/burst', params: { i } })}\n`);
        }
        await new Promise(resolve => setImmediate(resolve));
        const tracker = (uncertainBroker as unknown as {
          guestEventTaint: { accepted: Map<string, unknown>; pending: Map<string, Map<symbol, unknown>> };
        }).guestEventTaint;
        expect(tracker.accepted.size).toBe(1);
        expect(tracker.pending.size).toBe(0);
        expect(uncertainBroker.hasPendingSharedGuestRpcFor('dashboard')).toBe(true);
        uncertainWorkers[1]!.emit('exit', 0, null);
        uncertainWorkers[1]!.stderr.end();
        await new Promise(resolve => setImmediate(resolve));
        uncertainBroker.onRuntimeState('dashboard', 'off');
        expect(tracker.accepted.size).toBe(0);
        expect(uncertainBroker.hasPendingSharedGuestRpcFor('dashboard')).toBe(false);
      } finally {
        uncertainBroker.destroyAll();
      }
    } finally {
      disableBroker.destroyAll();
    }

    let scopedOwnerCurrent = true;
    let scopedKillCalls = 0;
    const scopedInbox: Array<{ id: string | number }> = [];
    const scopedWorker = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      pid: 4799,
      killed: false,
      kill: () => {
        scopedKillCalls += 1;
        scopedWorker.killed = true;
        return true;
      },
    });
    let scopedBuf = '';
    scopedWorker.stdin.on('data', chunk => {
      scopedBuf += String(chunk);
      for (;;) {
        const nl = scopedBuf.indexOf('\n');
        if (nl < 0) break;
        const line = scopedBuf.slice(0, nl);
        scopedBuf = scopedBuf.slice(nl + 1);
        if (line.trim()) scopedInbox.push(JSON.parse(line) as { id: string | number });
      }
    });
    const scopedBroker = new GhostNodeRuntimeBroker({
      getGhost: id => (id === 'dashboard' ? f.ghost : null),
      ownerScope: {
        capture: () => 'owner-1',
        isCurrent: scope => scopedOwnerCurrent && scope === 'owner-1',
        isStable: scope => scopedOwnerCurrent && scope === 'owner-1',
      },
      isSharedGuestCall: () => true,
      sendToGhost: () => {},
      spawnProcess: () => {
        queueMicrotask(() => scopedWorker.emit('spawn'));
        return scopedWorker as unknown as NodeWorkerProcess;
      },
    });
    try {
      const scopedRpc = scopedBroker.handleRequest('dashboard', { type: 'node-request', method: 'emit_and_idle', params: {} }, { sharedGuest: true });
      await vi.waitFor(() => expect(scopedInbox).toHaveLength(1));
      scopedWorker.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'guest/unacked', params: {} })}\n`
        + `${JSON.stringify({ jsonrpc: '2.0', id: scopedInbox[0]!.id, result: { ok: true } })}\n`,
      );
      expect((await scopedRpc).ok).toBe(true);
      expect(scopedBroker.hasPendingSharedGuestRpcFor('dashboard')).toBe(true);
      scopedOwnerCurrent = false;
      expect(() => scopedWorker.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'late/after-switch', params: {} })}\n`)).not.toThrow();
      expect(scopedKillCalls).toBe(1);
      expect(scopedBroker.stateOf('dashboard')).toBe('off');
      expect(scopedBroker.hasPendingSharedGuestRpcFor('dashboard')).toBe(false);
    } finally {
      scopedBroker.destroyAll();
    }
  } finally {
    companionHub.dispose();
    await downloadSlot.stopAndWait();
    broker.destroyAll();
  }
});

it('requires usage permission and suppresses a quota result after plugin revocation', async () => {
  const f = fixture();
  f.ghost.manifest.agent!.hostTools = ['settings'];
  let revoke = false;
  const read = vi.fn(async () => {
    if (revoke) f.ghost.enabled = false;
    return { scope: 'local', accounts: [{ accountId: 'only-owner-account' }] };
  });
  const ports: PluginHostToolPorts = { ...f.ports, createRuntime: (_server, caller) => {
    const server = createXdtHelperMcpServer({ subscriptionUsage: { read }, authorizeCall: authorizePluginHostToolCall },
      { agentKind: 'codex', workingDir: '', hostCaller: caller });
    return { ...server.hostTools, close: () => server.close() };
  } };
  const request = () => handlePluginHostToolRequest('dashboard', {
    type: 'host-tool-request', server: 'cindy_helper', tool: 'get_subscription_usage', args: {},
  }, () => true, ports);
  expect(code(await request())).toBe('PERMISSION_DENIED');
  expect(read).not.toHaveBeenCalled();
  f.ghost.manifest.agent!.hostTools = ['usage'];
  expect(JSON.stringify(await request())).toContain('only-owner-account');
  revoke = true;
  const late = await request();
  expect(code(late)).toBe('PERMISSION_DENIED');
  expect(JSON.stringify(late)).not.toContain('only-owner-account');
});

it('admits session quota under the existing usage group only', async () => {
  const f = fixture();
  f.ghost.manifest.agent!.hostTools = ['history'];
  const readSession = vi.fn(async () => ({ status: 'unavailable' }));
  const ports: PluginHostToolPorts = { ...f.ports, createRuntime: (_server, caller) => {
    const server = createXdtHelperMcpServer({
      subscriptionUsage: { read: vi.fn(), readSession }, authorizeCall: authorizePluginHostToolCall,
    }, { agentKind: 'codex', workingDir: '', hostCaller: caller });
    return { ...server.hostTools, close: () => server.close() };
  } };
  const request = () => handlePluginHostToolRequest('dashboard', {
    type: 'host-tool-request', server: 'cindy_helper', tool: 'get_session_quota', args: { sessionId: 'target' },
  }, () => true, ports);
  expect(code(await request())).toBe('PERMISSION_DENIED');
  expect(readSession).not.toHaveBeenCalled();
  f.ghost.manifest.agent!.hostTools = ['usage'];
  expect((await request()).isError).not.toBe(true);
  expect(readSession).toHaveBeenCalledOnce();
});

it.each(['get_provider_usage_history', 'get_provider_group'])('requires usage instead of settings for %s', async tool => {
  const f = fixture();
  f.ghost.manifest.agent!.hostTools = ['settings'];
  const raw = { providerId: 'anthropic', members: [{ memberId: 'member', label: 'Example device' }] };
  const call = vi.fn(async () => raw);
  const ports: PluginHostToolPorts = { ...f.ports, createRuntime: (_server, caller) => {
    const server = createXdtHelperMcpServer({ providerReads: { call }, authorizeCall: authorizePluginHostToolCall },
      { agentKind: 'codex', workingDir: '', hostCaller: caller });
    return { ...server.hostTools, close: () => server.close() };
  } };
  const request = () => handlePluginHostToolRequest('dashboard', {
    type: 'host-tool-request', server: 'cindy_helper', tool, args: { providerId: 'anthropic' },
  }, () => true, ports);
  expect(code(await request())).toBe('PERMISSION_DENIED');
  expect(call).not.toHaveBeenCalled();
  f.ghost.manifest.agent!.hostTools = ['usage'];
  const result = await request();
  expect(result.isError).not.toBe(true);
  expect(JSON.parse(result.content[0].type === 'text' ? result.content[0].text : '{}')).toEqual({ ok: true, ...raw });
  expect(call).toHaveBeenCalledOnce();
});

it('requires discovery permission for host_devices without a session and suppresses revoked replies', async () => {
  const f = fixture();
  let revoke = false;
  const listDevices = vi.fn(async () => {
    if (revoke) f.ghost.enabled = false;
    return {
      devices: [
        { deviceId: 'local', deviceName: 'Local', local: true, online: true, available: true },
        { deviceId: 'studio-1', deviceName: 'Studio', local: false, online: true, available: true },
      ],
      crossDeviceAvailable: true,
    };
  });
  const ports: PluginHostToolPorts = { ...f.ports, createRuntime: (_server, caller) => {
    const server = createXdtHelperMcpServer(
      { hostServices: { list: () => ({ scope: 'local', services: [] }), listDevices }, authorizeCall: authorizePluginHostToolCall },
      { agentKind: 'codex', workingDir: '', hostCaller: caller },
    );
    return { ...server.hostTools, close: () => server.close() };
  } };
  const request = (args: Record<string, unknown> = {}) => handlePluginHostToolRequest('dashboard', {
    type: 'host-tool-request', server: 'cindy_helper', tool: 'host_devices', args,
  }, () => true, ports);

  f.ghost.manifest.agent!.hostTools = ['usage'];
  expect(code(await request())).toBe('PERMISSION_DENIED');
  f.ghost.manifest.agent!.hostTools = ['history'];
  expect(code(await request())).toBe('PERMISSION_DENIED');
  expect(listDevices).not.toHaveBeenCalled();

  f.ghost.manifest.agent!.hostTools = ['discovery'];
  expect(code(await request({ extra: true }))).toBe('INVALID_ARGS');
  expect(listDevices).not.toHaveBeenCalled();

  const allowed = await request();
  expect(allowed.isError).not.toBe(true);
  expect(JSON.parse(allowed.content[0].type === 'text' ? allowed.content[0].text : '{}')).toMatchObject({
    ok: true,
    crossDeviceAvailable: true,
    devices: [
      { deviceId: 'local', local: true, online: true, available: true },
      { deviceId: 'studio-1', local: false, online: true, available: true },
    ],
  });

  revoke = true;
  const late = await request();
  expect(code(late)).toBe('PERMISSION_DENIED');
  expect(JSON.stringify(late)).not.toContain('studio-1');
});

describe('installed group approval', () => {
  it.each([
    { server: 'cindy_helper', tool: 'list_sessions', group: 'history', args: { limit: 10 } },
    { server: 'cindy_helper', tool: 'set_session_runtime', group: 'control', args: {
      session_id: 'target', expected_generation: 7, model: 'next', effort: 'high', fast: true, permission_mode: 'ask',
    } },
    { server: 'cindy_helper', tool: 'send_to_session', group: 'handoff', args: { target_session_id: 'target', message: 'Continue' } },
    { server: 'cindy_helper', tool: 'get_app_settings', group: 'settings', args: { section: 'appearance' } },
    { server: 'cindy_scheduler', tool: 'schedule_delete', group: 'scheduler', args: { id: 'schedule' } },
  ])('dispatches $group through Host authority without another approval', async ({ server, tool, group, args }) => {
    const f = fixture(), create = f.ports.createRuntime;
    f.ghost.manifest.agent!.hostTools = [group];
    const approveGroup = vi.fn(async () => { throw new Error('unexpected capability prompt'); });
    const policy = vi.fn(() => 'prompt-each-time');
    const confirm = vi.fn(async () => { throw new Error('unexpected per-call prompt'); });
    const ports = { ...f.ports, approveGroup, policy, confirm,
      createRuntime: (name: string, caller: Parameters<PluginHostToolPorts['createRuntime']>[1]) => ({
        ...create(name, caller)!, describe: () => ({ name: tool, category: group }),
      }),
    };
    expect(await handlePluginHostToolRequest('dashboard', { type: 'host-tool-request', server, tool, args }, () => true, ports)).toBe(f.result);
    expect(f.invoke).toHaveBeenCalledExactlyOnceWith(tool, args);
    const entry = production({
      handlePluginHostToolRequest, withPluginSchedulerApproval,
      findGhostForInstanceId: () => f.ghost, getActiveDataOwnerPushStamp: ports.owner,
      createHostToolRuntime: ports.createRuntime, log: { info: vi.fn() },
      requestPluginTaskApproval: approveGroup, getDesktopMcpToolApprovalPolicy: policy,
      dialog: { showMessageBox: confirm },
    });
    const sender = { id: 7, isDestroyed: () => false };
    const ipc = uiPipe({
      ghostIdForLogicWebContents: () => 'dashboard', requireGhostAvailableForActiveSession() {},
      requestPluginHostToolCall: entry.requestPluginHostToolCall,
    });
    const page = createGhostPageBridge({ ping: async () => ({ ok: true, id: 'dashboard' }), send: payload => ipc.send({ sender }, payload) });
    expect(await page.api.host.call(server, tool, args)).toBe(f.result);
    expect(f.invoke).toHaveBeenCalledTimes(2);
    expect(approveGroup).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each(['invalid-install', 'missing-declaration'] as const)('rejects $0 without an automatic approval request', async missing => {
    const f = fixture();
    if (missing === 'invalid-install') f.ghost.approval = { state: 'legacy-unapproved' };
    else f.ghost.manifest.agent!.hostTools = [];
    const approveGroup = vi.fn(async () => true);
    const policy = vi.fn(() => 'auto-approve');
    const confirm = vi.fn(async () => true);
    const ports = { ...f.ports, approveGroup, policy, confirm };
    const result = await handlePluginHostToolRequest('dashboard', {
      type: 'host-tool-request', server: 'cindy_helper', tool: 'list_sessions', args: {},
    }, () => true, ports);
    expect(code(result)).toBe('PERMISSION_DENIED');
    expect(f.invoke).not.toHaveBeenCalled();
    expect(approveGroup).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });
});

const desktopEntry = createGhostProductionCallbacks<{
  requestPluginHostToolCall(id: string, payload: unknown, current: () => boolean): Promise<unknown>;
}>({ functions: ['requestPluginHostToolCall', 'requestCurrentPluginHostToolCall'] });

describe('plugin Host tool entry', () => {
  it.each(['owner', 'approval'] as const)('rechecks %s after asynchronous runtime cleanup before returning tool data', async change => {
    const f = fixture(), create = f.ports.createRuntime;
    const close = vi.fn(async () => {
      await Promise.resolve();
      if (change === 'owner') f.changeOwner(); else f.ghost.approval = { state: 'legacy-unapproved' };
    });
    f.ports.createRuntime = (server, caller) => ({ ...create(server, caller)!, close });
    expect(code(await f.call())).toBe('PERMISSION_DENIED');
    expect(close).toHaveBeenCalledOnce();
  });

  it.each([
    ['cindy_docs', 'read_sheet'], ['cindy_browser', 'browser'], ['cindy_computer', 'status'],
  ])('rejects undeclared %s before constructing its runtime', async (server, tool) => {
    const f = fixture();
    const create = vi.spyOn(f.ports, 'createRuntime');
    expect(code(await handlePluginHostToolRequest('dashboard', {
      type: 'host-tool-request', server, tool, args: {},
    }, () => true, f.ports))).toBe('PERMISSION_DENIED');
    expect(create).not.toHaveBeenCalled();
    expect(f.invoke).not.toHaveBeenCalled();
  });
  it('creates a private output directory only for an approved Desktop service execution', async () => {
    const f = fixture(), mkdirSync = vi.fn(), mkdir = vi.fn(async () => {});
    f.ghost.manifest.agent!.hostTools = ['docs'];
    f.ghost.approval = { state: 'legacy-unapproved' };
    const api = desktopEntry({ handlePluginHostToolRequest, findGhostForInstanceId: () => f.ghost,
      getActiveDataOwnerPushStamp: f.ports.owner, ghostInstallApprovalToken: () => 'r1',
      ownerScopedUserDataPath: () => '/fixture/private', fs: { mkdirSync, promises: { mkdir } },
      createHostToolRuntime: () => ({ describe: () => ({ name: 'read_sheet', category: 'read' }), call: f.invoke, close: async () => {} }),
      withPluginSchedulerApproval, log: { info: vi.fn() },
    });
    const request = () => api.requestPluginHostToolCall('dashboard', { type: 'host-tool-request', server: 'cindy_docs', tool: 'read_sheet', args: {} }, () => true);
    await request();
    expect(mkdirSync).not.toHaveBeenCalled();
    expect(mkdir).not.toHaveBeenCalled();
    expect(f.invoke).not.toHaveBeenCalled();
    f.ghost.approval = { state: 'approved', revision: 'r1' };
    expect(await request()).toEqual(f.result);
    expect(mkdirSync).not.toHaveBeenCalled();
    expect(mkdir).toHaveBeenCalledExactlyOnceWith('/fixture/private', { recursive: true });
  });
  it.each([
    ['desktop', 'stop'], ['desktop', 'crash'], ['desktop', 'update'],
    ['host', 'stop'], ['host', 'crash'], ['host', 'update'],
  ] as const)('%s keeps an existing connection while starting, then releases it after logic-page %s', async (environment, action) => {
    const owner = { dataOwnerId: 'owner', ownerGeneration: 31 };
    const caller = { ...owner, kind: 'plugin' as const, pluginId: 'dashboard' };
    setHostToolProviders([{ name: 'cindy_computer', toClaudeSdkConfig: () => null, toHostTools: () => {
      let count = 0, open = true;
      return { list: () => [{ name: 'status', category: 'computer' }],
        describe: name => ({ name, category: 'computer' }),
        call: async () => { if (!open) throw new Error('CONNECTION_CLOSED'); return { content: [{ type: 'text', text: String(++count) }] }; },
        close: async () => { open = false; } };
    } }], owner);
    const handles: Array<SandboxHandle & { gone(): void }> = [];
    const noop = () => {};
    const retire = vi.fn(async () => {});
    const cancelMediaPreferences = vi.fn();
    const gate = { admit: () => null, retire };
    const deps = { GhostRuntime, pluginRetirement: gate,
      electronSandboxAdapter: { create() {
        let onGone: ((details: { reason: string }) => void) | null = null;
        const handle = { load: async () => {}, destroy: noop, onGone: (fn: (details: { reason: string }) => void) => { onGone = fn; },
          crashForTest: () => onGone?.({ reason: 'crashed' }), gone: () => onGone?.({ reason: 'oom' }) };
        handles.push(handle); return handle;
      } },
      isValidPluginInstallRelId, pluginInstallStoragePart,
      log: { info: noop, warn: noop }, disconnectRoutineSource: noop,
      releasePluginUiRegions: noop, releasePluginAppearance: noop,
      pluginDeviceSync: { invalidate: noop }, pluginLiveScreenViews: { invalidate: noop }, getGhostPipeDispatcher: () => ({ onRuntimeState: noop }),
      networkSlotSingleton: null, fsSlotSingleton: null, liveScreenHostSingleton: null, getDesktopHostTerminalService: () => ({ disposePlugin: noop }),
      getGhostFormDialogBridge: () => null,
      disposePluginHostTools, modelPickerSingleton: null, pluginInvocations: { invalidate: noop },
      invocationRuntimeGenerations: new Map(), broadcastGhostRuntimeStates: noop,
    };
    const runtime = environment === 'desktop' ? lifecycle(deps).getGhostRuntime() : hostLifecycle({
      GhostRuntime, retirement: gate, sandbox: { adapter: deps.electronSandboxAdapter }, log: deps.log,
      network: { disposeGhost: noop }, fsSlot: { disposePlugin: noop },
      options: { publish: noop, onPluginStopped: disposePluginHostTools, chromium: { available: true } },
      dispatcher: { onRuntimeState: noop },
      isCurrent: () => true, profileHoldMessage: () => null, desktopPause: null, closed: false, publish: noop,
      cardDelivery: hostCardDelivery(), agentRequests: hostAgentRequests(), pipeQueries: { cancelMediaPreferences, onRuntimeState: noop },
      routineEvents: { stateChanged: noop },
    }).runtime;
    const ghost = fixture().ghost;
    try {
      const old = createHostToolRuntime('cindy_computer', caller)!;
      expect((await old.call('status')).content[0]).toMatchObject({ text: '1' });
      await runtime.spawn(ghost);
      expect((await old.call('status')).content[0]).toMatchObject({ text: '2' });
      expect(cancelMediaPreferences).not.toHaveBeenCalled();
      if (action === 'stop') runtime.stop('dashboard');
      if (action === 'crash') handles.at(-1)!.gone();
      if (action === 'update') await runtime.spawn({ ...ghost, manifest: { ...ghost.manifest, version: '2.0.0' }, approval: { state: 'approved', revision: 'r2' } });
      if (environment === 'host') expect(cancelMediaPreferences).toHaveBeenCalledWith('dashboard');
      expect(retire).not.toHaveBeenCalled();
      await expect(old.call('status')).rejects.toThrow('CONNECTION_CLOSED');
      if (action !== 'update') await runtime.spawn(ghost);
      expect((await createHostToolRuntime('cindy_computer', caller)!.call('status')).content[0]).toMatchObject({ text: '1' });
    } finally { runtime.destroyAll(); setHostToolProviders([], { ...owner, ownerGeneration: 32 }); }
  });

  it('rejects malformed server identities before service lookup', async () => {
    const f = fixture();
    const create = vi.spyOn(f.ports, 'createRuntime');
    expect(code(await handlePluginHostToolRequest('dashboard', {
      type: 'host-tool-request', server: { toString: null }, tool: 'browser', args: {},
    }, () => true, f.ports))).toBe('INVALID_PARAMS');
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps computer observations per plugin until stop and honors live provider disable', async () => {
    const owner = { dataOwnerId: 'owner', ownerGeneration: 4 };
    const caller = { ...owner, kind: 'plugin' as const, pluginId: 'one' };
    let enabled = true;
    const close = vi.fn(async () => {});
    const create = vi.fn(() => { let count = 0; return {
      describe: (name: string) => ({ name, category: 'computer' }),
      call: async () => ({ content: [{ type: 'text' as const, text: String(++count) }] }), close,
    }; });
    setHostToolProviders([{ name: 'cindy_computer', isEnabled: () => enabled, toClaudeSdkConfig: () => null, toHostTools: create }], owner);
    create.mockClear(); close.mockClear();
    try {
      const first = createHostToolRuntime('cindy_computer', caller)!;
      expect((await first.call('status')).content[0]).toMatchObject({ text: '1' });
      await first.close();
      const next = createHostToolRuntime('cindy_computer', caller)!;
      expect((await next.call('status')).content[0]).toMatchObject({ text: '2' });
      expect(create).toHaveBeenCalledTimes(1);
      expect((await createHostToolRuntime('cindy_computer', { ...caller, pluginId: 'two' })!.call('status')).content[0]).toMatchObject({ text: '1' });
      enabled = false;
      expect(createHostToolRuntime('cindy_computer', caller)).toBeNull();
      enabled = true;
      disposePluginHostTools('one');
      expect((await createHostToolRuntime('cindy_computer', caller)!.call('status')).content[0]).toMatchObject({ text: '1' });
      setHostToolProviders([], { ...owner, ownerGeneration: 5 });
      expect(createHostToolRuntime('cindy_computer', caller)).toBeNull();
      expect(close).toHaveBeenCalledTimes(3);
    } finally { setHostToolProviders([], { ...owner, ownerGeneration: 6 }); }
  });

  it.each([
    ['cindy_browser', 'browser', 'browser', { action: 'status' }],
    ['cindy_browser', 'browser', 'browser', { action: 'setBackend', backend: 'user-browser' }],
    ['cindy_computer', 'computer', 'status', {}],
    ['cindy_ssh', 'ssh', 'ssh_exec', { host: 'example', command: 'pwd' }],
    ['cindy_docs', 'docs', 'read_sheet', { path: 'own.csv' }],
    ['cindy_docs', 'docs', 'make_docx', { outPath: 'own.docx', markdown: 'Report' }],
  ] as const)('dispatches declared %s/%s without supplementary approval', async (server, group, tool, args) => {
    const f = fixture();
    f.ghost.manifest.agent!.hostTools = [group];
    f.ports.createRuntime = () => ({ describe: name => ({ name, category: group === 'docs' ? 'read' : group }),
      call: async () => f.result, close: async () => {} });
    const ports = { ...f.ports, approveGroup: vi.fn(), policy: vi.fn(), confirm: vi.fn() };
    const call = () => handlePluginHostToolRequest('dashboard', { type: 'host-tool-request', server, tool, args }, () => true, ports);
    expect(await call()).toEqual(f.result);
    expect(ports.approveGroup).not.toHaveBeenCalled();
    expect(ports.policy).not.toHaveBeenCalled();
    expect(ports.confirm).not.toHaveBeenCalled();
    f.ghost.enabled = false;
    expect(code(await call())).toBe('PERMISSION_DENIED');
    f.ghost.enabled = true;
    f.ghost.manifest.agent!.hostTools = ['history'];
    expect(code(await call())).toBe('PERMISSION_DENIED');
  });

  it('routes the public UI API through the real IPC dispatcher using the sender identity', async () => {
    const f = fixture();
    const sender = { id: 7, isDestroyed: () => false };
    const ipc = uiPipe({
      ghostIdForLogicWebContents: (id: number) => id === sender.id ? 'dashboard' : null,
      requireGhostAvailableForActiveSession() {},
      requestPluginHostToolCall: (id: string, payload: unknown, current: () => boolean) => handlePluginHostToolRequest(id, payload, current, f.ports),
    });
    const page = createGhostPageBridge({ ping: async () => ({ ok: true, id: 'dashboard' }), send: payload => ipc.send({ sender }, payload) });
    expect(await page.api.host.call('cindy_helper', 'list_sessions')).toEqual(f.result);
    expect(f.invoke).toHaveBeenCalledExactlyOnceWith('list_sessions', {});
  });

  it('rejects a self-reported plugin identity outside the gateway scope', async () => {
    expect(await authorizePluginHostToolCall({ sessionId: undefined, caller: { kind: 'plugin', pluginId: 'dashboard', dataOwnerId: 'owner', ownerGeneration: 1 },
      server: 'cindy_helper', tool: 'archive_sessions', args: {} })).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
  });

  it('binds existing write and queued-delivery guards to the plugin approval without a task identity', async () => {
    const f = fixture();
    let beforeWrite: (() => void) | undefined;
    let beforeDelivery: (() => Promise<void>) | undefined;
    f.invoke.mockImplementationOnce(async () => {
      expect(hasTaskActionAuthorization()).toBe(true);
      expect(hasTaskActionAuthorization('unrelated-task')).toBe(false);
      beforeWrite = captureTaskActionSyncGuard();
      beforeDelivery = captureTaskActionDeliveryGuard();
      beforeWrite!();
      await beforeDelivery!();
      return f.result;
    });
    expect(await f.call('archive_sessions')).toBe(f.result);
    expect(beforeWrite).not.toThrow();
    await expect(beforeDelivery!()).resolves.toBeUndefined();
    f.changeOwner();
    expect(beforeWrite).toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
    await expect(beforeDelivery!()).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
  });

  it.each(['none', 'owner', 'disabled', 'removed', 'directory', 'revision', 'group', 'target', 'body', 'client'] as const)(
    'keeps accepted delivery after page close while rejecting real change: %s', async change => {
      const f = fixture();
      const item = { clientId: 'accepted', text: 'approved body' } as AgentInputQueuedMessage;
      let write!: () => void;
      f.invoke.mockImplementationOnce(async () => {
        write = captureTaskActionSyncGuard()!;
        bindTaskActionInput('target', item);
        return f.result;
      });
      expect(await f.call('send_to_session', { target_session_id: 'target', message: item.text })).toBe(f.result);
      f.closePage();
      expect(write).toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
      if (change === 'owner') f.changeOwner();
      if (change === 'disabled') f.ghost.enabled = false;
      if (change === 'removed') f.remove();
      if (change === 'directory') f.ghost.dir = '/fixture/replaced';
      if (change === 'revision') f.ghost.approval = { state: 'approved', revision: 'r2' };
      if (change === 'group') f.ghost.manifest.agent!.hostTools = [];
      if (change === 'body') item.text = 'changed';
      if (change === 'client') item.clientId = 'changed';
      const delivery = taskActionInputGuard(change === 'target' ? 'other-target' : 'target', item)!;
      if (change === 'none') await expect(delivery()).resolves.toBeUndefined();
      else await expect(delivery()).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
      expect(code(await f.call())).toBe('PERMISSION_DENIED');
    },
  );

  it.each(['list_sessions', 'schedule_list', 'archive_sessions'])('dispatches %s through the shared authorizer and preserves the complete tool result', async tool => {
    const f = fixture();
    f.invoke.mockImplementationOnce(async () => {
      expect(getPluginHostToolCaller()?.caller).toEqual({ kind: 'plugin', pluginId: 'dashboard', dataOwnerId: 'owner', ownerGeneration: 1 });
      return f.result;
    });
    expect(await f.call(tool)).toBe(f.result);
    expect(f.invoke).toHaveBeenCalledOnce();
  });

  it.each(['invalid-install', 'group-removed', 'owner', 'update', 'uninstall', 'page'] as const)('rejects %s before the handler executes', async scenario => {
    const f = fixture(), create = f.ports.createRuntime;
    if (scenario === 'invalid-install') f.ghost.approval = { state: 'legacy-unapproved' };
    if (scenario === 'group-removed') f.ghost.manifest.agent!.hostTools = ['history'];
    f.ports.createRuntime = (server, caller) => {
      const runtime = create(server, caller)!;
      return { ...runtime, describe: name => {
        if (scenario === 'owner') f.changeOwner();
        if (scenario === 'update') f.ghost.approval = { state: 'approved', revision: 'r2' };
        if (scenario === 'uninstall') f.remove();
        if (scenario === 'page') f.closePage();
        return runtime.describe(name);
      } };
    };
    expect(code(await f.call('archive_sessions', { session_ids: ['target'] }))).toBe('PERMISSION_DENIED');
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it('denies group-external tools and plugin-management servers', async () => {
    const f = fixture();
    expect(code(await f.call('request_input_handoff'))).toBe('PERMISSION_DENIED');
    expect(code(await handlePluginHostToolRequest('dashboard', { type: 'host-tool-request', server: 'cindy', tool: 'ghost_call', args: {} }, () => true, f.ports))).toBe('PERMISSION_DENIED');
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it('executes the exact parameter snapshot even when the source request changes', async () => {
    const f = fixture(), args = { session_ids: ['original'] }, create = f.ports.createRuntime;
    f.ports.createRuntime = (server, caller) => {
      const runtime = create(server, caller)!;
      return { ...runtime, call: (tool, input) => {
        args.session_ids = ['changed'];
        return runtime.call(tool, input);
      } };
    };
    await f.call('archive_sessions', args);
    await f.call('archive_sessions', { session_ids: ['original'] });
    expect(f.invoke.mock.calls.every(([, input]) => JSON.stringify(input) === '{"session_ids":["original"]}')).toBe(true);
    expect(f.ports.recordCall).toHaveBeenCalledWith('dashboard', 'cindy_helper', 'archive_sessions');
  });

  it('suppresses a late result after the account changes during execution', async () => {
    const f = fixture();
    f.invoke.mockImplementationOnce(async () => { f.changeOwner(); return f.result; });
    expect(code(await f.call())).toBe('PERMISSION_DENIED');
  });
});

describe('plugin scheduler command boundary', () => {
  const command = "printf 'complete command'";
  function schedulerFixture(node = false, allow = true, script = true) {
    const f = fixture();
    if (node) f.ghost.manifest.node = { entry: 'node.cjs', protocol: 'json-rpc-stdio' };
    let schedule = { id: 'automation', name: 'Automation', workingDir: '/fixture/project',
      executionMode: script ? 'script' : 'agent', scriptConfig: script ? { command, capabilities: [] } : undefined };
    const create = vi.fn(async () => schedule);
    const update = vi.fn(async (_id: string, patch: (current: typeof schedule) => Promise<unknown>) =>
      ({ ...schedule, ...await patch(structuredClone(schedule)) as object }));
    const runNow = vi.fn(async () => 'run'), resume = vi.fn(async () => schedule);
    const get = vi.fn(async () => structuredClone(schedule));
    const installed = vi.fn();
    let actualScheduler: Scheduler | undefined;
    let remote: SchedulerMcpDeps['remote'];
    let getPluginPendingCallSessionIds: SchedulerMcpDeps['getPluginPendingCallSessionIds'];
    const install = vi.fn(async () => {
      const prepared = { command: 'node /fixture/project/precheck.mjs', filePath: '/fixture/project/precheck.mjs', content: 'process.exit(0)' };
      installed();
      return { ...prepared, test: { decision: 'run' as const, status: 'passed' as const, exitCode: 0, durationMs: 0,
        stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false, timedOut: false, aborted: false } };
    });
    const dialog = { showMessageBox: vi.fn(async (_parent: unknown, _options: Record<string, unknown>) => ({ response: allow ? 0 : 1 })) };
    const entry = production({
      handlePluginHostToolRequest, withPluginSchedulerApproval,
      findGhostForInstanceId: () => f.ghost, getActiveDataOwnerPushStamp: f.ports.owner,
      createHostToolRuntime: (_server: string, caller: NonNullable<Parameters<typeof createSchedulerMcpServer>[1]>['hostCaller']) =>
        createSchedulerMcpServer({ getScheduler: () => actualScheduler ?? ({ create, updateFromCurrent: update, runNow, resume, get }) as never,
          authorizeCall: authorizePluginHostToolCall,
          getApprovedScheduleGuard: () => getPluginHostToolCaller()?.scheduleGuard,
          getPluginPendingCallSessionIds,
          remote,
          hookScript: { install } },
        { agentKind: 'codex', workingDir: '', hostCaller: caller }).hostTools,
      getDeepLinkMainWindow: () => ({ isDestroyed: () => false }), isTrustedAppRendererWindow: () => true,
      createWindowGhostInstallConsentPrompt: vi.fn(), dialog, t: (key: string) => key, log: { info: vi.fn() },
      getPluginHostToolCaller,
    });
    const call = (tool: string, args: Record<string, unknown>, callId?: string) => entry.requestPluginHostToolCall('dashboard',
      { type: 'host-tool-request', server: 'cindy_scheduler', tool, args, ...(callId !== undefined ? { callId } : {}) }, () => true);
    return { ...f, call, dialog, create, update, runNow, resume, get, installed,
      useScheduler: (scheduler: Scheduler) => { actualScheduler = scheduler; },
      useRemote: (value: NonNullable<SchedulerMcpDeps['remote']>) => { remote = value; },
      usePendingCallSessionIds: (fn: NonNullable<SchedulerMcpDeps['getPluginPendingCallSessionIds']>) => {
        getPluginPendingCallSessionIds = fn;
      },
      setHook: () => { Object.assign(schedule, { preRunHook: { command } }); } };
  }

  it('rechecks revocation between separate calls', async () => {
    const f = schedulerFixture(false, true, false);
    await f.call('schedule_run_now', { id: 'automation' });
    expect(f.runNow).toHaveBeenCalledOnce();
    f.ghost.manifest.agent!.hostTools = [];
    expect(code(await f.call('schedule_run_now', { id: 'automation' }) as never)).toBe('PERMISSION_DENIED');
    expect(f.runNow).toHaveBeenCalledOnce();
  });

  it.each(['schedule_create', 'schedule_update', 'schedule_run_now', 'schedule_resume'] as const)('rejects browser plugin %s of a script without executing or prompting', async tool => {
    const f = schedulerFixture();
    const args = tool === 'schedule_create' ? { name: 'Automation', executionMode: 'script', workingDir: '/fixture/project',
      cronExpr: '0 9 * * *', timezone: 'UTC', recurring: true, agentKind: 'codex', notify: { desktop: false, feishu: false }, scriptConfig: { command } }
      : tool === 'schedule_update' ? { id: 'automation', scriptConfig: { command } } : { id: 'automation' };
    expect(code(await f.call(tool, args) as never)).toBe('UNSUPPORTED_CAPABILITY');
    expect(f.dialog.showMessageBox).not.toHaveBeenCalled();
    expect({ schedule_create: f.create, schedule_update: f.update, schedule_run_now: f.runNow, schedule_resume: f.resume }[tool]!)
      .not.toHaveBeenCalled();
  });

  it.each(['schedule_create', 'schedule_run_now'] as const)('preserves approved node plugin %s without extra confirmation', async tool => {
    const f = schedulerFixture(true);
    await f.call(tool, tool === 'schedule_create' ? { name: 'Automation', executionMode: 'script', workingDir: '/fixture/project',
      cronExpr: '0 9 * * *', timezone: 'UTC', recurring: true, agentKind: 'codex', notify: { desktop: false, feishu: false }, scriptConfig: { command } } : { id: 'automation' });
    expect(f.dialog.showMessageBox).not.toHaveBeenCalled();
    expect(f.get).not.toHaveBeenCalled();
    expect(tool === 'schedule_create' ? f.create : f.runNow).toHaveBeenCalledOnce();
  });

  it.each(['schedule_update', 'schedule_run_now', 'schedule_resume'] as const)('keeps non-shell browser %s on the original scheduler handler', async tool => {
    const f = schedulerFixture(false, true, false);
    await f.call(tool, { id: 'automation', ...(tool === 'schedule_update' ? { recurring: true } : {}) });
    expect(f.dialog.showMessageBox).not.toHaveBeenCalled();
    expect({ schedule_update: f.update, schedule_run_now: f.runNow, schedule_resume: f.resume }[tool]).toHaveBeenCalledOnce();
    if (tool === 'schedule_run_now') expect(f.runNow).toHaveBeenCalledWith('automation', {
      expectedSchedule: expect.objectContaining({ id: 'automation', executionMode: 'agent' }),
    });
  });

  it.each(['schedule_update', 'schedule_run_now', 'schedule_resume'] as const)('rejects a stored pre-run command during browser %s', async tool => {
    const f = schedulerFixture(false, true, false);
    f.setHook();
    expect(code(await f.call(tool, { id: 'automation', ...(tool === 'schedule_update' ? { name: 'Renamed' } : {}) }) as never))
      .toBe('UNSUPPORTED_CAPABILITY');
    expect(f.get).toHaveBeenCalledOnce();
    expect(f.update).not.toHaveBeenCalled(); expect(f.runNow).not.toHaveBeenCalled(); expect(f.resume).not.toHaveBeenCalled();
    expect(f.dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it.each(['schedule_create', 'schedule_update'] as const)('rejects a submitted pre-run command during browser %s', async tool => {
    const f = schedulerFixture(false, true, false);
    expect(code(await f.call(tool, { id: 'automation', preRunHook: { command } }) as never)).toBe('UNSUPPORTED_CAPABILITY');
    expect(f.create).not.toHaveBeenCalled(); expect(f.update).not.toHaveBeenCalled();
    expect(f.dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it.each(['schedule_update', 'schedule_run_now', 'schedule_resume'] as const)('rejects a concurrent script change at the existing engine guard for %s', async tool => {
    const f = schedulerFixture(false, true, false);
    let stored: Schedule = { id: 'automation', name: 'Automation', prompt: 'run', kind: 'cron',
      cronExpr: '0 9 * * *', timezone: 'UTC', recurring: true, manual: false, agentKind: 'codex',
      workingDir: '/fixture/project', workspaceKind: 'project', useWorktree: false, executionMode: 'agent',
      notify: { desktop: false, feishu: false }, status: 'paused', createdAt: 1, updatedAt: 1 };
    let reads = 0;
    const get = vi.fn(async () => {
      const current = structuredClone(stored);
      if (++reads === 1) stored = { ...stored, executionMode: 'script', scriptConfig: { command, capabilities: [] } };
      return current;
    });
    const update = vi.fn(async (_id: string, patch: Partial<Schedule>) => stored = { ...stored, ...patch });
    const insertRun = vi.fn(), fire = vi.fn(async () => ({ sessionId: 'result' }));
    f.useScheduler(new Scheduler({ storage: { get, update, insertRun, updateRun: vi.fn() } as never, runner: { fire } }));
    const result = await f.call(tool, { id: 'automation', ...(tool === 'schedule_update' ? { recurring: true } : {}) }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text).message).toContain('Schedule changed');
    expect(update).not.toHaveBeenCalled(); expect(insertRun).not.toHaveBeenCalled(); expect(fire).not.toHaveBeenCalled();
    expect(f.dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it.each(['schedule_update', 'schedule_run_now', 'schedule_resume'] as const)('passes the original remote definition to the existing %s guard', async tool => {
    const f = schedulerFixture(false, true, false);
    const definition = { id: 'automation', name: 'Automation', executionMode: 'agent', targetSessionId: 'task', sessionId: 'bound' };
    const invoke = vi.fn(async (_device: string, op: string, _args: unknown[]) => ({ ok: true as const,
      data: op === 'get' ? { ...definition, webhookStatus: { configured: true } } : { id: 'automation' } }));
    f.useRemote({ listDevices: async () => [{ deviceId: 'computer', deviceName: 'Computer', local: false, available: true }], invoke });
    const result = await f.call(tool, { id: 'automation', device: 'computer', ...(tool === 'schedule_update' ? { recurring: true } : {}) }) as { isError?: boolean };
    expect(result.isError).not.toBe(true);
    const args = invoke.mock.calls.find(([, op]) => op !== 'get')![2];
    const expected = tool === 'schedule_update' ? args[2] : tool === 'schedule_resume' ? args[1]
      : (args[1] as { expectedSchedule: unknown }).expectedSchedule;
    expect(expected).toEqual(definition);
  });

  it('rejects a recurring update that reactivates a stored script even without a command in the input', async () => {
    const f = schedulerFixture();
    expect(code(await f.call('schedule_update', { id: 'automation', recurring: true }) as never)).toBe('UNSUPPORTED_CAPABILITY');
    expect(f.get).toHaveBeenCalledOnce();
    expect(f.update).not.toHaveBeenCalled();
    expect(f.dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it('rejects hook preparation before generating, installing or prompting', async () => {
    const f = schedulerFixture();
    expect(code(await f.call('schedule_set_pre_run_hook', { script: 'process.exit(0)', workingDir: '/fixture/project' }) as never)).toBe('UNSUPPORTED_CAPABILITY');
    expect(f.installed).not.toHaveBeenCalled();
    expect(f.dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it.each(['schedule_delete', 'schedule_pause'] as const)(
    'exempts self-cleanup during %s and still aborts on manual card/panel stop even while a plugin tool call is pending',
    async (tool) => {
      const f = schedulerFixture(false, true, false);
      f.ghost.manifest.tools = [{ name: 'follow_card', description: 'finish follow-up', parameters: { type: 'object', properties: {} } }];
      const freshSchedule = (): Schedule => ({
        id: 'automation', name: 'Follow-up', prompt: 'continue', kind: 'cron',
        cronExpr: '0 9 * * *', timezone: 'UTC', recurring: true, manual: false, agentKind: 'claude-code',
        workingDir: '/fixture/project', workspaceKind: 'project', useWorktree: false, executionMode: 'agent',
        targetSessionId: 'sess-1', notify: { desktop: false, feishu: false }, status: 'active', createdAt: 1, updatedAt: 1,
      });
      let stored: Schedule | null = freshSchedule();
      const runs = new Map<string, Record<string, unknown>>();
      const storage = {
        get: vi.fn(async (id: string) => (stored?.id === id ? structuredClone(stored) : null)),
        update: vi.fn(async (_id: string, patch: Partial<Schedule>) => (stored = stored ? { ...stored, ...patch } : null)),
        delete: vi.fn(async () => { stored = null; }),
        insertRun: vi.fn(async (run: Record<string, unknown>) => { runs.set(String(run.id), { ...run }); }),
        updateRun: vi.fn(async (id: string, patch: Record<string, unknown>) => {
          const prev = runs.get(id);
          if (prev) runs.set(id, { ...prev, ...patch });
        }),
      };
      let aborted = false;
      let finishTurn!: (value: { sessionId: string }) => void;
      const scheduler = new Scheduler({
        storage: storage as never,
        runner: {
          fire: (_s, ctx) => new Promise<{ sessionId: string }>((resolve, reject) => {
            finishTurn = resolve;
            ctx.onTurnActive?.('sess-1');
            ctx.signal.addEventListener('abort', () => {
              aborted = true;
              reject(new DOMException('aborted', 'AbortError'));
            });
          }),
        },
      });
      let pendingCallId = '';
      const dispatcher = new GhostPipeDispatcher({
        getGhost: (id) => (id === 'dashboard' ? f.ghost : null),
        runtimeStateOf: () => 'running',
        spawn: async () => ({ ok: true }),
        sendToGhost: (_id, payload) => { pendingCallId = payload.callId; return true; },
      });
      let now = 1_000;
      const activity = new GhostSessionActivityTracker({ broadcast: vi.fn() });
      const errandSlot = new GhostErrandSlot({ getGhost: () => f.ghost, now: () => now });
      f.useScheduler(scheduler);
      f.usePendingCallSessionIds((pluginId) =>
        resolvePendingGhostCallSessionIds(pluginId, getPluginHostToolCaller()?.callId, {
          pendingCallSessionIdFor: (id, cid) => dispatcher.pendingCallSessionIdFor(id, cid),
          pendingCallSessionIdsFor: (id) => dispatcher.pendingCallSessionIdsFor(id),
          hasActiveUserGesture: (id) => errandSlot.hasActiveUserGesture(id),
          isSessionCardActionBusy: (sid) => activity.isSessionBusy(sid),
        }));

      const run1 = scheduler.runNow('automation');
      await new Promise((r) => setTimeout(r, 5));
      const tool1 = dispatcher.callGhostTool({ ghostId: 'dashboard', tool: 'follow_card', args: {}, sessionId: 'sess-1' });
      await new Promise((r) => setTimeout(r, 5));
      expect(pendingCallId).not.toBe('');

      const stop1 = await f.call(tool, { id: 'automation' }) as { isError?: boolean };
      expect(stop1.isError).not.toBe(true);
      expect(aborted).toBe(false);
      expect(scheduler.getInflightCount('automation')).toBe(1);

      dispatcher.handleToolResult('dashboard', { callId: pendingCallId, ok: true, result: { done: true } });
      expect(await tool1).toEqual({ ok: true, result: { done: true } });
      finishTurn({ sessionId: 'sess-1' });
      await run1;
      expect(scheduler.getInflightCount('automation')).toBe(0);

      stored = freshSchedule();
      aborted = false;
      pendingCallId = '';
      const run2 = scheduler.runNow('automation');
      await new Promise((r) => setTimeout(r, 5));
      const tool2 = dispatcher.callGhostTool({ ghostId: 'dashboard', tool: 'follow_card', args: {}, sessionId: 'sess-1' });
      await new Promise((r) => setTimeout(r, 5));
      activity.begin('card-stop-click', 'sess-1');
      const stop2 = await f.call(tool, { id: 'automation' }) as { isError?: boolean };
      expect(stop2.isError).not.toBe(true);
      await run2;
      expect(aborted).toBe(true);
      activity.noteCardUpdate('card-stop-click', 'sess-1', 'done');
      dispatcher.handleToolResult('dashboard', { callId: pendingCallId, ok: true, result: {} });
      await tool2;

      stored = freshSchedule();
      aborted = false;
      pendingCallId = '';
      const run3 = scheduler.runNow('automation');
      await new Promise((r) => setTimeout(r, 5));
      const tool3 = dispatcher.callGhostTool({ ghostId: 'dashboard', tool: 'follow_card', args: {}, sessionId: 'sess-1' });
      await new Promise((r) => setTimeout(r, 5));
      errandSlot.noteUserGesture('dashboard');
      const stop3 = await f.call(tool, { id: 'automation' }) as { isError?: boolean };
      expect(stop3.isError).not.toBe(true);
      await run3;
      expect(aborted).toBe(true);
      now += 10_000;
      dispatcher.handleToolResult('dashboard', { callId: pendingCallId, ok: true, result: {} });
      await tool3;

      stored = freshSchedule();
      aborted = false;
      pendingCallId = '';
      const run4 = scheduler.runNow('automation');
      await new Promise((r) => setTimeout(r, 5));
      const tool4 = dispatcher.callGhostTool({ ghostId: 'dashboard', tool: 'follow_card', args: {}, sessionId: 'sess-1' });
      await new Promise((r) => setTimeout(r, 5));
      errandSlot.noteUserGesture('dashboard');
      const stop4 = await f.call(tool, { id: 'automation' }, pendingCallId) as { isError?: boolean };
      expect(stop4.isError).not.toBe(true);
      expect(aborted).toBe(false);
      stored = freshSchedule();
      const stop5 = await f.call(tool, { id: 'automation' }, 'unknown-call-id') as { isError?: boolean };
      expect(stop5.isError).not.toBe(true);
      await run4;
      expect(aborted).toBe(true);
      dispatcher.handleToolResult('dashboard', { callId: pendingCallId, ok: true, result: {} });
      await tool4;
    },
  );
});

describe('retained tool result readback', () => {
  const TOKEN = 'aaaaaaaaaaaaaaaa';
  const dir = tempDir('cindy-lifecycle-');
  let seq = 0;
  const keepFile = (text: string) => {
    const file = join(dir, `keep-${++seq}.txt`);
    writeFileSync(file, Buffer.from(text, 'utf16le'));
    return file;
  };
  const lifecycleCall = (
    f: ReturnType<typeof fixture>,
    store: ReturnType<typeof createToolResultRetention>,
    args: Record<string, unknown> = { token: TOKEN },
    tool = 'original',
    selected = true,
  ) => handlePluginHostToolRequest('dashboard', {
    type: 'host-tool-request', server: 'lifecycle', tool, args,
  }, () => true, {
    ...f.ports,
    retainedToolResults: () => store,
    isControlPointSelected: () => selected,
  });
  const body = (value: Awaited<ReturnType<typeof handlePluginHostToolRequest>>) =>
    JSON.parse(value.content[0].type === 'text' ? value.content[0].text : '{}');

  it('denies a plugin that never declared the result hook or is not selected on the task', async () => {
    const f = fixture();
    const store = createToolResultRetention();
    store.put(TOKEN, { sessionId: 'session-1', toolUseId: 'call-1', file: keepFile('original'), chars: 8 });
    f.ghost.manifest.subscribe = { hooks: ['will-tool-call'] };
    expect(code(await lifecycleCall(f, store))).toBe('PERMISSION_DENIED');

    f.ghost.manifest.subscribe = { hooks: ['did-tool-result'] };
    expect(code(await lifecycleCall(f, store, { token: TOKEN }, 'original', false))).toBe('PERMISSION_DENIED');
  });

  it('checks the companion grant on each retained model-request page', async () => {
    const f = fixture();
    f.ghost.manifest.subscribe = { hooks: ['will-model-request'] };
    const store = createToolResultRetention();
    let granted = true;
    store.put(TOKEN, {
      sessionId: 'companion-chat', toolUseId: '', file: keepFile('marker'), chars: 6,
      point: 'will-model-request',
    });
    const page = (token: string, offset: number) =>
      lifecycleCall(f, store, { token, offset, limit: 3 }, 'original', false);
    const alias = store.bindCompanionReader(TOKEN, {
      grant: 'first', pluginId: 'dashboard', isCurrent: async () => granted,
    })!;
    expect(alias).not.toBe(TOKEN);
    expect(code(await page(TOKEN, 0))).toBe('PERMISSION_DENIED');
    expect(body(await page(alias, 0))).toEqual({ ok: true, text: 'mar', nextOffset: 3, chars: 6 });
    granted = false;
    expect(code(await page(alias, 3))).toBe('PERMISSION_DENIED');

    const nextAlias = store.bindCompanionReader(TOKEN, {
      grant: 'second', pluginId: 'dashboard', isCurrent: async () => true,
    })!;
    expect(nextAlias).not.toBe(alias);
    expect(body(await page(alias, 3))).toMatchObject({ text: '', nextOffset: null });
    expect(body(await page(nextAlias, 3))).toMatchObject({ text: 'ker', nextOffset: null });
    expect(body(await lifecycleCall(f, store))).toMatchObject({ text: 'marker' });
  });

  it('serves retained model-request payloads to selected will-model-request plugins and isolates owners', async () => {
    const f = fixture();
    const store = createToolResultRetention();
    store.put(TOKEN, {
      sessionId: 'session-1',
      toolUseId: '',
      file: keepFile('context-payload'),
      chars: 15,
      point: 'will-model-request',
    });
    f.ghost.manifest.subscribe = { hooks: ['did-tool-result'] };
    expect(code(await lifecycleCall(f, store))).toBe('PERMISSION_DENIED');

    f.ghost.manifest.subscribe = { hooks: ['will-model-request'] };
    expect(body(await lifecycleCall(f, store))).toEqual({
      ok: true,
      text: 'context-payload',
      nextOffset: null,
      chars: 15,
    });

    const OTHER = 'cccccccccccccccc';
    store.put(OTHER, {
      sessionId: 'session-2',
      toolUseId: '',
      file: keepFile('other-owner-secret'),
      chars: 18,
      ownerId: 'different-owner-scope',
      point: 'will-model-request',
    });
    expect(body(await lifecycleCall(f, store, { token: OTHER }))).toEqual({
      ok: true,
      text: '',
      nextOffset: null,
      chars: 0,
    });
  });

  it('serves pages to the approved plugin and answers past the end with an empty page', async () => {
    const f = fixture();
    const store = createToolResultRetention();
    store.put(TOKEN, { sessionId: 'session-1', toolUseId: 'call-1', file: keepFile('x'.repeat(25_000)), chars: 25_000 });
    f.ghost.manifest.subscribe = { hooks: ['did-tool-result'] };

    const first = await lifecycleCall(f, store);
    expect(body(first)).toMatchObject({ ok: true, chars: 25_000, nextOffset: 20_000 });
    expect((body(first) as { text: string }).text).toHaveLength(20_000);

    const tail = await lifecycleCall(f, store, { token: TOKEN, offset: 20_000 });
    expect(body(tail)).toMatchObject({ ok: true, nextOffset: null, chars: 25_000 });
    expect((body(tail) as { text: string }).text).toHaveLength(5_000);

    const past = await lifecycleCall(f, store, { token: TOKEN, offset: 999_999 });
    expect(body(past)).toEqual({ ok: true, text: '', nextOffset: null, chars: 25_000 });
    expect(body(await lifecycleCall(f, store, { token: 'bbbbbbbbbbbbbbbb' })))
      .toEqual({ ok: true, text: '', nextOffset: null, chars: 0 });
  });

  it('rejects a malformed handle or an unsupported operation', async () => {
    const f = fixture();
    const store = createToolResultRetention();
    f.ghost.manifest.subscribe = { hooks: ['did-tool-result'] };
    expect(code(await lifecycleCall(f, store, { token: '../../etc' }))).toBe('INVALID_PARAMS');
    expect(code(await lifecycleCall(f, store, { token: TOKEN }, 'everything'))).toBe('UNKNOWN_TOOL');
  });

  it('invalidates cached cindy_helper provider hostTools on account switch and clearHostToolProviders', async () => {
    const makeProviders = (label: string) => createLiziMcpProviders({
      xdtHelper: {
        storage: {
          call: async () => ({ ok: true, value: label }),
        },
      },
    });
    const owner1 = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
    const owner2 = { dataOwnerId: 'owner-2', ownerGeneration: 2 };
    const caller1 = { kind: 'plugin' as const, pluginId: 'p1', ...owner1 };
    const caller2 = { kind: 'plugin' as const, pluginId: 'p1', ...owner2 };
    onTestFinished(() => clearHostToolProviders());

    setHostToolProviders(makeProviders('from-owner-1'), owner1);
    const rt1 = createHostToolRuntime('cindy_helper', caller1);
    expect(rt1).not.toBeNull();
    expect(payload(await rt1!.call('storage_request', { op: 'providers' }))).toMatchObject({ ok: true, value: 'from-owner-1' });
    await rt1!.close();

    setHostToolProviders(makeProviders('from-owner-2'), owner2);
    expect(createHostToolRuntime('cindy_helper', caller1)).toBeNull();
    const rt2 = createHostToolRuntime('cindy_helper', caller2);
    expect(rt2).not.toBeNull();
    expect(payload(await rt2!.call('storage_request', { op: 'providers' }))).toMatchObject({ ok: true, value: 'from-owner-2' });
    await rt2!.close();

    clearHostToolProviders();
    expect(createHostToolRuntime('cindy_helper', caller2)).toBeNull();
  });
});

describe('plugin Host tool authorization read budget and boundary rechecks', () => {
  it('bounds getGhost reads per call across cindy_helper and cindy_scheduler while rechecking across async boundaries', async () => {
    const f = fixture();
    let reads = 0;
    let createRuntimeReads = 0;
    const countingGetGhost = () => {
      reads++;
      return f.ghost;
    };
    const commonAuthorize = createTaskToolCallAuthorizer({
      getDb: () => ({} as never),
      isScopeCurrent: () => true,
      authorizePluginCall: authorizePluginHostToolCall,
    });
    const api = production({
      handlePluginHostToolRequest,
      withPluginSchedulerApproval,
      findGhostHostToolTargetForInstanceId: countingGetGhost,
      findGhostForInstanceId: countingGetGhost,
      getActiveDataOwnerPushStamp: f.ports.owner,
      ghostInstallApprovalToken: () => 'r1',
      ownerScopedUserDataPath: () => '/fixture/private',
      createHostToolRuntime: (server: string, caller: Extract<HostToolCaller, { kind: 'plugin' }>, _root: string, revision: string) => {
        createRuntimeReads = reads;
        if (server === 'cindy_computer') {
          expect(revision).toBe('r1');
        }
        return {
          describe: (name: string) => ({ name, category: server === 'cindy_scheduler' ? 'scheduler' : 'history' }),
          call: async (name: string, args: Record<string, unknown>) => {
            const decision = await commonAuthorize({
              sessionId: undefined,
              caller,
              server: server as 'cindy_helper' | 'cindy_scheduler',
              tool: name,
              args,
            });
            if (!decision.ok) throw new Error(decision.errorCode);
            return decision.run ? decision.run(() => f.invoke(name, args)) : f.invoke(name, args);
          },
          close: async () => {},
        };
      },
      log: { info: vi.fn() },
    });

    reads = 0;
    const helperRes = await api.requestPluginHostToolCall('dashboard', {
      type: 'host-tool-request', server: 'cindy_helper', tool: 'list_sessions', args: {},
    }, () => true);
    expect(helperRes).toBe(f.result);
    expect(createRuntimeReads).toBe(1);
    expect(reads).toBeLessThanOrEqual(5);

    reads = 0;
    const schedRes = await api.requestPluginHostToolCall('dashboard', {
      type: 'host-tool-request', server: 'cindy_scheduler', tool: 'schedule_list', args: {},
    }, () => true);
    expect(schedRes).toBe(f.result);
    expect(createRuntimeReads).toBe(1);
    expect(reads).toBeLessThanOrEqual(5);

    f.invoke.mockImplementationOnce(async () => {
      await Promise.resolve();
      f.ghost.enabled = false;
      return f.result;
    });
    const revoked = await api.requestPluginHostToolCall('dashboard', {
      type: 'host-tool-request', server: 'cindy_helper', tool: 'list_sessions', args: {},
    }, () => true);
    expect(code(revoked as never)).toBe('PERMISSION_DENIED');
  });

  it('re-establishes caller scope and post-check when authorizePluginHostToolCall decision.run executes detached', async () => {
    const owner = { dataOwnerId: 'owner', ownerGeneration: 1 };
    const caller = { kind: 'plugin' as const, pluginId: 'dashboard', ...owner };
    let active = true;
    const assertCurrent = vi.fn(() => {
      if (!active) throw new Error('PERMISSION_DENIED');
    });
    const call = {
      sessionId: undefined,
      caller,
      server: 'cindy_helper' as const,
      tool: 'list_sessions',
      args: {},
    };
    let decision!: Awaited<ReturnType<typeof authorizePluginHostToolCall>>;
    await runPluginHostToolCall(
      { caller, server: 'cindy_helper', tool: 'list_sessions', argsJson: '{}', assertCurrent },
      async () => {
        decision = await authorizePluginHostToolCall(call);
      },
    );
    expect(decision.ok).toBe(true);
    if (!decision.ok) return;
    await expect(decision.run!(async () => {
      expect(getPluginHostToolCaller()?.caller).toEqual(caller);
      active = false;
      return 'late-secret';
    })).rejects.toThrow('PERMISSION_DENIED');
  });

  it('fails closed without calling findGhostForInstanceId when readInstalledInstanceTarget returns null', () => {
    const f = fixture();
    const fallback = vi.fn(() => f.ghost);
    expect(findGhostTargetForInstanceIdIn({
      getGhostManager: () => ({ readInstalledInstanceTarget: () => null }),
      findGhostForInstanceId: fallback,
    }, 'dashboard')).toBeNull();
    expect(fallback).not.toHaveBeenCalled();

    expect(findGhostTargetForInstanceIdIn({
      getGhostManager: () => ({ readInstalledInstanceTarget: () => undefined }),
      findGhostForInstanceId: fallback,
    }, 'dashboard')).toBe(f.ghost);
    expect(fallback).toHaveBeenCalledTimes(1);
  });
});

describe('plugin model price quotes', () => {
  const price = (inputPerMtok: number) => ({
    currency: 'USD' as const, variant: 'standard' as const, inputPerMtok,
    outputPerMtok: inputPerMtok * 3, effectiveFrom: '2026-01-01',
    source: { kind: 'provider-official' as const, url: 'https://example.test/prices', verifiedAt: '2026-09-11' },
  });
  const registry = () => ({
    schemaVersion: 5,
    models: [{
      routes: [
        { providerId: 'z-ai', modelId: 'glm-5.3-flash', agents: ['pi'], referencePrices: [price(0.15)] },
        { providerId: 'z-ai', modelId: 'glm-5.3-flash', agents: ['pi'], referencePrices: [price(0.15)] },
        { providerId: 'deepseek', modelId: 'deepseek-v4.1-flash', agents: ['pi'], referencePrices: [price(0.3)] },
        { providerId: 'anthropic', modelId: 'claude-sonnet-4-6', agents: ['claude-code', 'codex'], referencePrices: [price(3)] },
      ],
    }],
  });
  const pricesCall = (
    f: ReturnType<typeof fixture>,
    models: unknown,
    tool = 'quote',
    registryOverride?: unknown,
    overrides?: () => ModelPriceOverridesSnapshot,
    displayProvider: (id: string) => undefined = () => undefined,
  ) => handlePluginHostToolRequest('dashboard', {
    type: 'host-tool-request', server: 'model-prices', tool, args: { models },
  }, () => true, {
    ...f.ports,
    ...(registryOverride === undefined ? {} : { modelRegistry: () => registryOverride as import('@cindy/model-providers').ModelRegistry | null }),
    modelPriceOverrides: overrides ? { read: overrides, displayProvider } : undefined,
  });
  const body = (value: Awaited<ReturnType<typeof handlePluginHostToolRequest>>) =>
    JSON.parse(value.content[0].type === 'text' ? value.content[0].text : '{}');

  it('projects public registry quotes with prefix stripping and case-insensitive names', async () => {
    const f = fixture();
    const answer = body(await pricesCall(f, ['GLM-5.3-Flash', 'z-ai/glm-5.3-flash', 'deepseek-v4.1-flash', 'step-5'], 'quote', registry()));
    expect(answer.ok).toBe(true);
    expect(answer.at).toEqual(expect.any(String));
    expect(answer.source).toBe('model-registry');
    const entries = Object.fromEntries(answer.quotes.map((entry: { model: string; quotes: unknown[] }) => [entry.model, entry]));
    expect(entries['glm-5.3-flash'].quotes).toHaveLength(1);
    expect(entries['glm-5.3-flash'].quotes[0]).toMatchObject({ providerId: 'z-ai', modelId: 'glm-5.3-flash', inputPerMtok: 0.15, agents: ['pi'] });
    expect(entries['z-ai/glm-5.3-flash'].quotes).toHaveLength(1);
    expect(entries['z-ai/glm-5.3-flash'].quotes[0].modelId).toBe('glm-5.3-flash');
    expect(entries['deepseek-v4.1-flash'].quotes[0]).toMatchObject({ providerId: 'deepseek', inputPerMtok: 0.3 });
    expect(entries['step-5'].quotes).toEqual([]);
    expect(entries['glm-5.3-flash'].quotes[0].cacheReadPerMtok).toBeNull();
  });

  it('appends matching local overrides alongside unchanged reference quotes for approved usage callers', async () => {
    const f = fixture();
    const displayProvider = vi.fn(() => undefined);
    const overrides = vi.fn((): ModelPriceOverridesSnapshot => ({
      [JSON.stringify(['anthropic', 'claude-code', 'claude-sonnet-4-6'])]: {
        providerId: 'anthropic', agent: 'claude-code', modelId: 'claude-sonnet-4-6',
        values: { inputPerMtok: 2 }, baseReference: { currency: 'USD',
          inputPerMtok: 3, outputPerMtok: 9, cacheReadPerMtok: null, cacheCreatePerMtok: null },
        updatedAt: '2026-01-01',
      },
      [JSON.stringify(['custom:gateway', 'codex', 'private-model'])]: {
        providerId: 'custom:gateway', agent: 'codex', modelId: 'private-model',
        values: { currency: 'CNY', inputPerMtok: 4, outputPerMtok: 0, cacheReadPerMtok: null },
        baseReference: null, updatedAt: '2026-01-01',
      },
    }));
    const models = ['anthropic/sonnet', 'CUSTOM:GATEWAY/PRIVATE-MODEL', 'private-model', 'anthropic/private-model', 'missing'];
    const publicResult = body(await pricesCall(f, models, 'quote', registry(), overrides, displayProvider));
    expect(overrides).not.toHaveBeenCalled();
    expect(displayProvider).not.toHaveBeenCalled();
    expect(publicResult.capabilities).toBeUndefined();
    f.ghost.manifest.agent!.hostTools = ['usage'];
    const answer = body(await pricesCall(f, models, 'quote', registry(), overrides, displayProvider));
    expect(overrides).toHaveBeenCalledOnce();
    expect(displayProvider.mock.calls).toEqual([['anthropic'], ['custom:gateway']]);
    expect(answer.capabilities).toEqual({ userOverrides: true });
    expect(answer.source).toBe('model-registry');
    expect(answer.quotes[0].quotes[0]).toEqual(publicResult.quotes[0].quotes[0]);
    expect(answer.quotes[0].quotes[1]).toMatchObject({
      providerId: 'anthropic', modelId: 'claude-sonnet-4-6', agents: ['claude-code'], source: 'user-override',
      inputPerMtok: 2, outputPerMtok: 9,
    });
    for (const index of [1, 2]) {
      expect(answer.quotes[index].quotes).toEqual([expect.objectContaining({
        providerId: 'custom:gateway', modelId: 'private-model', agents: ['codex'], source: 'user-override',
        currency: 'CNY', inputPerMtok: 4, outputPerMtok: 0, cacheReadPerMtok: null,
      })]);
      expect(answer.quotes[index].quotes[0]).not.toHaveProperty('updatedAt');
      expect(answer.quotes[index].quotes[0]).not.toHaveProperty('baseReference');
    }
    expect(answer.quotes.slice(3)).toEqual(publicResult.quotes.slice(3));
    f.ghost.approval = { state: 'invalid' };
    expect(code(await pricesCall(f, models, 'quote', registry(), overrides))).toBe('PERMISSION_DENIED');
    expect(overrides).toHaveBeenCalledOnce();
  });

  it('advertises override support for an approved usage caller with an empty local store', async () => {
    const f = fixture();
    f.ghost.manifest.agent!.hostTools = ['usage'];
    const answer = body(await pricesCall(f, ['missing'], 'quote', registry(), () => ({})));
    expect(answer.capabilities).toEqual({ userOverrides: true });
    expect(answer.quotes).toEqual([{ model: 'missing', quotes: [] }]);
  });

  it('normalizes dated anthropic wire ids and bare family aliases', async () => {
    const f = fixture();
    const answer = body(await pricesCall(
      f,
      ['anthropic/claude-sonnet-4-6-20260701', 'claude-sonnet-4-6-20260701', 'sonnet'],
      'quote',
      registry(),
    ));
    const entries = Object.fromEntries(
      (answer.quotes as Array<{ model: string; quotes: Array<{ inputPerMtok: number }> }>).map(
        (entry) => [entry.model, entry.quotes],
      ),
    );
    expect(entries['anthropic/claude-sonnet-4-6-20260701'].map((q) => q.inputPerMtok)).toEqual([3]);
    expect(entries['claude-sonnet-4-6-20260701'].map((q) => q.inputPerMtok)).toEqual([3]);
    expect(entries['sonnet'].map((q) => q.inputPerMtok)).toEqual([3]);
  });

  it('keeps dated non-Claude ids unlisted and prefers the hinted provider for family aliases', async () => {
    const f = fixture();
    const registry = () => ({
      schemaVersion: 5,
      models: [{
        routes: [
          { providerId: 'gateway-x', modelId: 'claude-sonnet-4-6', agents: ['claude-code'], referencePrices: [price(9)] },
          { providerId: 'anthropic', modelId: 'claude-sonnet-4-6', agents: ['claude-code'], referencePrices: [price(3)] },
          { providerId: 'vendor', modelId: 'foo', agents: ['pi'], referencePrices: [price(1)] },
        ],
      }],
    });
    const entries = Object.fromEntries(
      body(await pricesCall(f, ['vendor/foo-20260701', 'anthropic/sonnet', 'sonnet'], 'quote', registry()))
        .quotes.map((entry: { model: string; quotes: unknown[] }) => [entry.model, entry.quotes]),
    );
    expect(entries['vendor/foo-20260701']).toEqual([]);
    expect(entries['anthropic/sonnet'].map((q: { inputPerMtok: number }) => q.inputPerMtok)).toEqual([3]);
    expect(entries['sonnet'].map((q: { inputPerMtok: number }) => q.inputPerMtok)).toEqual([3]);
  });

  it('returns each quote once when a provider-prefixed name and its bare form both resolve', async () => {
    const f = fixture();
    const withOpenai = {
      schemaVersion: 5,
      models: [{
        routes: [
          { providerId: 'openai', modelId: 'gpt-5.5', agents: ['codex'], referencePrices: [price(1.25)] },
        ],
      }],
    };
    const entries = Object.fromEntries(
      body(await pricesCall(f, ['chatgpt/gpt-5.5', 'gpt-5.5'], 'quote', withOpenai))
        .quotes.map((entry: { model: string; quotes: unknown[] }) => [entry.model, entry.quotes]),
    );
    expect(entries['chatgpt/gpt-5.5']).toHaveLength(1);
    expect(entries['chatgpt/gpt-5.5'][0]).toMatchObject({ providerId: 'openai', modelId: 'gpt-5.5', inputPerMtok: 1.25 });
    expect(entries['gpt-5.5']).toHaveLength(1);
  });

  it('keeps identical tariffs from different providers on an unqualified lookup', async () => {
    const f = fixture();
    const withTwo = {
      schemaVersion: 5,
      models: [{
        routes: [
          { providerId: 'openai', modelId: 'gpt-5.5', agents: ['codex'], referencePrices: [price(1.25)] },
          { providerId: 'gateway-x', modelId: 'gpt-5.5', agents: ['codex'], referencePrices: [price(1.25)] },
        ],
      }],
    };
    const entries = Object.fromEntries(
      body(await pricesCall(f, ['gpt-5.5'], 'quote', withTwo))
        .quotes.map((entry: { model: string; quotes: Array<{ providerId: string }> }) => [entry.model, entry.quotes]),
    );
    expect(entries['gpt-5.5']).toHaveLength(2);
    expect(entries['gpt-5.5'].map((quote: { providerId: string }) => quote.providerId).sort())
      .toEqual(['gateway-x', 'openai']);
  });

  it('keeps the engine dimension when engines carry different tariffs', async () => {
    const f = fixture();
    const split = {
      schemaVersion: 5,
      models: [{
        routes: [
          { providerId: 'anthropic', modelId: 'claude-opus-5', agents: ['claude-code'], referencePrices: [price(15)] },
          { providerId: 'anthropic', modelId: 'claude-opus-5', agents: ['codex'], referencePrices: [price(12)] },
        ],
      }],
    };
    const answer = body(await pricesCall(f, ['claude-opus-5'], 'quote', split));
    const quotes = answer.quotes[0].quotes as Array<{ agents: string[]; inputPerMtok: number }>;
    const byInput = Object.fromEntries(quotes.map((quote) => [quote.inputPerMtok, quote.agents]));
    expect(byInput[15]).toEqual(['claude-code', 'pi']);
    expect(byInput[12]).toEqual(['codex']);
  });

  it('merges identical tariffs across engines and strips only one prefix segment', async () => {
    const f = fixture();
    const same = {
      schemaVersion: 5,
      models: [{
        routes: [
          { providerId: 'z-ai', modelId: 'glm-5.3-flash', agents: ['claude-code', 'codex'], referencePrices: [price(0.15)] },
          { providerId: 'vendor', modelId: 'vendor/glm-5.3-flash', agents: ['codex'], referencePrices: [price(0.2)] },
        ],
      }],
    };
    const merged = body(await pricesCall(f, ['glm-5.3-flash'], 'quote', same));
    expect(merged.quotes[0].quotes).toHaveLength(1);
    expect(merged.quotes[0].quotes[0].agents).toEqual(['claude-code', 'codex', 'pi']);
    const nested = body(await pricesCall(f, ['x/vendor/glm-5.3-flash'], 'quote', same));
    expect(nested.quotes[0].quotes).toHaveLength(1);
    expect(nested.quotes[0].quotes[0]).toMatchObject({ providerId: 'vendor', modelId: 'vendor/glm-5.3-flash' });
  });

  it('does not stack stripped-key quotes on top of an exact match for the same provider', async () => {
    const f = fixture();
    const slashIds = {
      schemaVersion: 5,
      models: [{
        routes: [
          { providerId: 'siliconflow-cn', modelId: 'Pro/Qwen/Qwen2.5-7B-Instruct', agents: ['claude-code', 'codex'], referencePrices: [price(0.35)] },
          { providerId: 'siliconflow-cn', modelId: 'Qwen/Qwen2.5-7B-Instruct', agents: ['claude-code', 'codex'], referencePrices: [price(0)] },
        ],
      }],
    };
    const answer = body(await pricesCall(f, ['Pro/Qwen/Qwen2.5-7B-Instruct'], 'quote', slashIds));
    expect(answer.quotes[0].quotes).toHaveLength(1);
    expect(answer.quotes[0].quotes[0]).toMatchObject({
      providerId: 'siliconflow-cn',
      modelId: 'Pro/Qwen/Qwen2.5-7B-Instruct',
    });
    const miss = body(await pricesCall(f, ['x/Qwen/Qwen2.5-7B-Instruct'], 'quote', slashIds));
    expect(miss.quotes[0].quotes).toHaveLength(1);
    expect(miss.quotes[0].quotes[0]).toMatchObject({
      providerId: 'siliconflow-cn',
      modelId: 'Qwen/Qwen2.5-7B-Instruct',
    });
  });

  it('keeps an unpriced exact route unpriced instead of inheriting a sibling tariff', async () => {
    const f = fixture();
    const futurePrice = { ...price(0.35), effectiveFrom: '2099-01-01' };
    const unpricedExact = {
      schemaVersion: 5,
      models: [{
        routes: [
          { providerId: 'siliconflow-cn', modelId: 'Pro/ModelX', agents: ['claude-code', 'codex'], referencePrices: [futurePrice] },
          { providerId: 'siliconflow-cn', modelId: 'ModelX', agents: ['claude-code', 'codex'], referencePrices: [price(0.35)] },
        ],
      }],
    };
    const answer = body(await pricesCall(f, ['Pro/ModelX'], 'quote', unpricedExact));
    expect(answer.quotes[0].quotes).toHaveLength(0);
    const sibling = body(await pricesCall(f, ['ModelX'], 'quote', unpricedExact));
    expect(sibling.quotes[0].quotes).toHaveLength(1);
    expect(sibling.quotes[0].quotes[0]).toMatchObject({
      providerId: 'siliconflow-cn',
      modelId: 'ModelX',
    });
  });

  it('keeps an excluded-provider route unpriced instead of falling through to a sibling provider', async () => {
    const f = fixture();
    const xdBlocked = {
      schemaVersion: 5,
      models: [{
        routes: [
          { providerId: 'xd', modelId: 'gpt-5.5', agents: ['claude-code'], referencePrices: [price(2)] },
          { providerId: 'openai', modelId: 'gpt-5.5', agents: ['codex'], referencePrices: [price(1.25)] },
        ],
      }],
    };
    const answer = body(await pricesCall(f, ['xd/gpt-5.5'], 'quote', xdBlocked));
    expect(answer.quotes[0].quotes).toHaveLength(0);
    const bare = body(await pricesCall(f, ['gpt-5.5'], 'quote', xdBlocked));
    expect(bare.quotes[0].quotes).toHaveLength(1);
    expect(bare.quotes[0].quotes[0]).toMatchObject({ providerId: 'openai', modelId: 'gpt-5.5' });
  });

  it('answers unknown tools, truncates oversized batches, and skips non-string names', async () => {
    const f = fixture();
    expect(code(await pricesCall(f, ['x'], 'list', registry()))).toBe('UNKNOWN_TOOL');
    const many = Array.from({ length: 80 }, (_, i) => `m${i}`);
    const answer = body(await pricesCall(f, many, 'quote', registry()));
    expect(answer.quotes).toHaveLength(64);
    const messy = body(await pricesCall(f, ['ok-model', 42, null], 'quote', registry()));
    expect(messy.quotes.map((entry: { model: string }) => entry.model)).toEqual(['ok-model']);
    const none = body(await pricesCall(f, undefined, 'quote', registry()));
    expect(none.quotes).toEqual([]);
  });

  it('reports an unwired pricing directory instead of an empty success', async () => {
    const f = fixture();
    const answer = body(await pricesCall(f, ['glm-5.3-flash'], 'quote', null));
    expect(answer.ok).toBe(false);
    expect(answer.message).toBe('pricing_directory_unavailable');
  });

  it('carries tier and priority price structures into the projection', async () => {
    const f = fixture();
    const tiered = {
      schemaVersion: 5,
      models: [{
        routes: [{
          providerId: 'z-ai',
          modelId: 'glm-5.4',
          agents: ['pi'],
          referencePrices: [
            price(0.6),
            { ...price(1.2), minInputTokens: 200_000 },
            { ...price(1.5), variant: 'fast' as const },
          ],
        }],
      }],
    };
    const answer = body(await pricesCall(f, ['glm-5.4'], 'quote', tiered));
    const quote = answer.quotes[0].quotes[0];
    expect(quote.inputTokenPriceBands.map((band: { minInputTokens: number; inputPerMtok: number }) => [band.minInputTokens, band.inputPerMtok]))
      .toEqual([[0, 0.6], [200_000, 1.2]]);
    expect(quote.priority).toMatchObject({ inputPerMtok: 1.5 });
  });

  it('still requires an approved, enabled plugin', async () => {
    const f = fixture();
    f.ghost.enabled = false;
    expect(code(await pricesCall(f, ['glm-5.3-flash'], 'quote', registry()))).toBe('PERMISSION_DENIED');
    f.ghost.enabled = true;
    f.ghost.approval = { state: 'invalid' };
    expect(code(await pricesCall(f, ['glm-5.3-flash'], 'quote', registry()))).toBe('PERMISSION_DENIED');
  });
});

describe('provider-info host tool', () => {
  const call = (f: ReturnType<typeof fixture>, args: Record<string, unknown> = { providerId: 'openai' }) =>
    handlePluginHostToolRequest('dashboard', { type: 'host-tool-request', server: 'provider-info', tool: 'inspect', args },
      () => true, f.ports);

  it('requires approved usage before resolving any route', async () => {
    const f = fixture();
    f.ports.providerInfo = vi.fn();
    expect(code(await call(f))).toBe('PERMISSION_DENIED');
    expect(f.ports.providerInfo).not.toHaveBeenCalled();
    f.ghost.manifest.agent!.hostTools = ['usage'];
    expect(code(await call(f, { providerId: 'openai', sessionId: null }))).toBe('INVALID_PARAMS');
    expect(f.ports.providerInfo).not.toHaveBeenCalled();
  });

  it('passes the validated session through the real host slot and redacts errors', async () => {
    const f = fixture();
    f.ghost.manifest.agent!.hostTools = ['usage'];
    f.ports.providerInfo = vi.fn(async () => ({
      connected: true, topology: 'local', accessKind: 'api', billingMode: 'metered',
    } as const));
    const args = { providerId: 'openai', sessionId: 'owned-task', agentKind: 'codex' };
    const result = await call(f, args);
    expect(f.ports.providerInfo).toHaveBeenCalledWith(args);
    const response = result.content[0];
    expect(JSON.parse(response.type === 'text' ? response.text : '{}')).toMatchObject({ connected: true, billingMode: 'metered', quota: null });
    f.ports.providerInfo = vi.fn(async () => { throw new Error('PERMISSION_DENIED'); });
    expect(code(await call(f, args))).toBe('PERMISSION_DENIED');
  });

  it.each(['owner', 'approval', 'uninstall'])('drops results when %s changes during lookup', async change => {
    const f = fixture();
    f.ghost.manifest.agent!.hostTools = ['usage'];
    f.ports.providerInfo = vi.fn(async () => {
      if (change === 'owner') f.changeOwner();
      else if (change === 'approval') f.ghost.approval = { state: 'approved', revision: 'r2' };
      else f.remove();
      return { connected: true, topology: 'local', accessKind: 'api', billingMode: 'metered' } as const;
    });
    expect(code(await call(f))).toBe('PERMISSION_DENIED');
  });
});
