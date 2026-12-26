import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import type { ProviderView } from '@cindy/model-providers';
import {
  activeOwnerScopeKey,
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  ownerScopedUserDataPath,
} from '../../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { getSharp } from '../../../../desktop/src/main/utils/lazySharp.js';
import { botSkillsDir } from '../../../../desktop/src/main/maker-ipc/botSkillStore.js';
import { configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import {
  companionProfileIpcBindings,
  createCompanionProfileOnHost,
  recoverHostCompanionInvitations,
  type CompanionProfileIpcPorts,
} from '../../ipc-bindings/companion-profile.js';
import { hostBlobStore } from '../../media-store.js';
import { createHostBotCreationAvatarGenerator } from './botCreationAvatarCore.js';
import {
  createHostBotCreationDraftGenerator,
  createHostBotCreationDraftStore,
  defaultHostBotCreationDraftStore,
  type HostBotCreationCapabilityCatalog,
  type HostBotCreationDraftScope,
} from './botCreationDraftCore.js';

function createTables(db: Database.Database) {
  const {
    botProfiles,
    botProfileVersions,
    botSessionLinks,
    botLifecycleEvents,
    sessions,
    messages,
    mediaBlobs,
    mediaRefs,
    customMcpServers,
    projectAliases,
  } = schema;
  for (const table of [
    botProfiles,
    botProfileVersions,
    botSessionLinks,
    botLifecycleEvents,
    sessions,
    messages,
    mediaBlobs,
    mediaRefs,
    customMcpServers,
    projectAliases,
  ]) {
    const columns = Object.values(getTableColumns(table)).map(
      (col) => `"${col.name}" ${col.getSQLType()}${col.primary ? ' PRIMARY KEY' : ''}`,
    );
    db.exec(`CREATE TABLE IF NOT EXISTS "${getTableName(table)}" (${columns.join(',')})`);
  }
}

async function setupEnv(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bot-draft-core-')));
  configureUserDataDir(root);
  commitVolatileAppSession('cloud', 'owner-a', true);
  const ownerRoot = ownerScopedUserDataPath();
  fs.mkdirSync(ownerRoot, { recursive: true });
  const occupancy = await acquireHostAdmission(root, { verifyRetirement: async () => {}, fenceDatabases: async () => {} }, true);
  const lease = occupancy.admission!;
  const db = new Database(path.join(ownerRoot, 'bots.sqlite'));
  createTables(db);
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'owner-a');
  t.after(() => {
    defaultHostBotCreationDraftStore.clear(client);
    clearCurrentDbClient(client);
    db.close();
    occupancy.release();
    fs.rmSync(root, { recursive: true, force: true });
  });
  let held = false;
  let holdGen = 1;
  const stamp = () => getActiveDataOwnerPushStamp();
  const clientEpoch = getCurrentDbClientSnapshot()!.clientEpoch;
  const defaultDocAbort = new AbortController();
  const makeScope = (overrides: Partial<HostBotCreationDraftScope> = {}): HostBotCreationDraftScope => {
    const entryHold = holdGen;
    const entryStamp = stamp();
    return {
      client,
      owner: activeOwnerScopeKey(),
      ownerGeneration: entryStamp.ownerGeneration,
      clientEpoch,
      ownerRoot,
      documentId: 'doc-1',
      documentSignal: defaultDocAbort.signal,
      nativeHostInstance: 'inst-draft-core',
      signal: new AbortController().signal,
      assertDelivery() {
        lease.assertCurrent();
        if (getActiveDataOwnerPushStamp().dataOwnerId !== entryStamp.dataOwnerId) {
          throw Object.assign(new Error('OWNER_CHANGED'), { code: 'OWNER_CHANGED' });
        }
      },
      assertWritable() {
        lease.assertCurrent();
        if (held || holdGen !== entryHold) {
          throw Object.assign(new Error('HELD'), { code: 'PRECONDITION_FAILED' });
        }
        if (getActiveDataOwnerPushStamp().dataOwnerId !== entryStamp.dataOwnerId) {
          throw Object.assign(new Error('OWNER_CHANGED'), { code: 'OWNER_CHANGED' });
        }
      },
      ...overrides,
    };
  };
  const providers: ProviderView[] = [{
    id: 'cindy',
    name: 'Cindy',
    source: 'builtin',
    agents: ['claude-code'],
    auth: { method: 'managed' },
    access: { kind: 'managed' },
    routing: { 'claude-code': { upstream: 'https://cindy.test', authStrategy: 'api-key-header' } },
    connected: true,
    models: {
      'claude-code': [{
        id: 'claude-sonnet-4-6',
        name: 'Claude Sonnet 4.6',
        defaultEnabled: true,
        contextWindow: 200_000,
        defaultEffort: 'medium',
        efforts: ['low', 'medium', 'high'],
        supportsFastMode: false,
      }, {
        id: 'claude-disabled',
        name: 'Disabled Model',
        defaultEnabled: false,
        contextWindow: 200_000,
        defaultEffort: null,
        efforts: [],
        supportsFastMode: false,
      }],
      codex: [],
      pi: [],
    },
  }];
  const catalog: HostBotCreationCapabilityCatalog = {
    skill: [
      { id: 'pdf-tools', name: 'pdf-tools', description: 'Read PDFs', available: true, joined: false },
      { id: 'code-review', name: 'code-review', description: 'Review PRs', available: true, joined: false },
    ],
    mcp: [{ id: 'github', name: 'GitHub', description: 'http', available: true, joined: false }],
    toolset: [{ id: 'browser', name: 'Browser', description: 'Web automation', available: true, joined: false }],
  };
  return {
    root,
    ownerRoot,
    lease,
    db,
    client,
    clientEpoch,
    defaultDocAbort,
    providers,
    catalog,
    makeScope,
    hold() { held = true; holdGen++; },
    release() { held = false; },
  };
}

function sampleDraftJson(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    name: 'Cindy',
    description: 'I specialize in architecture reviews and release automation.',
    background: 'You are a meticulous engineering companion.',
    conversationStyle: 'Concise, direct, and structured.',
    avatarPrompt: 'minimal friendly robot portrait',
    greeting: 'should be stripped',
    skillRefs: ['pdf-tools', 'nonexistent-skill', 'pdf-tools'],
    mcpRefs: ['github', 'unknown-mcp'],
    toolsetRefs: ['browser', 'unknown-toolset'],
    skills: [
      { slug: 'pdf-tools', name: 'pdf-tools', description: 'duplicate of ref', body: 'skip me' },
      { slug: 'release-checklist', name: 'release-checklist', description: 'Release checklist helper', body: '# Release Checklist\nVerify gates.' },
    ],
    ...overrides,
  });
}

test('generate-draft validates visibility, filters capabilities, deduplicates names/skills, refines via token, and enforces single-flight and document isolation', async (t) => {
  const f = await setupEnv(t);
  f.db.exec(`INSERT INTO bot_profiles(id,status,created_at,updated_at,display_name,description,avatar,avatar_color,current_version)
    VALUES ('existing-1','active',1,1,'Cindy 2','','🤖','violet',1)`);
  const store = createHostBotCreationDraftStore();
  let capturedPrompt = '';
  let enteredGate: (() => void) | null = null;
  let releaseGate: (() => void) | null = null;
  const generate = createHostBotCreationDraftGenerator({
    store,
    listProviders: async () => f.providers,
    listCreationCapabilities: async () => f.catalog,
    waitForVisibilityMirror: async () => {},
    getVisibilityOverride: () => undefined,
    resolveLocale: () => 'zh-CN',
    requestUtilityText: async (prompt, opts) => {
      capturedPrompt = prompt;
      await opts.beforeDispatch({ agentKind: opts.agentKind, providerId: opts.providerId ?? 'cindy', model: opts.model });
      if (enteredGate) {
        const notify = enteredGate;
        enteredGate = null;
        notify();
      }
      if (releaseGate) {
        await new Promise<void>((resolve) => {
          const prev = releaseGate;
          releaseGate = () => { prev?.(); resolve(); };
        });
      }
      return { ok: true, text: '```json\n' + sampleDraftJson() + '\n```' };
    },
  });

  const first = await generate({
    prompt: 'Build a release engineering companion',
    modelRoute: { agentKind: 'claude-code', providerId: 'cindy', model: 'claude-sonnet-4-6' },
  }, f.makeScope({ documentId: 'doc-1' }));

  assert.equal(first.name, 'Cindy 3');
  assert.deepEqual(first.skills, ['pdf-tools', 'release-checklist']);
  assert.throws(
    () => store.read(first.token, { client: f.client, owner: activeOwnerScopeKey(), ownerGeneration: getActiveDataOwnerPushStamp().ownerGeneration, clientEpoch: f.clientEpoch, documentId: 'doc-1' }),
    { code: 'PERMISSION_DENIED' },
  );
  const stored = store.read(first.token, {
    client: f.client,
    owner: activeOwnerScopeKey(),
    ownerGeneration: getActiveDataOwnerPushStamp().ownerGeneration,
    clientEpoch: f.clientEpoch,
    documentId: 'doc-1',
    documentSignal: f.defaultDocAbort.signal,
    nativeHostInstance: 'inst-draft-core',
  });
  assert.deepEqual(stored.draft.skillRefs, ['pdf-tools']);
  assert.deepEqual(stored.draft.mcpRefs, ['github']);
  assert.deepEqual(stored.draft.toolsetRefs, ['browser']);
  assert.equal(stored.draft.skills.length, 1);
  assert.equal(stored.draft.skills[0]?.name, 'release-checklist');
  assert.equal(stored.draft.greeting, undefined);

  assert.throws(
    () => store.read(first.token, {
      client: f.client,
      owner: activeOwnerScopeKey(),
      ownerGeneration: getActiveDataOwnerPushStamp().ownerGeneration,
      clientEpoch: f.clientEpoch,
      documentId: 'doc-other',
      documentSignal: f.defaultDocAbort.signal,
      nativeHostInstance: 'inst-draft-core',
    }),
    { code: 'PRECONDITION_FAILED' },
  );

  await assert.rejects(
    generate({
      prompt: 'Use disabled model',
      modelRoute: { agentKind: 'claude-code', providerId: 'cindy', model: 'claude-disabled' },
    }, f.makeScope()),
    /BOT_CREATION_MODEL_UNAVAILABLE|默认模型未开启/,
  );

  const refined = await generate({
    prompt: 'Make it focus on Rust builds too',
    token: first.token,
    name: 'RustOps',
    modelRoute: { agentKind: 'claude-code', providerId: 'cindy', model: 'claude-sonnet-4-6' },
  }, f.makeScope({ documentId: 'doc-1' }));
  assert.ok(capturedPrompt.includes('"previous"'));
  assert.ok(capturedPrompt.includes('RustOps'));
  assert.notEqual(refined.token, first.token);

  const entered = Promise.withResolvers<void>();
  enteredGate = () => entered.resolve();
  releaseGate = () => {};
  const inFlight = generate({
    prompt: 'First concurrent request',
    modelRoute: { agentKind: 'claude-code', providerId: 'cindy', model: 'claude-sonnet-4-6' },
  }, f.makeScope());
  await entered.promise;
  await assert.rejects(
    generate({
      prompt: 'Second concurrent request',
      modelRoute: { agentKind: 'claude-code', providerId: 'cindy', model: 'claude-sonnet-4-6' },
    }, f.makeScope()),
    /正在生成伙伴/,
  );
  releaseGate!();
  await inFlight;
});

test('generate-draft stops on hold/owner-switch/abort without storing stale draft', async (t) => {
  const f = await setupEnv(t);
  const store = createHostBotCreationDraftStore();
  let dispatches = 0;
  const generate = createHostBotCreationDraftGenerator({
    store,
    listProviders: async () => f.providers,
    listCreationCapabilities: async () => {
      f.hold();
      return f.catalog;
    },
    waitForVisibilityMirror: async () => {},
    getVisibilityOverride: () => undefined,
    requestUtilityText: async () => {
      dispatches++;
      return { ok: true, text: sampleDraftJson() };
    },
  });
  await assert.rejects(
    generate({
      prompt: 'Blocked by hold before dispatch',
      modelRoute: { agentKind: 'claude-code', providerId: 'cindy', model: 'claude-sonnet-4-6' },
    }, f.makeScope()),
    /HELD|PRECONDITION_FAILED/,
  );
  assert.equal(dispatches, 0);

  f.release();
  const ac = new AbortController();
  const aborting = createHostBotCreationDraftGenerator({
    store,
    listProviders: async () => f.providers,
    listCreationCapabilities: async () => f.catalog,
    waitForVisibilityMirror: async () => {},
    getVisibilityOverride: () => undefined,
    requestUtilityText: async () => {
      ac.abort(new Error('navigated'));
      return { ok: true, text: sampleDraftJson() };
    },
  });
  await assert.rejects(
    aborting({
      prompt: 'Aborted mid-flight',
      modelRoute: { agentKind: 'claude-code', providerId: 'cindy', model: 'claude-sonnet-4-6' },
    }, f.makeScope({ signal: ac.signal })),
  );
});

test('end-to-end Host generate-draft -> local-db:bots:create -> draft skill seeding & invitation recovery under real SQLite and disk', async (t) => {
  const f = await setupEnv(t);
  const generate = createHostBotCreationDraftGenerator({
    store: defaultHostBotCreationDraftStore,
    listProviders: async () => f.providers,
    listCreationCapabilities: async () => f.catalog,
    waitForVisibilityMirror: async () => {},
    getVisibilityOverride: () => undefined,
    resolveLocale: () => 'zh-CN',
    requestUtilityText: async () => ({
      ok: true,
      text: sampleDraftJson({ name: 'Atlas' }),
    }),
  });
  const docMainAbort = new AbortController();
  const docForeignAbort = new AbortController();
  const docSameIdRegeneratedAbort = new AbortController();
  const draft = await generate({
    prompt: 'Create Atlas companion',
    modelRoute: { agentKind: 'claude-code', providerId: 'cindy', model: 'claude-sonnet-4-6' },
  }, f.makeScope({ documentId: 'doc-main', documentSignal: docMainAbort.signal, nativeHostInstance: 'inst-main' }));

  const inserted: Array<{ sessionId: string; body: unknown }> = [];
  const changed: string[] = [];
  const seeded = Promise.withResolvers<string>();
  const ports: CompanionProfileIpcPorts = {
    readOwnerStamp: () => getActiveDataOwnerPushStamp(),
    isOwnerBoundaryPending: () => false,
    profileHoldGeneration: () => 1,
    assertWritable: () => f.lease.assertCurrent(),
    readEffectiveBotModelChain: async () => [{ harness: 'claude', providerId: 'cindy', model: 'claude-sonnet-4-6', effort: '', fastMode: false }],
    resolveTaskModel: async (route) => route,
    ensureExecutionAuthority: async () => {},
    onProjectAliasesChanged: () => {},
    closeSession: async () => {},
    insertMessage: (async (sessionId: string, body: unknown) => {
      inserted.push({ sessionId, body });
      return { id: 'm1' };
    }) as unknown as CompanionProfileIpcPorts['insertMessage'],
    onChanged: (botId: string) => {
      changed.push(botId);
      const candidate = path.join(botSkillsDir(f.ownerRoot, botId), 'release-checklist', 'SKILL.md');
      if (fs.existsSync(candidate)) seeded.resolve(candidate);
    },
    log: { warn() {} },
  };
  const bindings = companionProfileIpcBindings(f.root, ports);
  const ctx = {
    caller: 'local' as const,
    callerDocument: 'doc-main',
    nativeHostInstance: 'inst-main',
    owner: getActiveDataOwnerPushStamp(),
    signal: new AbortController().signal,
    assertCallerAuthorized() {},
    registerReplyCheck() {},
  };

  const countBots = () => f.db.prepare('SELECT COUNT(*) FROM bot_profiles').pluck().get();
  const beforeWrites = countBots();

  await assert.rejects(
    async () => bindings['local-db:bots:create']([{
      name: 'Atlas',
      creationDraftToken: draft.token,
    }], ctx),
    { code: 'PERMISSION_DENIED' },
  );
  assert.equal(countBots(), beforeWrites);

  const makeAuth = (documentId: string, documentSignal: AbortSignal, nativeHostInstance = 'inst-main') => ({
    documentId,
    documentSignal,
    nativeHostInstance,
    assertDelivery() {
      if (documentSignal.aborted) throw new Error('[PERMISSION_DENIED] Document retired');
      f.lease.assertCurrent();
    },
    assertWritable() {
      if (documentSignal.aborted) throw new Error('[PERMISSION_DENIED] Document retired');
      f.lease.assertCurrent();
    },
  });

  await assert.rejects(
    async () => createCompanionProfileOnHost(f.root, ports, {
      name: 'Atlas',
      creationDraftToken: draft.token,
      generateAvatar: true,
    }, ctx, makeAuth('doc-main', docMainAbort.signal)),
    { code: 'UNSUPPORTED_CAPABILITY' },
  );

  await assert.rejects(
    async () => createCompanionProfileOnHost(f.root, ports, {
      name: 'Atlas',
      creationDraftToken: draft.token,
    }, { ...ctx, callerDocument: 'doc-foreign' }, makeAuth('doc-foreign', docForeignAbort.signal)),
    { code: 'PRECONDITION_FAILED' },
  );

  await assert.rejects(
    async () => createCompanionProfileOnHost(f.root, ports, {
      name: 'Atlas',
      creationDraftToken: draft.token,
    }, ctx, makeAuth('doc-main', docSameIdRegeneratedAbort.signal)),
    { code: 'PRECONDITION_FAILED' },
  );

  await assert.rejects(
    async () => createCompanionProfileOnHost(f.root, ports, {
      name: 'Atlas',
      creationDraftToken: draft.token,
    }, { ...ctx, nativeHostInstance: 'inst-other' }, makeAuth('doc-main', docMainAbort.signal, 'inst-other')),
    { code: 'PRECONDITION_FAILED' },
  );
  assert.equal(countBots(), beforeWrites);

  const created = await createCompanionProfileOnHost(f.root, ports, {
    name: 'Atlas',
    description: draft.description,
    creationDraftToken: draft.token,
    prepareInvitation: true,
    locale: 'zh-CN',
  }, ctx, makeAuth('doc-main', docMainAbort.signal)) as { id: string; name: string };
  assert.equal(created.name, 'Atlas');

  docMainAbort.abort();
  await assert.rejects(
    async () => defaultHostBotCreationDraftStore.read(draft.token, {
      client: f.client,
      owner: activeOwnerScopeKey(),
      ownerGeneration: getActiveDataOwnerPushStamp().ownerGeneration,
      clientEpoch: f.clientEpoch,
      documentId: 'doc-main',
      documentSignal: docMainAbort.signal,
      nativeHostInstance: 'inst-main',
    }),
    { code: 'PERMISSION_DENIED' },
  );

  const skillFile = await seeded.promise;
  assert.equal(fs.existsSync(skillFile), true);
  assert.ok(fs.readFileSync(skillFile, 'utf8').includes('Release Checklist'));
  assert.ok(changed.includes(created.id));

  await recoverHostCompanionInvitations(f.root, ports);

  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
    assert.ok(trace && trace.first.some((ms) => ms > 0), 'expected positive slow-fs delay');
    t.diagnostic(`slow-fs bot-draft-create ops=${trace.first.length} max=${Math.max(...trace.first)}ms`);
  }
});

test('prepared botCreationAvatarCore fails closed without callCindyMedia and persists 256x256 square PNG with hold and size guards', async (t) => {
  const f = await setupEnv(t);
  const store = createHostBotCreationDraftStore();
  const token = 'draft-avatar-token';
  store.save(token, {
    client: f.client,
    owner: activeOwnerScopeKey(),
    ownerGeneration: getActiveDataOwnerPushStamp().ownerGeneration,
    clientEpoch: f.clientEpoch,
    documentId: 'doc-1',
    documentSignal: f.defaultDocAbort.signal,
    nativeHostInstance: 'inst-draft-core',
    expires: Date.now() + 60_000,
    botId: 'bot_avatar_1',
    draft: {
      name: 'Nova',
      description: 'Visual designer',
      background: 'Creative assistant',
      conversationStyle: 'Warm',
      avatarPrompt: 'bright studio portrait',
      skillRefs: [],
      mcpRefs: [],
      toolsetRefs: [],
      skills: [],
    },
  });

  const unavailable = createHostBotCreationAvatarGenerator({ callCindyMedia: null, store });
  await assert.rejects(unavailable(token, f.makeScope()), /UNSUPPORTED_CAPABILITY/);

  const sharp = getSharp();
  const rectPng = await sharp({
    create: { width: 400, height: 240, channels: 4, background: { r: 64, g: 128, b: 220, alpha: 1 } },
  }).png().toBuffer();
  const sourceBlob = await hostBlobStore.writeBlob({ buffer: rectPng, mimeType: 'image/png' });

  let calls = 0;
  const generator = createHostBotCreationAvatarGenerator({
    store,
    pollIntervalMs: 5,
    callCindyMedia: async (args) => {
      calls++;
      if (args.action === 'list_models') return { ok: true, models: [{ id: 'img-1', provider_id: 'xd' }] };
      if (args.action === 'prepare') {
        return { ok: true, invocation_id: 'inv-1', input_schema: { properties: { prompt: { type: 'string' } }, required: ['prompt'] } };
      }
      if (args.action === 'request') return { ok: false, errorCode: 'INVOCATION_ALREADY_USED' };
      return { ok: true, status: 'complete', xdt_image_urls: [sourceBlob.url] };
    },
  });

  const [a, b] = await Promise.all([generator(token, f.makeScope()), generator(token, f.makeScope())]);
  assert.equal(a.avatarImageBase64, b.avatarImageBase64);
  assert.equal(calls, 4);
  const outBuf = Buffer.from(a.avatarImageBase64, 'base64');
  const meta = await sharp(outBuf).metadata();
  assert.equal(meta.width, 256);
  assert.equal(meta.height, 256);
  assert.equal(meta.format, 'png');
  const blobRow = f.db.prepare('SELECT COUNT(*) FROM media_blobs').pluck().get();
  assert.equal(blobRow, 1);

  f.hold();
  await assert.rejects(generator(token, f.makeScope()), /HELD|PRECONDITION_FAILED/);
});
