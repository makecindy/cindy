import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import {
  checkHostIpcValue,
  findHostIpcEntry,
  HOST_INSTANCE_HEADER,
  HOST_IPC_CONTRACT_HEADER,
  HOST_IPC_FAMILIES,
  hostIpcFingerprint,
  hostIpcPath,
} from '@cindy/maker-shared/host-ipc-registry';
import { TELEGRAM_DEFAULT_BEHAVIOR } from '@cindy/im';
import { dataOwnerStorageKey } from '../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createOwnerScopedImSecretStore } from '../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { secretKeyPrefixFor } from '../../../desktop/src/main/im/shared/botImConnectionStore.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import type { TelegramHookBehaviorState } from '../../../desktop/src/shared/hookControlIpc.js';
import type { AdoptableReadScope } from '../agent/adoptableReadsCore.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { createWebAuth } from '../web-auth.mjs';
import { adoptableReadsFamily } from './adoptable-reads.js';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { wireAdoptableReads } from './wiring/adoptable-reads.js';

const requireFromDesktop = createRequire(new URL('../../../desktop/package.json', import.meta.url));
const BetterSqlite3 = requireFromDesktop('better-sqlite3') as new (file: string) => {
  exec(sql: string): void;
  close(): void;
};

const CHANNELS = [
  'botImConnection:get-imessage-config',
  'maker:group-bot-settings:list',
  'maker:hook-control:telegram-behavior-get',
  'maker:hook-control:workspace-provider-source-get',
  'telegramBot:get-behavior',
  'telegramBot:get-persona',
  'telegramBot:list-groups',
] as const;

const GROUP_UUID_1 = '11111111-2222-4333-8444-555555555555';
const GROUP_UUID_CORRUPT = '22222222-3333-4444-8555-666666666666';
const GROUP_UUID_MISSING = '33333333-4444-4555-8666-777777777777';
const IMESSAGE_ID = 'a1b2c3d4e5f6';
const TELEGRAM_ID = '112233445566';

function recordSlowFsProbe(root: string, context: TestContext) {
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(trace, 'expected test-slow-fs loader to be installed in target process');
  }
  if (!trace) return;
  trace.first.splice(0);
  const probe = path.join(root, '.slow-fs-probe-' + randomUUID());
  const startedAt = performance.now();
  fsSync.mkdirSync(probe);
  const elapsedMs = performance.now() - startedAt;
  fsSync.rmdirSync(probe);
  const positive = trace.first.find(ms => ms > 0);
  assert.ok(positive !== undefined && positive > 0);
  assert.ok(elapsedMs > 0);
  context.diagnostic(`pid=${process.pid} seed=${trace.seed} positive fs delay ms=${positive} elapsed_ms=${elapsedMs.toFixed(2)}`);
}

async function snapshotTree(root: string): Promise<Array<[string, bigint, bigint, string | null]>> {
  const names = (await fs.readdir(root, { recursive: true })).sort();
  const rows: Array<[string, bigint, bigint, string | null]> = [];
  for (const name of names) {
    const full = path.join(root, name);
    const stat = await fs.lstat(full, { bigint: true });
    rows.push([
      name,
      stat.ino,
      stat.mtimeNs,
      stat.isFile() ? (await fs.readFile(full)).toString('base64') : null,
    ]);
  }
  return rows;
}

function createFakeCodec() {
  const prefix = 'synthetic-enc:';
  return {
    encrypt(plain: string): string {
      return Buffer.from(prefix + plain, 'utf8').toString('base64');
    },
    decrypt(encoded: string): string {
      const decoded = Buffer.from(encoded, 'base64').toString('utf8');
      if (!decoded.startsWith(prefix)) throw new Error('bad ciphertext');
      return decoded.slice(prefix.length);
    },
  };
}

function ownerSecrets(profileDir: string, ownerId: string) {
  const codec = createFakeCodec();
  return createOwnerScopedImSecretStore({
    userDataDir: () => profileDir,
    ownerStorageKey: () => dataOwnerStorageKey(ownerId),
    isAvailable: () => true,
    encrypt: codec.encrypt,
    decrypt: codec.decrypt,
  });
}

function writeOwnerSecret(profileDir: string, ownerId: string, key: string, plain: string) {
  const store = ownerSecrets(profileDir, ownerId);
  store.secrets.write(key, plain);
  return store.scopedSecretPath(key)!;
}

function createTempHookDb(filePath: string) {
  const sqlite = new BetterSqlite3(filePath);
  sqlite.exec(`
    CREATE TABLE hook_group_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      thread_id TEXT NOT NULL DEFAULT '',
      message_id TEXT NOT NULL,
      chat_name TEXT,
      author TEXT NOT NULL,
      is_bot INTEGER NOT NULL DEFAULT 0,
      text TEXT NOT NULL,
      file_names TEXT,
      image_refs TEXT,
      sent_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  const db = drizzle(sqlite as never);
  return {
    sqlite,
    client: { drizzle: db, sqlite } as unknown as DbClient,
    insert(row: {
      provider: string;
      chatId: string;
      messageId: string;
      chatName: string | null;
      sentAt: number;
    }) {
      sqlite.exec(
        `INSERT INTO hook_group_messages (provider, chat_id, thread_id, message_id, chat_name, author, is_bot, text, sent_at, created_at)
         VALUES ('${row.provider}', '${row.chatId}', '', '${row.messageId}', ${row.chatName === null ? 'NULL' : `'${row.chatName}'`}, 'user', 0, 'hi', ${row.sentAt}, ${row.sentAt});`,
      );
    },
  };
}

async function createAdoptableFixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'adoptable-reads-'));
  const cleanup: Array<() => void | Promise<void>> = [];
  t.after(async () => {
    const errors: unknown[] = [];
    for (const release of cleanup.reverse()) {
      try {
        await release();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, 'adoptable read fixture cleanup failed');
  });
  cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  await fs.mkdir(profile, { recursive: true, mode: 0o700 });
  const realProfile = fsSync.realpathSync.native(profile);

  const dbPath = path.join(root, 'acct-a.sqlite');
  const tempDb = createTempHookDb(dbPath);
  cleanup.push(() => tempDb.sqlite.close());
  setCurrentDbClient(tempDb.client, 'acct-a');
  cleanup.push(() => clearCurrentDbClient(tempDb.client));

  const codec = createFakeCodec();
  const state = {
    owner: { dataOwnerId: 'acct-a' as string | null, ownerGeneration: 1 },
    pending: false,
    hold: false,
    holdGeneration: 0,
    leaseAlive: true,
    deliveryAlive: true,
    codecAvailable: true,
    officialConnected: true,
    officialBindingId: 'tg-binding-1',
    officialBehavior: {
      bound: true,
      bindingId: 'tg-binding-1',
      emojiReactions: 'minimal',
      replyQuoteDm: 'first',
      replyQuoteGroup: 'all',
      groupActivation: { '-1001': 'always' },
    } as TelegramHookBehaviorState,
    officialDelay: null as null | (() => Promise<void>),
  };

  let leaseObj = {
    profile: realProfile,
    assertCurrent() {
      if (!state.leaseAlive) {
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      }
    },
    assertDeliveryCurrent() {
      if (!state.deliveryAlive) {
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      }
    },
  };

  type OfficialSource = NonNullable<ReturnType<AdoptableReadScope['captureOfficial']>>;
  const makeOfficial = (): OfficialSource => {
    const manager = {
      async getTelegramBehavior(bindingId: string) {
        if (state.officialDelay) await state.officialDelay();
        return {
          ...state.officialBehavior,
          bindingId,
          groupActivation: { ...state.officialBehavior.groupActivation },
        };
      },
      snapshot() {
        return {
          telegram: {
            binding: state.officialBindingId
              ? { state: 'confirmed', bindingId: state.officialBindingId }
              : null,
          },
        };
      },
    };
    return {
      officialSettings() {
        return {
          manager,
          assertCurrent() {
            if (!state.officialConnected) {
              throw Object.assign(new Error('official disconnected'), { code: 'HOOK_NOT_CONNECTED' });
            }
          },
        };
      },
    };
  };

  let officialObj: OfficialSource | null = makeOfficial();

  const confirmations = createHostConfirmations({ current: () => true });
  const readOwnerStamp = () => ({ ...state.owner });
  const taskWriteAdmission = {
    readOwnerStamp,
    isOwnerBoundaryPending: () => state.pending,
    profileHoldGeneration: () => state.holdGeneration,
    assertWritable: () => assert.fail('adoptable read entered write admission'),
  };

  const wired = wireAdoptableReads({
    admission: leaseObj as never,
    sessionControlAdmission: {
      current: () => leaseObj as never,
    } as never,
    captureDocument: ((req: Parameters<typeof confirmations.captureDocument>[0]) => (
      !state.hold ? confirmations.captureDocument(req, readOwnerStamp, leaseObj as never) : null
    )) as never,
    captureOfficialIm: () => (state.officialConnected ? officialObj : null) as never,
    captureOwnerCredentials: ((kind: string, check?: () => void) => {
      assert.equal(kind, 'codec');
      check?.();
      return state.codecAvailable ? codec : null;
    }) as never,
    hostWriteRefusal: () => (state.hold ? { reason: 'profile-hold' } : null) as never,
    profileDir: realProfile,
    readSessionOwnerStamp: readOwnerStamp,
    taskWriteAdmission: taskWriteAdmission as never,
  });

  const ctx = testAssemblyContext({
    profileDir: realProfile,
    localDbAdmission: taskWriteAdmission,
    ...wired,
  });
  const entries = HOST_IPC_FAMILIES['adoptable-reads']!;
  const instanceId = 'adoptable-reads-test';
  const token = 'fixture-adoptable-token';
  const bindings = assembleHostFamilies(HOST_FAMILY_ASSEMBLY, ctx)['adoptable-reads'];
  const ipcRoute = createHostIpcRoute({
    instanceId,
    entries,
    bindings,
    captureReplyScope: createHostReplyScopes(ctx),
    ...taskWriteAdmission,
  });

  const server = createHostServer({
    instanceId,
    token,
    ipcRoute,
    probe: () => ({}),
    events: createEventHub(),
    webAuth: createWebAuth(),
    isOwnerReady: () => true,
    readSessionOwnerStamp: readOwnerStamp,
    getAuthState: () => ({ ...readOwnerStamp(), canEnterApp: true }),
    connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send);
      const register = stop.registerDocument;
      return Object.assign(() => { stop(); }, stop, {
        registerDocument: (id: string, deliver: () => boolean) => register(id, readOwnerStamp(), deliver),
      });
    },
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  cleanup.push(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));

  const externalFetchUrls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!raw.startsWith(baseUrl)) {
      externalFetchUrls.push(raw);
      throw new Error(`forbidden external network call: ${raw}`);
    }
    return realFetch(input, init);
  }) as typeof fetch;
  cleanup.push(() => {
    globalThis.fetch = realFetch;
  });

  async function connectWindow() {
    const connectionId = randomUUID();
    const documentId = randomUUID();
    const ready = Promise.withResolvers<void>();
    const headers = {
      authorization: `Bearer ${token}`,
      [HOST_INSTANCE_HEADER]: instanceId,
      'x-cindy-model-connection': connectionId,
      'x-cindy-host-owner': state.owner.dataOwnerId ?? '',
      'x-cindy-host-owner-generation': String(state.owner.ownerGeneration),
    };
    const stream = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(`${baseUrl}/events${query}`, { headers, signal }),
      onError: ready.reject,
      onEvent() {},
      onState(next) {
        if (next.status === 'connected') ready.resolve();
      },
    });
    cleanup.push(() => stream.stop());
    await ready.promise;

    const openRes = await fetch(`${baseUrl}/api/ipc/internal%3Adocument-lifetime`, {
      method: 'POST',
      headers: {
        ...headers,
        'x-cindy-ipc-document': documentId,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ operation: 'open', born: Date.now(), owner: readOwnerStamp() }),
    });
    const openBodyText = await openRes.text();
    assert.equal(openRes.status, 200, `document open failed (${openRes.status}): ${openBodyText}`);
    const openJson = JSON.parse(openBodyText) as { result: string };
    const documentTicket = openJson.result;

    async function invoke(
      channel: (typeof CHANNELS)[number],
      args: unknown[] = [],
      ownerOverride?: { dataOwnerId: string | null; ownerGeneration: number },
    ) {
      const entry = findHostIpcEntry(channel);
      assert.ok(entry);
      const res = await fetch(`${baseUrl}${hostIpcPath(channel)}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          [HOST_INSTANCE_HEADER]: instanceId,
          [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry),
          'x-cindy-model-connection': connectionId,
          'x-cindy-ipc-document': documentId,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ owner: ownerOverride ?? readOwnerStamp(), args, documentTicket }),
      });
      const body = await res.json() as { result?: unknown; error?: { code?: string; message?: string } };
      return { status: res.status, body, entry };
    }

    async function closeDocument() {
      await fetch(`${baseUrl}/api/ipc/internal%3Adocument-lifetime`, {
        method: 'POST',
        headers: {
          ...headers,
          'x-cindy-ipc-document': documentId,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ operation: 'retire', ticket: documentTicket, owner: readOwnerStamp() }),
      });
    }

    return { connectionId, documentId, documentTicket, stream, invoke, closeDocument };
  }

  return {
    root,
    profile: realProfile,
    tempDb,
    codec,
    state,
    bindings,
    ipcRoute,
    entries,
    instanceId,
    externalFetchUrls,
    connectWindow,
    replaceLease() {
      leaseObj = { ...leaseObj };
    },
    replaceOfficial() {
      officialObj = makeOfficial();
    },
  };
}

async function telegramFixture(t: TestContext) {
  const f = await createAdoptableFixture(t);
  recordSlowFsProbe(f.root, t);
  const win = await f.connectWindow();
  const store = ownerSecrets(f.profile, 'acct-a');
  const key = 'telegram-bot-token';
  const binding = store.scopedSecretPath('telegram-bot-binding')!;
  const legacy = store.scopedSecretPath(key)!;
  const bind = () => assert.ok(store.secrets.prepareTelegramBinding?.('21:' + randomUUID(), 'synthetic')?.());
  for (const id of ['21', '31']) {
    f.tempDb.insert({ provider: 'telegram-personal:' + id, chatId: '-' + id, messageId: id, chatName: null, sentAt: 1 });
  }
  const read = () => win.invoke('telegramBot:list-groups');
  const expectRead = async (expected: '21' | '31' | 'empty' | 'refused') => {
    const before = await snapshotTree(f.profile);
    const { status, body } = await read();
    assert.ok(isDeepStrictEqual(await snapshotTree(f.profile), before), 'read modified profile');
    assert.equal(f.externalFetchUrls.length, 0);
    if (expected === 'refused') {
      assert.equal(body.error?.code, 'PRECONDITION_FAILED');
      assert.equal(body.result, undefined);
    } else {
      assert.equal(status, 200);
      const groups = expected === 'empty' ? [] : [{ chatId: '-' + expected, chatName: null, activation: 'mention' }];
      assert.ok(isDeepStrictEqual(body.result, { groups }), 'unexpected group projection');
    }
  };
  return { bind, binding, legacy, read, expectRead, codec: f.codec, disconnect() {
    assert.ok(store.secrets.removeConfirmed?.(key));
  }, writeLegacy() {
    assert.ok(store.secrets.write(key, '31:' + randomUUID()));
  } };
}

test('Telegram groups use the prepared account binding without a standalone file', async t => {
  const f = await telegramFixture(t);
  f.bind();
  assert.equal(fsSync.existsSync(f.legacy), false);
  await f.expectRead('21');
});

test('Telegram groups prefer the active binding and never resurrect a disconnected legacy bot', async t => {
  const f = await telegramFixture(t);
  f.writeLegacy();
  await f.expectRead('31');
  const old = await fs.readFile(f.legacy);
  f.bind();
  await f.expectRead('21');
  f.disconnect();
  await f.expectRead('empty');
  await fs.writeFile(f.legacy, old);
  await f.expectRead('empty');
});

test('Telegram groups reject unsafe binding sources even beside a valid legacy file', async t => {
  const f = await telegramFixture(t);
  f.writeLegacy();
  f.bind();
  let decryptions = 0;
  const decrypt = f.codec.decrypt;
  f.codec.decrypt = value => { decryptions++; return decrypt(value); };
  const unscoped = path.join(path.dirname(f.binding), 'telegram-bot-binding.enc');
  for (const sibling of [f.binding + '.bak', unscoped, unscoped + '.bak']) {
    await fs.writeFile(sibling, 'unsettled');
    await f.expectRead('refused');
    await fs.unlink(sibling);
  }
  const other = f.binding + '.other';
  await fs.link(f.binding, other);
  await f.expectRead('refused');
  await fs.unlink(f.binding);
  await fs.symlink(other, f.binding);
  await f.expectRead('refused');
  await fs.unlink(f.binding);
  await fs.writeFile(f.binding, '{}');
  await f.expectRead('refused');
  assert.equal(decryptions, 0);
});

for (const timing of ['decrypt', 'query', 'late backup'] as const) {
  test('Telegram groups withhold results when the binding changes during ' + timing, async t => {
    const f = await telegramFixture(t);
    f.writeLegacy();
    f.bind();
    const decrypt = f.codec.decrypt;
    let changed = false;
    const replace = () => {
      if (timing === 'late backup') fsSync.writeFileSync(f.binding + '.bak', 'unsettled');
      else {
        const staged = f.binding + '.new';
        fsSync.copyFileSync(f.binding, staged);
        fsSync.renameSync(staged, f.binding);
      }
      changed = true;
    };
    f.codec.decrypt = value => {
      if (timing === 'decrypt') replace();
      else queueMicrotask(replace);
      return decrypt(value);
    };
    const { body } = await f.read();
    assert.ok(changed);
    assert.equal(body.error?.code, 'PRECONDITION_FAILED');
    assert.equal(body.result, undefined);
  });
}

test('all 7 adoptable read channels return schema-valid offline results with zero disk writes and zero network access', async t => {
  const f = await createAdoptableFixture(t);
  recordSlowFsProbe(f.root, t);
  const ownerDir = ownerScopedPath(f.profile, 'acct-a');
  await fs.mkdir(path.join(ownerDir, 'chat-group-bot-settings'), { recursive: true, mode: 0o700 });

  await fs.writeFile(
    path.join(ownerDir, 'hook-workspace-provider-source.json'),
    JSON.stringify({
      entries: [
        { channel: 'telegram', teamId: null, workspace: 'alpha-ws', providerId: 'prov-1', agentDeviceId: 'dev_1', modelGroup: 'fast' },
        { channel: 'invalid', teamId: null, workspace: 'bad', providerId: 'prov-x' },
        { channel: 'feishu', teamId: 'team-9', workspace: 'beta-ws', providerId: 'prov-2' },
      ],
    }),
  );
  await fs.writeFile(
    path.join(ownerDir, 'telegram-bot-behavior.json'),
    JSON.stringify({
      emojiReactions: 'expressive',
      replyQuoteGroup: 'all',
      replyQuoteDm: 'first',
      groupActivation: { '-1001': 'always', '-1002': 'mention' },
    }),
  );
  await fs.writeFile(
    path.join(ownerDir, 'telegram-bot-persona.json'),
    JSON.stringify({ botName: 'Cindy Helper', soul: 'concise and steady' }),
  );
  writeOwnerSecret(f.profile, 'acct-a', 'telegram-bot-token', '987654321:synthetic-bot-token-secret');
  f.tempDb.insert({ provider: 'telegram-personal:987654321', chatId: '-1002', messageId: 'm1', chatName: 'Old Group', sentAt: 100 });
  f.tempDb.insert({ provider: 'telegram-personal:987654321', chatId: '-1001', messageId: 'm2', chatName: 'Active Group', sentAt: 200 });
  f.tempDb.insert({ provider: 'telegram-personal:987654321', chatId: '-1003', messageId: 'm3', chatName: null, sentAt: 150 });
  f.tempDb.insert({ provider: 'telegram-personal:111111111', chatId: '-9999', messageId: 'm4', chatName: 'Other Bot', sentAt: 999 });

  await fs.writeFile(
    path.join(ownerDir, 'bot-im-connections.json'),
    JSON.stringify({
      version: 1,
      connections: {
        [IMESSAGE_ID]: { id: IMESSAGE_ID, channel: 'imessage', botId: 'b1' },
        [TELEGRAM_ID]: { id: TELEGRAM_ID, channel: 'telegram', botId: 'b2' },
      },
    }),
  );
  writeOwnerSecret(
    f.profile,
    'acct-a',
    `${secretKeyPrefixFor(IMESSAGE_ID)}bluebubbles-config`,
    JSON.stringify({
      serverUrl: 'http://127.0.0.1:1234',
      ownerAddress: 'Owner@Example.com',
      listenHost: '127.0.0.1',
      listenPort: 4567,
      chatGuids: ['iMessage;-;+15550001111'],
      groupAliases: ['Cindy'],
      password: 'top-secret-password-never-return',
    }),
  );

  await fs.writeFile(
    path.join(ownerDir, 'chat-group-bot-settings', `${GROUP_UUID_1}.json`),
    JSON.stringify({
      version: 1,
      bots: {
        'bot-alpha': {
          settings: {
            projectMode: 'project',
            projectDir: '/tmp/ws',
            modelRoute: { agentKind: 'codex', model: 'gpt-5', providerId: 'p1', effort: 'high', fastMode: false },
            systemPrompt: 'stay sharp',
            allowGuestMemory: true,
            whoCanAsk: 'trusted',
            trustedMemberIds: ['u1'],
            guestPermission: 'read-only-project',
            idleGuestLimitEnabled: true,
            idleGuestLimitMax: 5,
          },
          runtime: {
            consecutiveGuestReplies: 2,
            guestPaused: false,
            lastOwnerSeq: '42',
          },
        },
      },
    }),
  );

  const before = await snapshotTree(f.profile);
  const win = await f.connectWindow();

  const wsRes = await win.invoke('maker:hook-control:workspace-provider-source-get');
  assert.equal(wsRes.status, 200);
  assert.equal(checkHostIpcValue(wsRes.entry.result, wsRes.body.result), null);
  assert.deepEqual(wsRes.body.result, {
    entries: [
      { channel: 'telegram', teamId: null, workspace: 'alpha-ws', providerId: 'prov-1', agentDeviceId: 'dev_1', modelGroup: 'fast' },
      { channel: 'feishu', teamId: 'team-9', workspace: 'beta-ws', providerId: 'prov-2' },
    ],
  });

  const behRes = await win.invoke('telegramBot:get-behavior');
  assert.equal(behRes.status, 200);
  assert.equal(checkHostIpcValue(behRes.entry.result, behRes.body.result), null);
  assert.deepEqual(behRes.body.result, {
    emojiReactions: 'expressive',
    replyQuoteGroup: 'all',
    replyQuoteDm: 'first',
    groupActivation: { '-1001': 'always', '-1002': 'mention' },
  });

  const personaRes = await win.invoke('telegramBot:get-persona');
  assert.equal(personaRes.status, 200);
  assert.equal(checkHostIpcValue(personaRes.entry.result, personaRes.body.result), null);
  assert.deepEqual(personaRes.body.result, { botName: 'Cindy Helper', soul: 'concise and steady' });

  const groupsRes = await win.invoke('telegramBot:list-groups');
  assert.equal(groupsRes.status, 200);
  assert.equal(checkHostIpcValue(groupsRes.entry.result, groupsRes.body.result), null);
  assert.deepEqual(groupsRes.body.result, {
    groups: [
      { chatId: '-1001', chatName: 'Active Group', activation: 'always' },
      { chatId: '-1003', chatName: null, activation: 'mention' },
      { chatId: '-1002', chatName: 'Old Group', activation: 'mention' },
    ],
  });

  const officialRes = await win.invoke('maker:hook-control:telegram-behavior-get', [{ bindingId: 'tg-binding-1' }]);
  assert.equal(officialRes.status, 200);
  assert.equal(checkHostIpcValue(officialRes.entry.result, officialRes.body.result), null);
  assert.deepEqual(officialRes.body.result, { behavior: f.state.officialBehavior });

  const imsgRes = await win.invoke('botImConnection:get-imessage-config', [{ id: IMESSAGE_ID }]);
  assert.equal(imsgRes.status, 200);
  assert.equal(checkHostIpcValue(imsgRes.entry.result, imsgRes.body.result), null);
  assert.equal(JSON.stringify(imsgRes.body.result).includes('top-secret-password'), false);
  assert.deepEqual(imsgRes.body.result, {
    serverUrl: 'http://127.0.0.1:1234',
    ownerAddress: 'owner@example.com',
    listenHost: '127.0.0.1',
    listenPort: 4567,
    chatGuids: ['iMessage;-;+15550001111'],
    groupAliases: ['Cindy'],
  });

  const nonImsg = await win.invoke('botImConnection:get-imessage-config', [{ id: TELEGRAM_ID }]);
  assert.equal(nonImsg.body.error?.code, 'NOT_FOUND');

  const gbotRes = await win.invoke('maker:group-bot-settings:list', [GROUP_UUID_1]);
  assert.equal(gbotRes.status, 200);
  assert.equal(checkHostIpcValue(gbotRes.entry.result, gbotRes.body.result), null);
  const gbotMap = gbotRes.body.result as Record<string, { settings: { projectMode: string }; runtime: { lastOwnerSeq: string | null } }>;
  assert.equal(gbotMap['bot-alpha']?.settings.projectMode, 'project');
  assert.equal(gbotMap['bot-alpha']?.runtime.lastOwnerSeq, '42');

  const badUuid = await win.invoke('maker:group-bot-settings:list', ['../escape']);
  assert.equal(badUuid.body.error?.code, 'INVALID_PARAMS');

  assert.deepEqual(f.externalFetchUrls, []);
  assert.deepEqual(await snapshotTree(f.profile), before);
});

test('corrupt files, missing files, .bak files, symlinks, and hardlinks produce zero repair writes and reject unsafe targets', async t => {
  const f = await createAdoptableFixture(t);
  recordSlowFsProbe(f.root, t);
  const ownerA = ownerScopedPath(f.profile, 'acct-a');
  const ownerB = ownerScopedPath(f.profile, 'acct-b');
  await fs.mkdir(path.join(ownerA, 'chat-group-bot-settings'), { recursive: true, mode: 0o700 });
  await fs.mkdir(ownerB, { recursive: true, mode: 0o700 });

  await fs.writeFile(path.join(ownerA, 'hook-workspace-provider-source.json'), '{broken json');
  await fs.writeFile(path.join(ownerA, 'telegram-bot-behavior.json'), '{broken behavior');
  await fs.writeFile(path.join(ownerA, 'telegram-bot-persona.json'), '{broken persona');
  await fs.writeFile(path.join(ownerA, 'chat-group-bot-settings', `${GROUP_UUID_CORRUPT}.json`), '{broken group');
  await fs.writeFile(
    path.join(ownerA, 'chat-group-bot-settings', `${GROUP_UUID_CORRUPT}.json.bak`),
    JSON.stringify({ version: 1, bots: { 'should-not-recover': {} } }),
  );
  await fs.writeFile(
    path.join(ownerA, 'chat-group-bot-settings', `${GROUP_UUID_MISSING}.json.bak`),
    JSON.stringify({ version: 1, bots: { 'bak-only-must-not-recover': {} } }),
  );

  const before = await snapshotTree(f.profile);
  const win = await f.connectWindow();

  assert.deepEqual((await win.invoke('maker:hook-control:workspace-provider-source-get')).body.result, { entries: [] });
  assert.deepEqual((await win.invoke('telegramBot:get-behavior')).body.result, TELEGRAM_DEFAULT_BEHAVIOR);
  assert.deepEqual((await win.invoke('telegramBot:get-persona')).body.result, { botName: '', soul: '' });
  assert.deepEqual((await win.invoke('telegramBot:list-groups')).body.result, { groups: [] });
  assert.deepEqual((await win.invoke('maker:group-bot-settings:list', [GROUP_UUID_CORRUPT])).body.result, {});
  assert.deepEqual((await win.invoke('maker:group-bot-settings:list', [GROUP_UUID_MISSING])).body.result, {});
  assert.deepEqual(await snapshotTree(f.profile), before);

  await fs.writeFile(
    path.join(ownerB, 'telegram-bot-persona.json'),
    JSON.stringify({ botName: 'Secret B', soul: 'private' }),
  );
  await fs.rm(path.join(ownerA, 'telegram-bot-persona.json'));
  await fs.symlink(path.join(ownerB, 'telegram-bot-persona.json'), path.join(ownerA, 'telegram-bot-persona.json'));
  assert.deepEqual((await win.invoke('telegramBot:get-persona')).body.result, { botName: '', soul: '' });

  await fs.rm(path.join(ownerA, 'telegram-bot-persona.json'));
  await fs.link(path.join(ownerB, 'telegram-bot-persona.json'), path.join(ownerA, 'telegram-bot-persona.json'));
  assert.deepEqual((await win.invoke('telegramBot:get-persona')).body.result, { botName: '', soul: '' });

  await fs.writeFile(
    path.join(ownerA, 'bot-im-connections.json'),
    JSON.stringify({ version: 1, connections: { [IMESSAGE_ID]: { id: IMESSAGE_ID, channel: 'imessage', botId: 'b1' } } }),
  );
  const secretPath = writeOwnerSecret(
    f.profile,
    'acct-a',
    `${secretKeyPrefixFor(IMESSAGE_ID)}bluebubbles-config`,
    JSON.stringify({
      serverUrl: 'http://127.0.0.1:1234',
      ownerAddress: 'a@example.com',
      listenHost: '127.0.0.1',
      listenPort: 4567,
      chatGuids: ['iMessage;-;+15550001111'],
    }),
  );
  await fs.writeFile(`${secretPath}.bak`, 'unsettled-bak');
  const beforeBak = await snapshotTree(f.profile);
  const bakReject = await win.invoke('botImConnection:get-imessage-config', [{ id: IMESSAGE_ID }]);
  assert.equal(bakReject.body.error?.code, 'PRECONDITION_FAILED');
  assert.deepEqual(await snapshotTree(f.profile), beforeBak);
  assert.deepEqual(f.externalFetchUrls, []);
});

test('all 7 channels enforce native-only, Device Link refusal, original window, same-name generation switch, hold, and lost authority', async t => {
  const f = await createAdoptableFixture(t);
  recordSlowFsProbe(f.root, t);
  const ownerA = ownerScopedPath(f.profile, 'acct-a');
  await fs.mkdir(path.join(ownerA, 'chat-group-bot-settings'), { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(ownerA, 'chat-group-bot-settings', `${GROUP_UUID_CORRUPT}.json`), '{broken');
  await fs.writeFile(
    path.join(ownerA, 'bot-im-connections.json'),
    JSON.stringify({ version: 1, connections: { [IMESSAGE_ID]: { id: IMESSAGE_ID, channel: 'imessage', botId: 'b1' } } }),
  );

  for (const entry of f.entries) {
    for (const caller of ['device-link:peer', 'local-api:browser']) {
      const reply = await f.ipcRoute.handle({
        channel: entry.channel,
        caller,
        trustedNativeClient: false,
        headers: {
          [HOST_INSTANCE_HEADER]: f.instanceId,
          [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry),
        },
        body: { owner: { ...f.state.owner }, args: [] },
      });
      assert.equal(reply.status, 403, `${entry.channel} must reject ${caller}`);
    }
  }

  const fakeNativeCaller = {
    caller: 'local',
    callerDocument: 'doc-1',
    owner: { ...f.state.owner },
    signal: new AbortController().signal,
    assertCallerAuthorized() {},
    registerReplyCheck() {},
    onReplyFinished() {},
  } as never;

  await runDeviceLinkInvokeContext(
    { sourceDevice: 'mobile', controllerDeviceId: 'dev-remote', controllerCapabilities: [] } as never,
    async () => {
      for (const ch of CHANNELS) {
        await assert.rejects(
          async () => f.bindings[ch]!([], fakeNativeCaller),
          { code: 'PERMISSION_DENIED' },
        );
      }
    },
  );

  const win = await f.connectWindow();

  f.state.hold = true;
  for (const [ch, args] of [
    ['maker:hook-control:workspace-provider-source-get', []],
    ['telegramBot:get-behavior', []],
    ['telegramBot:get-persona', []],
    ['telegramBot:list-groups', []],
    ['maker:hook-control:telegram-behavior-get', [{ bindingId: 'tg-binding-1' }]],
    ['botImConnection:get-imessage-config', [{ id: IMESSAGE_ID }]],
    ['maker:group-bot-settings:list', [GROUP_UUID_CORRUPT]],
  ] as const) {
    const res = await win.invoke(ch, [...args]);
    assert.equal(res.body.error?.code, 'PRECONDITION_FAILED', `${ch} must reject on hold`);
  }
  f.state.hold = false;

  const midFlight = Promise.withResolvers<void>();
  const enteredOfficial = Promise.withResolvers<void>();
  f.state.officialDelay = async () => {
    enteredOfficial.resolve();
    await midFlight.promise;
  };
  const pendingOfficial = win.invoke('maker:hook-control:telegram-behavior-get', [{ bindingId: 'tg-binding-1' }]);
  await enteredOfficial.promise;
  f.state.owner = { dataOwnerId: 'acct-a', ownerGeneration: 2 };
  midFlight.resolve();
  const switchedOfficial = await pendingOfficial;
  assert.ok(
    switchedOfficial.body.error?.code === 'owner_scope_changed'
      || switchedOfficial.body.error?.code === 'OWNER_CHANGED'
      || switchedOfficial.body.error?.code === 'PRECONDITION_FAILED',
    `expected owner switch rejection, got ${JSON.stringify(switchedOfficial.body)}`,
  );
  f.state.officialDelay = null;
  f.state.owner = { dataOwnerId: 'acct-a', ownerGeneration: 1 };

  const staleGenRes = await win.invoke('maker:group-bot-settings:list', [GROUP_UUID_CORRUPT], {
    dataOwnerId: 'acct-a',
    ownerGeneration: 99,
  });
  assert.ok(staleGenRes.status !== 200 || Boolean(staleGenRes.body.error));

  f.state.leaseAlive = false;
  const lostLeaseRes = await win.invoke('telegramBot:get-behavior');
  assert.equal(lostLeaseRes.status, 409);
  assert.equal(lostLeaseRes.body.error?.code, 'PRECONDITION_FAILED');
  f.state.leaseAlive = true;

  f.state.officialConnected = false;
  const disconnectedOfficial = await win.invoke('maker:hook-control:telegram-behavior-get', [{ bindingId: 'tg-binding-1' }]);
  assert.equal(disconnectedOfficial.body.error?.code, 'HOOK_NOT_CONNECTED');
  f.state.officialConnected = true;

  const wrongBinding = await win.invoke('maker:hook-control:telegram-behavior-get', [{ bindingId: 'other-binding' }]);
  assert.equal(wrongBinding.body.error?.code, 'HOOK_NOT_CONNECTED');

  const enteredSwap = Promise.withResolvers<void>();
  const releaseSwap = Promise.withResolvers<void>();
  f.state.officialDelay = async () => {
    enteredSwap.resolve();
    await releaseSwap.promise;
  };
  const swappedCall = win.invoke('maker:hook-control:telegram-behavior-get', [{ bindingId: 'tg-binding-1' }]);
  await enteredSwap.promise;
  f.replaceOfficial();
  releaseSwap.resolve();
  const swappedRes = await swappedCall;
  assert.equal(swappedRes.body.error?.code, 'PRECONDITION_FAILED');
  f.state.officialDelay = null;

  await win.closeDocument();
  const closedDocRes = await win.invoke('telegramBot:get-behavior');
  assert.ok(closedDocRes.status !== 200 || Boolean(closedDocRes.body.error));
  assert.deepEqual(f.externalFetchUrls, []);
});

test('adoptable-reads family metadata matches exact 7 registered read-only native channels', () => {
  assert.equal(adoptableReadsFamily.family, 'adoptable-reads');
  const familyEntries = HOST_IPC_FAMILIES['adoptable-reads']!;
  assert.deepEqual(
    familyEntries.map(e => e.channel).sort(),
    [...CHANNELS].sort(),
  );
  for (const entry of familyEntries) {
    assert.equal(entry.access, 'read');
    assert.equal(entry.nativeOnly, true);
    assert.equal(entry.documentScope, 'connection');
    assert.deepEqual(entry.audience, ['local']);
  }
});
