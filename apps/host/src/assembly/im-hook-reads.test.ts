import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { TELEGRAM_DEFAULT_BEHAVIOR } from '@cindy/im';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, hostIpcFingerprint, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import {
  dataOwnerStorageKey,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  onAppSessionInvalidated,
} from '../../../desktop/src/main/appSessionState.ts';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.ts';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.ts';
import { createOwnerScopedImSecretStore } from '../../../desktop/src/main/im/ownerScopedSecretStore.ts';
import { secretKeyPrefixFor } from '../../../desktop/src/main/im/shared/botImConnectionStore.ts';
import { patchTelegramBehavior, patchTelegramPersona } from '../../../desktop/src/main/im/telegram/behaviorStore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { hookGroupMessages } from '../../../desktop/src/main/localDb/schema.ts';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.ts';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.ts';
import { mergeHostIpcBindings, type HostIpcBinding } from '../ipc-bindings/index.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.ts';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from './manifest.ts';
import { wireImHookReads } from './wiring/im-hook-reads.ts';
import { createSessionControlAdmission } from './wiring/services.ts';

const family = 'im-hook-reads';
const entries = HOST_IPC_FAMILIES[family]!;
const CHANNELS = [
  'botImConnection:get-imessage-config',
  'maker:group-bot-settings:list',
  'maker:hook-control:telegram-behavior-get',
  'maker:hook-control:workspace-provider-source-get',
  'telegramBot:get-behavior',
  'telegramBot:get-persona',
  'telegramBot:list-groups',
] as const;
type Channel = typeof CHANNELS[number];
const IMESSAGE_ID = 'a1b2c3d4e5f6';
const GROUP_ID = randomUUID();
const BACKUP_GROUP_ID = randomUUID();
const OFFICIAL_BINDING = 'tg-binding-1';
const PROOF = 'a'.repeat(64);
const SQLITE_FILE = /\.(?:db|sqlite)(?:-wal|-shm|-journal)?$/;

const blueBubbles = {
  serverUrl: 'http://192.168.1.20:1234',
  ownerAddress: 'Owner@Example.com',
  listenHost: '127.0.0.1',
  listenPort: 4567,
  chatGuids: ['iMessage;-;owner@example.com'],
};

function snapshotTree(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file, { bigint: true });
      if (SQLITE_FILE.test(name)) continue;
      out.set(path.relative(root, file), `${stat.mode}:${stat.ino}:${stat.size}:${stat.mtimeNs}`);
      if (stat.isDirectory()) walk(file);
    }
  };
  walk(root);
  return out;
}

async function createFixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'im-hook-reads-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const prevAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (prevAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = prevAppData;
  });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const retired = path.join(root, 'retired');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(retired, { recursive: true });

  let held = false;
  let holdGeneration = 0;
  let boundaryPending = false;
  let onCheck: (() => void) | undefined;
  let credentialsAvailable = true;
  const layout = hostRuntimeLayout();
  const gate = await admitHostProfile(profile, layout.drizzleDir, {
    target: profile,
    importSource: retired,
    assertCurrent() {},
    async verifyRetirement(dir) {
      return { profile: dir, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => held);
  assert.ok(gate.admission);
  t.after(() => gate.release());
  configureAppDataDir(root);
  configureSqliteVecExtPath(layout.sqliteVecPath);

  const openOwner = async (ownerId: string) => {
    configureHostOwner({ userDataDir: profile, ownerId });
    const opened = await openOwnerDatabase({
      userDataDir: profile,
      ownerId,
      isPackaged: false,
      drizzleDir: layout.drizzleDir,
      sqliteVecExtPath: layout.sqliteVecPath,
      admission: gate.admission!,
    });
    const client = createDbClientForHandle(opened);
    setCurrentDbClient(client, ownerId);
    return {
      ownerId,
      client,
      root: ownerScopedPath(profile, ownerId),
      close() {
        clearCurrentDbClient(client);
        opened.db.close();
      },
    };
  };
  let owner = await openOwner('owner-alpha');
  t.after(() => owner.close());

  const credentials = await createPreparedLinuxCredentialStore({
    userDataDir: profile,
    keyPromise: Promise.resolve(randomBytes(16)),
  });
  const codec = {
    decryptions: 0,
    encrypt: (value: string) => credentials.encrypt(value),
    decrypt(value: string) {
      codec.decryptions += 1;
      return credentials.decrypt(value);
    },
  };
  const secretsFor = (ownerId: string) => createOwnerScopedImSecretStore({
    userDataDir: () => profile,
    ownerStorageKey: () => dataOwnerStorageKey(ownerId),
    isAvailable: () => true,
    encrypt: value => credentials.encrypt(value),
    decrypt: value => credentials.decrypt(value),
  });

  const sessionAdmission = createSessionControlAdmission(gate.admission, getActiveDataOwnerPushStamp, onAppSessionInvalidated)!;
  t.after(() => sessionAdmission.dispose());
  const controllers = createHostConfirmations({
    current: () => !boundaryPending && Boolean(getActiveDataOwnerPushStamp().dataOwnerId),
  });
  t.after(() => controllers.close());

  const official = {
    connected: true,
    bindingId: OFFICIAL_BINDING as string | null,
    pending: null as PromiseWithResolvers<void> | null,
    entered: null as PromiseWithResolvers<void> | null,
  };
  const officialManager = {
    async getTelegramBehavior(bindingId: string) {
      official.entered?.resolve();
      if (official.pending) await official.pending.promise;
      return {
        bound: true,
        bindingId,
        emojiReactions: 'minimal' as const,
        replyQuoteDm: 'first' as const,
        replyQuoteGroup: 'all' as const,
        groupActivation: { '-100777': 'always' as const },
      };
    },
    snapshot() {
      return { telegram: { binding: official.bindingId ? { state: 'confirmed', bindingId: official.bindingId } : null } };
    },
  };
  const officialConnection = {
    manager: () => officialManager,
    officialSettings: () => ({ assertCurrent() {} }),
  };

  const ownerStamp = () => getActiveDataOwnerPushStamp();
  const taskWriteAdmission = {
    assertWritable() {
      if (held) throw new Error('Profile held');
    },
    profileHoldGeneration: () => holdGeneration,
    readOwnerStamp: ownerStamp,
    isOwnerBoundaryPending: () => boundaryPending || isAppSessionBoundaryPending(),
  };
  const wired = wireImHookReads({
    admission: gate.admission,
    captureDocument: caller => controllers.captureDocument(caller, ownerStamp, sessionAdmission.current() ?? gate.admission ?? null),
    captureOfficialIm: (() => (official.connected ? officialConnection : null)) as never,
    captureOwnerCredentials: ((grant: unknown, authorize: () => void) => grant === 'codec' && credentialsAvailable
      ? {
        encrypt: (value: string) => { authorize(); return codec.encrypt(value); },
        decrypt: (value: string) => { authorize(); const plain = codec.decrypt(value); authorize(); return plain; },
      }
      : null) as never,
    hostWriteRefusal: () => {
      onCheck?.();
      return held ? 'fixture hold' : null;
    },
    profileDir: profile,
    readSessionOwnerStamp: ownerStamp,
    sessionControlAdmission: sessionAdmission,
    taskWriteAdmission: taskWriteAdmission as never,
  });

  const eventHub = createEventHub();
  const assemblyContext = createHostAssemblyContext({
    profileDir: profile,
    runtime: { owner: owner.ownerId } as never,
    eventHub,
    assertWritable: taskWriteAdmission.assertWritable,
    localDbAdmission: taskWriteAdmission,
    profileHoldGeneration: () => holdGeneration,
    ...wired,
  } as never);
  const assembly = HOST_FAMILY_ASSEMBLY.find(item => item.family === family)!;
  assert.ok(assembly);
  let afterRead: (() => void) | undefined;
  const assembled = mergeHostIpcBindings(assembleHostFamilies([assembly], assemblyContext));
  assert.deepEqual(Object.keys(assembled).sort(), [...CHANNELS]);
  const bindings: Record<string, HostIpcBinding> = Object.fromEntries(Object.entries(assembled).map(([channel, run]) => [
    channel,
    async (args: readonly unknown[], caller: Parameters<HostIpcBinding>[1]) => {
      const result = await run(args, caller);
      afterRead?.();
      return result;
    },
  ]));

  const token = 'fixture-im-hook-reads-token';
  const instanceId = 'fixture-im-hook-reads-host';
  const mismatches: unknown[] = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const ipcRoute = createHostIpcRoute({
    instanceId,
    entries,
    bindings,
    readOwnerStamp: ownerStamp,
    isOwnerBoundaryPending: taskWriteAdmission.isOwnerBoundaryPending,
    assertWritable: taskWriteAdmission.assertWritable,
    captureReplyScope: createHostReplyScopes(assemblyContext, HOST_FAMILY_ASSEMBLY),
    log: (record: { channel: string; outcome: string }) => {
      if (record.outcome === 'result_mismatch') mismatches.push(record);
    },
  });
  const server = createHostServer({
    instanceId,
    token,
    ipcRoute,
    events: eventHub,
    service: {},
    probe: () => ({}),
    readSessionOwnerStamp: ownerStamp,
    isOwnerReady: () => !boundaryPending && Boolean(ownerStamp().dataOwnerId),
    connectController(...args: Parameters<typeof controllers.connect>) {
      const stamp = ownerStamp();
      const disconnect = controllers.connect(...args);
      return Object.assign(() => disconnect(), {
        registerDocument: (document: string, deliver: Parameters<typeof disconnect.registerDocument>[2]) =>
          disconnect.registerDocument(document, stamp, deliver),
      });
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const connectWindow = async (documentId = `doc-${randomUUID()}`) => {
    const stamp = ownerStamp();
    const headers = {
      authorization: `Bearer ${token}`,
      'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': randomUUID(),
      'x-cindy-host-owner': stamp.dataOwnerId!,
      'x-cindy-host-owner-generation': String(stamp.ownerGeneration),
    };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(`${baseUrl}/events${query}`, { headers, signal }),
      onState(state) { if (state.status === 'connected') ready.resolve(); },
      onError: ready.reject,
      onEvent() {},
    });
    t.after(() => stream.stop());
    await ready.promise;
    const post = async (
      document: string | null,
      channel: string,
      body: Record<string, unknown>,
      opts: { owner?: HostIpcOwnerStamp } = {},
    ) => {
      const entry = entries.find(item => item.channel === channel);
      const res = await fetch(`${baseUrl}/api/ipc/${encodeURIComponent(channel)}`, {
        method: 'POST',
        headers: {
          ...headers,
          'content-type': 'application/json',
          ...(document !== null ? { 'x-cindy-ipc-document': document } : {}),
          ...(entry ? { 'x-cindy-ipc-contract': hostIpcFingerprint(entry) } : {}),
        },
        body: JSON.stringify({ owner: opts.owner ?? stamp, ...body }),
      });
      return { status: res.status, body: await res.json() as { ok: boolean; result?: unknown; error?: { code: string } } };
    };
    const opened = await post(documentId, DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = opened.body.result;
    return {
      call: (channel: string, args: unknown[], opts?: { owner?: HostIpcOwnerStamp }) =>
        post(documentId, channel, { args, documentTicket: ticket }, opts),
      callWithoutDocument: (channel: string, args: unknown[]) => post(null, channel, { args }),
      retire: () => post(documentId, DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket }),
    };
  };

  return {
    profile,
    codec,
    official,
    wired,
    connectWindow,
    get owner() { return owner; },
    secrets: () => secretsFor(owner.ownerId),
    setAfterRead(next: (() => void) | undefined) { afterRead = next; },
    setCheckHook(next: (() => void) | undefined) { onCheck = next; },
    setCredentialsAvailable(next: boolean) { credentialsAvailable = next; },
    setHold(next: boolean) {
      if (held !== next) {
        held = next;
        holdGeneration += 1;
      }
    },
    setBoundaryPending(next: boolean) { boundaryPending = next; },
    async switchOwner(ownerId: string) {
      owner.close();
      owner = await openOwner(ownerId);
      return owner;
    },
  };
}

type Fixture = Awaited<ReturnType<typeof createFixture>>;

function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function seedAccount(f: Fixture) {
  const root = f.owner.root;
  writeJson(path.join(root, 'hook-workspace-provider-source.json'), {
    entries: [
      { channel: 'slack', teamId: 'T1', workspace: 'alpha', providerId: 'provider-a', adoptionProof: PROOF },
      { channel: 'telegram', teamId: null, workspace: 'beta', providerId: 'provider-b', modelGroup: null, agentDeviceId: 'mac.studio' },
      { channel: 'feishu', teamId: null, workspace: 'gamma', providerId: 'provider-c', adoptionProof: 'not-a-proof' },
      { channel: 'email', teamId: null, workspace: 'delta', providerId: 'provider-d' },
    ],
    editedProofs: { alpha: PROOF },
  });
  patchTelegramBehavior({ emojiReactions: 'expressive', replyQuoteGroup: 'first', replyQuoteDm: 'off', groupActivation: { '-21': 'always' } });
  patchTelegramPersona({ botName: 'Fixture Bot', soul: 'calm and brief' });
  const settingsDir = path.join(root, 'chat-group-bot-settings');
  writeJson(path.join(settingsDir, `${GROUP_ID}.json`), {
    version: 1,
    bots: {
      'bot-a': { settings: { projectMode: 'none', whoCanAsk: 'trusted', trustedMemberIds: ['m1'] }, runtime: { guestPaused: true } },
    },
  });
  writeJson(path.join(settingsDir, `${BACKUP_GROUP_ID}.json.bak`), {
    version: 1,
    bots: { 'bot-b': { settings: { systemPrompt: 'from backup' } } },
  });
  writeJson(path.join(root, 'bot-im-connections.json'), {
    version: 1,
    connections: { [IMESSAGE_ID]: { id: IMESSAGE_ID, channel: 'imessage', name: 'Home Mac' } },
  });
  const secrets = f.secrets();
  assert.equal(secrets.secrets.write(`${secretKeyPrefixFor(IMESSAGE_ID)}bluebubbles-config`, JSON.stringify({ ...blueBubbles, password: 'never-returned' })), true);
  assert.ok(secrets.secrets.prepareTelegramBinding?.(`21:${randomUUID()}`, 'telegram-owner')?.());
  for (const id of ['21', '31']) {
    f.owner.client.drizzle.insert(hookGroupMessages).values({
      provider: `telegram-personal:${id}`,
      chatId: `-${id}`,
      messageId: id,
      chatName: `Group ${id}`,
      author: 'member',
      text: 'hello',
      sentAt: 1,
      createdAt: 1,
    }).run();
  }
}

function argsFor(channel: Channel): unknown[] {
  switch (channel) {
    case 'botImConnection:get-imessage-config': return [{ id: IMESSAGE_ID }];
    case 'maker:group-bot-settings:list': return [GROUP_ID];
    case 'maker:hook-control:telegram-behavior-get': return [{ bindingId: OFFICIAL_BINDING }];
    default: return [];
  }
}

test('all seven reads return the saved account view over real HTTP IPC and leave the profile untouched', async context => {
  const f = await createFixture(context);
  seedAccount(f);
  const win = await f.connectWindow();
  const before = snapshotTree(f.profile);
  const results = Object.fromEntries(await Promise.all(CHANNELS.map(async channel => {
    const res = await win.call(channel, argsFor(channel));
    assert.equal(res.status, 200, channel);
    return [channel, res.body.result] as const;
  })));
  const backup = await win.call('maker:group-bot-settings:list', [BACKUP_GROUP_ID]);
  const unknownGroup = await win.call('maker:group-bot-settings:list', [randomUUID()]);
  assert.deepEqual(snapshotTree(f.profile), before);

  assert.deepEqual(results['botImConnection:get-imessage-config'], {
    serverUrl: 'http://192.168.1.20:1234',
    ownerAddress: 'owner@example.com',
    listenHost: '127.0.0.1',
    listenPort: 4567,
    chatGuids: ['iMessage;-;owner@example.com'],
    groupAliases: ['Cindy'],
  });
  const groups = results['maker:group-bot-settings:list'] as Record<string, { settings: Record<string, unknown>; runtime: Record<string, unknown> }>;
  assert.deepEqual(Object.keys(groups), ['bot-a']);
  assert.equal(groups['bot-a']!.settings.whoCanAsk, 'trusted');
  assert.deepEqual(groups['bot-a']!.settings.trustedMemberIds, ['m1']);
  assert.equal(groups['bot-a']!.runtime.guestPaused, true);
  assert.equal(backup.status, 200);
  assert.equal((backup.body.result as Record<string, { settings: { systemPrompt: string } }>)['bot-b']!.settings.systemPrompt, 'from backup');
  assert.deepEqual(unknownGroup.body, { ok: true, result: {} });
  assert.deepEqual(results['maker:hook-control:telegram-behavior-get'], {
    behavior: {
      bound: true,
      bindingId: OFFICIAL_BINDING,
      emojiReactions: 'minimal',
      replyQuoteDm: 'first',
      replyQuoteGroup: 'all',
      groupActivation: { '-100777': 'always' },
    },
  });
  assert.deepEqual(results['maker:hook-control:workspace-provider-source-get'], {
    entries: [
      { channel: 'slack', teamId: 'T1', workspace: 'alpha', providerId: 'provider-a' },
      { channel: 'telegram', teamId: null, workspace: 'beta', providerId: 'provider-b', agentDeviceId: 'mac.studio', modelGroup: null },
    ],
  });
  assert.deepEqual(results['telegramBot:get-behavior'], {
    emojiReactions: 'expressive',
    replyQuoteGroup: 'first',
    replyQuoteDm: 'off',
    groupActivation: { '-21': 'always' },
  });
  assert.deepEqual(results['telegramBot:get-persona'], { botName: 'Fixture Bot', soul: 'calm and brief' });
  assert.deepEqual(results['telegramBot:list-groups'], { groups: [{ chatId: '-21', chatName: 'Group 21', activation: 'always' }] });

  await f.switchOwner('owner-beta');
  const fresh = await f.connectWindow();
  const empty = Object.fromEntries(await Promise.all(CHANNELS.map(async channel =>
    [channel, (await fresh.call(channel, argsFor(channel))).body] as const)));
  assert.equal(empty['botImConnection:get-imessage-config']!.error?.code, 'NOT_FOUND');
  assert.deepEqual(empty['maker:group-bot-settings:list']!.result, {});
  assert.deepEqual(empty['maker:hook-control:workspace-provider-source-get']!.result, { entries: [] });
  assert.deepEqual(empty['telegramBot:get-behavior']!.result, { ...TELEGRAM_DEFAULT_BEHAVIOR });
  assert.deepEqual(empty['telegramBot:get-persona']!.result, { botName: '', soul: '' });
  assert.deepEqual(empty['telegramBot:list-groups']!.result, { groups: [] });
  assert.equal(fs.existsSync(f.owner.root) && fs.readdirSync(f.owner.root).some(name => !SQLITE_FILE.test(name)), false);
});

function linkFile(t: TestContext, target: string, link: string) {
  try {
    fs.symlinkSync(target, link, 'file');
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(code ?? '')) throw error;
    t.diagnostic(`file symlinks unavailable (${code}); symlink refusal not exercised`);
    return false;
  }
}

test('personal Telegram groups follow the prepared binding, never revive a disconnected legacy bot, ignore an unmigrated token only another owner can claim and refuse unsafe credential files', async context => {
  const f = await createFixture(context);
  const win = await f.connectWindow();
  for (const id of ['21', '31']) {
    f.owner.client.drizzle.insert(hookGroupMessages).values({
      provider: `telegram-personal:${id}`, chatId: `-${id}`, messageId: id, chatName: null,
      author: 'member', text: 'hello', sentAt: 1, createdAt: 1,
    }).run();
  }
  const store = f.secrets();
  const binding = store.scopedSecretPath('telegram-bot-binding')!;
  const legacy = store.scopedSecretPath('telegram-bot-token')!;
  const expectRead = async (expected: '21' | '31' | 'empty' | 'refused') => {
    const before = snapshotTree(f.profile);
    const { status, body } = await win.call('telegramBot:list-groups', []);
    assert.deepEqual(snapshotTree(f.profile), before);
    if (expected === 'refused') {
      assert.equal(body.error?.code, 'PRECONDITION_FAILED');
      assert.equal(body.result, undefined);
      return;
    }
    assert.equal(status, 200);
    const groups = expected === 'empty' ? [] : [{ chatId: `-${expected}`, chatName: null, activation: 'mention' }];
    assert.deepEqual(body.result, { groups });
  };

  assert.ok(store.secrets.write('telegram-bot-token', `31:${randomUUID()}`));
  await expectRead('31');
  const legacyBytes = fs.readFileSync(legacy);
  assert.ok(store.secrets.prepareTelegramBinding?.(`21:${randomUUID()}`, 'telegram-owner')?.());
  await expectRead('21');
  assert.ok(store.secrets.removeConfirmed?.('telegram-bot-token'));
  await expectRead('empty');
  fs.writeFileSync(legacy, legacyBytes);
  await expectRead('empty');

  assert.ok(store.secrets.prepareTelegramBinding?.(`21:${randomUUID()}`, 'telegram-owner')?.());
  await expectRead('21');
  f.codec.decryptions = 0;
  fs.writeFileSync(`${binding}.bak`, 'unsettled');
  await expectRead('refused');
  fs.unlinkSync(`${binding}.bak`);
  assert.equal(f.codec.decryptions, 0);

  const ownerKey = dataOwnerStorageKey(f.owner.ownerId);
  const imMarker = path.join(f.profile, 'im-legacy-owner.json');
  const claimMarker = path.join(f.profile, '.owner-namespace-claim-v1.json');
  const savedClaim = fs.existsSync(claimMarker) ? fs.readFileSync(claimMarker) : null;
  const unmigrated = ['telegram-bot-token.enc', 'telegram-bot-token.enc.bak', 'telegram-bot-binding.enc']
    .map(name => path.join(path.dirname(binding), name));
  for (const file of unmigrated) fs.writeFileSync(file, 'unmigrated');
  const cases: [string | null, { ownerKey: string; complete: boolean } | null, '21' | 'refused'][] = [
    [null, null, '21'],
    ['other-owner', null, '21'],
    [ownerKey, null, 'refused'],
    [null, { ownerKey: 'other-owner', complete: true }, '21'],
    [null, { ownerKey, complete: false }, '21'],
    [null, { ownerKey, complete: true }, 'refused'],
    ['other-owner', { ownerKey, complete: true }, '21'],
  ];
  for (const [imOwner, claim, expected] of cases) {
    fs.rmSync(imMarker, { force: true });
    fs.rmSync(claimMarker, { force: true });
    if (imOwner) fs.writeFileSync(imMarker, JSON.stringify({ ownerKey: imOwner }));
    if (claim) fs.writeFileSync(claimMarker, JSON.stringify({ version: 1, ...claim }));
    const decryptedBefore: number = f.codec.decryptions;
    await expectRead(expected);
    if (expected === 'refused') assert.equal(f.codec.decryptions, decryptedBefore);
  }
  fs.rmSync(imMarker, { force: true });
  fs.rmSync(claimMarker, { force: true });
  if (savedClaim) fs.writeFileSync(claimMarker, savedClaim);
  for (const file of unmigrated) fs.unlinkSync(file);

  f.codec.decryptions = 0;
  const other = `${binding}.other`;
  fs.linkSync(binding, other);
  await expectRead('refused');
  fs.unlinkSync(binding);
  if (linkFile(context, other, binding)) {
    await expectRead('refused');
    fs.unlinkSync(binding);
  }
  fs.writeFileSync(binding, '{}');
  await expectRead('refused');
  assert.equal(f.codec.decryptions, 0);
});

test('every read refuses Device Link, missing or retired windows, malformed parameters and a switched account', async context => {
  const f = await createFixture(context);
  seedAccount(f);
  const win = await f.connectWindow();
  const stamp = getActiveDataOwnerPushStamp();

  for (const [channel, args] of [
    ['botImConnection:get-imessage-config', [{ id: '' }]],
    ['botImConnection:get-imessage-config', [{ id: 'not-a-connection' }]],
    ['maker:group-bot-settings:list', ['not-a-uuid']],
    ['maker:group-bot-settings:list', []],
    ['maker:hook-control:telegram-behavior-get', [{ bindingId: '' }]],
    ['maker:hook-control:telegram-behavior-get', [{ bindingId: 'x'.repeat(257) }]],
    ['telegramBot:get-behavior', [{ extra: true }]],
  ] as const) {
    const res = await win.call(channel, [...args]);
    assert.equal(res.status, 400, channel);
    assert.equal(res.body.error?.code, 'INVALID_PARAMS', channel);
    assert.equal(res.body.result, undefined, channel);
  }

  for (const channel of CHANNELS) {
    const caller = {
      caller: 'local' as const,
      callerDocument: 'doc-remote',
      owner: stamp,
      signal: new AbortController().signal,
      assertCallerAuthorized() {},
      registerReplyCheck() {},
      onReplyFinished() {},
    };
    await assert.rejects(
      async () => runDeviceLinkInvokeContext({ controllerDeviceId: 'remote-dev', channel }, () => f.wired.captureImHookReads(caller as never)),
      { code: 'PERMISSION_DENIED' },
      channel,
    );
    const noDocument = await win.callWithoutDocument(channel, argsFor(channel));
    assert.equal(noDocument.status, 403, channel);
  }

  const retiring = await f.connectWindow();
  assert.equal((await retiring.call('telegramBot:get-persona', [])).status, 200);
  assert.equal((await retiring.retire()).status, 200);
  for (const channel of CHANNELS) {
    const res = await retiring.call(channel, argsFor(channel));
    assert.notEqual(res.status, 200, channel);
    assert.equal(res.body.result, undefined, channel);
  }

  f.setBoundaryPending(true);
  for (const channel of CHANNELS) {
    const res = await win.call(channel, argsFor(channel));
    assert.notEqual(res.status, 200, channel);
    assert.equal(res.body.result, undefined, channel);
  }
  f.setBoundaryPending(false);

  f.official.connected = false;
  const disconnected = await win.call('maker:hook-control:telegram-behavior-get', argsFor('maker:hook-control:telegram-behavior-get'));
  assert.equal(disconnected.body.error?.code, 'HOOK_NOT_CONNECTED');
  f.official.connected = true;
  f.official.bindingId = 'tg-binding-2';
  const rebound = await win.call('maker:hook-control:telegram-behavior-get', argsFor('maker:hook-control:telegram-behavior-get'));
  assert.equal(rebound.body.error?.code, 'HOOK_NOT_CONNECTED');
  f.official.bindingId = OFFICIAL_BINDING;

  await f.switchOwner('owner-beta');
  for (const channel of CHANNELS) {
    const res = await win.call(channel, argsFor(channel), { owner: stamp });
    assert.equal(res.status, 409, channel);
    assert.equal(res.body.result, undefined, channel);
  }
});

test('a hold before, during or after the last read check withholds the result, and the next read after release succeeds', async context => {
  const f = await createFixture(context);
  seedAccount(f);
  const win = await f.connectWindow();
  const expectWithheld = async (channel: Channel) => {
    const res = await win.call(channel, argsFor(channel));
    assert.notEqual(res.status, 200, channel);
    assert.equal(res.body.result, undefined, channel);
  };
  const expectServed = async (channel: Channel) => {
    const res = await win.call(channel, argsFor(channel));
    assert.equal(res.status, 200, channel);
    assert.notEqual(res.body.result, undefined, channel);
  };

  f.setHold(true);
  for (const channel of CHANNELS) await expectWithheld(channel);
  f.setHold(false);
  for (const channel of CHANNELS) await expectServed(channel);

  for (const cycle of ['held', 'released'] as const) {
    f.official.pending = Promise.withResolvers<void>();
    f.official.entered = Promise.withResolvers<void>();
    const reading = win.call('maker:hook-control:telegram-behavior-get', argsFor('maker:hook-control:telegram-behavior-get'));
    await f.official.entered.promise;
    f.setHold(true);
    if (cycle === 'released') f.setHold(false);
    f.official.pending.resolve();
    const res = await reading;
    assert.notEqual(res.status, 200, cycle);
    assert.equal(res.body.result, undefined, cycle);
    f.official.pending = null;
    f.official.entered = null;
    f.setHold(false);
    await expectServed('maker:hook-control:telegram-behavior-get');
  }

  for (const cycle of ['held', 'released'] as const) {
    for (const channel of CHANNELS) {
      f.setAfterRead(() => {
        f.setAfterRead(undefined);
        f.setHold(true);
        if (cycle === 'released') f.setHold(false);
      });
      const res = await win.call(channel, argsFor(channel));
      assert.equal(res.status, 409, `${cycle} ${channel}`);
      assert.equal(res.body.result, undefined, `${cycle} ${channel}`);
      f.setHold(false);
      await expectServed(channel);
    }
  }
});

function replaceAtomically(file: string, bytes: Buffer) {
  const staged = `${file}.swap-${process.pid}`;
  fs.writeFileSync(staged, bytes);
  fs.renameSync(staged, file);
}

test('a save that lands at any read checkpoint is refused for retry, never answered with defaults', async context => {
  const f = await createFixture(context);
  seedAccount(f);
  const win = await f.connectWindow();
  const root = f.owner.root;
  const behaviorFile = path.join(root, 'telegram-bot-behavior.json');
  const providerFile = path.join(root, 'hook-workspace-provider-source.json');
  const groupFile = path.join(root, 'chat-group-bot-settings', `${GROUP_ID}.json`);
  const connectionsFile = path.join(root, 'bot-im-connections.json');
  const targets: { channel: Channel; file: string; save(): void }[] = [
    { channel: 'telegramBot:get-persona', file: path.join(root, 'telegram-bot-persona.json'), save: () => patchTelegramPersona({ botName: 'Renamed Bot' }) },
    { channel: 'telegramBot:get-behavior', file: behaviorFile, save: () => patchTelegramBehavior({ emojiReactions: 'minimal' }) },
    { channel: 'telegramBot:list-groups', file: behaviorFile, save: () => patchTelegramBehavior({ replyQuoteDm: 'first' }) },
    {
      channel: 'maker:hook-control:workspace-provider-source-get',
      file: providerFile,
      save: () => writeJson(providerFile, { entries: [{ channel: 'slack', teamId: 'T9', workspace: 'omega', providerId: 'provider-z' }] }),
    },
    {
      channel: 'maker:group-bot-settings:list',
      file: groupFile,
      save: () => writeJson(groupFile, { version: 1, bots: { 'bot-a': { settings: { whoCanAsk: 'everyone' } } } }),
    },
    {
      channel: 'botImConnection:get-imessage-config',
      file: connectionsFile,
      save: () => writeJson(connectionsFile, {
        version: 1,
        connections: {
          [IMESSAGE_ID]: { id: IMESSAGE_ID, channel: 'imessage', name: 'Home Mac' },
          [randomUUID()]: { id: 'other', channel: 'imessage', name: 'Office Mac' },
        },
      }),
    },
  ];
  const read = async (channel: Channel) => {
    const res = await win.call(channel, argsFor(channel));
    assert.equal(res.status, 200, channel);
    return res.body.result;
  };

  for (const target of targets) {
    const savedBytes = fs.readFileSync(target.file);
    const savedView = await read(target.channel);
    target.save();
    const nextBytes = fs.readFileSync(target.file);
    const nextView = await read(target.channel);
    assert.notDeepEqual(nextBytes, savedBytes, target.channel);
    replaceAtomically(target.file, savedBytes);

    let checkpoints = 0;
    f.setCheckHook(() => { checkpoints += 1; });
    assert.deepEqual(await read(target.channel), savedView, target.channel);
    f.setCheckHook(undefined);
    assert.ok(checkpoints > 2, target.channel);

    let refused = 0;
    for (let at = 1; at <= checkpoints; at += 1) {
      replaceAtomically(target.file, savedBytes);
      let seen = 0;
      f.setCheckHook(() => {
        seen += 1;
        if (seen === at) replaceAtomically(target.file, nextBytes);
      });
      const res = await win.call(target.channel, argsFor(target.channel));
      f.setCheckHook(undefined);
      if (res.status === 200) {
        assert.ok(
          isDeepStrictEqual(res.body.result, savedView) || isDeepStrictEqual(res.body.result, nextView),
          `${target.channel} answered ${JSON.stringify(res.body.result)} when the save landed at checkpoint ${at}`,
        );
      } else {
        assert.equal(res.body.error?.code, 'PRECONDITION_FAILED', `${target.channel} checkpoint ${at}`);
        assert.equal(res.body.result, undefined);
        refused += 1;
      }
    }
    assert.ok(refused > 0, `${target.channel} never observed the overlapping save`);
    replaceAtomically(target.file, savedBytes);
    assert.deepEqual(await read(target.channel), savedView, target.channel);
  }
});

test('personal Telegram groups answer an empty list without a credential codec until a Telegram credential exists', async context => {
  const f = await createFixture(context);
  const win = await f.connectWindow();
  const store = f.secrets();
  const empty = { ok: true, result: { groups: [] } };
  f.setCredentialsAvailable(false);
  assert.deepEqual((await win.call('telegramBot:list-groups', [])).body, empty);

  assert.ok(store.secrets.prepareTelegramBinding?.(`21:${randomUUID()}`, 'telegram-owner')?.());
  const locked = await win.call('telegramBot:list-groups', []);
  assert.equal(locked.body.error?.code, 'PRECONDITION_FAILED');
  assert.equal(locked.body.result, undefined);

  assert.ok(store.secrets.removeConfirmed?.('telegram-bot-token'));
  assert.deepEqual((await win.call('telegramBot:list-groups', [])).body, empty);
  assert.equal(f.codec.decryptions, 0);
});
