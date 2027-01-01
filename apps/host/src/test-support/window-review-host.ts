import { once } from 'node:events';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { CodexAgent, Maker, type Logger } from '@cindy/maker-core';
import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import type { OpenedOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { loadAgentInputQueueSnapshot, saveAgentInputQueueSnapshot } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { markSessionTurnStartedDurable, markSessionTurnEnded, drainSessionActiveTurnWrites } from '../../../desktop/src/main/localDb/sessionActiveTurn.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createHostMakerLifecycleHooks } from '../agent/runtime.js';
import { createHostStartOptions } from '../agent/start-options.js';
import { createHostModelContext } from '../agent/model-context.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createUserInputEnqueue } from '../agent/user-input.js';
import { createHostCompanionUserInput, createHostSessionReader } from '../agent/companion-assembly.js';
import { hostSessionRowPorts, makerSessionLifecycleFamily } from '../assembly/maker-session-lifecycle.js';
import { createHostReplyScopes } from '../assembly/manifest.js';
import { createEventHub } from '../events.mjs';
import { createHostMessageStore } from '../message-store.js';
import { createHostServer } from '../server.mjs';
import { createSkillhubHostIpcRoute } from '../skills/skillhub-ipc-route.js';
import { testAssemblyContext } from './assembly-context.mjs';

export async function serveReviewWindow(profile: string, source: string, opened: OpenedOwnerDatabase, db: DbClient) {
  const dir = path.join(profile, 'work');
  configureAppDataDir(profile);
  await mkdir(dir, { recursive: true });
  await copyFile(new URL('./live-review-app-server.ts', import.meta.url), path.join(dir, 'fixture.ts'));
  await writeFile(path.join(dir, 'app-server'), "import './fixture.ts';\n");
  await writeFile(path.join(dir, 'reviewer-fixture'), '');
  await writeFile(path.join(dir, 'finish-turn'), '');
  process.chdir(dir);
  const logger: Logger = { debug() {}, trace() {}, info() {}, warn: console.error, error: console.error, fatal: console.error, child() { return this; } };
  const codex = new CodexAgent({ binaryPath: process.execPath, logger, runtimeConfig: {}, auth: { async getState() { return { authenticated: true }; },
    async triggerLogin() { return { authenticated: true }; }, async getAuthEnv() { return { CODEX_HOME: dir }; }, async logout() {} } });
  const readSession = createHostSessionReader(() => false);
  const modelContext = createHostModelContext({ readGatewayKey: () => null, hasCodexOAuthLogin: () => false, codexAccountState: () => ({ authenticated: false }) });
  const lifecycleHooks = createHostMakerLifecycleHooks(createHostStartOptions({ modelContext, logger }), { readSessionForRun: readSession });
  const maker = new Maker({ logger, lifecycleHooks, storage: new OwnerSessionStorage({ db: () => db }), agents: { codex } });
  db.drizzle.insert(sessions).values({ id: source, title: 'Review source', status: 'active', source: 'desktop',
    workingDir: dir, workspaceKind: 'project', agentKind: 'codex', model: 'gpt-5.4', createdAt: 1, updatedAt: 1 }).run();
  await maker.createSession({ id: source, agentKind: 'codex', workingDir: dir, model: 'gpt-5.4', resumeSessionId: '48e00000-0000-4000-8000-000000000001' });
  process.on('message', async ({ replaceThread }: { replaceThread?: string }) => {
    if (!replaceThread) return;
    await maker.closeSession(source);
    await maker.createSession({ id: source, agentKind: 'codex', workingDir: dir, model: 'gpt-5.4', resumeSessionId: replaceThread });
    process.send!({ replaced: replaceThread });
  });
  const events = createEventHub();
  events.subscribe((event: { type: string; message?: { clientId?: string; agentMeta?: { reviewRun?: unknown } } }) => {
    if (event.message?.agentMeta?.reviewRun) process.send!({ updated: event.message.clientId });
  });
  const persistMessage = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish: event => events.publish(event) });
  const queue = createInputQueue({ getMaker: () => maker, userDataDir: () => profile, getOwner: getCurrentDbClientSnapshot,
    readSession, hub: events, persistMessage,
    markStarted: markSessionTurnStartedDurable, markEnded: async (id: string, at: number) => { markSessionTurnEnded(id,at); await drainSessionActiveTurnWrites(id); },
    loadQueueSnapshot: loadAgentInputQueueSnapshot, persistQueueSnapshot: saveAgentInputQueueSnapshot, sent() {} });
  process.on('message', (msg: { stopReviewer?: string }) => { if (msg.stopReviewer) void queue.stop(msg.stopReviewer); });
  await queue.ensureQueueRestored(source);
  const localDbAdmission = { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false, profileHoldGeneration: () => 0, assertWritable() {} };
  const assembly = testAssemblyContext({ profileDir: profile, eventHub: events, localDbAdmission, assertWritable() {},
    runtimeCreatePorts: () => ({ ...hostSessionRowPorts(), getAgentGraph: () => ({maker,hasEngine: () => true}),
      serverDeps: {}, isPiSelectionInvalid: () => false, assertProviderExecutionSupported() {}, async admitLocalRoute() {} }),
    gitReview: { getWorktree: () => ({ getForSession: async () => null }) },
    reviewStart: { session: (id: string) => maker.getSession(id), queue, send: queue.sendPrivateReviewer, warn: console.error,
      async window(_peer: string, request: Record<string, unknown>, signal: AbortSignal) {
        const nonce = crypto.randomUUID(), reply = once(process, 'message', {signal});
        process.send!({nonce,request});
        const [ack] = await reply;
        if (ack.nonce !== nonce || ack.error) throw new Error('Window unavailable');
        return ack.value;
      } } });
  const instanceId = 'review-host', token = 'synthetic-review-token';
  const ipcRoute = createSkillhubHostIpcRoute({ instanceId, entries: HOST_IPC_FAMILIES['maker-session-lifecycle'],
    bindings: makerSessionLifecycleFamily.bind(assembly), readOwnerStamp: getActiveDataOwnerPushStamp,
    assertWritable() {}, captureReplyScope: createHostReplyScopes(assembly) });
  const enqueue = createUserInputEnqueue({ getOwner: getCurrentDbClientSnapshot,
    enqueue: createHostCompanionUserInput({ readSession, runtime: () => null, enqueue: queue.enqueue }) });
  const server = createHostServer({ input: { enqueue }, token, instanceId, events, ipcRoute, isOwnerReady: () => true,
    readOwnerStamp: getActiveDataOwnerPushStamp, readSessionOwnerStamp: getActiveDataOwnerPushStamp });
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    process.send!({ready:true, file:opened.db.name, port:(server.address() as AddressInfo).port, owner:getActiveDataOwnerPushStamp(), token, instanceId});
    await once(process, 'disconnect');
  } finally { server.closeAllConnections(); server.close(); await queue.dispose(); await codex.dispose(); }
}
