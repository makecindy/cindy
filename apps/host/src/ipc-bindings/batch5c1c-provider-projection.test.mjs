import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { botProfiles, botProfileVersions, botSessionLinks, botRuntimeSnapshots, messages, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { botProfileDir } from '../../../desktop/src/main/maker-ipc/botProfileFolder.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostBotDirectory } from '../agent/bot-directory.ts';
import { hasProviderDependentAutoRoute } from '../agent/bot-model-projection.ts';
import { holdError } from '../agent/profile-hold.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostIpcBindings } from './index.ts';

const OWNER = 'bot-roster-owner';
const LIST = 'local-db:bots:list';
const SCOPES = 'local-db:bots:workbench:follow-scopes';
const READ = 'local-db:bots:read-state:get';
const UPDATE = 'local-db:bots:read-state:update';
const INSTANCE = 'bot-profiles-fixture';
const TOKEN = 'local-fixture';
const ROUTE = { harness: 'claude', model: 'fixture-model', providerId: null, effort: '', fastMode: false };
const log = { info() {}, debug() {}, warn() {}, error() {} };

async function fixture(t) {
  t = lifoCleanup(t);
  const profileDir = fs.mkdtempSync(path.join(tmpdir(), 'cindy-bot-profiles-'));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  t.after(() => { if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile; });
  configureUserDataDir(profileDir);
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: OWNER });
  t.after(() => configureHostOwner({ userDataDir: profileDir, ownerId: null }));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profileDir, ownerId: OWNER,
    isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
  setCurrentDbClient(client, OWNER);
  t.after(async () => { clearCurrentDbClient(client); await client.dispose(); });
  const ownerRoot = ownerScopedUserDataPath();
  let held = false;
  let holdGeneration = 0;
  let modelProjection = async () => [ROUTE];
  let providerViews = async () => [];
  const changes = [];
  const createDirectory = () => createHostBotDirectory({
    profileDir, canProvision: () => !held, holdGeneration: () => holdGeneration,
    isTurnRunning: () => true,
    readProviderViews: () => providerViews(),
    modelProjection: (config, options) => modelProjection(config, options),
    readEffectiveBotModelChain: async () => { throw new Error('Expected read-only model projection'); },
    validateTaskModel: async () => false, closeSession: async () => {},
    onProjectAliasesChanged() {}, onChanged: id => changes.push(id), log,
  });
  const botDirectory = createDirectory();
  const assertWritable = () => { if (held) throw holdError('desktop-handover'); };
  const events = [], replies = [];
  const getAuthState = () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true });
  const ipcRoute = createHostIpcRoute({
    instanceId: INSTANCE, readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable,
    log: event => events.push(event),
    bindings: createHostIpcBindings({
      botDirectory, assertWritable, isOwnerBoundaryPending: () => false,
      capturePushStamp: getActiveDataOwnerPushStamp, profileHoldGeneration: () => holdGeneration,
      isOwnerCurrent(stamp) {
        const active = getActiveDataOwnerPushStamp();
        return stamp.dataOwnerId === active.dataOwnerId && stamp.ownerGeneration === active.ownerGeneration;
      },
      broadcastBotReadStateChanged() {},
      skillhub: { getMaker: () => null },
    }, testAssemblyContext({ profileDir, assertWritable })),
  });
  const server = createHostServer({ token: TOKEN, instanceId: INSTANCE, getAuthState,
    ipcRoute, probe: () => ({ runtime: { state: 'ready' } }), isOwnerReady: () => true });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const proxy = createHostIpcProxy({
    baseUrl: `http://127.0.0.1:${server.address().port}`, token: TOKEN, instanceId: INSTANCE,
    readOwner: getAuthState, applyAuthState() {},
    async fetch(input, options) {
      const response = await fetch(input, options);
      if (String(input).includes('/api/ipc/')) replies.push({ status: response.status, body: await response.clone().json() });
      return response;
    },
  });
  function profileFacts() {
    const files = fs.existsSync(profileDir) ? fs.readdirSync(profileDir, { recursive: true }).sort() : [];
    return {
      files: files.map(file => {
        const absolute = path.join(profileDir, file);
        const stat = fs.statSync(absolute);
        return stat.isFile() ? [file, stat.mtimeMs, createHash('sha256').update(fs.readFileSync(absolute)).digest('hex')] : [file];
      }),
      writes: opened.db.prepare('SELECT total_changes() count').get().count,
    };
  }
  return {
    ownerRoot, profileDir, botDirectory, createDirectory, sqlite: opened.db, db: client.drizzle, changes, replies, profileFacts,
    hold(value) { held = value; holdGeneration++; },
    useModelProjection(fn) { modelProjection = fn; },
    useProviderViews(fn) { providerViews = fn; },
    changeOwner() {
      configureHostOwner({ userDataDir: profileDir, ownerId: 'next-bot-roster-owner' });
      setCurrentDbClient(client, 'next-bot-roster-owner');
    },
    invoke: (channel, ...args) => proxy.invoke(findHostIpcEntry(channel), args),
    assertShape: () => assert.deepEqual(events.filter(event => event.outcome === 'result_mismatch'), []),
  };
}

const addProfile = (h, id, fields = {}) => h.db.insert(botProfiles).values({
  id, displayName: id, createdAt: 1, updatedAt: 2, ...fields,
}).run();
const addTask = (h, id, source = 'bot') => h.db.insert(sessions).values({
  id, source, title: id, createdAt: 1, updatedAt: 2,
}).run();
const writeScope = (h, botId, tasks) => {
  const dir = botProfileDir(h.ownerRoot, botId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'task-responsibility.v1.json'), JSON.stringify({ version: 1, tasks }));
};
const responsibility = (responsible = true) => ({ responsible, created: true, updatedAt: '2026-01-02T00:00:00Z' });

import { createHostProviderConfig, isProviderProjectionBoundaryError } from '../agent/provider-config.ts';
import { flushPersistedUsageSnapshotsForTest } from '../../../desktop/src/main/usage/usageSnapshotPersistenceCore.ts';
import { readHostProviderAccountUsage } from '../provider-account-usage.ts';
import { buildUserProvider } from '@cindy/model-providers';
import { hostOutbound } from '../outbound.mjs';
import { createCredentialStore } from '../credentials/store.mjs';
import { getBaseOfficialCatalog, setActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.ts';
import { createCustomProvider } from '../../../desktop/src/main/maker-host/custom-provider-store.ts';
import { createBotModelChainStore } from '../../../desktop/src/main/maker-host/bot-model-chain-settingsCore.ts';
import { readExplicitBotModelChain } from '../../../desktop/src/main/maker-host/bot-model-chain-settingsCore.ts';

import { accountOwnerPrefix, updatePool } from '../../../desktop/src/main/subscription-accounts/store.ts';
import { saveApiKeyPoolMembers } from '../../../desktop/src/main/subscription-accounts/apiKeyMembers.ts';
import { createSubscriptionProvider } from '../../../desktop/src/main/subscription-accounts/placement.ts';
import { writeStoredAccountUsage } from '../../../desktop/src/main/usage/accountUsageStorage.ts';

test('Host rechecks standalone Codex access for both list and targeted quota queries', async t => {
  await fixture(t);
  const provider = buildUserProvider({ id: 'codex-extra', name: 'Extra', auth: { method: 'oauth', native: 'codex' }, runtimes: {} });
  const updatedAt = Date.now(), resetsAt = Math.floor(updatedAt / 1000) + 3600;
  const reading = { limitId: 'codex', updatedAt, primary: { usedPercent: 23, windowMinutes: 300, resetsAt } };
  await writeStoredAccountUsage('openai', provider.id, { ...reading, webSnapshot: null, appServerBuckets: { codex: reading } });
  let connected = true;
  const list = async () => [{ ...provider, connected: true }];
  const authorized = id => connected && id === provider.id;
  const read = id => readHostProviderAccountUsage(list, null, authorized, id);
  const all = await read();
  assert.partialDeepStrictEqual(all.accounts, [{ providerId: provider.id, windows: [{ usedPercent: 23, resetsAtMs: resetsAt * 1000 }] }]);
  assert.deepEqual(await read(provider.id), all);
  connected = false;
  assert.deepEqual(await read(), { status: 'unavailable', accounts: [] });
  assert.deepEqual(await read(provider.id), { status: 'unavailable', accounts: [] });
});

test('Host quota queries return named Claude and Codex pools from the read-only catalog', async t => {
  const h = await fixture(t);
  let claudeProbes = 0;
  const config = createHostProviderConfig({
    profileDir: h.profileDir, ownerId: OWNER, openExternal: async () => assert.fail(), credentials: { read: () => null },
    getClaudeBinary: () => { claudeProbes++; return null; },
  });
  t.after(() => config.close());
  const now = Date.now();
  const resetsAt = Math.floor(now / 1000) + 3600;
  const accountPrefix = `cindy-${accountOwnerPrefix()}-00000000-0000-4000-8000-00000000000`;
  const expected = [];
  for (const [kind, accountId, suffix, usedPercent] of [
    ['anthropic', accountPrefix + '1', 'cafecafe', 31],
    ['anthropic', accountPrefix + '4', 'beefcafe', 42],
    ['openai', accountPrefix + '2', 'deadbeef', 27],
  ]) {
    const providerId = await createSubscriptionProvider(kind, accountId, 'Private pool name', () => suffix);
    await updatePool(kind, pool => ({
      ...pool, disconnected: true, accounts: [...pool.accounts.filter(account => account.id !== 'default'), { id: accountId, paused: false, weight: 1, lastConfirmedIdentity: 'private@example.test' }],
    }));
    await writeStoredAccountUsage(kind, accountId, kind === 'anthropic'
      ? { fiveHour: { utilization: usedPercent, resetsAt }, source: 'oauth-endpoint', updatedAt: now }
      : { appServerBuckets: { codex: { limitId: 'codex', updatedAt: now, primary: { usedPercent, windowMinutes: 300, resetsAt } } }, updatedAt: now });
    expected.push({ providerId, accountId, usedPercent });
  }
  const keyOnly = await createSubscriptionProvider('openai', accountPrefix + '3', 'API key only', () => 'aabbccdd');
  await saveApiKeyPoolMembers(keyOnly, [{ connectionId: 'fixture-openai-key' }], () => {});
  const read = providerId => readHostProviderAccountUsage(() => config.publicViewsReadOnly(false), null, assert.fail, providerId);
  const before = h.profileFacts();
  const all = await read();
  assert.deepEqual(all.accounts.map(row => row.providerId).sort(), expected.map(row => row.providerId).sort());
  for (const { providerId, accountId, usedPercent } of expected) {
    const filtered = await read(providerId);
    assert.equal(filtered.status, 'available', providerId);
    assert.equal(filtered.accounts.length, 1);
    const [row] = filtered.accounts;
    assert.equal(row.providerId, providerId);
    assert.equal(row.accountId, accountId);
    assert.equal(row.status, 'available');
    assert.equal(row.windows.length, 1);
    assert.equal(row.windows[0].windowMinutes, 300);
    assert.equal(row.windows[0].usedPercent, usedPercent);
    assert.equal(row.windows[0].resetsAtMs, resetsAt * 1000);
    assert.deepEqual(all.accounts.find(account => account.providerId === providerId), row);
  }
  assert.deepEqual(await read(keyOnly), { status: 'unavailable', accounts: [] });
  assert.equal(claudeProbes, 0);
  assert.doesNotMatch(JSON.stringify(all), /Private pool name|private@example\.test/);
  const after = h.profileFacts();
  assert.equal(after.writes, before.writes);
  assert.deepEqual(diffFiles(before, after).filter(file => !file.endsWith('.db-shm')), []);

  const codexAccount = expected.find(row => row.accountId === accountPrefix + '2');
  const metered = { hasCredits: true, unlimited: false };
  const empty = { hasCredits: false, unlimited: false };
  const unlimited = { hasCredits: true, unlimited: true };
  const zeroReading = { status: 'available', credits: 0, creditsUnlimited: false };
  const unlimitedReading = { status: 'unlimited', credits: null, creditsUnlimited: true };
  for (const [credits, reading] of [
    [empty, zeroReading], [unlimited, unlimitedReading],
    [{ ...unlimited, balance: null }, unlimitedReading],
    [{ ...metered, balance: '0' }, zeroReading],
    [{ ...metered, balance: '17' }, { status: 'available', credits: 17, creditsUnlimited: false }],
  ]) {
    await writeStoredAccountUsage('openai', codexAccount.accountId, { updatedAt: now, credits });
    const result = await read(codexAccount.providerId);
    assert.equal(result.status, 'available', JSON.stringify(credits));
    assert.partialDeepStrictEqual(result.accounts, [{ accountId: codexAccount.accountId, updatedAtMs: now, ...reading }]);
  }
  for (const credits of [undefined, {}, metered, { ...unlimited, balance: 17 }]) {
    await writeStoredAccountUsage('openai', codexAccount.accountId, { updatedAt: now, credits });
    assert.equal((await read(codexAccount.providerId)).status, 'unavailable', JSON.stringify(credits));
  }
});

test('Host quota queries share an owner-scoped Kimi request and expose only quota facts', async t => {
  const h = await fixture(t);
  const id = 'kimi-quota-fixture';
  const secret = 'synthetic-quota-credential';
  const name = 'Private provider label';
  const resetsAtMs = Date.now() + 5 * 60 * 60_000;
  let held = true;
  let generation = 0;
  const config = createHostProviderConfig({
    profileDir: h.profileDir, ownerId: OWNER, openExternal: async () => assert.fail(),
    credentials: { read: key => key.includes(id) ? secret : null },
    isProfileHeld: () => held,
    profileHoldGeneration: () => generation,
  });
  try {
    await createCustomProvider({
      id, name, auth: { method: 'apiKey' },
      runtimes: { pi: { baseUrl: 'https://api.kimi.com/coding/v1', wireProtocol: 'openai-chat',
        models: [{ id: 'fixture', name: 'Fixture', contextWindow: 8192 }] } },
    });
    const views = await config.publicViewsReadOnly(false);
    const selected = views.filter(view => view.id === id);
    assert.equal(selected.length, 1);
    assert.equal(selected[0].connected, true);
    const send = t.mock.method(hostOutbound, 'outboundFetch', async (url, init) => {
      assert.equal(url, 'https://api.kimi.com/coding/v1/usages');
      assert.equal(init.headers.Authorization, 'Bearer ' + secret);
      return Response.json({ usages: { limit_5h: { used_ratio: '0.23', reset_time: new Date(resetsAtMs).toISOString() } } });
    });
    const read = providerId => {
      const started = generation;
      return readHostProviderAccountUsage(async () => selected, null, assert.fail, providerId, () => started === generation);
    };
    assert.equal((await read(id)).status, 'unavailable');
    assert.equal(send.mock.callCount(), 0);
    held = false;
    const storedCount = async () => {
      await flushPersistedUsageSnapshotsForTest();
      return h.sqlite.prepare("SELECT count(*) AS n FROM account_usage_snapshots WHERE agent_kind LIKE 'provider-usage:%'").get().n;
    };
    send.mock.mockImplementationOnce(async () => {
      held = true;
      generation++;
      held = false;
      generation++;
      return Response.json({ usages: { limit_5h: { used_ratio: '0.91', reset_time: new Date(resetsAtMs).toISOString() } } });
    });
    assert.deepEqual(await read(id), { status: 'unavailable', accounts: [] });
    assert.equal(await storedCount(), 0);
    const [all, filtered] = await Promise.all([read(), read(id)]);
    assert.deepEqual(filtered, all);
    assert.equal(filtered.status, 'available');
    assert.equal(filtered.accounts[0].windows[0].usedPercent, 23);
    assert.equal(filtered.accounts[0].windows[0].resetsAtMs, resetsAtMs);
    assert.equal(JSON.stringify(filtered).includes(secret), false);
    assert.equal(JSON.stringify(filtered).includes(name), false);
    assert.deepEqual(await read(id), filtered);
    assert.equal(send.mock.callCount(), 2);
    assert.equal(await storedCount(), 1);
    const changed = await readHostProviderAccountUsage(async () => { h.changeOwner(); return selected; }, null, assert.fail, id);
    assert.deepEqual(changed, { status: 'unavailable', accounts: [] });
    assert.equal(send.mock.callCount(), 2);
  } finally {
    await config.close();
  }
});

const diffFiles = (a,b) => {
  const x = new Map(a.files.map(r=>[r[0],JSON.stringify(r)]));
  const y = new Map(b.files.map(r=>[r[0],JSON.stringify(r)]));
  return [...new Set([...x.keys(),...y.keys()])].filter(p => x.get(p)!==y.get(p));
};
import { isNativeProviderAuthBound } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.ts';
import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.ts';
import { providerSecretStorageKey } from '../../../desktop/src/shared/providerSecrets.ts';
import { publishClaudeCliLoginStatus } from '../../../desktop/src/main/maker-host/claude-native-cli-status.ts';
import { hasClaudeNativeLoginReadOnly } from '../../../desktop/src/main/maker-host/claude-native-auth.ts';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.ts';
import fsp from 'node:fs/promises';

for(const held of [true,false]) for(const scenario of ['backup','corrupt-primary','revoked','decrypt-unavailable','linux-corrupt-ciphertext']) test('credential read '+scenario+' held='+held,async t=>{
  const h=await fixture(t);
  await addProfile(h,'explicit-route');
  await h.db.insert(botProfileVersions).values({id:'version',botId:'explicit-route',version:1,identitySource:'test',createdAt:1,capabilitiesJson:JSON.stringify({ modelChainOverride:[{harness:'pi',model:'fixed-model',providerId:'xd',effort:'',fastMode:false}] })}).run();
  const marker=path.join(h.profileDir,'native-provider-auth.json');
  const providers=['anthropic','openai','xai'];
  const binding=Object.fromEntries(providers.map(id=>[id,OWNER]));
  if(scenario==='revoked')binding.revoked=Object.fromEntries(providers.map(id=>[id,true]));
  fs.writeFileSync(marker+'.bak',JSON.stringify(binding));
  if(scenario==='corrupt-primary')fs.writeFileSync(marker,'{');
  const ops=[];
  const credentials=scenario==='linux-corrupt-ciphertext' ? await createCredentialStore({userDataDir:h.profileDir,platform:'linux',keyPromise:Promise.resolve(Buffer.alloc(16,7))}) : await createCredentialStore({userDataDir:h.profileDir,platform:'darwin',electronBinary:'/fixture/no-process',run:(_bin,_args,options)=>{
    const op=JSON.parse(options.input).operation; ops.push(op);
    assert.equal(op,'decrypt');
    if(scenario==='decrypt-unavailable')return {status:1,stdout:''};
    return {status:0,stdout:JSON.stringify({value:JSON.stringify({access_token:'synthetic-do-not-use'})})};
  }});
  const dir=path.join(h.profileDir,'safe-storage');
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'owner_'+dataOwnerStorageKey(OWNER)+'_'+providerSecretStorageKey('xai')+'.enc'),'synthetic');
  publishClaudeCliLoginStatus({ loggedIn:true });
  const config=createHostProviderConfig({profileDir:h.profileDir,ownerId:OWNER,credentials,isProfileHeld:()=>held,openExternal:async()=>assert.fail()});
  const store=createBotModelChainStore({legacyUserDataDir:()=>h.profileDir,readProviders:()=>assert.fail(),availableAgents:()=>new Set(['cc','codex','pi']),modelVisibilityOverride:()=>undefined,log});
  h.useModelProjection(async modelConfig=>{
    const explicit=readExplicitBotModelChain(modelConfig);
    if(explicit!==null)return explicit;
    const views=await config.publicViewsReadOnly(false);
    return store.readEffectiveBotModelChain(modelConfig,{providers:views});
  });
  try {
    h.hold(held);
    await h.invoke(SCOPES);
    const before=h.profileFacts();
    const bound=providers.map(id=>isNativeProviderAuthBound(id, { repair: false }));
    const expected=scenario!=='corrupt-primary' && scenario!=='revoked';
    assert.deepEqual(bound,providers.map(()=>expected));assert.equal(hasClaudeNativeLoginReadOnly(),expected);
    let returned;
    try {returned=await h.invoke(LIST);} catch {}
    const after=h.profileFacts();
    const reply=h.replies.at(-1);
    console.log(JSON.stringify({scenario,held,http:reply.status,wire:reply.body.error?.code,bound,credentialHelperOps:ops,delta:diffFiles(before,after),sqlWrites:after.writes-before.writes,rows:returned?.length??null}));
    assert.deepEqual(after,before);
    assert.deepEqual(ops,[]);
    assert.equal(reply.status,200); assert.equal(returned.length,1);
  } finally {await config.close();}
});

for (const xaiNative of [false, true]) test(`default model isolates a broken xAI connection (native subscription: ${xaiNative})`, async t => {
  const h = await fixture(t);
  if (xaiNative) {
    const catalog = getBaseOfficialCatalog();
    setActiveCatalog({ ...catalog, providers: catalog.providers.map(provider => provider.id === 'xai'
      ? { ...provider, auth: { ...provider.auth, native: 'xai' } }
      : provider) });
    t.after(() => setActiveCatalog(catalog));
  }
  await addProfile(h, 'default-route');
  await h.db.insert(botProfileVersions).values({ id: 'default-version', botId: 'default-route', version: 1,
    identitySource: 'test', createdAt: 1, capabilitiesJson: JSON.stringify({}) }).run();
  const marker = path.join(h.profileDir, 'native-provider-auth.json');
  fs.writeFileSync(`${marker}.bak`, JSON.stringify({ anthropic: OWNER, openai: OWNER, xai: OWNER }));
  const ops = [];
  const credentials = await createCredentialStore({ userDataDir: h.profileDir, platform: 'darwin', electronBinary: '/fixture/no-process',
    run: (_bin, _args, options) => { ops.push(JSON.parse(options.input).operation); return { status: 1, stdout: '' }; } });
  const safe = path.join(h.profileDir, 'safe-storage'); fs.mkdirSync(safe, { recursive: true });
  fs.writeFileSync(path.join(safe, `owner_${dataOwnerStorageKey(OWNER)}_${providerSecretStorageKey('xai')}.enc`), 'synthetic');
  publishClaudeCliLoginStatus({ loggedIn: true });
  const config = createHostProviderConfig({ profileDir: h.profileDir, ownerId: OWNER, credentials,
    isProfileHeld: () => false, openExternal: async () => assert.fail() });
  const store = createBotModelChainStore({ legacyUserDataDir: () => h.profileDir,
    readProviders: () => assert.fail(), availableAgents: () => new Set(['cc', 'codex', 'pi']),
    modelVisibilityOverride: () => undefined, log });
  h.useModelProjection(async modelConfig => {
    const views = await config.publicViewsReadOnly(false);
    return store.readEffectiveBotModelChain(modelConfig, { providers: views });
  });
  try {
    await h.invoke(SCOPES);
    const before = h.profileFacts();
    const [row] = await h.invoke(LIST);
    const reply = h.replies.at(-1);
    assert.equal(reply.status, 200);
    assert.equal(row.id, 'default-route');
    assert.ok(row.capabilities.model);
    assert.deepEqual(h.profileFacts(), before);
    assert.deepEqual(ops, xaiNative ? ['decrypt', 'decrypt'] : ['decrypt']);
  } finally { await config.close(); }
});

test('default roster projection shares one lazy provider snapshot per list request', async t => {
  const h = await fixture(t);
  let providerReads = 0;
  let providerReadStarted;
  const providerReadStartedPromise = new Promise(resolve => { providerReadStarted = resolve; });
  let releaseProviderRead;
  const providerRead = new Promise(resolve => { releaseProviderRead = resolve; });
  h.useProviderViews(async () => {
    providerReads++;
    providerReadStarted();
    await providerRead;
    return [];
  });
  h.useModelProjection(async (_config, { readProviders }) => {
    await readProviders();
    return [ROUTE];
  });
  for (let i = 0; i < 8; i++) {
    const id = `default-${i}`;
    await addProfile(h, id);
    await h.db.insert(botProfileVersions).values({ id: `version-${i}`, botId: id, version: 1,
      identitySource: 'test', createdAt: 1, capabilitiesJson: JSON.stringify({}) }).run();
  }
  const pending = h.invoke(LIST);
  await providerReadStartedPromise;
  releaseProviderRead();
  const rows = await pending;
  assert.equal(rows.length, 8);
  assert.equal(providerReads, 1);
});

test('explicit Cindy Auto routes still follow the provider source migration', async t => {
  const h = await fixture(t);
  const provider = (id, source, models) => ({ id, name: id, source, connected: true, agents: ['pi'],
    auth: { method: 'managed' }, access: { kind: 'managed' },
    routing: { pi: { upstream: 'https://example.invalid', authStrategy: 'api-key-header' } },
    models: { pi: models.map(model => ({ id: model, name: model, contextWindow: 200_000, efforts: [], defaultEffort: null })) } });
  const providers = [provider('xd', 'builtin', ['auto', 'auto/group-1']), provider('org-pool', 'organization', ['pool-model'])];
  const store = createBotModelChainStore({ legacyUserDataDir: () => h.profileDir, readProviders: async () => providers,
    availableAgents: () => new Set(['cc', 'codex', 'pi']), modelVisibilityOverride: () => undefined, log });
  h.useProviderViews(async () => providers);
  h.useModelProjection(async (config, { readProviders }) => store.readEffectiveBotModelChain(config, { providers: await readProviders() }));
  await addProfile(h, 'auto-route');
  await h.db.insert(botProfileVersions).values({ id: 'auto-version', botId: 'auto-route', version: 1,
    identitySource: 'test', createdAt: 1, capabilitiesJson: JSON.stringify({ modelChainOverride: [{ harness: 'pi', model: 'auto/group-1', providerId: 'org-pool', effort: '', fastMode: false }] }) }).run();
  const [row] = await h.invoke(LIST);
  assert.equal(hasProviderDependentAutoRoute([{ harness: 'pi', model: 'auto/group-1', providerId: 'org-pool', effort: '', fastMode: false }]), true);
  assert.equal(row.capabilities.modelChain[0].providerId, 'xd');
});

for (const [label, failure, status] of [
  ['abort', Object.assign(new Error('aborted'), { name: 'AbortError' }), 500],
  ['hold', holdError('desktop-handover'), 409],
]) test(`provider projection preserves ${label} boundary errors`, async t => {
  const h = await fixture(t);
  await addProfile(h, `boundary-${label}`);
  await h.db.insert(botProfileVersions).values({ id: `boundary-version-${label}`, botId: `boundary-${label}`, version: 1,
    identitySource: 'test', createdAt: 1, capabilitiesJson: JSON.stringify({}) }).run();
  h.useProviderViews(async () => { throw failure; });
  h.useModelProjection(async (_config, { readProviders }) => { await readProviders(); return [ROUTE]; });
  assert.equal(isProviderProjectionBoundaryError(failure), true);
  await assert.rejects(h.invoke(LIST));
  assert.equal(h.replies.at(-1).status, status);
});

for (const boundary of ['hold-resume','switch','control']) test('receipt lock wait '+boundary,async t=>{
  const h=await fixture(t); await addProfile(h,'existing');
  const file=path.join(h.ownerRoot,'bots','.initial-companion');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  let releaseWait;
  const blocked=new Promise(resolve=>{releaseWait=resolve;});
  const open=fsp.open.bind(fsp);
  t.mock.method(fsp,'open',async function(name,...args){
    try{return await open(name,...args);}catch(err){
      if(name===file+'.lock' && args[0]==='wx' && err.code==='EEXIST') releaseWait();
      throw err;
    }
  });
  let work;
  await withCrossProcessLock(file+'.lock',{label:'fixture'},async lock=>{
    assert.ok(lock.held);work=h.botDirectory.prepareDefault();
    await blocked;
    if(boundary==='switch')h.changeOwner();
    if(boundary==='hold-resume'){h.hold(true);h.hold(false);}
  });
  await work;
  console.log(JSON.stringify({boundary,oldOwnerReceipt:fs.existsSync(file)}));
  assert.equal(fs.existsSync(file),boundary==='control');
});
