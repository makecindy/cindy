import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Session, type AgentKind, type AgentSessionHandle, type NativeSubscriptionAccount } from '@cindy/maker-core';
import type { ProviderView } from '@cindy/model-providers';

import { configureHostOwner } from './claude-auth.mjs';
import { createInputQueue } from './input-queue.mjs';
import { createHostProviderConfig } from './provider-config.js';
import { createHostMakerLifecycleHooks, LOGGER } from './runtime.js';
import { createTurnProviderCheck } from './turnProviderCore.js';
import { createHostForks } from './wave4/sessionBranchesCore.js';
import { createCredentialStore } from '../credentials/store.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { publishClaudeCliLoginStatus, resetClaudeCliLoginStatusForTest } from '../../../desktop/src/main/maker-host/claude-native-cli-status.js';
import { createCustomProvider, deleteCustomProvider, updateCustomProvider } from '../../../desktop/src/main/maker-host/custom-provider-store.js';
import { bindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { clearSessionProvider, setSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.js';
import { messages, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { createSubscriptionProvider } from '../../../desktop/src/main/subscription-accounts/placement.js';
import { registerSessionSubscriptionAccount } from '../../../desktop/src/main/subscription-accounts/session.js';
import { accountOwnerPrefix, defaultPool, updatePool, writeAccountBindings } from '../../../desktop/src/main/subscription-accounts/store.js';

const OWNER = 'owner-turn-provider';
const TIMEOUT = { timeout: 60_000 };
const UNAVAILABLE = { code: 'MODEL_SELECTION_UNAVAILABLE' };
const claim = (claims: object) => ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'synthetic'].join('.');
const model = (id: string) => ({ id, name: id, contextWindow: 8192, maxOutput: 1024 });
const runtime = (...ids: string[]) => ({
  codex: { baseUrl: 'http://127.0.0.1:9/v1', wireProtocol: 'openai-responses' as const, authStrategy: 'none' as const, models: ids.map(model) },
  'claude-code': { baseUrl: 'http://127.0.0.1:9', wireProtocol: 'anthropic-messages' as const, authStrategy: 'none' as const, models: ids.map(model) },
});

async function fixture(context: TestContext) {
  const t = lifoCleanup(context) as TestContext;
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-turn-provider-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile'), codexHome = path.join(profile, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  configureAppDataDir(path.join(root, 'app-data'));
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const layout = hostRuntimeLayout();
  const { db, drizzle } = await openOwnerDatabase({ userDataDir: profile, ownerId: OWNER, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db, drizzle, dispose: async () => { db.close(); } });
  setCurrentDbClient(client, OWNER);
  t.after(async () => { clearCurrentDbClient(client); await client.dispose(); });
  resetClaudeCliLoginStatusForTest();
  t.after(() => resetClaudeCliLoginStatusForTest());

  fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({ tokens: { access_token: 'synthetic', account_id: 'main',
    id_token: claim({ email: 'main@example.com', sub: 'main', 'https://api.openai.com/auth': { chatgpt_account_id: 'main' } }) } }), { mode: 0o600 });
  bindNativeProviderAuth('openai', { instanceIsolated: true });
  bindNativeProviderAuth('anthropic', { sharedSystem: true });
  publishClaudeCliLoginStatus({ loggedIn: true });

  const credentials = await createCredentialStore({ userDataDir: profile, codec: {
    encrypt: value => Buffer.from(value).toString('base64'), decrypt: value => Buffer.from(value, 'base64').toString(),
  } });
  const organization: ProviderView[] = [];
  const config = createHostProviderConfig({ profileDir: profile, ownerId: OWNER, credentials,
    openExternal: async () => assert.fail('no browser'), readByokDisplayProviders: async () => organization });
  t.after(() => config.close());
  const groups = new Set<string>();
  const live = new Map<string, Session>();
  const checkTurnProvider = createTurnProviderCheck({ listProviderViews: config.currentViews, isGroupTask: id => groups.has(id) });
  const hooks = createHostMakerLifecycleHooks(
    { prepareStartOptions: async () => {}, preparePersonalization: async () => {} } as unknown as Parameters<typeof createHostMakerLifecycleHooks>[0],
    { checkTurnProvider });
  const queue = createInputQueue({ getOwner: getCurrentDbClientSnapshot, hub: { publish() {} }, checkTurnProvider,
    getMaker: () => ({ getSession: (id: string) => live.get(id) }),
    readSession: async (id: string) => ({ id, status: 'active', agentKind: live.get(id)!.agentKind, workingDir: root }) });
  t.after(() => queue.dispose());
  const task = (id: string, agentKind: AgentKind, modelId: string, providerId: string | null) => {
    setSessionProvider(id, providerId);
    const sent: unknown[] = [];
    const done = Promise.withResolvers<void>();
    const handle = { id: 'native-' + id, agentKind, model: modelId,
      async send(message) { sent.push(message); },
      async *events() { await done.promise; }, async close() { done.resolve(); },
      async abort() {}, async steer() {}, setInteractionResolver() {},
      async compactSession() { sent.push('compact'); return { noop: false }; },
      getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
    } satisfies AgentSessionHandle;
    const session = new Session({ id, agentKind, workDir: root, handle, capabilities: { manualCompact: { supported: true } } as never, logger: LOGGER, turnStallMs: 0,
      beforeTurn: hooks.beforeTurn });
    live.set(id, session);
    t.after(async () => { clearSessionProvider(id); await session.close(); });
    const send = () => session.send({ type: 'user', content: 'continue' });
    const compact = () => queue.compactControl(id, undefined, async () => {}, async () => {}, () => {});
    return {
      async sends() { const before = sent.length; await send(); assert.equal(sent.length, before + 1, id + ' was sent'); },
      async refused(expected: object = UNAVAILABLE) {
        const before = sent.length;
        await assert.rejects(send(), expected);
        assert.equal(sent.length, before, id + ' sent nothing');
        await assert.rejects(compact(), expected);
        assert.equal(sent.length, before, id + ' was not compacted');
      },
      async compacts() { await compact(); assert.equal(sent.at(-1), 'compact'); },
    };
  };
  const branch = async (id: string, agentKind: AgentKind, providerId: string, movedTo?: string) => {
    const kind = agentKind === 'codex' ? 'codex' as const : 'cc' as const, at = Date.now();
    await drizzle.insert(sessions).values({ id, title: id, workingDir: root, model: 'model', providerId: movedTo ?? providerId, agentKind: kind,
      sdkSessionId: (movedTo ? 'moved-' : 'native-') + id, status: 'active', lastTurnEndedAt: at + 1, createdAt: at, updatedAt: at });
    await drizzle.insert(messages).values((['user', 'assistant'] as const).map((role, index) => ({ id: id + role, clientId: id + role,
      sessionId: id, role, content: role, createdAt: at - 2 + index })));
    if (movedTo) await drizzle.insert(messages).values({ id: id + 'switch', clientId: id + 'switch', sessionId: id, role: 'agent_switch', createdAt: at,
      content: JSON.stringify({ fromAgentKind: kind, fromModel: 'model', fromProviderId: providerId, fromSdkSessionId: 'native-' + id,
        toAgentKind: kind, toProviderId: movedTo }) });
    const forks = createHostForks({ resolveHandoffWindow: async () => null,
      getMaker: () => ({ forkSdkSession: async () => ({ newSdkSessionId: 'branch-' + id, uuidMap: new Map() }) }) });
    const children = [await forks.forkSessionAtMessage(id, id + 'assistant'), await forks.createSideChat(id)];
    if (kind === 'codex' && !movedTo) children.push(await forks.forkSessionStripEncrypted(id));
    return children.map(child => child.id);
  };
  return { t, db, organization, groups, task, branch };
}

for (const agentKind of ['codex', 'claude-code'] as const) {
  test(`a ${agentKind} task keeps its own provider or is refused, turn by turn`, TIMEOUT, async t => {
    const f = await fixture(t);
    await createCustomProvider({ id: 'mine', name: 'Mine', auth: { method: 'none' }, runtimes: runtime('model-a', 'model-b') });
    const task = f.task('task-' + agentKind, agentKind, 'model-a', 'mine');
    await task.sends();

    f.db.exec('ALTER TABLE custom_providers RENAME TO custom_providers_away');
    await task.refused({ code: 'MODEL_CATALOG_UNCONFIRMED' });
    await f.task('unselected-' + agentKind, agentKind, 'model-a', null).sends();
    f.db.exec('ALTER TABLE custom_providers_away RENAME TO custom_providers');
    await task.sends();

    await updateCustomProvider('mine', { id: 'mine', name: 'Mine', auth: { method: 'none' }, runtimes: runtime('model-b') });
    await task.refused();
    await deleteCustomProvider('mine');
    await task.refused();
    f.groups.add('task-' + agentKind);
    await task.sends();
  });
}

test('a task on an organization key that Host only lists by name is refused', TIMEOUT, async t => {
  const f = await fixture(t);
  f.organization.push({ id: 'byok-team', name: 'Team', connected: false, source: 'organization', auth: { method: 'managed' },
    access: { kind: 'managed' }, agents: [], routing: {}, models: {} });
  await f.task('listed', 'codex', 'team-model', 'byok-team').refused();
  await f.task('expired', 'codex', 'team-model', 'byok-expired').refused();
});

for (const [kind, agentKind, modelId] of [['openai', 'codex', 'gpt-5.4'], ['anthropic', 'claude-code', 'claude-sonnet-4-6']] as const) {
  test(`a task on another ${kind} account is refused until Host runs it on that account`, TIMEOUT, async t => {
    const f = await fixture(t);
    const second = `cindy-${accountOwnerPrefix()}-00000000-0000-4000-8000-000000000002`;
    await updatePool(kind, () => ({ ...defaultPool(), ...(kind === 'openai' ? { legacyCodexDefault: true } : {}), accounts: [...defaultPool().accounts, { ...defaultPool().accounts[0]!, id: second }] }));
    await writeAccountBindings(['task:on-main'], kind, 'default');
    await writeAccountBindings(['task:on-second'], kind, second);
    await writeAccountBindings(['native:native-on-history'], kind, second);
    await f.task('never-bound', agentKind, modelId, kind).sends();
    await f.task('on-main', agentKind, modelId, kind).sends();
    await f.task('on-history', agentKind, modelId, kind).refused();
    const task = f.task('on-second', agentKind, modelId, kind);
    await task.refused();
    const unregister = registerSessionSubscriptionAccount('on-second', { id: second, assertCurrent() {} } as NativeSubscriptionAccount);
    t.after(unregister);
    await task.compacts();
    await task.sends();
    unregister();
    await task.refused();
    const own = await createSubscriptionProvider(kind, second, 'Work', () => 'abcdef01');
    await f.task('own-provider', agentKind, modelId, own).refused();
    await writeAccountBindings(['task:moved', 'native:native-moved'], kind, second, own);
    await f.task('moved', agentKind, modelId, own).refused();
    await f.task('moved', agentKind, modelId, kind).sends();

    for (const id of await f.branch('on-second', agentKind, kind)) await f.task(id, agentKind, modelId, kind).refused();
    for (const id of await f.branch('on-history', agentKind, kind)) await f.task(id, agentKind, modelId, kind).refused();
    for (const id of await f.branch('on-main', agentKind, kind)) await f.task(id, agentKind, modelId, kind).sends();
    await writeAccountBindings(['native:native-left-second'], kind, second);
    await writeAccountBindings(['task:left-second'], kind, second, own);
    for (const id of await f.branch('left-second', agentKind, kind, own)) await f.task(id, agentKind, modelId, kind).refused();
    await writeAccountBindings(['native:native-left-main'], kind, 'default');
    await writeAccountBindings(['task:left-main'], kind, second);
    for (const id of await f.branch('left-main', agentKind, kind, kind)) await f.task(id, agentKind, modelId, kind).sends();
  });
}
