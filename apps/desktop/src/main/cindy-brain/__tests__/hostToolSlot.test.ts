import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { payload, sampleToolArgs } from './hostToolSamplesFixture.js';
import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { handlePluginHostToolRequest, resolvePendingGhostCallSessionIds, type PluginHostToolPorts } from '../hostToolSlot.js';
import type { InstalledGhost } from '../../../shared/ghost.js';

// One registry for every temp directory this file creates, removed once at the end.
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
import { createTaskToolCallAuthorizer } from '../../maker-ipc/taskToolCallAuthorizer.js';
import { captureTaskActionSyncGuard, captureTaskActionDeliveryGuard, hasTaskActionAuthorization, bindTaskActionInput, taskActionInputGuard } from '../../maker-ipc/taskActionAuthorization.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';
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
import { GhostSessionActivityTracker } from '../ghostSessionActivity.js';
import { GhostErrandSlot } from '../errandSlot.js';
import { isValidPluginInstallRelId, pluginInstallStoragePart } from '../../../shared/pluginIdentity.js';

const uiPipe = createGhostProductionCallbacks<{
  send(event: { sender: { id: number; isDestroyed(): boolean } }, payload: unknown): Promise<unknown>;
}>({ variables: ['executionPipe'], callbacks: { send: ['ipcMain.handle', 'ghost-pipe:send'] } });
const production = createGhostProductionCallbacks<{
  requestPluginHostToolCall(id: string, payload: unknown, current: () => boolean): Promise<unknown>;
}>({ functions: ['requestPluginHostToolCall'] });

const lifecycle = createGhostProductionCallbacks<{ getGhostRuntime(): GhostRuntime }>({
  functions: ['getGhostRuntime', 'disposePluginRuntimeHostServices'], initialize: 'let runtimeSingleton = null;',
});
const hostLifecycle = createGhostProductionCallbacks<{ runtime: GhostRuntime }>({
  source: new URL('../../../../../host/src/plugins/runtime.ts', import.meta.url),
  variables: ['disposeRuntimeHostServices', 'chromiumFailure', 'runtime'],
});

// Test value: the production gateway must preserve raw tool results and enforce §1.2/§3
// approval and owner/install fences for a caller without a Session. Existing taskSlot tests
// cover plugin-owned tasks, not arbitrary Host tools. Unit; minimal single approved plugin.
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

// Unit with isolated input files: exercise each registered service handler
// through the plugin gateway. Only backend effects are replaced. A regression
// requiring a current task in any handler must fail despite correct admission.
// Isolated file run: 7.02 s total, including 6.12 s of collection.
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
        getRun: async () => ({ id: 'fixture-run', scheduleId: schedule.id, firedAt: 0, status: 'success' as const }),
        deleteRun: noEffect, markRunRead: async () => ({ scheduleId: schedule.id, marked: true }),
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

const code = (value: Awaited<ReturnType<typeof handlePluginHostToolRequest>>) => JSON.parse(value.content[0].type === 'text' ? value.content[0].text : '{}').errorCode;

// Unit / whole-install Host tool permissions: the real registry and gateway
// must admit GitHub only for enabled, approved installs that declare it.
// Existing non-GitHub groups cannot prove that this new group reaches the handler.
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

// Unit: the quota endpoint is new; existing history tests cannot prove that settings
// permission alone cannot read it. Exercise the actual helper registry through the plugin gateway.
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

// Unit / #11274: existing usage-only approval admits the new method without history.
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

// Unit / #10794 P1: raw provider reads must use the declared usage group. The
// existing quota test covers only get_subscription_usage, not these registry
// entries. One approved plugin declaring settings is the minimal failing input.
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

// Unit, plugin installation authority: the real gateway previously asked the Agent
// policy again after group approval, including a model patch retaining ask. Existing
// cases expected that extra prompt. One installed group must dispatch without any UI.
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
}>({ functions: ['requestPluginHostToolCall'] });

describe('plugin Host tool entry', () => {
  // Unit, §1.2: runtime.close is asynchronous too. The old last check ran
  // before cleanup, so an owner switch during close could return old data.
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

  // Unit performance regression: the new service admission constructed a runtime
  // for undeclared groups, and Desktop created directories before approval. The
  // existing policy cases asserted only the final error, missing these side effects.
  // Include Node's shared browser/computer providers: an undeclared request must
  // not probe a provider, ask for approval or reach a confirmation before returning.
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
  // Item 28, unit: the real sandbox lifecycle and production exit callback must
  // close the native service scope. Node stop coverage missed the logic-page
  // stop/crash/update path added for computer connections in item 26.
  // #9825 review: resident Node resources can predate the first logic page.
  // Prior stop/crash/update coverage opened connections only after starting.
  // Execute both production callbacks with the real GhostRuntime transitions.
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
    const deps = { GhostRuntime,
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
      GhostRuntime, sandbox: { adapter: deps.electronSandboxAdapter }, log: deps.log,
      network: { disposeGhost: noop }, fsSlot: { disposePlugin: noop },
      options: { publish: noop, onPluginStopped: disposePluginHostTools, chromium: { available: true } },
      dispatcher: { onRuntimeState: noop },
      isCurrent: () => true, profileHoldMessage: () => null, desktopPause: null, closed: false, publish: noop,
    }).runtime;
    const ghost = fixture().ghost;
    try {
      const old = createHostToolRuntime('cindy_computer', caller)!;
      expect((await old.call('status')).content[0]).toMatchObject({ text: '1' });
      await runtime.spawn(ghost);
      expect((await old.call('status')).content[0]).toMatchObject({ text: '2' });
      if (action === 'stop') runtime.stop('dashboard');
      if (action === 'crash') handles.at(-1)!.gone();
      if (action === 'update') await runtime.spawn({ ...ghost, manifest: { ...ghost.manifest, version: '2.0.0' }, approval: { state: 'approved', revision: 'r2' } });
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
    // Catalog inspection closes its own detached descriptor before active calls.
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

  // Item 26: these existing services were inaccessible from the public plugin entry.
  // One approved plugin is enough to expose group/category confusion and risky calls.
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
    // Captured write/delivery fences outlive the temporary caller context.
    expect(beforeWrite).not.toThrow();
    await expect(beforeDelivery!()).resolves.toBeUndefined();
    f.changeOwner();
    expect(beforeWrite).toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
    await expect(beforeDelivery!()).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
  });

  // Unit #9801/622jIH: real Host admission + existing queued-input guard.
  // Prior gateway tests kept the page alive; only normal page retirement changes here.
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

// Unit, #9801 security: use the production UI/Node gateway and real scheduler
// registry. Earlier tests covered group approval but never shell-bearing inputs.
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

  // Unit, #9801: removing the declaration must still stop ordinary non-shell schedules.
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

  // Unit, #9801 / Greptile 4535245940: a real engine must reject an ordinary
  // schedule changed to a script after schedule_get, before writes or runner fire.
  // Prior tests only rejected a definition already containing a command.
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

  // Unit, same boundary on the existing remote wire: schedule_get adds view
  // metadata and qualified task IDs that must not enter the persisted comparison.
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

  // 回归(飞书 follow_card(finish=true) 收尾中断 + Greptile P1 / Codex P2 手动停止回归):
  // 1) 工具调用内收尾(显式 callId 或存量插件未传 callId 且无手动交互)豁免本轮 run;
  // 2) 工具尚未返回时用户从卡片(card-action)或面板(userGesture)手动停止 → 不得豁免,立即 abort;
  // 3) 显式 callId 无效/不属于当前在途调用时不回退、立即 abort;无在途调用时照常 abort。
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

      // 场景 1:存量插件(不传 callId)在定时轮次内收尾 → 豁免本轮 run,自然跑完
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

      // 场景 2(Greptile P1 / Codex P2):工具尚未返回时,用户点卡片手动停止(card-action 活跃) → 必须 abort 本轮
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

      // 场景 3(Codex P2):工具尚未返回时,用户在插件面板点击手动停止(userGesture 活跃) → 必须 abort 本轮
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
      now += 10_000; // gesture expires
      dispatcher.handleToolResult('dashboard', { callId: pendingCallId, ok: true, result: {} });
      await tool3;

      // 场景 4:显式 callId 精确绑定 — 有效 callId 豁免本轮,无效 callId 不回退、照常 abort
      stored = freshSchedule();
      aborted = false;
      pendingCallId = '';
      const run4 = scheduler.runNow('automation');
      await new Promise((r) => setTimeout(r, 5));
      const tool4 = dispatcher.callGhostTool({ ghostId: 'dashboard', tool: 'follow_card', args: {}, sessionId: 'sess-1' });
      await new Promise((r) => setTimeout(r, 5));
      errandSlot.noteUserGesture('dashboard'); // 即使有无关面板点击,显式 callId 仍精确识别本条在途调用
      const stop4 = await f.call(tool, { id: 'automation' }, pendingCallId) as { isError?: boolean };
      expect(stop4.isError).not.toBe(true);
      expect(aborted).toBe(false);
      // 传入未知 callId 时绝不回退到兜底豁免,立即 abort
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

// Unit, plugin rules「工具结果大载荷」: only a plugin that declared and was approved for
// `did-tool-result` may page an oversized result back out of Host memory, and an
// out-of-range read answers with an empty page instead of an error.
describe('retained tool result readback', () => {
  const TOKEN = 'aaaaaaaaaaaaaaaa';
  const dir = tempDir('cindy-lifecycle-');
  let seq = 0;
  // The Host keeps only the handle; the original is the bridge-written utf16le file.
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

    // Declaring `did-tool-result` alone does not grant access to another task's retained output.
    f.ghost.manifest.subscribe = { hooks: ['did-tool-result'] };
    expect(code(await lifecycleCall(f, store, { token: TOKEN }, 'original', false))).toBe('PERMISSION_DENIED');
  });

  // Unit boundary: a token delivered under a companion grant becomes unreadable
  // when it is revoked. Task-only readback tests cannot catch that fallback.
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
    // Legacy task selection can still read the underlying original.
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

    // Cross-owner entry returns an empty page without leaking handle existence.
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

    // Out of range and evicted handles are not errors: the plugin tells the model
    // what it already saw instead of retrying.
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

  // Test value:
  // - Entry & observable result: setHostToolProviders / clearHostToolProviders / createHostToolRuntime;
  //   switching account owners replaces cached provider hostTools immediately so old owner callers are
  //   rejected and new owner calls never observe stale owner deps.
  // - Bug/rule basis: per-provider hostTools cache invalidation across account switches.
  // - Coverage gap: existing tests checked cindy_computer disposal, not cached cindy_helper provider swap.
  // - Minimal failing input & tier: two owners with distinct xdtHelper storage deps swapped via
  //   setHostToolProviders then cleared via clearHostToolProviders; unit tier.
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

/* 测试价值（GLOBAL-BGGY-NGBV 性能回归 + 插件安全不变量）
 * - 生产入口与可观察结果：经真实 requestPluginHostToolCall / handlePluginHostToolRequest /
 *   withPluginSchedulerApproval / authorizePluginHostToolCall / createTaskToolCallAuthorizer 执行单次
 *   cindy_helper 与 cindy_scheduler 宿主工具调用；断言单次调用的目标读取次数显著低于历史 ~20x 基线、
 *   非 cindy_computer 调用不在 createRuntime 重复查盘，且跨 await 撤权与脱离 callerScope 的延迟
 *   decision.run 仍严格拒绝（零跨调用/跨 await 批准缓存）。
 * - Bug／规则依据：GLOBAL-BGGY-NGBV（主进程热路径 ~20x 同步查盘）；docs/dev-rules/plugin-security-and-authoring.md。
 * - 现有覆盖缺口：既有 hostToolSlot 测试只断言功能/拒绝结果，未断言单次宿主工具调用的重复查盘上界及
 *   脱离 callerScope 的延迟 decision.run 复核行为。
 * - 最小失败输入：单次 cindy_helper:list_sessions（改前触发 20+ 次 getGhost）、单次 cindy_scheduler:schedule_list，
 *   以及 authorizePluginHostToolCall 返回的 decision.run 在外部范围延迟执行后发生撤权。
 * - tier：unit（纯内存 fixture + 真实生产入口，毫秒级）。
 */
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
    // Entry (1) only before createRuntime; total reads stay <= 5 (entry, post-paceIdlePoll, authorize, admit, post-close).
    expect(createRuntimeReads).toBe(1);
    expect(reads).toBeLessThanOrEqual(5);

    reads = 0;
    const schedRes = await api.requestPluginHostToolCall('dashboard', {
      type: 'host-tool-request', server: 'cindy_scheduler', tool: 'schedule_list', args: {},
    }, () => true);
    expect(schedRes).toBe(f.result);
    expect(createRuntimeReads).toBe(1);
    expect(reads).toBeLessThanOrEqual(5);

    // Mid-call revocation across an async boundary inside operation() still fails closed.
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
    // Invoking decision.run outside runPluginHostToolCall still binds callerScope and re-verifies after operation().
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

// `model-prices` exposes the Host's public model registry reference prices to
// approved plugins. Prices are public reference data — no user content, no
// credentials, no system capability — so the read is exempt from host-tool
// group approval, mirroring `lifecycle`. The projection never touches the
// fused pricing layer: BYOK connection prices and user overrides are user
// configuration and stay inside the Host.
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
  ) => handlePluginHostToolRequest('dashboard', {
    type: 'host-tool-request', server: 'model-prices', tool, args: { models },
  }, () => true, {
    ...f.ports,
    ...(registryOverride === undefined ? {} : { modelRegistry: () => registryOverride as import('@cindy/model-providers').ModelRegistry | null }),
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
    // 同一价目只在一条报价上出现；`agents` 保留引擎维度。
    expect(entries['glm-5.3-flash'].quotes).toHaveLength(1);
    expect(entries['glm-5.3-flash'].quotes[0]).toMatchObject({ providerId: 'z-ai', modelId: 'glm-5.3-flash', inputPerMtok: 0.15, agents: ['pi'] });
    expect(entries['z-ai/glm-5.3-flash'].quotes).toHaveLength(1);
    expect(entries['z-ai/glm-5.3-flash'].quotes[0].modelId).toBe('glm-5.3-flash');
    expect(entries['deepseek-v4.1-flash'].quotes[0]).toMatchObject({ providerId: 'deepseek', inputPerMtok: 0.3 });
    // 目录未收录 → 空数组，显式呈现，不假装零。
    expect(entries['step-5'].quotes).toEqual([]);
    // Not-priced fields are projected as explicit nulls, never fabricated zeros.
    expect(entries['glm-5.3-flash'].quotes[0].cacheReadPerMtok).toBeNull();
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
    // Claude Code 实际上报的带日期 wire id（含/不含 provider 前缀）都归一到稳定路由 id，
    // 不把已有价目静默当成未收录（与宿主 getModelPriceQuote 的 Anthropic 规则同源）。
    expect(entries['anthropic/claude-sonnet-4-6-20260701'].map((q) => q.inputPerMtok)).toEqual([3]);
    expect(entries['claude-sonnet-4-6-20260701'].map((q) => q.inputPerMtok)).toEqual([3]);
    // 裸家族别名按 registry 声明序取第一条 `claude-<family>-` 路由（服务端策展的当前家族）。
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
    // `vendor/foo-20260701` 不是 Claude id：日期尾不得回落到 vendor/foo 的价目，保持未收录。
    expect(entries['vendor/foo-20260701']).toEqual([]);
    // `anthropic/sonnet` 即使网关兄弟路由声明在前，也按 provider 提示命中 anthropic 的价目。
    expect(entries['anthropic/sonnet'].map((q: { inputPerMtok: number }) => q.inputPerMtok)).toEqual([3]);
    // 裸别名无 provider 提示：按宿主判法逐 provider 求候选。家族别名只在 anthropic 下展开
    // （`modelPriceQuoteCandidates` 的既有规则），gateway-x/sonnet 在宿主里同样不命中，
    // 通道不得比宿主更宽。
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
    // 宿主候选会把 `chatgpt/gpt-5.5` 剥成 `gpt-5.5`，下一个 key `gpt-5.5` 又命中同一份；
    // 聚合按报价身份去重，同一报价只出现一次（重复项会让插件重复计金额）。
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
    // 两家同价：每家各留一条——插件需要知道自己的路由也有价；互吞会让
    // 第二家的用户拿不到报价。同 provider 的重复候选 key 才合并。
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
    // 两个引擎价目不同 → 分别成条，各带自己的引擎。引擎无关解析（Pi）按宿主既有
    // 口径取第一条带价目的路由，因此只叠加到该条上，不会凭空造出第三种价格。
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
    // 同价目在 claude-code / codex / pi 下一致 → 合并一条并列出全部引擎。
    expect(merged.quotes[0].quotes).toHaveLength(1);
    expect(merged.quotes[0].quotes[0].agents).toEqual(['claude-code', 'codex', 'pi']);
    // 只剥最外一层：`x/vendor/glm-5.3-flash` → `vendor/glm-5.3-flash`，不削成尾段。
    const nested = body(await pricesCall(f, ['x/vendor/glm-5.3-flash'], 'quote', same));
    expect(nested.quotes[0].quotes).toHaveLength(1);
    expect(nested.quotes[0].quotes[0]).toMatchObject({ providerId: 'vendor', modelId: 'vendor/glm-5.3-flash' });
  });

  it('does not stack stripped-key quotes on top of an exact match for the same provider', async () => {
    const f = fixture();
    // 斜杠是 modelId 本身的一部分：完整名与剥后名都是目录里真实 route，价目不同。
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
    // 完整 key 已精确命中 → 同 provider 不再叠加剥离 key 的另一条价目；
    // provider-only 取价不再出现二义。
    expect(answer.quotes[0].quotes).toHaveLength(1);
    expect(answer.quotes[0].quotes[0]).toMatchObject({
      providerId: 'siliconflow-cn',
      modelId: 'Pro/Qwen/Qwen2.5-7B-Instruct',
    });
    // 完整名查无此模型时，剥离 key 回退照常工作（另一 provider 的剥离命中不受影响）。
    const miss = body(await pricesCall(f, ['x/Qwen/Qwen2.5-7B-Instruct'], 'quote', slashIds));
    expect(miss.quotes[0].quotes).toHaveLength(1);
    expect(miss.quotes[0].quotes[0]).toMatchObject({
      providerId: 'siliconflow-cn',
      modelId: 'Qwen/Qwen2.5-7B-Instruct',
    });
  });

  it('keeps an unpriced exact route unpriced instead of inheriting a sibling tariff', async () => {
    const f = fixture();
    // 完整名在目录里真实存在（route 声明），但参考价是日期范围的：此快照无活跃价。
    // 若无价 route 不参与精确匹配判定，剥离 key 回退会拿兄弟 route 的价目冒充。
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
    // unpriced 保持 unpriced：不继承兄弟 route 的价目。
    expect(answer.quotes[0].quotes).toHaveLength(0);
    // 兄弟 route 自身仍可查价。
    const sibling = body(await pricesCall(f, ['ModelX'], 'quote', unpricedExact));
    expect(sibling.quotes[0].quotes).toHaveLength(1);
    expect(sibling.quotes[0].quotes[0]).toMatchObject({
      providerId: 'siliconflow-cn',
      modelId: 'ModelX',
    });
  });

  it('keeps an excluded-provider route unpriced instead of falling through to a sibling provider', async () => {
    const f = fixture();
    // xd route 被投影排除（XD 售价不进公开参考价层），但目录里真实存在；
    // openai 同名模型有价。限定请求 `xd/gpt-5.5` 不得回退吃 openai 的价。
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
    // 裸名不受影响：仍聚合到 openai 的有价报价。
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
    // 承载进程没接上公开目录时，空成功会被当成“目录没有这个模型”，必须报不支持。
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
    // 长上下文分档与快档价目变了算法结果，不能只保留基线价。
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
