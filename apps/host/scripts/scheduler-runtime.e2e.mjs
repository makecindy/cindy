/**
 * Production interfaces: the Node scheduler operations and scheduler tick with an isolated
 * profile, plus the shared script runner's real capability broker. The Agent's native boundary
 * is a fixture. No Electron, real account or vendor call is involved.
 * Regression: a basic one-shot schedule previously could not start through the Host composition.
 * Tier: acceptance (real migrated SQLite, local child, 1s tick).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHostScheduler } from '../src/agent/scheduler.ts';
import { createInputQueue } from '../src/agent/input-queue.mjs';
import { Maker } from '@cindy/maker-core';
import { createSchedulerMcpServer } from '@cindy/mcps';
import { createHostMessageStore } from '../src/message-store.ts';
import { createEventHub } from '../src/events.mjs';
import { OwnerSessionStorage } from '../../desktop/src/main/localDb/sessionStorageAdapter.ts';
import { configureHostOwner } from '../src/agent/claude-auth.mjs';
import { applyHostNewMakerDraftPref, resetHostDraftPreferencesReadCacheForTest } from '../src/agent/remote-draft-preferences.ts';
import { hostRuntimeLayout } from '../src/runtime-layout.mjs';
import { openOwnerDatabase } from '../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { setCurrentDbClient, clearCurrentDbClient, getCurrentDbClientSnapshot } from '../../desktop/src/main/localDb/client/current.ts';
import { createSchedulerHost } from '../../desktop/src/main/scheduler-host/index.ts';
import { DrizzleScheduleStorage } from '../../desktop/src/main/scheduler-host/storage.ts';
import { MakerScheduleRunner } from '../../desktop/src/main/scheduler-host/runner.ts';
import { ScriptScheduleRunner } from '../../desktop/src/main/scheduler-host/script-runner.ts';
import { SchedulerScriptCapabilityBroker } from '../../desktop/src/main/scheduler-host/script-capability-broker.ts';
import { isManagedScheduledTarget } from '../../desktop/src/main/scheduler-host/restore-target.ts';

const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-scheduler-e2e-')));
const inherited = process.env.XDT_OFFICIAL_SHARED_PROFILE;
delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
const ownerId = 'scheduler-fixture-owner';
let database, host, hostScheduler, queue, maker;
const unexpected = () => { throw new Error('This script fixture must not access a desktop or external service'); };
const quote = value => process.platform === 'win32' ? `"${value.replaceAll('"', '""')}"`
  : `'${value.replaceAll("'", "'\\''")}'`;
try {
  configureHostOwner({ userDataDir: profile, ownerId });
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH || layout.sqliteVecPath });
  database = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
  setCurrentDbClient(database, ownerId);
  const file = path.join(profile, 'automation.mjs');
  await fs.writeFile(file, `
import readline from 'node:readline';
const protocol = 'cindy-script/1';
const send = value => process.stdout.write(JSON.stringify({ protocol, ...value }) + '\\n');
send({ type: 'call', id: 'blocked', method: 'jira.get', params: { issue_key: 'TEST-1' } });
readline.createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  if (frame.id !== 'blocked') return;
  if (frame.type !== 'call_result' || frame.ok !== false || frame.error?.code !== 'CAPABILITY_DENIED') process.exit(2);
  send({ type: 'complete', resultText: 'script completed; capability guard retained' });
  process.exit(0);
});
`);
  const notices = [];
  const create = () => createSchedulerHost({
    createStorage: getDb => new DrizzleScheduleStorage(getDb, unexpected),
    createRunners(deps) {
      const notifier = { notify: async (_schedule, run) => { notices.push(run); } };
      return {
        notifier,
        // A script run must never enter the Agent runner or any of its ports.
        promptRunner: new MakerScheduleRunner({ ...deps, notifier }, {}),
        scriptRunner: new ScriptScheduleRunner({ ...deps, notifier,
          broker: new SchedulerScriptCapabilityBroker({}, {
            findTrustedXdGhostForScript: unexpected, getGhostCardService: unexpected,
            getGhostPipeDispatcher: unexpected, tryGetOrcaCollabService: unexpected,
            getSessionRowSnapshotStrict: unexpected, restoreArchivedSessionForSend: unexpected,
          }),
        }, { isManagedScheduledTarget, restoreScheduledTarget: unexpected }),
      };
    },
    isPassive: () => false, dialogueWorkspaceRoots: () => [], onStarted() {}, async beforeReset() {},
  });
  const deps = { maker: {}, getDb: () => database.drizzle, logger: {} };
  host = create();
  const scheduler = await host.startScheduler(deps);
  const schedule = await scheduler.create({ name: 'Fixture automation', prompt: '', kind: 'cron',
    cronExpr: '0 9 * * *', timezone: 'UTC', recurring: true, manual: true,
    agentKind: 'codex', workingDir: profile, useWorktree: false, executionMode: 'script',
    scriptConfig: { command: `${quote(process.execPath)} ${quote(file)}`, capabilities: [] },
    notify: { desktop: true, feishu: false },
  });
  const { runId } = await scheduler.runNow(schedule.id);
  const runs = await host.getScheduleStorage().listRuns(schedule.id, 10);
  assert.equal(runs.find(run => run.id === runId)?.status, 'success', JSON.stringify(runs));
  assert.match(runs[0].resultText, /capability guard retained/);
  assert.equal(notices.length, 1);
  await host.resetScheduler();
  assert.equal(host.getSchedulerIfInitialized(), null);
  host = create();
  await host.startScheduler(deps);
  assert.equal((await host.getScheduleStorage().get(schedule.id)).id, schedule.id);
  assert.equal((await host.getScheduleStorage().listRuns(schedule.id, 10)).length, 1);
  assert.equal(notices.length, 1, 'restart must not replay the completed manual run');
  // An already-due, desktop-created one-shot exists when the Node Host starts.
  const desktopOnly = await host.getScheduleStorage().insert({ ...schedule,
    id: 'desktop-only-once', recurring: false, manual: false, intervalMs: 150, nextFireAt: Date.now() - 1_000,
  });
  console.log('PASS shared scheduler: real script process, capability denial, SQLite run history, stop and restart without replay');
  await host.resetScheduler();

  // The real Node launcher waits for owner storage and a Maker. Only the native
  // Agent underneath the runner is replaced, so the test runs in CI without an engine or account.
  const storage = new OwnerSessionStorage({ db: () => database });
  const sent = [];
  const bootstrapped = [];
  const agent = {
    capabilities: Object.fromEntries(['switchModel', 'effort', 'setPermissionModeMidSession', 'rewind', 'memory']
      .map(key => [key, { supported: false, reason: 'not-implemented' }]).concat([['permissionModes', []]])),
    async startSession(opts) {
      const send = Promise.withResolvers();
      const close = Promise.withResolvers();
      return {
        id: 'fixture-native-' + opts.sessionId, agentKind: 'claude-code', model: opts.model,
        async send(prompt) {
          sent.push(prompt);
          send.resolve(true);
        },
        async *events() {
          const dispatched = await Promise.race([send.promise, close.promise]);
          if (!dispatched) return;
          yield { type: 'text', source: 'claude-code', data: { text: 'scheduled result', isFinal: true } };
          yield { type: 'done', source: 'claude-code', data: { result: 'scheduled result' } };
          await close.promise;
        },
        async close() { close.resolve(); },
        async abort() { close.resolve(); },
        setInteractionResolver() {},
        getUsageSnapshot: () => undefined,
      };
    },
    async dispose() {},
  };
  const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
  maker = new Maker({ agents: { 'claude-code': agent }, storage, logger });
  const hub = createEventHub();
  const createMessage = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot,
    publish: event => hub.publish(event), commitMediaRefs: async () => {} });
  queue = createInputQueue({ getMaker: () => maker, getOwner: getCurrentDbClientSnapshot,
    async readSession(id) {
      const meta = await storage.get(id);
      if (!meta) throw new Error('Scheduled fixture task is missing');
      return { ...meta, status: 'active', workingDir: meta.workDir };
    },
    hub, persistMessage: createMessage, admitLocalRoute: async () => {},
  });
  const events = [];
  const providers = [{ id: 'fixture-source', name: 'Fixture source', source: 'user', connected: true,
    auth: { method: 'apiKey' },
    agents: ['claude-code'], routing: { 'claude-code': { authStrategy: 'api-key' } },
    models: { 'claude-code': [{ id: 'fixture-model', name: 'Fixture model', efforts: [] }] } },
  { id: 'chosen-source', name: 'Chosen source', source: 'user', connected: true,
    auth: { method: 'apiKey' },
    agents: ['claude-code'], routing: { 'claude-code': { authStrategy: 'api-key' } },
    models: { 'claude-code': [{ id: 'chosen-model', name: 'Chosen model', efforts: [] }] } }];
  await applyHostNewMakerDraftPref({
    agent: 'claude-code', modelId: 'chosen-model', providerId: 'chosen-source', active: true,
  });
  resetHostDraftPreferencesReadCacheForTest();
  let hold = null;
  hostScheduler = createHostScheduler({
    profileHold: () => hold, listProviders: async () => providers, agents: () => ['claude-code'],
    bootstrapSession(opts, signal, assertOwner) {
      assertOwner();
      bootstrapped.push({ model: opts.model, providerId: opts.providerId });
      return maker.createSession(opts, signal);
    },
    onSessionCreated() {}, broadcastSessionPatched() {}, publish: event => events.push(event),
    logger: {},
    createMessage, rewindPersistedUserMessageAfterClear: unexpected, touchUserSendInDb: async () => {},
    wireSessionToIpc: session => queue.wireHostSession(session), isSessionInTurn: queue.isTurnRunning,
    noteSilentStopUserSend: queue.noteSilentStopUserSend, onSilentStopSettled: queue.onSilentStopSettled,
    agentHandoffPending: { peek: async () => null, consume() {} },
  });
  const startup = {
    maker, getDb: () => database.drizzle,
    beforeDispatchUserTurn: queue.beginHostTurn,
    onUndispatchedUserTurn: queue.cancelUndispatchedHostTurn,
  };
  await hostScheduler.start(startup);
  const invoke = (method, ...args) => hostScheduler.operations['maker:schedule:' + method](...args);
  const input = {
    name: 'Headless Agent timer', prompt: 'fixture prompt', kind: 'cron',
    cronExpr: '0 9 * * *', timezone: 'UTC', recurring: false, manual: true, intervalMs: 150,
    workingDir: profile, agentKind: 'claude-code',
    useWorktree: false, notify: { desktop: false, feishu: false },
  };
  await assert.rejects(invoke('create', { ...input, preRunHook: { command: 'exit 1' } }),
    { code: 'UNSUPPORTED_CAPABILITY' });
  await assert.rejects(invoke('create', { ...input, workingDir: path.join(profile, 'missing') }),
    { code: 'INVALID_PARAMS' });
  const timer = await invoke('create', input);
  assert.equal((await invoke('list')).filter(row => row.id === timer.id).length, 1);
  await invoke('update', timer.id, { name: 'Updated timer' });
  assert.equal((await invoke('pause', timer.id)).status, 'paused');
  assert.equal((await invoke('update', timer.id, { manual: false })).status, 'paused');
  hold = 'HOST_PROFILE_IN_USE_BY_DESKTOP: fixture';
  await assert.rejects(invoke('resume', timer.id), { code: 'PRECONDITION_FAILED' });
  hold = null;
  assert.equal((await invoke('resume', timer.id)).status, 'active');

  // No controller remains connected or invokes run-now. The ordinary engine clock
  // must run the persisted schedule and publish the resulting task and run once.
  let run;
  for (let remaining = 150; remaining > 0; remaining -= 1) {
    [run] = await invoke('list-runs', timer.id, 10);
    if (run?.status === 'success') break;
    assert.notEqual(run?.status, 'failed', JSON.stringify(run));
    await delay(100);
  }
  assert.equal(run?.status, 'success', JSON.stringify(run));
  await queue.drainHistories();
  assert.match(run.resultText, /scheduled result/);
  assert.equal(sent.length, 1);
  assert.deepEqual(bootstrapped, [{ model: 'chosen-model', providerId: 'chosen-source' }]);
  assert.deepEqual(await invoke('list-runs', desktopOnly.id, 10), []);
  const persistedDesktopOnly = await invoke('get', desktopOnly.id);
  assert.equal(persistedDesktopOnly.status, 'active');
  assert.equal(persistedDesktopOnly.nextFireAt, desktopOnly.nextFireAt);
  assert.deepEqual(opened.db.prepare('SELECT role, content FROM messages WHERE session_id = ? ORDER BY created_at, rowid')
    .all(run.sessionId), [
    { role: 'user', content: 'fixture prompt' },
    { role: 'assistant', content: 'scheduled result' },
  ]);
  assert.equal(events.filter(event => event.type === 'completed' && event.scheduleId === timer.id).length, 1);

  const mcp = createSchedulerMcpServer(hostScheduler.mcp).hostTools;
  try {
    const readModels = async args => JSON.parse((await mcp.call('schedule_list_models', args)).content[0].text);
    const catalog = await readModels({ agent: 'claude-code' });
    assert.equal(catalog.ok, true, JSON.stringify(catalog));
    assert.deepEqual(catalog.data.locations, [{ agentDeviceId: 'local', name: 'local' }]);
    const offered = catalog.data.claude_code.find(entry => entry.id === 'chosen-model');
    assert.equal(offered.defaultProviderId, 'chosen-source');
    assert.equal((await readModels({ agentDeviceId: 'other-device' })).code, 'REMOTE_UNSUPPORTED');
  } finally { await mcp.close(); }

  await hostScheduler.stop();
  await assert.rejects(invoke('list'), { code: 'INTERNAL' });
  await hostScheduler.start(startup);
  assert.equal((await invoke('list-runs', timer.id, 10)).length, 1);
  assert.equal((await invoke('get', timer.id)).name, 'Updated timer');
  await invoke('delete', timer.id);
  assert.equal(await invoke('get', timer.id), null);
  console.log('PASS Node Host scheduler: CRUD, headless execution with saved defaults, preserved desktop schedule, model catalog, restart');
} finally {
  await hostScheduler?.stop();
  await queue?.dispose();
  await maker?.shutdown();
  await host?.resetScheduler();
  if (database) { clearCurrentDbClient(database); await database.dispose(); }
  configureHostOwner({ userDataDir: profile, ownerId: null });
  await fs.rm(profile, { recursive: true, force: true });
  if (inherited === undefined) delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  else process.env.XDT_OFFICIAL_SHARED_PROFILE = inherited;
}
