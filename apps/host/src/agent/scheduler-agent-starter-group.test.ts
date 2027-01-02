import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { after, before, test, type TestContext } from 'node:test';
import { REPORT_UNKNOWN_TURN_OUTCOME, type AgentEvent, type AgentSessionHandle } from '@cindy/maker-core';
import { DeviceLinkError } from '@cindy/device-link';
import { TURN_OUTCOME_UNKNOWN_REASON } from '@cindy/maker-shared/error-redaction';
import { pluginEngineProviderId } from '../../../desktop/src/shared/pluginEngineProviderId.js';
import { isPluginGroupProviderId } from '../../../desktop/src/shared/pluginGroupIdentity.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { ProviderGroupBinding } from '../../../desktop/src/main/provider-group/bindings.js';
import { createGroupFastPolicyStore } from '../../../desktop/src/main/provider-group/fastPolicyStore.js';
import { createGroupFastPolicySync } from '../../../desktop/src/main/provider-group/fastPolicySyncCore.js';
import { isUndispatchedRemoteInput } from '../../../desktop/src/main/remote-agent/controller/runClient.js';
import { createRemoteAgentHost, type HostedStartInput } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostScheduleAgentStarter } from './scheduler-agent-starter.js';
import { isHostGroupAssigned, PROVIDER_GROUP_ASSIGNED_NOTES } from './wave4/providerGroup/groupAssignedCore.js';

const CONTROLLER = 'host-controller';
const PEER = 'lab';
const GROUP = 'anthropic';
const MEMBER = 'device:lab:anthropic-lab';

let dir = '';
const realHome = process.env.HOME;
before(() => {
  dir = fs.mkdtempSync(path.join(fs.realpathSync.native(tmpdir()), 'host-group-assigned-'));
  process.env.HOME = path.join(dir, 'home');
  fs.mkdirSync(process.env.HOME);
  configureAppDataDir(dir);
  configureHostOwner({ userDataDir: path.join(dir, 'profile'), ownerId: 'owner-group-assigned', mode: 'cloud' });
});
after(() => {
  process.env.HOME = realHome;
  fs.rmSync(dir, { recursive: true, force: true });
});

function hostedAgent(input: HostedStartInput): AgentSessionHandle {
  const items: AgentEvent[] = [];
  let wake: (() => void) | null = null;
  let ended = false;
  const push = (event: AgentEvent) => { items.push(event); wake?.(); wake = null; };
  return {
    id: 'native-' + input.hostSessionId,
    agentKind: input.kind,
    model: input.options.model,
    async send() {
      push({ type: 'text', data: { text: 'ran', isFinal: true }, source: input.kind });
      push({ type: 'done', data: {}, source: input.kind });
    },
    async steer() {},
    async abort() {},
    async close() { ended = true; wake?.(); wake = null; },
    events: () => ({
      async *[Symbol.asyncIterator]() {
        for (;;) {
          if (items.length) { yield items.shift()!; continue; }
          if (ended) return;
          await new Promise<void>(resolve => { wake = resolve; });
        }
      },
    }),
    getUsageSnapshot: () => ({ tokenUsage: 1, contextTokens: 2, contextWindow: 3, costUsd: 0 }),
    setInteractionResolver() {},
    isTurnRunning: () => false,
    async setPermissionMode() {},
    async setModel() {},
  } as AgentSessionHandle;
}

function fixture(t: TestContext) {
  const workDir = fs.mkdtempSync(path.join(dir, 'work-'));
  const peerStore = createGroupFastPolicyStore({ filePath: () => path.join(workDir, 'peer-fast-policy.json'), scopeKey: () => 'peer' });
  const state = { dropPolicy: false, loseReplyTo: '', starting: null as null | (() => Promise<void>) };
  const opens: Record<string, unknown>[] = [];
  const writtenSends: unknown[] = [];
  const starts: { required: boolean; fastAllowed: boolean }[] = [];
  const remote = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
    isAgentAvailable: () => true,
    async startHosted(input) {
      const required = input.requireGroupFastPolicy === true;
      starts.push({ required, fastAllowed: peerStore.allows(input.hostSessionId, required) });
      await state.starting?.();
      return hostedAgent(input);
    },
    fastPolicy: (controller, command) => peerStore.receive(controller, command, PEER, () => {}),
    isControllerAuthorized: controller => controller === CONTROLLER,
    captureOwner: () => 'device-owner', isOwnerCurrent: () => true,
    runsRoot: path.join(workDir, '.runs'),
  });
  t.after(() => remote.dispose());
  const uploads = new Map<string, string[]>();
  const decoded = (payload: { json?: unknown; uploadId?: string; chunks?: number }) => payload.uploadId
    ? JSON.parse(gunzipSync(Buffer.concat(uploads.get(payload.uploadId)!.slice(0, payload.chunks).map(part => Buffer.from(part, 'base64')))).toString('utf8'))
    : payload.json;
  async function handle(request: Record<string, unknown>) {
    if (request.op === 'upload') {
      const parts = uploads.get(String(request.uploadId)) ?? [];
      parts[Number(request.index)] = String(request.data);
      uploads.set(String(request.uploadId), parts);
    }
    if (request.op === 'open') opens.push(decoded(request.payload as never) as Record<string, unknown>);
    if (request.op === 'fast-policy' && state.dropPolicy) throw new Error('the policy did not reach the other computer');
    const result = await remote.handle(CONTROLLER, JSON.parse(JSON.stringify(request)));
    return { ok: true as const, result: JSON.parse(JSON.stringify(result ?? null)) };
  }
  const link = {
    captureRemoteAgentAccess: () => Object.assign(() => {}, { assertDeliveryCurrent: () => {} }),
    invokeRemoteAgent: async (_peer: string, _channel: string, args: unknown[], options?: { beforeDispatch?: () => void; onRequestWritten?: () => void }) => {
      options?.beforeDispatch?.();
      const { method } = args[0] as { method?: string };
      if (options?.onRequestWritten) writtenSends.push(method);
      if (method && method === state.loseReplyTo) {
        options?.onRequestWritten?.();
        throw Object.assign(new DeviceLinkError('NOT_CONNECTED', 'relay connection lost'), { inFlight: true });
      }
      return handle(args[0] as Record<string, unknown>);
    },
  };
  const bindings = new Map<string, ProviderGroupBinding>();
  const readProviderGroupBinding = (sessionId: string) => bindings.get(sessionId) ?? null;
  const base = {
    link: () => link, readProviderGroupBinding,
    rgPath: () => path.join(workDir, 'rg'), mcpProviders: [], prepareMcpBridge: async () => null,
    disabledSkillPaths: () => [],
  };
  const starter = createHostScheduleAgentStarter({ ...base, isGroupAssigned: id => isHostGroupAssigned(readProviderGroupBinding(id)) });
  const unwired = createHostScheduleAgentStarter(base);
  async function run(sessionId: string, options: { resumeSessionId?: string; use?: typeof starter; startupSignal?: AbortSignal } = {}) {
    const session = await (options.use ?? starter)({ deviceId: PEER, agentKind: 'claude-code', options: {
      sessionId, workingDir: workDir, model: 'claude-fable-5-2', providerId: 'anthropic-lab',
      ...(options.resumeSessionId ? { resumeSessionId: options.resumeSessionId } : {}),
      ...(options.startupSignal ? { startupSignal: options.startupSignal } : {}),
    } });
    try {
      await session.send({ type: 'user', content: 'hello' });
      for await (const event of session.events()) if (event.type === 'done') break;
      return session.id;
    } finally {
      await session.close({ reason: 'navigation' });
    }
  }
  const sync = createGroupFastPolicySync({
    store: { outgoing: () => null, prepare: async () => assert.fail('not used'), acknowledge: async () => {} } as never,
    readGroup: () => null, listGroups: () => ({}), eligible: () => true, ownerKey: () => 'owner', captureScope: () => () => {},
    invoke: (_device, request) => handle(request), receiveLocal: async () => undefined, notify: async () => undefined,
  });
  let revision = 0;
  const bind = (sessionId: string, allowFast: boolean) => sync.send(PEER, {
    group: GROUP, revision: ++revision, allowFast, binding: { sessionId, controllerDeviceId: CONTROLLER },
  }, () => {}, true);
  return { starter, workDir, opens, starts, writtenSends, state, bindings, run, bind, unwired };
}

test('a message the user sent from the Host is reported as possibly run when its reply is lost', async t => {
  const { starter, workDir, state, writtenSends } = fixture(t);
  const session = await starter({ deviceId: PEER, agentKind: 'claude-code', options: {
    sessionId: 'reply-lost', workingDir: workDir, model: 'claude-fable-5-2', providerId: 'anthropic-lab',
  } });
  try {
    state.loseReplyTo = 'send';
    await session.send({ type: 'user', content: 'hello' }, { [REPORT_UNKNOWN_TURN_OUTCOME]: true });
    for await (const event of session.events()) {
      if (event.type !== 'error') continue;
      assert.equal((event.data as { reason?: string }).reason, TURN_OUTCOME_UNKNOWN_REASON);
      break;
    }
    assert.deepEqual(writtenSends, ['send']);
  } finally {
    await session.close({ reason: 'navigation' });
  }
});

for (const method of ['send', 'steer'] as const) {
  test(`scheduled and team messages keep their delivery check when the reply is lost: ${method}`, async t => {
    const { starter, workDir, state, writtenSends } = fixture(t);
    const session = await starter({ deviceId: PEER, agentKind: 'claude-code', options: {
      sessionId: `untracked-${method}`, workingDir: workDir, model: 'claude-fable-5-2', providerId: 'anthropic-lab',
    } });
    try {
      state.loseReplyTo = method;
      const error = await session[method]!({ type: 'user', content: 'hello' }).then(() => null, (failure: unknown) => failure);
      assert.equal(isUndispatchedRemoteInput(error), true);
      assert.deepEqual(writtenSends, []);
    } finally {
      await session.close({ reason: 'navigation' });
    }
  });
}

test('the Host group rule matches the desktop one: a group binding counts, a plugin group or no binding does not', () => {
  assert.equal(isHostGroupAssigned({ providerId: GROUP }), true);
  const pluginGroup = pluginEngineProviderId('cindy-lab:engine');
  assert.equal(isPluginGroupProviderId(pluginGroup), true);
  assert.equal(isHostGroupAssigned({ providerId: pluginGroup }), false);
  assert.equal(isHostGroupAssigned(null), false);
  assert.match(PROVIDER_GROUP_ASSIGNED_NOTES.role, /groupAssigned/);
});

test('first and continued turns of a group task sent to another computer open with groupAssigned, a task without a group does not', async t => {
  const f = fixture(t);
  f.bindings.set('grouped', { providerId: GROUP, memberKey: MEMBER, at: 1 });
  const native = await f.run('grouped');
  await f.run('grouped', { resumeSessionId: native });
  await f.run('plain');
  assert.deepEqual(f.opens.map(open => open.groupAssigned), [true, true, undefined]);
  assert.deepEqual(f.opens.map(open => (open.options as { resumeSessionId?: string }).resumeSessionId), [undefined, native, undefined]);
  assert.deepEqual(f.starts.map(start => start.required), [true, true, false]);
});

test('with fast turned off and the policy send answered false, the other computer refuses fast this turn, and allows it once a rebind confirms', async t => {
  const f = fixture(t);
  f.bindings.set('grouped', { providerId: GROUP, memberKey: MEMBER, at: 1 });
  f.state.dropPolicy = true;
  assert.equal(await f.bind('grouped', false), false);
  const native = await f.run('grouped');
  assert.deepEqual(f.starts.at(-1), { required: true, fastAllowed: false });
  f.state.dropPolicy = false;
  assert.equal(await f.bind('grouped', true), true);
  await f.run('grouped', { resumeSessionId: native });
  assert.deepEqual(f.starts.at(-1), { required: true, fastAllowed: true });
});

test('a task without a group binding opens exactly as before the group rule was wired', async t => {
  const f = fixture(t);
  await f.run('plain', { use: f.unwired });
  await f.run('plain');
  const [before, after] = f.opens.map(open => JSON.parse(JSON.stringify(open)) as Record<string, unknown>);
  assert.deepEqual(Object.keys(after!).sort(), Object.keys(before!).sort());
  assert.deepEqual(after, before);
});

test('stopping a task while the other computer is still starting returns at once and can be sent again', async t => {
  const f = fixture(t);
  const stop = new AbortController();
  let finish = () => {};
  const starting = new Promise<void>(entered => {
    f.state.starting = () => new Promise<void>(resolve => { finish = resolve; entered(); });
  });
  const running = f.run('plain', { startupSignal: stop.signal });
  await starting;
  stop.abort(new Error('stopped by the user'));
  await assert.rejects(running, /stopped by the user/);
  f.state.starting = null;
  finish();
  await f.run('plain', { startupSignal: new AbortController().signal });
  assert.equal(f.starts.length, 2);
});
