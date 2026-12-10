import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { findHostIpcEntry, HOST_INSTANCE_HEADER, HOST_IPC_CONTRACT_HEADER, HOST_IPC_MANIFEST_PATH, hostIpcFingerprint, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { readProcessIdentity } from '../../apps/host/scripts/host-package-launch.ts';
import { completeWhileClosed } from './window-task-latch.ts';
import { providerConfig, type Control, type DriverSummary } from './contract.mts';
import { hostApi, hostCall, readEndpoint, readEventFrames } from './host.mts';
import { checkCounts, countReplies } from './latch.mts';
import { assertSignedOutEventsRejected, checkRetainedMessages, checkStaleSubscription, compareSnapshot, privateTerminalExit, triggerPrivateTerminal, windowCoverage } from './window-checks.ts';
import type { Message, Renderer } from './renderer.ts';
import { until, writeJsonAtomic } from './run-dir.mts';
import { checkWindowLog, type PackagedWindow } from './window.ts';

declare const window: Renderer;


async function eventStream(base: string, token: string, instance: string, owner: string, generation: number, deadline: number) {
  const controller = new AbortController();
  const response = await fetch(base + '/events?protocol=2', { headers: {
    authorization: 'Bearer ' + token, [HOST_INSTANCE_HEADER]: instance,
    'x-cindy-host-owner': owner, 'x-cindy-host-owner-generation': String(generation),
  }, redirect: 'error', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))]) });
  assert.equal(response.status, 200, 'A8 event subscription refused');
  assert.equal(response.headers.get('x-cindy-event-protocol'), '2');
  const state = { text: '', ended: false, failed: false };
  const done = (async () => {
    try {
      const decoder = new TextDecoder();
      for await (const chunk of response.body!) state.text += decoder.decode(chunk, { stream: true });
      state.ended = true;
    } catch { state.failed = true; }
  })();
  return { state, close: async () => { controller.abort(); await done; } };
}

async function exerciseTurns(page: Page, summary: DriverSummary, workspace: string, control: Control,
  windows: Windows, host: { baseUrl: string; token: string }, generation: number, deadline: number) {
  const provider = await page.evaluate(config => window.electronAPI.maker.createCustomProvider(config), providerConfig(summary.modelBaseUrl));
  assert.ok(provider.ok, 'A3 renderer provider setup');
  const create = async (title: string) => (await page.evaluate(options => window.electronAPI.localDb.sessions.create(options),
    { title, workingDir: workspace, workspaceKind: 'project', agentKind: 'codex', model: 'fixture-model', providerId: 'cprov-attach' })).id;
  const session = await create('Packaged window turn');
  const queuedSession = await create('Packaged window queue');
  assert.ok(session && queuedSession && session !== queuedSession);
  const enqueue = async (id: string, clientId: string, text: string) => page.evaluate(({ id, clientId, text, workspace }) =>
    window.electronAPI.maker.input.enqueue(id, { clientId, text, workingDir: workspace, persistedContent: text,
      chatMessage: { clientId, role: 'user', content: text }, createOpts: { agentKind: 'codex', workingDir: workspace, model: 'fixture-model', providerId: 'cprov-attach' } }),
  { id, clientId, text, workspace });
  await control({ op: 'lock-queue', session: queuedSession });
  await enqueue(queuedSession, 'queued', summary.queuedInput);
  await control({ op: 'wait', event: 'queue-waiting', turn: 'queued', session: queuedSession });
  await enqueue(session, 'first', summary.taskInput);
  const held = await control({ op: 'wait', event: 'turn-held', turn: 'first' });
  await page.waitForFunction(id => window.attachEvents.some(event => event.sessionId === id), session, { timeout: Math.max(1, deadline - Date.now()) });
  const heldHistory = await page.evaluate(id => window.electronAPI.localDb.messages.list(id, { limit: 200 }), session);
  const queue = await page.evaluate(id => window.electronAPI.maker.input.getProjection(id), queuedSession);
  assert.deepEqual(queue.pendingQueue.map(row => row.clientId), ['queued'], 'A5 renderer has pending input');
  const before = await control({ op: 'status' });
  checkCounts(before.latch, 'A3 held', 'first', { requests: 1, commits: 0 });
  await windows.get().writers(BRAND_IDENTITY.dbFilePrefix);
  await completeWhileClosed({ control, before, turn: 'first', session, request: held.requestId,
    close: () => windows.close(), started: pid => readProcessIdentity(pid)?.started });
  const messages = await hostCall(host, '/api/messages/list', { sessionId: session, limit: 200 }, 'A4') as Message[];
  assert.equal(countReplies(messages, 'first'), 1, 'A4 committed without window');
  checkCounts((await control({ op: 'status' })).latch, 'A5 while closed', 'queued', { requests: 0, commits: 0 });

  const next = await windows.open();
  const reopened = await next.page.evaluate(async ({ session, queuedSession }) => ({
    messages: await window.electronAPI.localDb.messages.list(session, { limit: 200 }),
    queue: await window.electronAPI.maker.input.getProjection(queuedSession),
  }), { session, queuedSession });
  checkRetainedMessages(heldHistory, reopened.messages);
  compareSnapshot({ messages, queue }, reopened);
  assert.equal(countReplies(reopened.messages, 'first'), 1, 'A6 renderer sees committed reply');
  await control({ op: 'release-queue', session: queuedSession, turn: 'queued' });
  const queued = await control({ op: 'wait', event: 'turn-held', turn: 'queued' });
  await control({ op: 'release', request: queued.requestId });
  await control({ op: 'wait', event: 'turn-committed', turn: 'queued', session: queuedSession });
  assert.equal((await control({ op: 'release', request: held.requestId })).released, false, 'A3 duplicate release');
  for (const [id, turn] of [[session, 'first'], [queuedSession, 'queued']]) {
    const history = await next.page.evaluate(id => window.electronAPI.localDb.messages.list(id, { limit: 200 }), id);
    assert.equal(countReplies(history, turn), 1, 'A6 renderer settlement ' + turn);
  }
  const status = await control({ op: 'status' });
  for (const turn of ['first', 'queued']) checkCounts(status.latch, 'A3/A5', turn, { requests: 1, commits: 1 });

  const channel = 'local-db:recent-workdirs:remove';
  assert.ok(Number.isSafeInteger(generation) && generation >= 0, 'A8 Host owner generation');
  const wrongGeneration = generation > 0 ? generation - 1 : generation + 1;
  const stamp = { dataOwnerId: summary.owner, ownerGeneration: wrongGeneration };
  const rejected = await hostApi(host, hostIpcPath(channel), { args: [{ path: workspace }], owner: stamp }, {
    [HOST_INSTANCE_HEADER]: summary.hostInstance, [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(findHostIpcEntry(channel)!) });
  assert.equal(rejected.status, 409, 'A8 stale owner IPC');
  assert.equal(rejected.body?.error?.code, 'owner_scope_changed');
  let markerSequence: number;
  const current = await eventStream(host.baseUrl, host.token, summary.hostInstance, summary.owner, generation, deadline);
  try {
    const stale = await eventStream(host.baseUrl, host.token, summary.hostInstance, summary.owner, wrongGeneration, deadline);
    try {
      const marker = 'attach-public-' + summary.runId;
      await hostCall(host, '/api/sessions/update', { sessionId: session, patch: { title: marker } }, 'A8');
      const terminalId = 'attach-' + summary.runId;
      markerSequence = await triggerPrivateTerminal(current.state, stale.state, session, marker, deadline, () =>
        next.page.evaluate(({ id, cwd, shellPref }) => window.electronAPI.terminal.create({ id, cwd, shellPref }),
          { id: terminalId, cwd: workspace, shellPref: process.platform === 'win32' ? 'cmd' : 'sh' }));
      await next.page.evaluate(id => window.electronAPI.terminal.write(id, 'exit\r'), terminalId);
      const frames = () => readEventFrames(current.state.text);
      await until('current subscription received private terminal exit', deadline, () =>
        privateTerminalExit(current.state.text, terminalId, summary.owner, generation, markerSequence) || undefined);
      await next.page.waitForFunction(id => window.attachTerminalExit === id, terminalId, { timeout: Math.max(1, deadline - Date.now()) });
      await until('stale subscription ended normally', deadline, () => stale.state.ended || stale.state.failed || undefined);
      checkStaleSubscription(stale.state, terminalId);
      const seq = frames().flatMap(frame => frame.id === undefined ? [] : [frame.id]);
      assert.ok(seq.length && seq.every((id, i) => i === 0 || id > seq[i - 1]), 'A2 monotonic Host event sequence');
    } finally { await stale.close(); }
  } finally { await current.close(); }
  return { session, queuedSession, latch: status.latch, reopenedMessages: reopened.messages.map(({ id, clientId }) => ({ id, clientId: clientId ?? null })),
    reopenedQueue: reopened.queue.pendingQueue.map(item => item.clientId), currentGeneration: generation,
    rejectedGeneration: wrongGeneration, markerSequence, staleStreamEnded: true };
}

export interface Windows {
  get(): PackagedWindow;
  open(): Promise<PackagedWindow>;
  close(): Promise<unknown>;
}

export async function runWindowScenario(runDir: string, summary: DriverSummary, control: Control, windows: Windows, deadline: number) {
  const profile = path.join(runDir, 'profile');
  const endpoint = readEndpoint(profile);
  const token = (await readFile(path.join(profile, 'host-api-token'), 'utf8')).trim();
  const host = { baseUrl: summary.baseUrl, token };
  const initial = await control({ op: 'status' });
  assert.equal(endpoint?.instanceId, summary.hostInstance, 'A1 Host endpoint');
  assert.equal(endpoint?.pid, summary.hostPid, 'A1 Host endpoint PID');
  assert.equal(initial.host.instanceId, summary.hostInstance);
  const mac = process.platform === 'darwin';
  const page = (await windows.open()).page;
  if (mac) await assertSignedOutEventsRejected(host, summary.hostInstance, deadline, HOST_INSTANCE_HEADER);
  const view = await page.evaluate(() => window.electronAPI.authInitialize());
  const auth = await hostCall(host, '/api/auth/state', null, 'A1');
  assert.equal(view.dataOwnerId, auth.dataOwnerId, 'A1 renderer and Host owners');
  assert.equal(view.canEnterApp, !mac, 'A1 expected login state');
  assert.equal(initial.host.pid, summary.hostPid);
  assert.equal(initial.host.runtime.owner, mac ? null : summary.owner);
  let turns;
  if (!mac) {
    assert.equal(view.dataOwnerId, summary.owner);
    turns = await exerciseTurns(page, summary, path.join(runDir, 'workspace'), control, windows, host, auth.ownerGeneration, deadline);
    await windows.get().writers(BRAND_IDENTITY.dbFilePrefix);
  }
  const next = await control({ op: 'restart-host' });
  assert.notEqual(next.hostInstance, summary.hostInstance);
  assert.equal(readEndpoint(profile)?.baseUrl, host.baseUrl, 'A7 restart must retain the listener address');
  const stale = await hostApi(host, HOST_IPC_MANIFEST_PATH, null, { [HOST_INSTANCE_HEADER]: summary.hostInstance });
  assert.equal(stale.status, 409);
  assert.equal(stale.body?.error, 'host_instance_changed');
  assert.equal((await hostApi(host, HOST_IPC_MANIFEST_PATH, null)).status, 428);
  const pinned = await windows.get().page.evaluate(async () => {
    try { await window.electronAPI.maker.memoryEntries.scopes(); return ''; }
    catch (error) { return String(error); }
  });
  assert.match(pinned, /CONNECTION_FAILED/, 'A7 renderer refused replacement');
  await windows.close();
  await checkWindowLog(runDir, host.baseUrl);
  const result = { ...windowCoverage(mac), turns };
  await writeJsonAtomic(path.join(runDir, 'window-result.json'), result);
  return result;
}
