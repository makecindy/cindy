import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  findHostIpcEntry, HOST_INSTANCE_HEADER, HOST_IPC_CONTRACT_HEADER, HOST_IPC_MANIFEST_PATH, HOST_IPC_REJECTION, hostIpcFingerprint, hostIpcPath,
} from '@cindy/maker-shared/host-ipc-registry';
import { hostApi, hostCall, readEndpoint, readEventFrames } from './host.mts';
import { checkCounts, countReplies, type LatchSnapshot } from './latch.mts';
import { fail, writeJsonAtomic } from './run-dir.mts';

export type Control = (input: Record<string, string>) => Promise<any>;
export type DriverSummary = { runId: string; baseUrl: string; modelBaseUrl: string; hostPid: number; hostInstance: string; owner: string; taskInput: string; queuedInput: string };
type Stamp = { dataOwnerId: string; ownerGeneration: number };
const PROVIDER_CHANNEL = 'maker:provider:custom:create';

const check = (ok: unknown, label: string, detail: unknown) => {
  if (!ok) fail('assertion', `${label}: ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 400)}`);
};

export function providerConfig(baseUrl: string) {
  return { id: 'cprov-attach', name: 'Packaged attach fixture', auth: { method: 'none' }, runtimes: { codex: { baseUrl, wireProtocol: 'openai-responses',
    models: [{ id: 'fixture-model', name: 'Fixture model', contextWindow: 8192, maxOutput: 1024 }] } } };
}

function openEvents(baseUrl: string, headers: Record<string, string>) {
  const controller = new AbortController();
  const state = { status: 0, text: '', ended: false };
  const done = fetch(`${baseUrl}/events?protocol=2`, { headers, signal: controller.signal }).then(async response => {
    state.status = response.status;
    const decoder = new TextDecoder();
    for await (const chunk of response.body ?? []) state.text += decoder.decode(chunk as Uint8Array, { stream: true });
    state.ended = true;
  }).catch(() => { state.ended = true; });
  return { state, close: async () => { controller.abort(); await done; } };
}

export async function runHostContract(runDir: string, summary: DriverSummary, control: Control) {
  const passed: string[] = [];
  const profile = path.join(runDir, 'profile');
  const host = { baseUrl: summary.baseUrl, token: (await readFile(path.join(profile, 'host-api-token'), 'utf8')).trim() };
  const status = await control({ op: 'status' });
  const endpoint = readEndpoint(profile);
  check(endpoint?.pid === summary.hostPid && endpoint?.instanceId === summary.hostInstance && status.host.instanceId === summary.hostInstance,
    'A1 endpoint and status disagree', { endpoint, status: status.host });
  check(status.host.runtime?.owner === summary.owner && status.authRefreshes >= 1, 'A1 Host did not adopt the seeded login', status);
  const auth = await hostCall(host, '/api/auth/state', null, 'A1');
  check(auth.canEnterApp === true && auth.dataOwnerId === summary.owner, 'A1 auth state', auth);
  const manifest = async (instance?: string) => (await hostApi(host, HOST_IPC_MANIFEST_PATH, null, instance ? { [HOST_INSTANCE_HEADER]: instance } : {})).status;
  check(await manifest(summary.hostInstance) === 200, 'A1 manifest with the current instance', 'not 200');
  check(await manifest() === 428, 'A1 manifest without an instance header', 'not 428');
  passed.push('A1');

  const stamp: Stamp = { dataOwnerId: auth.dataOwnerId, ownerGeneration: auth.ownerGeneration };
  const entry = findHostIpcEntry(PROVIDER_CHANNEL) ?? fail('crash', `${PROVIDER_CHANNEL} is not registered`);
  const ipc = (owner: Stamp) => hostApi(host, hostIpcPath(PROVIDER_CHANNEL), { args: [providerConfig(summary.modelBaseUrl)], owner },
    { [HOST_INSTANCE_HEADER]: summary.hostInstance, [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry) });
  const stale = await ipc({ ...stamp, ownerGeneration: stamp.ownerGeneration + 1 });
  check(stale.status === 409 && stale.body?.error?.code === HOST_IPC_REJECTION.ownerScopeChanged, 'A8 stale owner stamp was not rejected', stale);
  const created = await ipc(stamp);
  check(created.status === 200 && created.body?.ok === true, 'A3 custom provider was not created', created);

  const sessionId = (await hostCall(host, '/api/sessions/create', { title: 'Packaged attach', workingDir: path.join(runDir, 'workspace'),
    model: 'fixture-model', agentKind: 'codex', providerId: 'cprov-attach' }, 'A3'))?.id ?? fail('assertion', 'A3 session create returned no id');
  const ownerHeaders = (generation: number) => ({ authorization: `Bearer ${host.token}`, [HOST_INSTANCE_HEADER]: summary.hostInstance,
    'x-cindy-host-owner': stamp.dataOwnerId, 'x-cindy-host-owner-generation': String(generation) });
  const live = openEvents(host.baseUrl, ownerHeaders(stamp.ownerGeneration));
  const old = openEvents(host.baseUrl, ownerHeaders(stamp.ownerGeneration + 1));
  try {
    await hostCall(host, '/api/input/enqueue', { sessionId, item: { clientId: 'first', text: summary.taskInput } }, 'A3');
    const held = await control({ op: 'wait', event: 'turn-held', turn: 'first' });
    check((await control({ op: 'release', request: held.requestId })).released === true, 'A3 first release', held);
    await control({ op: 'wait', event: 'turn-committed', turn: 'first', session: sessionId });
    check((await control({ op: 'release', request: held.requestId })).released === false, 'A3 second release was not ignored', held);
    checkCounts((await control({ op: 'status' })).latch as LatchSnapshot, 'A3', 'first', { requests: 1, commits: 1 });
    passed.push('A3');

    await control({ op: 'lock-queue', session: sessionId });
    await hostCall(host, '/api/input/enqueue', { sessionId, item: { clientId: 'queued', text: summary.queuedInput } }, 'A5');
    await control({ op: 'wait', event: 'queue-waiting', turn: 'queued', session: sessionId });
    checkCounts((await control({ op: 'status' })).latch, 'A5 while waiting', 'queued', { requests: 0, commits: 0 });
    await control({ op: 'release-queue', session: sessionId, turn: 'queued' });
    const queued = await control({ op: 'wait', event: 'turn-held', turn: 'queued' });
    await control({ op: 'release', request: queued.requestId });
    await control({ op: 'wait', event: 'turn-committed', turn: 'queued', session: sessionId });
    checkCounts((await control({ op: 'status' })).latch, 'A5', 'queued', { requests: 1, commits: 1 });
    passed.push('A5');
  } finally {
    await Promise.all([live.close(), old.close()]);
  }
  const frames = readEventFrames(live.state.text);
  const ids = frames.flatMap(frame => (frame.id === undefined ? [] : [frame.id]));
  check(live.state.status === 200 && frames.some(frame => frame.type === 'message_created'), 'A2 event stream carried no message_created', frames.map(f => f.type));
  check(ids.every((id, index) => index === 0 || id > ids[index - 1]), 'A2 event ids are not increasing', ids);
  const staleFrames = readEventFrames(old.state.text);
  check(!staleFrames.some(frame => frame.type === 'message_created'), 'A8 stale-generation stream received live messages', staleFrames.map(f => f.type));
  passed.push('A2', 'A8');

  const restarted = await control({ op: 'restart-host' });
  check(restarted.hostInstance !== summary.hostInstance && restarted.hostPid !== summary.hostPid, 'A7 restart kept the old instance', restarted);
  const next = { baseUrl: readEndpoint(profile)?.baseUrl ?? fail('assertion', 'A7 no endpoint after restart'),
    token: (await readFile(path.join(profile, 'host-api-token'), 'utf8')).trim() };
  const probe = async (instance?: string) => hostApi(next, HOST_IPC_MANIFEST_PATH, null, instance ? { [HOST_INSTANCE_HEADER]: instance } : {});
  const oldInstance = await probe(summary.hostInstance);
  check(oldInstance.status === 409 && JSON.stringify(oldInstance.body).includes('host_instance_changed'), 'A7 old instance header was not rejected', oldInstance);
  check((await probe()).status === 428, 'A7 missing instance header', 'not 428');
  const history = await hostCall(next, '/api/messages/list', { sessionId, limit: 200 }, 'A7');
  check(countReplies(history, 'first') === 1 && countReplies(history, 'queued') === 1, 'A7 history after restart', 'reply count changed');
  passed.push('A7');
  const result = { sessionId, passed, events: frames.length, staleStream: { status: old.state.status, ended: old.state.ended, frames: staleFrames.length } };
  await writeJsonAtomic(path.join(runDir, 'contract.json'), result);
  return result;
}
