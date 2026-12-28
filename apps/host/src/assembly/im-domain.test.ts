import assert from 'node:assert/strict';
import test from 'node:test';

import { IM_COLD_SETTING_READS, IM_COLD_SETTING_WRITES } from '../../../desktop/src/main/im/coldImSettingsPause.ts';
import type { SlackHookView } from '../../../desktop/src/shared/hookControlIpc.ts';
import { createImOfficialBindings, IM_OFFICIAL_CHANNELS, type ImOfficialPorts } from './im-official.ts';
import { createImPersonalBindings, IM_PERSONAL_CHANNELS, type HostTeammateConnections, type ImPersonalPorts } from './im-personal.ts';

const ctx = {} as never;

function lease() {
  let current = true;
  return { revoke: () => { current = false; }, assertCurrent: () => { if (!current) throw Object.assign(new Error('lost'), { code: 'WRITER_ADMISSION_LOST' }); } };
}

function gate<T = void>() {
  let open!: (value: T) => void;
  const opened = new Promise<T>(resolve => { open = resolve; });
  return { opened, open };
}

function officialPorts(admission: ReturnType<typeof lease> | null) {
  const calls: string[] = [];
  const config: { companionBotIds: Record<string, string> } = { companionBotIds: {} };
  const manager = {
    snapshot: () => ({ serverMultiTeam: true }) as SlackHookView,
    armAutoBind: () => calls.push('armAutoBind'),
    revokeAndDisconnect: () => calls.push('revokeAndDisconnect'),
    setProviderEnabled: (provider: string) => calls.push(`enabled:${provider}`),
    providerBindRevoke: () => { calls.push('revoke'); return true; },
    addBinding: () => { calls.push('addBinding'); return true; },
    rebindTeam: () => { calls.push('rebind'); return true; },
    revokeTeam: async () => { calls.push('revokeTeam'); return true; },
    refreshHello: () => true,
    sync: () => calls.push('sync'),
  };
  const store = {
    get: () => config,
    setProviderDefaultWorkspace: () => calls.push('defaultWorkspace'),
    setCompanionBotId: (provider: string, botId: string) => { calls.push(`companion:${provider}`); config.companionBotIds[provider] = botId; },
    setXCompanionBotId: () => calls.push('xCompanion'),
  };
  const companionCheck = gate();
  const registration = gate<{ ok: true }>();
  let currentLease = admission;
  let currentStore: object = store;
  const ports = {
    admission: () => currentLease,
    settings: () => ({ store: currentStore, manager, assertCurrent() {} }),
    captureOwner: () => () => {},
    requireCompanion: () => companionCheck.opened,
    registerProject: () => registration.opened,
    syncProjectWorkspaces: async () => { calls.push('syncProjectWorkspaces'); },
    removeProjectFromIm: async () => { calls.push('removeProjectFromIm'); },
    broadcast: () => calls.push('broadcast'),
  } as unknown as ImOfficialPorts;
  const releaseToNewLease = () => {
    currentLease = lease();
    currentStore = { ...store, setCompanionBotId: () => calls.push('newStore:companion') };
  };
  return { ports, calls, companionCheck, registration, releaseToNewLease };
}

function personalPorts(admission: ReturnType<typeof lease> | null, withLiveTransport = false, onDispose?: () => void) {
  const calls: string[] = [];
  const archive = gate<string[]>();
  const record = { id: 'abcdef012345', channel: withLiveTransport ? 'imessage' : 'telegram', botId: 'bot-1', botContextId: 'ctx-1' };
  const live = withLiveTransport ? {
    transport: {
      kind: 'imessage',
      orchestrator: {
        turnRunner: { disposeOneSession: async () => { calls.push('disposeOneSession'); onDispose?.(); } },
        disposeAllSessions: async () => { calls.push('disposeAllSessions'); },
      },
      im: { disconnect: async () => { calls.push('disconnect'); }, clearCredentials: async () => { calls.push('clearCredentials'); } },
    },
    release: async () => { calls.push('release'); },
  } : undefined;
  const connections = {
    listPayload: () => ({ connections: [] }),
    setDiscordAccess: async () => { calls.push('discordAccess'); return {} as never; },
    feishuRegistration: {} as never,
    removal: {
      read: () => record,
      assertWritable: () => {},
      live: () => live,
      archiveLanes: () => archive.opened,
      directDeliveryDirectory: () => 'direct-deliveries',
      clearDirectDeliveries: () => calls.push('clearDirectDeliveries'),
      purgeSecrets: () => calls.push('purgeSecrets'),
      removeRecord: async () => { calls.push('removeRecord'); },
      broadcastChanged: () => calls.push('broadcast'),
      listPayload: () => ({ connections: [] }),
      log: { info() {}, warn() {} },
    },
  } as unknown as HostTeammateConnections;
  const runtime = gate();
  const ports: ImPersonalPorts = {
    admission: () => admission,
    personal: async (provider, channel) => { calls.push(`${provider}:${channel}`); await runtime.opened; return { ok: true }; },
    connections: () => connections,
    personalChannel: () => null,
  };
  return { ports, calls, archive, runtime };
}

test('the 61 IM keys split into 31 core keys served by the Host and 30 paused advanced keys, with no overlap', () => {
  const core = [...IM_OFFICIAL_CHANNELS, ...IM_PERSONAL_CHANNELS];
  const cold = [...IM_COLD_SETTING_READS, ...IM_COLD_SETTING_WRITES];
  assert.equal(new Set(core).size, 31);
  assert.equal(new Set(cold).size, 30);
  assert.equal(new Set([...core, ...cold]).size, 61);
});

test('every core IM key refuses before touching settings while Desktop still owns the profile', async () => {
  const official = officialPorts(null);
  const personal = personalPorts(null);
  const bindings = { ...createImOfficialBindings(official.ports), ...createImPersonalBindings(personal.ports) };
  assert.deepEqual(Object.keys(bindings).sort(), [...IM_OFFICIAL_CHANNELS, ...IM_PERSONAL_CHANNELS].sort());
  for (const [channel, binding] of Object.entries(bindings)) {
    await assert.rejects(async () => binding([{ provider: 'telegram', enabled: true, id: 'abcdef012345', channel: 'telegram' }], ctx),
      { code: 'UNSUPPORTED_CAPABILITY' }, channel);
  }
  assert.deepEqual([...official.calls, ...personal.calls], []);
});

test('an official companion change is dropped when the writer admission is lost during the teammate check', async () => {
  const admission = lease();
  const { ports, calls, companionCheck } = officialPorts(admission);
  const bindings = createImOfficialBindings(ports);
  const pending = bindings['maker:hook-control:set-provider-companion']!([{ provider: 'telegram', botId: 'bot-1', expectedBotId: null }], ctx);
  admission.revoke();
  companionCheck.open();
  await assert.rejects(async () => pending, { code: 'WRITER_ADMISSION_LOST' });
  assert.deepEqual(calls, []);
});

test('an official companion change made under a lost lease is not written even after a new lease arrives', async () => {
  const admission = lease();
  const { ports, calls, companionCheck, releaseToNewLease } = officialPorts(admission);
  const pending = createImOfficialBindings(ports)['maker:hook-control:set-provider-companion']!([{ provider: 'telegram', botId: 'bot-1', expectedBotId: null }], ctx);
  admission.revoke();
  releaseToNewLease();
  companionCheck.open();
  await assert.rejects(async () => pending, { code: 'WRITER_ADMISSION_LOST' });
  assert.deepEqual(calls, []);
});

test('an official project added while the lease is lost does not change the project workspaces', async () => {
  const admission = lease();
  const { ports, calls, registration } = officialPorts(admission);
  const pending = createImOfficialBindings(ports)['maker:hook-control:add-project']!([{ directory: '/fixture/project' }], ctx);
  admission.revoke();
  registration.open({ ok: true });
  await assert.rejects(async () => pending, { code: 'WRITER_ADMISSION_LOST' });
  assert.deepEqual(calls, []);
});

test('an admitted provider toggle reaches the official settings once', async () => {
  const { ports, calls } = officialPorts(lease());
  const result = await createImOfficialBindings(ports)['maker:hook-control:set-provider-enabled']!([{ provider: 'feishu', enabled: false }], ctx);
  assert.deepEqual(calls, ['enabled:feishu']);
  assert.ok((result as { hook: SlackHookView }).hook);
});

test('a workspace sync checks its captured lease before writing and preserves the admission error', async () => {
  const admission = lease();
  const { ports, calls, registration } = officialPorts(admission);
  const syncing = gate();
  const finish = gate();
  ports.syncProjectWorkspaces = async assertCurrent => {
    syncing.open();
    await finish.opened;
    assertCurrent();
    calls.push('writeWorkspaces');
  };
  registration.open({ ok: true });
  const pending = createImOfficialBindings(ports)['maker:hook-control:add-project']!([{ directory: '/fixture/project' }], ctx);
  await syncing.opened;
  admission.revoke();
  finish.open();
  await assert.rejects(async () => pending, { code: 'WRITER_ADMISSION_LOST' });
  assert.deepEqual(calls, []);
});

test('the workspace sync reports admission loss even if it returns without writing', async () => {
  const admission = lease();
  const { ports, registration } = officialPorts(admission);
  ports.syncProjectWorkspaces = async () => { admission.revoke(); };
  registration.open({ ok: true });
  await assert.rejects(async () => createImOfficialBindings(ports)['maker:hook-control:add-project']!(
    [{ directory: '/fixture/project' }], ctx), { code: 'WRITER_ADMISSION_LOST' });
});

test('adding a project refuses its final view when the same owner loses the writer admission after the sync settles', async () => {
  const admission = lease();
  const { ports, registration } = officialPorts(admission);
  let synced = false;
  let finalSnapshots = 0;
  ports.syncProjectWorkspaces = async assertCurrent => { assertCurrent(); synced = true; };
  ports.captureOwner = () => () => { if (synced) admission.revoke(); };
  const { manager } = ports.settings()!;
  const snapshot = manager.snapshot;
  manager.snapshot = () => { finalSnapshots += 1; return snapshot(); };
  registration.open({ ok: true });
  await assert.rejects(async () => createImOfficialBindings(ports)['maker:hook-control:add-project']!(
    [{ directory: '/fixture/project' }], ctx), { code: 'WRITER_ADMISSION_LOST' });
  assert.equal(synced, true);
  assert.equal(finalSnapshots, 0);
});

test('removing a teammate connection keeps its record and credentials when the writer admission is lost mid-removal', async () => {
  const admission = lease();
  const { ports, calls, archive } = personalPorts(admission);
  const pending = createImPersonalBindings(ports)['botImConnection:remove']!([{ id: 'abcdef012345' }], ctx);
  admission.revoke();
  archive.open([]);
  await assert.rejects(async () => pending, { code: 'WRITER_ADMISSION_LOST' });
  assert.deepEqual(calls, []);
});

test('removing a live teammate connection stops before its sessions, credentials and deliveries once the lease is lost', async () => {
  const admission = lease();
  const { ports, calls, archive } = personalPorts(admission, true);
  const pending = createImPersonalBindings(ports)['botImConnection:remove']!([{ id: 'abcdef012345' }], ctx);
  admission.revoke();
  archive.open(['lane-1']);
  await assert.rejects(async () => pending, { code: 'WRITER_ADMISSION_LOST' });
  assert.deepEqual(calls, ['release']);
});

test('removing a live teammate connection stops releasing further sessions once the lease is lost mid-way', async () => {
  const admission = lease();
  const { ports, calls, archive } = personalPorts(admission, true, () => admission.revoke());
  const pending = createImPersonalBindings(ports)['botImConnection:remove']!([{ id: 'abcdef012345' }], ctx);
  archive.open(['lane-1', 'lane-2']);
  await assert.rejects(async () => pending, { code: 'WRITER_ADMISSION_LOST' });
  assert.deepEqual(calls, ['disposeOneSession', 'release']);
});

test('a personal bot change finished after the writer admission was lost is not reported as done', async () => {
  const admission = lease();
  const { ports, calls, runtime } = personalPorts(admission);
  const pending = createImPersonalBindings(ports)['telegramBot:set-online']!([{ online: true }], ctx);
  admission.revoke();
  runtime.open();
  await assert.rejects(async () => pending, { code: 'WRITER_ADMISSION_LOST' });
  assert.deepEqual(calls, ['telegram:telegramBot:set-online']);
});

test('personal channel settings fail closed until the Host provides their stores', async () => {
  const { ports } = personalPorts(lease());
  await assert.rejects(async () => createImPersonalBindings(ports)['imPersonalChannel:get']!([{ channel: 'telegram' }], ctx),
    { code: 'UNSUPPORTED_CAPABILITY' });
});
