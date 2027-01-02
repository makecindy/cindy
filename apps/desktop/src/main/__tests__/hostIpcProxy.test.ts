import { readFileSync } from 'node:fs';
import { ScriptTarget, transpileModule } from 'typescript';
import * as pluginDelivery from '../plugin-usage/historyDelivery';
import { EventEmitter } from 'node:events';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';

const mocks = vi.hoisted(() => ({ fromWebContents: vi.fn() }));
vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: mocks.fromWebContents } }));

import {
  HOST_IPC_CONTRACT_HEADER, HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_ENTRIES, HOST_IPC_MANIFEST_TIMEOUT_MS, checkHostIpcArgs, findHostIpcEntry, hostIpcFingerprint, type HostIpcEntry,
} from '@cindy/maker-shared/host-ipc-registry';

import { registerEmbeddedGhostSessionFocus } from '../cindy-brain/sessionFocusIpc';
import { createHostIpcProxy, DESKTOP_MAIN_PROCESS_CHANNELS, registerHostIpcProxies, type HostIpcOwnerView } from '../host-ipc-proxy';
import { buildScheduleInput, type ScheduleFormState } from '../../renderer/features/scheduler/lib/scheduleFormLogic';
import { mapIpcErrorToI18nKey } from '../../shared/ipcError';
import { isUnknownRunNowOutcome } from '../../renderer/features/scheduler/lib/runNowOutcome';
import { admitBillingMainWindowFrame } from '../billing/admission';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer';
import { markAppContentWindow } from '../windowFocusClassifier';
import { isProviderShareHostProxyChannel } from '../host-window-adapters/providerShareHostProxyCore';

const ENTRY = findHostIpcEntry('maker:side-chat:list:v1')!;
const FINGERPRINT = hostIpcFingerprint(ENTRY);
type Reply = { status: number; body: unknown };
type Call = { headers: Record<string, string>; body: { args: unknown[]; owner: unknown }; signal: AbortSignal };

function fakeHost(preconditionMessage?: () => string) {
  const host = {
    instanceId: 'host-a',
    ready: true,
    route: true,
    offered: new Map([[ENTRY.channel, FINGERPRINT]]),
    auth: { dataOwnerId: 'owner-1', ownerGeneration: 1, canEnterApp: true } as HostIpcOwnerView,
    replies: [] as Array<(call: Call) => Reply | Promise<Reply>>,
    rawOnce: [] as Array<{ status: number; text: string }>,
    manifestOnce: [] as Array<(signal: AbortSignal) => Reply | Promise<Reply>>,
    authOnce: [] as Array<() => Reply | Promise<Reply>>,
    counts: { attachment: 0, manifest: 0, auth: 0 },
    ipc: [] as Call[],
  };
  const fetch = vi.fn(async (url: string, init: { headers: Record<string, string>; body: string; signal: AbortSignal }) => {
    const path = new URL(url).pathname;
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (path === '/control/attachment') {
      host.counts.attachment++;
      return reply(200, { protocol: 1, instanceId: host.instanceId, ready: host.ready });
    }
    if (path === '/control/ipc-manifest') {
      host.counts.manifest++;
      const once = host.manifestOnce.shift();
      if (once) { const answer = await once(init.signal); return reply(answer.status, answer.body); }
      if (!host.route) return reply(404, { error: 'not_found' });
      if (init.headers['x-cindy-host-instance'] !== host.instanceId) return reply(409, { error: 'host_instance_changed' });
      return reply(200, { protocol: 1, instanceId: host.instanceId,
        entries: [...host.offered].map(([channel, fingerprint]) => ({ channel, fingerprint })) });
    }
    if (path === '/api/auth/state') {
      host.counts.auth++;
      const once = host.authOnce.shift();
      if (once) { const answer = await once(); return reply(answer.status, answer.body); }
      return reply(200, host.auth);
    }
    const call = { headers: init.headers, body: JSON.parse(init.body), signal: init.signal };
    host.ipc.push(call);
    const raw = host.rawOnce.shift();
    if (raw) return new Response(raw.text, { status: raw.status });
    const next = host.replies.shift();
    const answer = next ? await next(call) : { status: 200, body: { ok: true, result: [{ id: 'child' }] } };
    return reply(answer.status, answer.body);
  });
  let view: HostIpcOwnerView = { ...host.auth };
  const applied: unknown[] = [];
  const logs: string[] = [];
  const proxy = (pinned: string | null = 'host-a', isOwnerBoundaryPending?: () => boolean) => createHostIpcProxy({
    baseUrl: 'http://127.0.0.1:1', token: 'tok', instanceId: pinned ?? undefined, fetch: fetch as unknown as typeof globalThis.fetch,
    readOwner: () => view,
    isOwnerBoundaryPending,
    preconditionMessage,
    applyAuthState: (state) => { applied.push(state); view = state as HostIpcOwnerView; },
    log: (message) => { logs.push(message); },
  });
  return { host, fetch, proxy, applied, logs, setView: (next: HostIpcOwnerView) => { view = next; } };
}

it('refuses a delayed local queue move before forwarding into a different account generation', async () => {
  const { host, proxy, setView } = fakeHost();
  const client = proxy();
  const entry = findHostIpcEntry('maker:input:move')!;
  host.offered.set(entry.channel, hostIpcFingerprint(entry));
  const original = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
  const args = ['task', 'b', 0, undefined, original];
  const accounts = [new Database(':memory:'), new Database(':memory:')];
  try {
    for (const db of accounts) db.exec("CREATE TABLE queue(task, item, pos); INSERT INTO queue VALUES ('task','a',1),('task','b',2)");
    for (const next of [{ dataOwnerId: 'owner-2', ownerGeneration: 2 }, { dataOwnerId: 'owner-1', ownerGeneration: 3 }]) {
      setView({ ...next, canEnterApp: true });
      const db = accounts[next.dataOwnerId === 'owner-1' ? 0 : 1];
      host.replies.splice(0, host.replies.length, call => {
        const [task, item] = call.body.args;
        db.prepare('UPDATE queue SET pos=0 WHERE task=? AND item=?').run(task, item);
        return { status: 200, body: { ok: true, result: {} } };
      });
      if (process.env.F03_SLOW_FS === '1') await new Promise(resolve => setTimeout(resolve, 8));
      await expect(client.invoke(entry, args)).rejects.toThrow(/OWNER_CHANGED/);
      for (const account of accounts) expect(account.prepare('SELECT item FROM queue ORDER BY pos').pluck().all()).toEqual(['a', 'b']);
    }
    await client.invoke(entry, [...args.slice(0, 4), { ...original, ownerGeneration: 3 }]);
    expect(host.ipc.map(call => call.body.args)).toEqual([['task', 'b', 0]]);
    expect(accounts[0].prepare('SELECT item FROM queue ORDER BY pos').pluck().all()).toEqual(['b', 'a']);
  } finally { for (const db of accounts) db.close(); }
});

it('forwards a queue merge only for its original account generation', async () => {
  const { host, proxy } = fakeHost();
  const client = proxy();
  const entry = findHostIpcEntry('maker:input:merge')!;
  host.offered.set(entry.channel, hostIpcFingerprint(entry));
  const args = ['task', ['a', 'b'], undefined];
  await expect(client.invoke(entry, [...args, { dataOwnerId: 'owner-1', ownerGeneration: 2 }])).rejects.toThrow(/OWNER_CHANGED/);
  expect(host.ipc).toHaveLength(0);
  host.replies.push(() => ({ status: 200, body: { ok: true, result: {} } }));
  await client.invoke(entry, [...args, { dataOwnerId: 'owner-1', ownerGeneration: 1 }]);
  expect(host.ipc.map(call => call.body.args)).toEqual([['task', ['a', 'b']]]);
});

const NULLABLE_ENTRY: HostIpcEntry = {
  channel: 'maker:test:nullable-undefined:v1',
  contractVersion: 1,
  audience: ['local'],
  access: 'write',
  sender: 'trusted-app-renderer',
  params: [{
    type: 'object',
    properties: {
      kept: { type: 'string', optional: true, nullable: true },
      cleared: { type: 'string', optional: true, nullable: true, encodeUndefinedAsNull: true },
    },
  }],
  result: { type: 'json', nullable: true },
};

async function startHalfOpenHost(entry: HostIpcEntry = ENTRY, fingerprint = FINGERPRINT) {
  const instanceId = 'host-half-open';
  let onIpc: () => void = () => {};
  let onClose: () => void = () => {};
  const ipcReceived = new Promise<void>(resolve => { onIpc = resolve; });
  const socketClosed = new Promise<void>(resolve => { onClose = resolve; });
  const server = createServer((req, res) => {
    const path = req.url ?? '';
    const answer = (payload: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (path === '/control/attachment') return answer({ protocol: 1, instanceId, ready: true });
    if (path === '/control/ipc-manifest') {
      return answer({ protocol: 1, instanceId, entries: [{ channel: entry.channel, fingerprint }] });
    }
    req.resume();
    res.on('close', () => onClose());
    onIpc();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('loopback server has no port');
  return {
    baseUrl: 'http://127.0.0.1:' + address.port,
    instanceId,
    ipcReceived,
    socketClosed,
    close: () => new Promise<void>(resolve => { server.close(() => resolve()); }),
  };
}

const rejection = (code: string): Reply => ({ status: 409, body: { ok: false, error: { code, message: code } } });

describe('host IPC proxy', () => {
  it('forwards composer predictions and cancellations under the strict Host contract without renderer materials', async () => {
    const { host, proxy } = fakeHost();
    const entry = findHostIpcEntry('maker:predict-prompt')!;
    host.offered.set(entry.channel, hostIpcFingerprint(entry));
    const prediction = { sessionId: 'session-1', agentKind: 'codex', turnGen: 2, completionRevision: 3 };
    const request = { ...prediction, messages: [{ role: 'user', content: 'hello' }], workingDir: '/repo' };
    const cancellation = { sessionId: 'session-1', completionRevision: 3, cancel: true };
    const client = proxy();
    for (const [input, expected] of [[request, prediction], [{ ...request, cacheOnly: true }, { ...prediction, cacheOnly: true }], [cancellation, cancellation]]) {
      host.replies.push(({ body }) => {
        expect(checkHostIpcArgs(entry, body.args)).toBeNull();
        expect(body.args).toEqual([expected]);
        return { status: 200, body: { ok: true, result: { prompt: null } } };
      });
      await expect(client.invoke(entry, [input])).resolves.toEqual({ prompt: null });
    }
    expect(request.messages).toEqual([{ role: 'user', content: 'hello' }]);
    expect(request.workingDir).toBe('/repo');
    expect(host.ipc).toHaveLength(3);
  });

  it.each(['maker:create-session', 'maker:persist-turn-error-deferred'])(
    'session lifecycle negotiation rejects unavailable %s before dispatch', async channel => {
      const entry = findHostIpcEntry(channel)!;
      for (const reason of ['absent', 'mismatch', 'manifest failure']) {
        const { proxy, host } = fakeHost();
        if (reason === 'mismatch') host.offered.set(channel, 'stale');
        if (reason === 'manifest failure') host.manifestOnce.push(() => { throw new Error('lost'); });
        await expect(proxy().invoke(entry, [])).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
        expect(host.ipc).toHaveLength(0);
      }
    },
  );

  it('checks the originating instance and account before experimental create, and decodes an unbound receipt', async () => {
    const { host, proxy } = fakeHost();
    const create = findHostIpcEntry('maker:create-session')!;
    const read = findHostIpcEntry('maker:persist-turn-error-deferred')!;
    for (const entry of [create, read]) host.offered.set(entry.channel, hostIpcFingerprint(entry));
    const client = proxy();
    const scope = { instance: host.instanceId, dataOwnerId: 'owner-1', ownerGeneration: 1 };
    for (const changes of [{ instance: 'retired' }, { ownerGeneration: 3 }]) {
      await expect(client.invoke(create, [{ intentScope: { ...scope, ...changes } }])).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
    }
    expect(host.ipc).toHaveLength(0);
    host.replies.push(() => ({ status: 200, body: { ok: true, result: null } }));
    expect(await client.invoke(read, ['task', null])).toBeUndefined();
    expect(host.ipc).toHaveLength(1);
  });

  it('waits past the default deadline for a sent SkillHub install and never replays its unknown result', async () => {
    vi.useFakeTimers();
    try {
      const { host, proxy } = fakeHost();
      const entry = findHostIpcEntry('skillhub:install')!;
      host.offered.set(entry.channel, hostIpcFingerprint(entry));
      const sent = Promise.withResolvers<AbortSignal>();
      host.replies.push(({ signal }) => {
        sent.resolve(signal);
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      });
      const outcome = expect(proxy().invoke(entry, [{ name: 'fixture' }])).rejects.toMatchObject({ code: 'RESULT_UNKNOWN' });
      const signal = await sent.promise;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(240_000);
      await outcome;
      expect(host.ipc).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets a Host worktree create run past the default deadline and still bounds it at the checkout deadline', async () => {
    vi.useFakeTimers();
    try {
      const { host, proxy } = fakeHost();
      const entry = findHostIpcEntry('worktree:create')!;
      host.offered.set(entry.channel, hostIpcFingerprint(entry));
      const request = { sessionId: 'session-1', baseRepo: '/repo', name: 'checkout', sourceBranch: 'main' };
      const answer = { ok: false, error: { kind: 'lfs-error', message: 'smudge failed' } };
      const slow = Promise.withResolvers<{ signal: AbortSignal; reply: (reply: Reply) => void }>();
      host.replies.push(({ signal }) => new Promise<Reply>((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        slow.resolve({ signal, reply: resolve });
      }));
      const finished = proxy().invoke(entry, [request]);
      const first = await slow.promise;
      await vi.advanceTimersByTimeAsync(31_000);
      expect(first.signal.aborted).toBe(false);
      first.reply({ status: 200, body: { ok: true, result: answer } });
      await expect(finished).resolves.toEqual(answer);

      const stalled = Promise.withResolvers<AbortSignal>();
      host.replies.push(({ signal }) => new Promise<Reply>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        stalled.resolve(signal);
      }));
      const timedOut = expect(proxy().invoke(entry, [request])).rejects.toMatchObject({ code: 'CONNECTION_TIMEOUT' });
      const signal = await stalled.promise;
      await vi.advanceTimersByTimeAsync(299_999);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await timedOut;
      expect(signal.aborted).toBe(true);
      expect(host.ipc).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('forwards with the instance, contract and owner stamp, and restores typed Host errors', async () => {
    const { host, proxy } = fakeHost();
    const unpinned = proxy(null);
    await expect(unpinned.invoke(ENTRY, ['parent'])).resolves.toEqual([{ id: 'child' }]);
    expect(host.counts.attachment).toBe(1);
    expect(host.ipc[0]!.headers).toMatchObject({ authorization: 'Bearer tok', 'x-cindy-host-instance': 'host-a',
      'x-cindy-ipc-contract': FINGERPRINT });
    expect(host.ipc[0]!.body).toEqual({ args: ['parent'], owner: { dataOwnerId: 'owner-1', ownerGeneration: 1 } });

    await expect(unpinned.invoke(ENTRY, ['parent', undefined, undefined])).resolves.toEqual([{ id: 'child' }]);
    expect(host.ipc[1]!.body).toEqual({ args: ['parent'], owner: { dataOwnerId: 'owner-1', ownerGeneration: 1 } });

    host.replies.push(() => ({ status: 404, body: { ok: false, error: { code: 'NOT_FOUND', message: 'Source task is unavailable' } } }));
    await expect(unpinned.invoke(ENTRY, ['parent'])).rejects.toMatchObject({
      code: 'NOT_FOUND', message: '[NOT_FOUND] Source task is unavailable' });
    expect(host.counts.manifest).toBe(1);
  });

  it('encodes an own undefined key as null only where the schema opts in', async () => {
    const { host, proxy } = fakeHost();
    host.offered.set(NULLABLE_ENTRY.channel, hostIpcFingerprint(NULLABLE_ENTRY));
    const client = proxy();
    await client.invoke(NULLABLE_ENTRY, [{ kept: undefined, cleared: undefined, value: 'x' }]);
    expect(host.ipc[0]!.body).toEqual({
      args: [{ cleared: null, value: 'x' }],
      owner: { dataOwnerId: 'owner-1', ownerGeneration: 1 },
    });
  });

  it.each([
    { channel: 'maker:get-context-usage', args: ['session-1'] },
    { channel: 'maker:usage:history', args: [{ days: 7 }] },
  ])('negotiates the extended usage contract for $channel', async ({ channel, args }) => {
    const legacy = findHostIpcEntry(channel)!;
    const extended = findHostIpcEntry(`${channel}:v2`)!;

    for (const offer of [undefined, 'stale', hostIpcFingerprint(extended)]) {
      const { host, proxy } = fakeHost();
      host.offered.set(channel, hostIpcFingerprint(legacy));
      if (offer) host.offered.set(extended.channel, offer);
      await proxy().invoke(legacy, args);
      const chosen = offer === hostIpcFingerprint(extended) ? extended : legacy;
      expect(host.ipc[0]?.headers[HOST_IPC_CONTRACT_HEADER]).toBe(hostIpcFingerprint(chosen));
      expect(host.ipc[0]?.body.args).toEqual(args);
    }
  });

  it('reads the legacy schedule sidebar when the Host lacks the precheck contract', async () => {
    const legacy = findHostIpcEntry('maker:schedule:list-sidebar-index-runs')!;
    const { host, proxy } = fakeHost();
    host.offered.set(legacy.channel, hostIpcFingerprint(legacy));
    const result = { runs: [], inflightRunIds: [], inflightPolicies: [] };
    host.replies.push(() => ({ status: 200, body: { ok: true, result } }));
    await expect(proxy().invoke(legacy, [])).resolves.toEqual(result);
    expect(host.ipc[0]?.headers[HOST_IPC_CONTRACT_HEADER]).toBe(hostIpcFingerprint(legacy));
  });

  it('does not send a Pi pre-run hook to a Host that only offers the original contract', async () => {
    const legacy = findHostIpcEntry('maker:schedule:generate-pre-run-hook')!;
    const { host, proxy } = fakeHost();
    host.offered.set(legacy.channel, hostIpcFingerprint(legacy));
    await expect(proxy().invoke(legacy, [{ description: 'check the build', agentKind: 'pi' }]))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(host.ipc).toHaveLength(0);
  });

  it('routes draft companion creation to local-db:bots:create:v2 with document lifetime while keeping ordinary create direct', async () => {
    const legacy = findHostIpcEntry('local-db:bots:create')!;
    const extended = findHostIpcEntry('local-db:bots:create:v2')!;
    expect(extended.nativeOnly).toBe(true);
    expect(extended.documentScope).toBe('connection');

    const old = fakeHost();
    old.host.offered.set(legacy.channel, hostIpcFingerprint(legacy));
    await expect(old.proxy().invoke(legacy, [{ name: 'Draft', creationDraftToken: 'tok-1' }]))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(old.host.ipc).toHaveLength(0);

    old.host.replies.push(() => ({ status: 200, body: { ok: true, result: { id: 'plain-bot' } } }));
    await expect(old.proxy().invoke(legacy, [{ name: 'Plain' }])).resolves.toEqual({ id: 'plain-bot' });
    expect(old.host.ipc[0]?.headers[HOST_IPC_CONTRACT_HEADER]).toBe(hostIpcFingerprint(legacy));

    const current = fakeHost();
    current.host.offered.set(legacy.channel, hostIpcFingerprint(legacy));
    current.host.offered.set(extended.channel, hostIpcFingerprint(extended));
    await expect(current.proxy().invoke(legacy, [{ name: 'Draft', creationDraftToken: 'tok-1' }]))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(current.host.ipc).toHaveLength(0);
  });

  it('negotiates group delivery before sending a schedule write and never drops the field on an old Host', async () => {
    const legacy = findHostIpcEntry('maker:schedule:update')!;
    const extended = findHostIpcEntry('maker:schedule:update:v2')!;
    const args = ['saved', { groupDelivery: null }];
    const old = fakeHost();
    old.host.offered.set(legacy.channel, hostIpcFingerprint(legacy));
    await expect(old.proxy().invoke(legacy, args)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(old.host.ipc).toHaveLength(0);

    const current = fakeHost();
    current.host.offered.set(legacy.channel, hostIpcFingerprint(legacy));
    current.host.offered.set(extended.channel, hostIpcFingerprint(extended));
    await current.proxy().invoke(legacy, args);
    expect(current.host.ipc[0]?.headers[HOST_IPC_CONTRACT_HEADER]).toBe(hostIpcFingerprint(extended));
    expect(current.host.ipc[0]?.body.args).toEqual(args);
  });

  it('negotiates stdio custom MCP writes and keeps HTTP/SSE compatibility on an old Host', async () => {
    const create = findHostIpcEntry('maker:mcp:custom:create')!;
    const extendedCreate = findHostIpcEntry('maker:mcp:custom:create:v2')!;
    const list = findHostIpcEntry('maker:mcp:custom:list')!;
    const extendedList = findHostIpcEntry('maker:mcp:custom:list:v2')!;
    const stdioList = findHostIpcEntry('maker:mcp:custom:list:v3')!;
    const config = { id: 'local-tools', name: 'Local tools', transport: 'stdio', url: 'stdio://local-tools', stdio: { command: 'npx', args: ['-y', 'local-tools'], env: {} } };
    const old = fakeHost();
    old.host.offered.set(create.channel, hostIpcFingerprint(create));
    old.host.offered.set(list.channel, hostIpcFingerprint(list));
    old.host.replies.push(() => ({ status: 200, body: { ok: true, result: { servers: [] } } }));
    await expect(old.proxy().invoke(create, [config])).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(old.host.ipc).toHaveLength(0);
    await expect(old.proxy().invoke(list, [])).resolves.toEqual({ servers: [] });

    const current = fakeHost();
    current.host.offered.set(create.channel, hostIpcFingerprint(create));
    current.host.offered.set(extendedCreate.channel, hostIpcFingerprint(extendedCreate));
    current.host.offered.set(list.channel, hostIpcFingerprint(list));
    current.host.offered.set(extendedList.channel, hostIpcFingerprint(extendedList));
    current.host.offered.set(stdioList.channel, hostIpcFingerprint(stdioList));
    await current.proxy().invoke(create, [config]);
    expect(current.host.ipc[0]?.headers[HOST_IPC_CONTRACT_HEADER]).toBe(hostIpcFingerprint(extendedCreate));
    expect(current.host.ipc[0]?.body.args).toEqual([config]);
    current.host.replies.push(() => ({ status: 200, body: { ok: true, result: { servers: [] } } }));
    await current.proxy().invoke(list, []);
    expect(current.host.ipc[1]?.headers[HOST_IPC_CONTRACT_HEADER]).toBe(hostIpcFingerprint(stdioList));
  });

  it('rejects token edits on a legacy Host update and negotiates update:v2 on a new Host', async () => {
    const update = findHostIpcEntry('maker:mcp:custom:update')!;
    const updateV2 = findHostIpcEntry('maker:mcp:custom:update:v2')!;
    const config = { id: 'remote', name: 'Remote', transport: 'http', url: 'https://example.com/mcp', headers: {} };
    const legacy = fakeHost();
    legacy.host.offered.set(update.channel, hostIpcFingerprint(update));
    legacy.host.replies.push(() => ({ status: 200, body: { ok: true, result: { ok: true } } }));
    await expect(legacy.proxy().invoke(update, [config, { token: 't' }]))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(legacy.host.ipc).toHaveLength(0);
    await expect(legacy.proxy().invoke(update, [config])).resolves.toEqual({ ok: true });

    const current = fakeHost();
    current.host.offered.set(update.channel, hostIpcFingerprint(update));
    current.host.offered.set(updateV2.channel, hostIpcFingerprint(updateV2));
    current.host.replies.push(() => ({ status: 200, body: { ok: true, result: { ok: true } } }));
    await current.proxy().invoke(update, [config, { clearToken: true }]);
    expect(current.host.ipc[0]?.headers[HOST_IPC_CONTRACT_HEADER]).toBe(hostIpcFingerprint(updateV2));
    expect(current.host.ipc[0]?.body.args).toEqual([config, { clearToken: true }]);
  });

  it('sends the real edit form as clear keys on update and drops them on create', async () => {
    const { host, proxy } = fakeHost();
    const updateEntry = findHostIpcEntry('maker:schedule:update', HOST_IPC_ENTRIES)!;
    const createEntry = findHostIpcEntry('maker:schedule:create', HOST_IPC_ENTRIES)!;
    host.offered.set(updateEntry.channel, hostIpcFingerprint(updateEntry));
    host.offered.set(createEntry.channel, hostIpcFingerprint(createEntry));
    const client = proxy();

    const form: ScheduleFormState = {
      name: 'follow-up', prompt: 'check the PR', cronExpr: '*/10 * * * *', intervalMs: undefined,
      timezone: 'Asia/Shanghai', recurring: true, manual: false, agentKind: 'claude-code',
      model: '', preRunSource: 'script', preRunPluginId: '', preRunPluginOnFailure: 'block',
      providerId: '', effort: '', fastMode: false, workspaceKind: 'project',
      workingDir: '/repo/project', useWorktree: true, targetSessionId: '', persistentSession: false,
      silentWhenIdle: false, preRunHookEnabled: false, preRunHookCommand: '', preRunHookTimeoutSec: '',
      notifyDesktop: true, notifyFeishu: false,
    };
    const patch = buildScheduleInput(form);
    expect(Object.prototype.hasOwnProperty.call(patch, 'targetSessionId')).toBe(true);
    expect(patch.targetSessionId).toBeUndefined();
    expect(patch.modelAgentDeviceId).toBeUndefined();

    await client.invoke(updateEntry, ['id-1', patch]);
    const sentPatch = host.ipc[0]!.body.args[1] as Record<string, unknown>;
    expect(sentPatch.targetSessionId).toBeNull();
    expect(sentPatch.modelAgentDeviceId).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(sentPatch, 'prTrigger')).toBe(false);

    await client.invoke(createEntry, [patch]);
    const sentCreate = host.ipc[1]!.body.args[0] as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(sentCreate, 'targetSessionId')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(sentCreate, 'modelAgentDeviceId')).toBe(false);
  });

  it.each([
    ['an older Host without the route', (h: ReturnType<typeof fakeHost>['host']) => { h.route = false; }],
    ['a Host that does not offer the channel', (h: ReturnType<typeof fakeHost>['host']) => { h.offered.clear(); }],
    ['a Host with another contract', (h: ReturnType<typeof fakeHost>['host']) => { h.offered.set(ENTRY.channel, 'other'); }],
  ])('answers UNSUPPORTED_CAPABILITY for %s without calling the channel', async (_label, setup) => {
    const { host, proxy } = fakeHost();
    setup(host);
    const client = proxy();
    await expect(client.invoke(ENTRY, ['parent'])).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(client.invoke(ENTRY, ['parent'])).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(host.ipc).toHaveLength(0);
    expect(host.counts.manifest).toBe(1);
    client.invalidate();
    await expect(client.invoke(ENTRY, ['parent'])).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(host.counts.manifest).toBe(2);
  });

  it.each(['git-review:discard-file', 'git-review:discard-all'] as const)(
    'negotiates %s:v2 for guarded discard payloads and never drops snapshot fields on an old Host',
    async channel => {
      const legacy = findHostIpcEntry(channel)!;
      const extended = findHostIpcEntry(`${channel}:v2`)!;
      const guardedPayload = {
        sessionId: 'session-1',
        expectedRepoRoot: '/repo/a',
        ignoreWhitespace: false,
        targets: [{
          path: 'a.txt',
          oldPath: null,
          source: 'unstaged',
          expected: {
            status: 'modified',
            kind: 'text',
            size: 12,
            oldOid: '1111111',
            newOid: '2222222',
            rawPatchSha256: 'a'.repeat(64),
            modeOld: '100644',
            modeNew: '100644',
          },
        }],
      };
      const legacyPayload = {
        sessionId: 'session-1',
        targets: [{ path: 'a.txt', oldPath: null, source: 'unstaged' }],
      };
      const makeWindowProxy = (offeredChannels: ReadonlyArray<readonly [string, string]>) => {
        const controller = new AbortController();
        const owner = { dataOwnerId: 'owner-1', ownerGeneration: 1, canEnterApp: true };
        const stream = { id: 'conn-1', instance: 'host-a', owner, signal: controller.signal };
        const doc = { id: 'win-1', signal: controller.signal };
        const ipc: Array<{ headers: Record<string, string>; body: { args: unknown[] } }> = [];
        const proxy = createHostIpcProxy({
          baseUrl: 'http://127.0.0.1:1',
          token: 'tok',
          instanceId: stream.instance,
          modelConnection: () => stream,
          readOwner: () => owner,
          applyAuthState: () => {},
          fetch: async (url, init) => {
            const pathname = new URL(String(url)).pathname;
            if (pathname === '/control/ipc-manifest') {
              return Response.json({
                protocol: 1,
                instanceId: stream.instance,
                entries: offeredChannels.map(([ch, fingerprint]) => ({ channel: ch, fingerprint })),
              });
            }
            if (pathname.endsWith('document-lifetime')) {
              return Response.json({ ok: true, result: 'ticket' });
            }
            const headers = Object.fromEntries(new Headers(init?.headers).entries());
            const body = JSON.parse(String(init?.body)) as { args: unknown[] };
            ipc.push({ headers, body });
            return Response.json({
              ok: true,
              result: {
                data: {
                  scope: {
                    sessionId: 'session-1',
                    workdir: '/repo/a',
                    worktreePath: null,
                    workingDir: '/repo/a',
                    repoRoot: '/repo/a',
                    branch: 'main',
                    headOid: null,
                    isDetached: false,
                    isUnborn: false,
                    source: 'workingDir',
                    aheadBehind: { ahead: 0, behind: 0, upstream: null, stale: false },
                    disabledReason: null,
                    disabledMessage: null,
                    resolutionChain: [],
                  },
                  status: null,
                  diffs: { staged: [], unstaged: [] },
                  summary: {
                    sessionId: 'session-1',
                    disabledReason: null,
                    disabledMessage: null,
                    totalFiles: 0,
                    stagedFiles: 0,
                    unstagedFiles: 0,
                    untrackedFiles: 0,
                    unmergedFiles: 0,
                    dirty: false,
                  },
                },
                operation: { action: 'discard', succeeded: ['a.txt'], failed: [], partial: false },
              },
            });
          },
        });
        return { proxy, doc, ipc, close: () => controller.abort() };
      };

      const old = makeWindowProxy([[legacy.channel, hostIpcFingerprint(legacy)]]);
      try {
        await expect(old.proxy.invoke(legacy, [guardedPayload], old.doc))
          .rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
        expect(old.ipc).toHaveLength(0);

        await old.proxy.invoke(legacy, [legacyPayload], old.doc);
        expect(old.ipc[0]?.headers[HOST_IPC_CONTRACT_HEADER]).toBe(hostIpcFingerprint(legacy));
      } finally {
        old.close();
      }

      const current = makeWindowProxy([
        [legacy.channel, hostIpcFingerprint(legacy)],
        [extended.channel, hostIpcFingerprint(extended)],
      ]);
      try {
        await current.proxy.invoke(legacy, [guardedPayload], current.doc);
        expect(current.ipc[0]?.headers[HOST_IPC_CONTRACT_HEADER]).toBe(hostIpcFingerprint(extended));
        expect(current.ipc[0]?.body.args).toEqual([guardedPayload]);
      } finally {
        current.close();
      }
    },
  );

  describe.each(['first', 'reconnect'])('account reuse window delivery on %s request', attempt => {
    const source = readFileSync(new URL('../bootstrap-electron.ts', import.meta.url), 'utf8');
    const start = source.indexOf('    async invoke(event, entry, args, document)', source.indexOf('const routed = registerHostIpcProxies'));
    const end = source.indexOf('    admit: {', start);
    const compiled = transpileModule('const invoke = ({' + source.slice(start, end) + '}).invoke;', {
      compilerOptions: { target: ScriptTarget.ES2022 },
    }).outputText;
    it.each(['stable', 'pending', 'switch', 'switch-back'])('handles %s after the HTTP success', async state => {
      const { host, proxy } = fakeHost();
      const client = proxy(null);
      const entry = findHostIpcEntry('ghosts:reusable-accounts')!;
      host.offered.set(entry.channel, hostIpcFingerprint(entry));
      if (attempt === 'reconnect') host.replies.push(() => {
        host.instanceId = 'host-b';
        return { status: 409, body: { error: 'host_instance_changed' } };
      });
      const groups = [{ key: 'login', label: 'Owner A', options: [], accounts: [] }];
      host.replies.push(() => ({ status: 200, body: { ok: true, result: groups } }));
      let owner = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
      let pending = false;
      const deps = { ...pluginDelivery, isOwnerLocationChooser: () => false, isAppSessionBoundaryPending: () => false,
        providerShare: { handles: isProviderShareHostProxyChannel },
        authManager: { getAuthState: () => ({ ownerBoundaryPending: pending }) }, projectWindowOwnerStamp: () => owner,
        ipcProxy: { invoke: async (...args: Parameters<typeof client.invoke>) => {
          const result = await client.invoke(...args);
          if (state === 'pending') pending = true;
          if (state === 'switch' || state === 'switch-back') owner = { dataOwnerId: 'owner-2', ownerGeneration: 2 };
          if (state === 'switch-back') owner = { dataOwnerId: 'owner-1', ownerGeneration: 3 };
          return result;
        } },
      };
      const invoke = new Function(...Object.keys(deps), compiled + 'return invoke;')(...Object.values(deps));
      const delivery = invoke({}, entry, ['target'], { id: 'same-window', signal: new AbortController().signal });
      if (state === 'stable') await expect(delivery).resolves.toEqual(groups);
      else await expect(delivery).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
      expect(host.ipc).toHaveLength(attempt === 'reconnect' ? 2 : 1);
    });
  });

  it('refuses the account reuse list when the attached Host does not offer it', async () => {
    const { host, proxy } = fakeHost();
    await expect(proxy().invoke(findHostIpcEntry('ghosts:reusable-accounts')!, ['target']))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(host.ipc).toHaveLength(0);
  });

  it('stops forwarding a channel the Host reports as a contract mismatch', async () => {
    const { host, proxy } = fakeHost();
    const client = proxy();
    host.replies.push(() => rejection('contract_mismatch'));
    await expect(client.invoke(ENTRY, ['parent'])).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(client.invoke(ENTRY, ['parent'])).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(host.ipc).toHaveLength(1);
  });

  it('an account change fails each call without retry and refreshes the auth state once for all of them', async () => {
    const { host, proxy, applied } = fakeHost();
    const client = proxy();
    host.auth = { dataOwnerId: 'owner-2', ownerGeneration: 2, canEnterApp: true };
    host.replies.push(...Array.from({ length: 3 }, () => () => rejection('owner_scope_changed')));
    const results = await Promise.allSettled([1, 2, 3].map(() => client.invoke(ENTRY, ['parent'])));
    expect(results.map((r) => r.status === 'rejected' && (r.reason as { code?: string }).code))
      .toEqual(['OWNER_CHANGED', 'OWNER_CHANGED', 'OWNER_CHANGED']);
    await vi.waitFor(() => expect(applied).toHaveLength(1));
    expect(host.counts.auth).toBe(1);
    expect(host.ipc).toHaveLength(3);
    await client.invoke(ENTRY, ['parent']);
    expect(host.ipc[3]!.body.owner).toEqual({ dataOwnerId: 'owner-2', ownerGeneration: 2 });
  });

  type Host = ReturnType<typeof fakeHost>['host'];
  it.each<[string, 'pinned' | 'unpinned', 'instance' | 'connection', (h: Host) => void, string | null, number]>([
    ['same account on a new instance', 'unpinned', 'instance', (h) => { h.instanceId = 'host-b'; h.auth = { ...h.auth, ownerGeneration: 7 }; }, null, 2],
    ['a Host that is not ready', 'unpinned', 'instance', (h) => { h.instanceId = 'host-b'; h.ready = false; }, 'CONNECTION_FAILED', 1],
    ['another account', 'unpinned', 'instance', (h) => { h.instanceId = 'host-b'; h.auth = { ...h.auth, dataOwnerId: 'owner-2' }; }, 'OWNER_CHANGED', 1],
    ['a contract that is gone', 'unpinned', 'instance', (h) => { h.instanceId = 'host-b'; h.offered.clear(); }, 'UNSUPPORTED_CAPABILITY', 1],
    ['same account on a new instance while pinned', 'pinned', 'instance', (h) => { h.instanceId = 'host-b'; }, 'CONNECTION_FAILED', 1],
    ['the same instance with a newer generation', 'pinned', 'connection', (h) => { h.auth = { ...h.auth, ownerGeneration: 2 }; }, 'OWNER_CHANGED', 1],
    ['the same instance after a dropped connection', 'pinned', 'connection', () => undefined, null, 2],
  ])('after a lost Host, retries a read once only for %s', async (_label, pin, failure, change, expected, forwarded) => {
    const { host, proxy } = fakeHost();
    const client = proxy(pin === 'pinned' ? 'host-a' : null);
    host.replies.push(() => {
      change(host);
      if (failure === 'connection') throw new TypeError('fetch failed');
      return { status: 409, body: { error: 'host_instance_changed' } };
    });
    const outcome = client.invoke(ENTRY, ['parent']);
    if (expected) await expect(outcome).rejects.toMatchObject({ code: expected });
    else await expect(outcome).resolves.toEqual([{ id: 'child' }]);
    expect(host.ipc).toHaveLength(forwarded);
  });

  it('a pinned proxy never moves to a replaced Host instance', async () => {
    const { host, proxy, logs } = fakeHost();
    const client = proxy('host-a');
    host.instanceId = 'host-b';
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(client.invoke(ENTRY, ['parent'])).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
    }
    expect(host.counts.attachment).toBe(2);
    expect(host.ipc).toHaveLength(0);
    expect(logs.filter((line) => line.includes('pinned instance'))).toHaveLength(2);
    host.instanceId = 'host-a';
    await expect(client.invoke(ENTRY, ['parent'])).resolves.toEqual([{ id: 'child' }]);
    expect(host.ipc.every((call) => call.headers['x-cindy-host-instance'] === 'host-a')).toBe(true);
  });

  it('does not keep a failed negotiation: a timeout fails one call and the next call negotiates again', async () => {
    vi.useFakeTimers();
    try {
      const { host, proxy } = fakeHost();
      const client = proxy();
      host.manifestOnce.push((signal) => new Promise<Reply>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }));
      const first = expect(client.invoke(ENTRY, ['parent'])).rejects.toMatchObject({ code: 'CONNECTION_TIMEOUT' });
      await vi.advanceTimersByTimeAsync(HOST_IPC_MANIFEST_TIMEOUT_MS);
      await first;
      expect(host.ipc).toHaveLength(0);
      await expect(client.invoke(ENTRY, ['parent'])).resolves.toEqual([{ id: 'child' }]);
      expect(host.counts.manifest).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<[string, Reply | 'drop', string | null]>([
    ['a dropped connection', 'drop', null],
    ['a stopping Host', { status: 503, body: { error: 'host_stopping' } }, null],
    ['an unexpected status', { status: 500, body: { error: 'internal' } }, 'CONNECTION_FAILED'],
    ['a malformed manifest', { status: 200, body: { protocol: 1, instanceId: 'host-a' } }, 'CONNECTION_FAILED'],
  ])('a negotiation that fails with %s is not cached', async (_label, answer, expected) => {
    const { host, proxy } = fakeHost();
    const client = proxy();
    host.manifestOnce.push(() => {
      if (answer === 'drop') throw new TypeError('fetch failed');
      return answer;
    });
    const outcome = client.invoke(ENTRY, ['parent']);
    if (expected) await expect(outcome).rejects.toMatchObject({ code: expected });
    else await expect(outcome).resolves.toEqual([{ id: 'child' }]);
    await expect(client.invoke(ENTRY, ['parent'])).resolves.toEqual([{ id: 'child' }]);
    expect(host.counts.manifest).toBe(2);
    expect(host.counts.attachment).toBe(expected ? 0 : 1);
  });

  it('a Host that stops during a call is a lost connection, not an internal error', async () => {
    const { host, proxy } = fakeHost();
    const client = proxy();
    host.replies.push(() => { host.ready = false; return { status: 503, body: { error: 'host_stopping' } }; });
    await expect(client.invoke(ENTRY, ['parent'])).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
    expect(host.counts.attachment).toBe(1);
  });

  it('shares one re-attachment and one negotiation among concurrent calls, and retries after a lost connection', async () => {
    const { host, fetch, proxy } = fakeHost();
    const client = proxy(null);
    await client.invoke(ENTRY, ['parent']);
    expect(host.counts).toEqual({ attachment: 1, manifest: 1, auth: 0 });
    host.replies.push(...Array.from({ length: 3 }, () => () => {
      host.instanceId = 'host-b';
      return { status: 409, body: { error: 'host_instance_changed' } };
    }));
    await expect(Promise.all([1, 2, 3].map(() => client.invoke(ENTRY, ['parent'])))).resolves.toHaveLength(3);
    expect(host.counts).toEqual({ attachment: 2, manifest: 2, auth: 1 });
    expect(host.ipc).toHaveLength(7);

    fetch.mockImplementationOnce(async () => { throw new TypeError('fetch failed'); });
    await expect(client.invoke(ENTRY, ['parent'])).resolves.toEqual([{ id: 'child' }]);
    expect(host.counts.attachment).toBe(3);
  });

  it('aborts a call after the entry timeout (embedded IPC has none)', async () => {
    const { host, proxy } = fakeHost();
    let signal: AbortSignal | undefined;
    host.replies.push((call) => new Promise<Reply>((_resolve, reject) => {
      signal = call.signal;
      call.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    const quick: HostIpcEntry = { ...ENTRY, timeoutMs: 20 };
    await expect(proxy().invoke(quick, ['parent'])).rejects.toMatchObject({ code: 'CONNECTION_TIMEOUT' });
    expect(signal?.aborted).toBe(true);
    expect(host.ipc).toHaveLength(1);
  });

  it('bounds the run-now wait at the channel deadline and reports an unknown result', async () => {
    const { host, proxy } = fakeHost();
    const runNow = findHostIpcEntry('maker:schedule:run-now')!;
    host.offered.set(runNow.channel, hostIpcFingerprint(runNow));
    host.replies.push(call => new Promise<Reply>((_resolve, reject) => {
      call.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const call = proxy().invoke(runNow, ['schedule-1']);
      const unknown = expect(call).rejects.toMatchObject({ code: 'RESULT_UNKNOWN' });
      for (let i = 0; i < 50 && host.ipc.length === 0; i++) await new Promise(resolve => setImmediate(resolve));
      expect(runNow.timeoutMs).toBe(270_000);
      await vi.advanceTimersByTimeAsync(runNow.timeoutMs!);
      await unknown;
    } finally {
      vi.useRealTimers();
    }
  });

  it('a half-open answer becomes result unknown at the channel deadline', async () => {
    const host = await startHalfOpenHost();
    try {
      const proxy = createHostIpcProxy({
        baseUrl: host.baseUrl,
        token: 'tok',
        instanceId: host.instanceId,
        readOwner: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1, canEnterApp: true }),
        applyAuthState: () => {},
      });
      await expect(proxy.invoke({ ...ENTRY, timeoutMs: 40, awaitsAcceptedWork: true }, ['parent']))
        .rejects.toMatchObject({ code: 'RESULT_UNKNOWN' });
      await host.ipcReceived;
      await host.socketClosed;
    } finally {
      await host.close();
    }
  });

  it('invalidate ends the wait for accepted work and closes its socket', async () => {
    const host = await startHalfOpenHost();
    try {
      const proxy = createHostIpcProxy({
        baseUrl: host.baseUrl,
        token: 'tok',
        instanceId: host.instanceId,
        readOwner: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1, canEnterApp: true }),
        applyAuthState: () => {},
      });
      const call = proxy.invoke({ ...ENTRY, awaitsAcceptedWork: true }, ['parent']);
      const unknown = expect(call).rejects.toMatchObject({ code: 'RESULT_UNKNOWN' });
      await host.ipcReceived;
      proxy.invalidate();
      await unknown;
      await host.socketClosed;
    } finally {
      await host.close();
    }
  });

  it('treats an unverifiable answer to accepted work as an unknown result', async () => {
    const { host, proxy } = fakeHost();
    const runNow = findHostIpcEntry('maker:schedule:run-now')!;
    host.offered.set(runNow.channel, hostIpcFingerprint(runNow));
    const client = proxy();
    const failures: unknown[] = [];

    host.rawOnce.push({ status: 504, text: '<html>504 Gateway Timeout</html>' });
    failures.push(await client.invoke(runNow, ['schedule-1']).catch(error => error));
    host.rawOnce.push({ status: 200, text: '{"ok":true,"result":{"runId":' });
    failures.push(await client.invoke(runNow, ['schedule-1']).catch(error => error));
    host.replies.push(() => ({ status: 200, body: { ok: true } }));
    failures.push(await client.invoke(runNow, ['schedule-1']).catch(error => error));
    for (const failure of failures) {
      expect(failure).toMatchObject({ code: 'RESULT_UNKNOWN' });
      expect(isUnknownRunNowOutcome(failure)).toBe(true);
    }

    host.replies.push(() => ({
      status: 409, body: { ok: false, error: { code: 'PRECONDITION_FAILED', message: 'held' } },
    }));
    await expect(client.invoke(runNow, ['schedule-1'])).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    host.rawOnce.push({ status: 504, text: 'gateway timeout' });
    await expect(client.invoke(ENTRY, ['parent'])).rejects.toMatchObject({ code: 'INTERNAL' });
  });

  it('does not retry a local Skill import whose reply was lost after dispatch', async () => {
    const { host, proxy } = fakeHost();
    const entry = findHostIpcEntry('skillhub:import-local')!;
    host.offered.set(entry.channel, hostIpcFingerprint(entry));
    const committed = vi.fn();
    host.replies.push(() => {
      committed();
      throw new TypeError('socket closed before sending the reply');
    });
    await expect(proxy().invoke(entry, [{ grantToken: 'fixture-grant' }]))
      .rejects.toMatchObject({ code: 'RESULT_UNKNOWN' });
    expect(committed).toHaveBeenCalledOnce();
    expect(host.ipc).toHaveLength(1);
  });

  it('keeps a negotiation failure before sending as a connection failure', async () => {
    const { host, proxy } = fakeHost();
    const runNow = findHostIpcEntry('maker:schedule:run-now')!;
    host.offered.set(runNow.channel, hostIpcFingerprint(runNow));
    host.manifestOnce.push(() => { throw new Error('socket closed before sending'); });
    await expect(proxy().invoke(runNow, ['schedule-1'])).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
    expect(host.ipc).toHaveLength(0);
  });

  it('upgrades git-review channels to v2/v3 only when repoPath is selected and hides repos on older Hosts', async () => {
    const multiRepoPairs = [
      ['git-review:branch-diff', 'git-review:branch-diff:v2'],
      ['git-review:commit', 'git-review:commit:v2'],
      ['git-review:commit-diff', 'git-review:commit-diff:v2'],
      ['git-review:commits', 'git-review:commits:v2'],
      ['git-review:discard-all', 'git-review:discard-all:v3'],
      ['git-review:discard-file', 'git-review:discard-file:v3'],
      ['git-review:discard-hunk', 'git-review:discard-hunk:v2'],
      ['git-review:file-diff', 'git-review:file-diff:v2'],
      ['git-review:get', 'git-review:get:v2'],
      ['git-review:image-preview', 'git-review:image-preview:v2'],
      ['git-review:markdown-preview', 'git-review:markdown-preview:v2'],
      ['git-review:open-target', 'git-review:open-target:v2'],
      ['git-review:push', 'git-review:push:v2'],
      ['git-review:stage-all', 'git-review:stage-all:v2'],
      ['git-review:stage-file', 'git-review:stage-file:v2'],
      ['git-review:stage-hunk', 'git-review:stage-hunk:v2'],
      ['git-review:summary', 'git-review:summary:v2'],
      ['git-review:unstage-all', 'git-review:unstage-all:v2'],
      ['git-review:unstage-file', 'git-review:unstage-file:v2'],
      ['git-review:unstage-hunk', 'git-review:unstage-hunk:v2'],
    ] as const;

    const reposEntry = findHostIpcEntry('git-review:repos')!;
    const getEntry = findHostIpcEntry('git-review:get')!;
    const stageEntry = findHostIpcEntry('git-review:stage-file')!;
    const discardAllEntry = findHostIpcEntry('git-review:discard-all')!;
    const discardAllV2 = findHostIpcEntry('git-review:discard-all:v2')!;
    const pushEntry = findHostIpcEntry('git-review:push')!;
    const reviewDataReply = {
      scope: {
        sessionId: 's1',
        workdir: '/repo/beta',
        worktreePath: null,
        workingDir: '/repo',
        repoRoot: '/repo/beta',
        branch: 'main',
        headOid: null,
        isDetached: false,
        isUnborn: false,
        source: 'workingDir',
        aheadBehind: { ahead: 0, behind: 0, upstream: null, stale: false },
        disabledReason: null,
        disabledMessage: null,
        resolutionChain: [],
      },
      status: null,
      diffs: { staged: [], unstaged: [] },
      summary: {
        sessionId: 's1',
        disabledReason: null,
        disabledMessage: null,
        totalFiles: 0,
        stagedFiles: 0,
        unstagedFiles: 0,
        untrackedFiles: 0,
        unmergedFiles: 0,
        dirty: false,
      },
    };
    const stageReply = (): Reply => ({
      status: 200,
      body: { ok: true, result: { data: reviewDataReply, operation: { action: 'stage', succeeded: ['a.txt'], failed: [], partial: false } } },
    });
    const discardReply = (): Reply => ({
      status: 200,
      body: { ok: true, result: { data: reviewDataReply, operation: { action: 'discard', succeeded: ['a.txt'], failed: [], partial: false } } },
    });
    const pushReply = (): Reply => ({
      status: 200,
      body: { ok: true, result: { kind: 'pushed', branch: 'main', remote: 'origin', remoteRef: 'refs/heads/main', stdout: '', stderr: '', data: reviewDataReply } },
    });

    const makeConnectedHost = (offeredEntries: ReadonlyArray<readonly [string, string]>) => {
      const controller = new AbortController();
      const owner = { dataOwnerId: 'owner-1', ownerGeneration: 1, canEnterApp: true };
      const stream = { id: 'conn-mr', instance: 'host-a', owner, signal: controller.signal };
      const doc = { id: 'win-mr', signal: controller.signal };
      const ipc: Array<{ headers: Record<string, string>; body: { args: unknown[] } }> = [];
      const replies: Array<() => Reply> = [];
      const client = createHostIpcProxy({
        baseUrl: 'http://127.0.0.1:1',
        token: 'tok',
        instanceId: stream.instance,
        modelConnection: () => stream,
        readOwner: () => owner,
        applyAuthState: () => {},
        fetch: async (url, init) => {
          const pathname = new URL(String(url)).pathname;
          if (pathname === '/control/ipc-manifest') {
            return Response.json({
              protocol: 1,
              instanceId: stream.instance,
              entries: offeredEntries.map(([ch, fingerprint]) => ({ channel: ch, fingerprint })),
            });
          }
          if (pathname.endsWith('document-lifetime')) {
            return Response.json({ ok: true, result: 'ticket' });
          }
          const headers = Object.fromEntries(new Headers(init?.headers).entries());
          const body = JSON.parse(String(init?.body)) as { args: unknown[] };
          ipc.push({ headers, body });
          const next = replies.shift();
          const answer = next ? next() : { status: 200, body: { ok: true, result: reviewDataReply } };
          return new Response(JSON.stringify(answer.body), { status: answer.status });
        },
      });
      return { client, doc, ipc, replies, close: () => controller.abort() };
    };

    const fullOffered: Array<readonly [string, string]> = [
      [reposEntry.channel, hostIpcFingerprint(reposEntry)],
      [discardAllV2.channel, hostIpcFingerprint(discardAllV2)],
      ...multiRepoPairs.flatMap(([base, versioned]) => [
        [base, hostIpcFingerprint(findHostIpcEntry(base)!)] as const,
        [versioned, hostIpcFingerprint(findHostIpcEntry(versioned)!)] as const,
      ]),
    ];
    const current = makeConnectedHost(fullOffered);
    try {
      current.replies.push(() => ({
        status: 200,
        body: { ok: true, result: { eligible: true, truncated: false, truncatedReason: null, defaultRepoPath: null, activeAutoRepo: null, repos: [] } },
      }));
      await expect(current.client.invoke(reposEntry, [{ sessionId: 's1' }], current.doc)).resolves.toMatchObject({ eligible: true });

      await current.client.invoke(getEntry, [{ sessionId: 's1' }], current.doc);
      await current.client.invoke(getEntry, [{ sessionId: 's1', repoPath: 'beta' }], current.doc);
      current.replies.push(stageReply, stageReply, discardReply, discardReply, pushReply);
      await current.client.invoke(stageEntry, [{ sessionId: 's1', targets: [{ path: 'a.txt', oldPath: null, source: 'unstaged' }] }], current.doc);
      await current.client.invoke(stageEntry, [{ sessionId: 's1', targets: [{ path: 'a.txt', oldPath: null, source: 'unstaged' }], repoPath: 'beta' }], current.doc);
      await current.client.invoke(discardAllEntry, [{ sessionId: 's1', targets: [{ path: 'a.txt', oldPath: null, source: 'unstaged' }] }], current.doc);
      await current.client.invoke(discardAllEntry, [{ sessionId: 's1', targets: [{ path: 'a.txt', oldPath: null, source: 'unstaged' }], repoPath: 'beta' }], current.doc);
      await current.client.invoke(pushEntry, [{ sessionId: 's1', repoPath: 'beta' }], current.doc);

      expect(current.ipc.map(call => call.headers[HOST_IPC_CONTRACT_HEADER])).toEqual([
        hostIpcFingerprint(reposEntry),
        hostIpcFingerprint(getEntry),
        hostIpcFingerprint(findHostIpcEntry('git-review:get:v2')!),
        hostIpcFingerprint(stageEntry),
        hostIpcFingerprint(findHostIpcEntry('git-review:stage-file:v2')!),
        hostIpcFingerprint(discardAllV2),
        hostIpcFingerprint(findHostIpcEntry('git-review:discard-all:v3')!),
        hostIpcFingerprint(findHostIpcEntry('git-review:push:v2')!),
      ]);
      expect(current.ipc[2]!.body.args).toEqual([{ sessionId: 's1', repoPath: 'beta' }]);
      expect(current.ipc[6]!.body.args).toEqual([{ sessionId: 's1', targets: [{ path: 'a.txt', oldPath: null, source: 'unstaged' }], repoPath: 'beta' }]);
    } finally {
      current.close();
    }

    const oldOffered = fullOffered.filter(([channel]) => channel !== 'git-review:push:v2');
    const old = makeConnectedHost(oldOffered);
    try {
      await expect(old.client.invoke(reposEntry, [{ sessionId: 's1' }], old.doc)).resolves.toEqual({
        eligible: false,
        repos: [],
        truncated: false,
        truncatedReason: null,
        defaultRepoPath: null,
        activeAutoRepo: null,
      });
      expect(old.ipc).toHaveLength(0);
      await expect(old.client.invoke(pushEntry, [{ sessionId: 's1', repoPath: 'beta' }], old.doc))
        .rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      expect(old.ipc).toHaveLength(0);
      await expect(old.client.invoke(getEntry, [{ sessionId: 's1' }], old.doc)).resolves.toEqual(reviewDataReply);
      expect(old.ipc).toHaveLength(1);
      expect(old.ipc[0]!.headers[HOST_IPC_CONTRACT_HEADER]).toBe(hostIpcFingerprint(getEntry));
    } finally {
      old.close();
    }
  });
});

describe('client-mode registration', () => {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const ipcMain = {
    removeHandler: (channel: string) => handlers.delete(channel),
    handle: (channel: string, listener: (event: never, ...args: unknown[]) => unknown) => { handlers.set(channel, listener as never); },
    removeAllListeners: () => {},
    on: () => {},
  };
  function event(kind: 'trusted' | 'external' | 'child') {
    const frame = { url: kind === 'external' ? 'https://untrusted.example/' : 'http://localhost:5173/', parent: null };
    const win = { isDestroyed: () => false };
    markAppContentWindow(win as never);
    mocks.fromWebContents.mockReturnValue(win);
    return { sender: Object.assign(new EventEmitter(), { mainFrame: frame }), senderFrame: kind === 'child' ? { ...frame, parent: frame } : frame };
  }
  beforeEach(() => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173/');
    vi.stubGlobal('MAIN_WINDOW_VITE_NAME', 'main_window');
    handlers.clear();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('admits the sender with the embedded check before any Host request', async () => {
    const { host, proxy } = fakeHost();
    expect(registerHostIpcProxies({ ipcMain, proxy: proxy(), admit: { 'trusted-app-renderer': assertTrustedAppRendererEvent, 'trusted-main-shell-renderer': assertTrustedAppRendererEvent, 'trusted-main-window-main-frame': assertTrustedAppRendererEvent } }))
      .toEqual(HOST_IPC_ENTRIES.map((entry) => entry.channel).filter(channel => !DESKTOP_MAIN_PROCESS_CHANNELS.has(channel)));
    expect(DESKTOP_MAIN_PROCESS_CHANNELS).toEqual(new Set(['device-link:settings-observation']));
    expect(handlers.has('device-link:settings-observation')).toBe(false);
    const handler = handlers.get(ENTRY.channel)!;
    for (const kind of ['external', 'child'] as const) {
      await expect(Promise.resolve().then(() => handler(event(kind), 'parent'))).rejects.toThrow('[PERMISSION_DENIED]');
    }
    expect(host.ipc).toHaveLength(0);
    await expect(handler(event('trusted'), 'parent')).resolves.toEqual([{ id: 'child' }]);
    expect(host.ipc[0]!.body.args).toEqual(['parent']);
  });

  it('routes companion lookups from trusted app frames and preserves a missing profile', async () => {
    const { host, proxy } = fakeHost();
    const entry = findHostIpcEntry('local-db:bots:get')!;
    expect(entry).toMatchObject({ audience: ['local'], sender: 'trusted-app-renderer', access: 'read' });
    host.offered.set(entry.channel, hostIpcFingerprint(entry));
    registerHostIpcProxies({ ipcMain, proxy: proxy(), admit: {
      'trusted-app-renderer': assertTrustedAppRendererEvent, 'trusted-main-shell-renderer': assertTrustedAppRendererEvent,
      'trusted-main-window-main-frame': assertTrustedAppRendererEvent,
    } });
    const handler = handlers.get(entry.channel)!;
    for (const kind of ['external', 'child'] as const) {
      await expect(Promise.resolve().then(() => handler(event(kind), 'companion'))).rejects.toThrow('[PERMISSION_DENIED]');
    }
    expect(host.ipc).toHaveLength(0);
    host.replies.push(() => ({ status: 404, body: { ok: false, error: { code: 'NOT_FOUND', message: 'Bot does not exist' } } }));
    await expect(handler(event('trusted'), 'companion')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(host.ipc.map(call => call.body.args)).toEqual([['companion']]);
  });

  it.each([false, true])('reads public reviews once with the negotiated Host contract (v3=%s)', async v3 => {
    const legacy = findHostIpcEntry('plugin-market:reviews:v2')!;
    const current = findHostIpcEntry('plugin-market:reviews:v3')!;
    const { host, fetch } = fakeHost();
    host.offered.set(legacy.channel, hostIpcFingerprint(legacy));
    if (v3) host.offered.set(current.channel, hostIpcFingerprint(current));
    const controller = new AbortController();
    const stream = { id: 'stream', instance: host.instanceId, owner: host.auth, signal: controller.signal };
    const proxy = createHostIpcProxy({
      baseUrl: 'http://127.0.0.1:1', token: 'tok', instanceId: host.instanceId, fetch: fetch as unknown as typeof globalThis.fetch,
      readOwner: () => host.auth, applyAuthState() {}, modelConnection: () => stream,
    });
    const page = { items: [], nextCursor: null, summary: { count: 0, average: null, distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } } };
    host.replies.push(() => ({ status: 200, body: { ok: true, result: 'ticket' } }),
      () => ({ status: 200, body: { ok: true, result: page } }));
    try {
      const args = [{ pluginId: 'test-plugin', serverRoot: 'https://example.test', ownerKey: 'owner', installedVersion: null }, null, true];
      await expect(proxy.invoke(current, args, { id: 'window', signal: controller.signal })).resolves.toEqual(page);
      expect(host.ipc).toHaveLength(2);
      expect(host.ipc[1].headers[HOST_IPC_CONTRACT_HEADER]).toBe(hostIpcFingerprint(v3 ? current : legacy));
      expect(host.ipc[1].body.args).toEqual(args);
    } finally { controller.abort(); }
  });

  it('forwards market installations on the existing Host contract', async () => {
    const { proxy } = fakeHost();
    const entry = findHostIpcEntry('plugin-market:install')!;
    const invoke = vi.fn(async (_event: unknown, receivedEntry: HostIpcEntry, args: readonly unknown[]) => {
      expect(receivedEntry).toBe(entry);
      expect(checkHostIpcArgs(entry, args)).toBeNull();
    });
    registerHostIpcProxies({ ipcMain, proxy: proxy(), entries: [entry], invoke, admit: {
      'trusted-app-renderer': assertTrustedAppRendererEvent, 'trusted-main-shell-renderer': assertTrustedAppRendererEvent,
      'trusted-main-window-main-frame': assertTrustedAppRendererEvent,
    } });
    const handler = handlers.get(entry.channel)!;
    const options = { expectedReleaseId: 'fixture-release', allowSourceReplacement: false };
    const detailOptions = { ...options, installSource: 'market_detail' };
    await handler(event('trusted'), 'fixture-plugin', options);
    await handler(event('trusted'), 'fixture-plugin', detailOptions);
    expect(invoke.mock.calls.map(call => call[2])).toEqual([
      ['fixture-plugin', options],
      ['fixture-plugin', detailOptions],
    ]);
  });

  it('rejects Feishu confirmation locally and strips an omitted preload token from status requests', async () => {
    const { host, proxy, fetch, logs } = fakeHost();
    const entry = findHostIpcEntry('maker:schedule:feishu-delivery')!;
    host.offered.set(entry.channel, hostIpcFingerprint(entry));
    registerHostIpcProxies({ ipcMain, proxy: proxy(), entries: [entry],
      admit: { 'trusted-app-renderer': assertTrustedAppRendererEvent, 'trusted-main-shell-renderer': assertTrustedAppRendererEvent,
        'trusted-main-window-main-frame': assertTrustedAppRendererEvent } });
    const handler = handlers.get(entry.channel)!;
    for (const token of ['', null, 'fixture-confirmation-secret']) {
      await expect(handler(event('trusted'), 'plan', token)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    }
    expect(fetch).not.toHaveBeenCalled();
    await expect(handler(event('trusted'), 'plan', undefined, 'extra')).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(fetch).not.toHaveBeenCalled();
    expect(JSON.stringify(logs)).not.toContain('fixture-confirmation-secret');
    host.replies.push(() => ({ status: 200, body: { ok: true, result: { state: 'unavailable' } } }));
    await expect(handler(event('trusted'), 'plan', undefined)).resolves.toEqual({ state: 'unavailable' });
    expect(host.ipc.map(call => call.body.args)).toEqual([['plan']]);
  });

  it('admits billing only from the main frame of the trusted main window, as the bootstrap wires it', async () => {
    const { host, proxy } = fakeHost();
    const balance = findHostIpcEntry('billing:get-balance')!;
    host.offered.set(balance.channel, hostIpcFingerprint(balance));
    host.replies.push(() => ({ status: 200, body: { ok: true, result: { available: '1' } } }));
    const main = event('trusted');
    let mainWindow: { isDestroyed: () => boolean; webContents: unknown } | null = { isDestroyed: () => false, webContents: main.sender };
    const admit = admitBillingMainWindowFrame(() => mainWindow as never);
    registerHostIpcProxies({ ipcMain, proxy: proxy(), entries: [balance],
      admit: { 'trusted-app-renderer': assertTrustedAppRendererEvent, 'trusted-main-shell-renderer': assertTrustedAppRendererEvent, 'trusted-main-window-main-frame': admit } });
    const handler = handlers.get(balance.channel)!;
    const external = event('external');
    const rejected = [
      () => event('trusted'),
      () => ({ sender: main.sender, senderFrame: { ...main.senderFrame, parent: main.senderFrame } }),
      () => { mainWindow = { isDestroyed: () => false, webContents: external.sender }; return external; },
      () => { mainWindow = { isDestroyed: () => true, webContents: main.sender }; return main; },
      () => { mainWindow = null; return main; },
    ];
    for (const caller of rejected) {
      await expect(Promise.resolve().then(() => handler(caller()))).rejects.toThrow('[PERMISSION_DENIED]');
    }
    expect(host.ipc).toHaveLength(0);
    mainWindow = { isDestroyed: () => false, webContents: main.sender };
    await expect(handler(main)).resolves.toEqual({ available: '1' });
    expect(host.ipc).toHaveLength(1);
  });

  it('refuses a sender kind that only resolves through the prototype chain', () => {
    const { proxy } = fakeHost();
    const balance = findHostIpcEntry('billing:get-balance')!;
    const admit = { 'trusted-app-renderer': assertTrustedAppRendererEvent, 'trusted-main-shell-renderer': assertTrustedAppRendererEvent, 'trusted-main-window-main-frame': assertTrustedAppRendererEvent };
    expect(() => registerHostIpcProxies({ ipcMain, proxy: proxy(), entries: [{ ...balance, sender: 'toString' as never }], admit }))
      .toThrow('No sender admission for toString');
  });

  it('isolates window documents and aborts their requests on navigation or destruction', async () => {
    const { host, proxy } = fakeHost();
    registerHostIpcProxies({ ipcMain, proxy: proxy(), admit: { 'trusted-app-renderer': assertTrustedAppRendererEvent, 'trusted-main-shell-renderer': assertTrustedAppRendererEvent, 'trusted-main-window-main-frame': assertTrustedAppRendererEvent } });
    const handler = handlers.get(ENTRY.channel)!;
    const windowA = event('trusted');
    const windowB = event('trusted');
    const document = (call: Call) => call.headers[HOST_IPC_CALLER_DOCUMENT_HEADER];
    await handler(windowB, 'parent');
    for (const lifecycle of ['navigation', 'destroyed']) {
      let started!: (call: Call) => void;
      const entered = new Promise<Call>(resolve => { started = resolve; });
      host.replies.push(call => new Promise((_resolve, reject) => {
        call.signal.addEventListener('abort', () => reject(call.signal.reason), { once: true });
        started(call);
      }));
      const pending = handler(windowA, 'parent');
      const rejected = expect(pending).rejects.toMatchObject({ code: 'CONNECTION_CANCELLED' });
      const call = await entered;
      expect(document(call)).toMatch(/^[0-9a-f-]{36}$/);
      expect(document(call)).not.toBe(document(host.ipc[0]!));
      windowA.sender.emit('did-start-navigation', {}, '#same', true, true);
      windowA.sender.emit('did-start-navigation', {}, '/child', false, false);
      expect(call.signal.aborted).toBe(false);
      if (lifecycle === 'navigation') windowA.sender.emit('did-start-navigation', {}, '/next', false, true);
      else windowA.sender.emit('destroyed');
      expect(call.signal.aborted).toBe(true);
      await rejected;
      if (lifecycle === 'navigation') {
        await expect(handler(windowA, 'parent')).rejects.toMatchObject({ code: 'CONNECTION_CANCELLED' });
        windowA.sender.emit('did-navigate');
        await handler(windowA, 'parent');
        expect(document(host.ipc.at(-1)!)).not.toBe(document(call));
      }
    }
    await handler(windowB, 'parent');
    expect(document(host.ipc.at(-1)!)).toBe(document(host.ipc[0]!));
  });

  it('reports an accepted run whose page navigates away as an unknown outcome without replaying', async () => {
    const { host, proxy } = fakeHost();
    const runNow = findHostIpcEntry('maker:schedule:run-now')!;
    host.offered.set(runNow.channel, hostIpcFingerprint(runNow));
    registerHostIpcProxies({ ipcMain, proxy: proxy(), admit: { 'trusted-app-renderer': assertTrustedAppRendererEvent, 'trusted-main-shell-renderer': assertTrustedAppRendererEvent, 'trusted-main-window-main-frame': assertTrustedAppRendererEvent } });
    const handler = handlers.get(runNow.channel)!;
    const window = event('trusted');
    const entered = Promise.withResolvers<void>();
    host.replies.push(call => new Promise((_resolve, reject) => {
      call.signal.addEventListener('abort', () => reject(call.signal.reason), { once: true });
      entered.resolve();
    }));

    const pending = Promise.resolve(handler(window, 'schedule-1')).catch(error => error);
    await entered.promise;
    window.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    window.sender.emit('did-stop-loading');

    const error = await pending;
    expect(error).toMatchObject({ code: 'RESULT_UNKNOWN' });
    expect(isUnknownRunNowOutcome(error)).toBe(true);
    expect(host.ipc).toHaveLength(1);
  });

  it.each([true, false])('isolates a first invocation during navigation (tracked early: %s)', async early => {
    const { host, proxy } = fakeHost();
    const window = event('trusted');
    const oldDocumentIds = new Set<string>();
    registerHostIpcProxies({ ipcMain, proxy: proxy(), admit: { 'trusted-app-renderer': assertTrustedAppRendererEvent, 'trusted-main-shell-renderer': assertTrustedAppRendererEvent, 'trusted-main-window-main-frame': assertTrustedAppRendererEvent },
      trackWebContents: track => { if (early) track(window.sender as never); } });
    const handler = handlers.get(ENTRY.channel)!;
    window.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    if (early) {
      await expect(handler(window, 'parent')).rejects.toMatchObject({ code: 'CONNECTION_CANCELLED' });
      expect(host.ipc).toHaveLength(0);
      window.sender.emit('did-navigate');
      await expect(handler(window, 'parent')).resolves.toEqual([{ id: 'child' }]);
      return;
    }
    const entered = Promise.withResolvers<Call>();
    const resume = Promise.withResolvers<void>();
    host.replies.push(async call => {
      oldDocumentIds.add(call.headers[HOST_IPC_CALLER_DOCUMENT_HEADER]!);
      entered.resolve(call);
      await resume.promise;
      return { status: 200, body: { ok: true, result: [{ id: 'old' }] } };
    });
    const pending = Promise.resolve(handler(window, 'parent')).catch(error => error);
    const oldCall = await entered.promise;
    window.sender.emit('did-navigate');
    resume.resolve();
    expect(oldCall.signal.aborted).toBe(true);
    expect(await pending).toMatchObject({ code: 'CONNECTION_CANCELLED' });
    host.replies.push(call => oldDocumentIds.has(call.headers[HOST_IPC_CALLER_DOCUMENT_HEADER]!)
      ? { status: 200, body: { ok: true, result: [{ id: 'old grant' }] } }
      : rejection('PERMISSION_DENIED'));
    await expect(handler(window, 'parent')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('reports an accepted run as unknown over a half-open socket when a cancelled navigation keeps the page', async () => {
    const runNow = findHostIpcEntry('maker:schedule:run-now')!;
    const host = await startHalfOpenHost(runNow, hostIpcFingerprint(runNow));
    try {
      const proxy = createHostIpcProxy({
        baseUrl: host.baseUrl,
        token: 'tok',
        instanceId: host.instanceId,
        readOwner: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1, canEnterApp: true }),
        applyAuthState: () => {},
      });
      registerHostIpcProxies({ ipcMain, proxy, admit: { 'trusted-app-renderer': assertTrustedAppRendererEvent, 'trusted-main-shell-renderer': assertTrustedAppRendererEvent, 'trusted-main-window-main-frame': assertTrustedAppRendererEvent } });
      const window = event('trusted');
      const pending = Promise.resolve(handlers.get(runNow.channel)!(window, 'schedule-1')).catch(error => error);
      await host.ipcReceived;
      window.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
      window.sender.emit('did-stop-loading');
      expect(await pending).toMatchObject({ code: 'RESULT_UNKNOWN' });
      await host.socketClosed;
    } finally {
      await host.close();
    }
  });

  it('refuses to register an entry whose sender check is not provided', () => {
    const { proxy } = fakeHost();
    expect(() => registerHostIpcProxies({ ipcMain, proxy: proxy(), admit: {} as never })).toThrow(/No sender admission/);
    expect(handlers.size).toBe(0);
  });
});

describe('host IPC proxy · a Host refused because a desktop app uses its data', () => {
  it('turns the reason into a marked refusal, and leaves an older Host bare', async () => {
    const { host, proxy } = fakeHost();
    const client = proxy();
    host.replies.push(() => ({ status: 409, body: { error: 'owner_runtime_unavailable', reason: 'HOST_PROFILE_IN_USE_BY_DESKTOP',
      message: 'Quit that app, then restart the Host.' } }));
    const refused = await client.invoke(ENTRY, ['parent']).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'PRECONDITION_FAILED',
      message: '[PRECONDITION_FAILED] HOST_PROFILE_IN_USE_BY_DESKTOP_AT_START: Quit that app, then restart the Host.' });
    expect(mapIpcErrorToI18nKey(refused)).toBe('logic.errors.hostProfileInUseByDesktopAtStart');

    for (const body of [{ error: 'owner_runtime_unavailable' }, { error: 'owner_runtime_unavailable', reason: 'SOMETHING_ELSE', message: 'x' }]) {
      host.replies.push(() => ({ status: 409, body }));
      const bare = await client.invoke(ENTRY, ['parent']).catch((error: unknown) => error);
      expect(bare).toMatchObject({ code: 'PRECONDITION_FAILED', message: '[PRECONDITION_FAILED] The Host account is not ready' });
      expect(mapIpcErrorToI18nKey(bare)).toBe('ipcError.PRECONDITION_FAILED');
    }
  });

  it('keeps the running refusal typed, and it maps to its own key', async () => {
    const { host, proxy } = fakeHost();
    host.replies.push(() => ({ status: 409, body: { ok: false, error: { code: 'PRECONDITION_FAILED',
      message: 'HOST_PROFILE_IN_USE_BY_DESKTOP: In use by the desktop app.' } } }));
    const refused = await proxy().invoke(ENTRY, ['parent']).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(mapIpcErrorToI18nKey(refused)).toBe('logic.errors.hostProfileInUseByDesktopRetry');
  });
});

it('old window projects an optional release reason onto the generic precondition', async () => {
  for (const reason of [undefined, 'HOST_PROFILE_RELEASE_FAILED', 'FUTURE_REASON']) {
    const { host, proxy } = fakeHost();
    host.replies.push(() => ({ status: 409, body: { ok: false, error: { code: 'PRECONDITION_FAILED',
      message: reason === 'HOST_PROFILE_RELEASE_FAILED' ? '/private/fixture.db' : '当前状态下无法执行此操作，请稍后重试。', reason } } }));
    const refused = await proxy().invoke(ENTRY, ['parent']).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'PRECONDITION_FAILED' });
    if (!(refused instanceof Error)) throw new Error('Host invocation must reject with an Error');
    expect(refused.message).not.toContain('/private/');
    expect(refused).not.toHaveProperty('reason');
    expect(mapIpcErrorToI18nKey(new Error(refused.message))).toBe('ipcError.PRECONDITION_FAILED');
  }
});

describe('host IPC proxy · write entries never replay', () => {
  const WRITE_ENTRY: HostIpcEntry = {
    channel: 'test:setting:write:v1',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', nonBlank: true }],
    result: { type: 'void' },
  };
  const WRITE_FP = hostIpcFingerprint(WRITE_ENTRY);

  it.each<[string, 'pinned' | 'unpinned', 'connection' | 'instance' | 'stopping']>([
    ['dropped connection (pinned)', 'pinned', 'connection'],
    ['dropped connection (unpinned)', 'unpinned', 'connection'],
    ['host_instance_changed (pinned)', 'pinned', 'instance'],
    ['host_instance_changed (unpinned)', 'unpinned', 'instance'],
    ['host_stopping (unpinned)', 'unpinned', 'stopping'],
  ])('never retries a write on %s', async (_label, pin, failure) => {
    const { host, proxy } = fakeHost();
    host.offered.set(WRITE_ENTRY.channel, WRITE_FP);
    const client = proxy(pin === 'pinned' ? 'host-a' : null);
    host.replies.push(() => {
      if (failure === 'connection') throw new TypeError('fetch failed');
      if (failure === 'instance') { host.instanceId = 'host-b'; return { status: 409, body: { error: 'host_instance_changed' } }; }
      return { status: 503, body: { error: 'host_stopping' } };
    });
    await expect(client.invoke(WRITE_ENTRY, ['value'])).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
    expect(host.ipc).toHaveLength(1);
    if (pin === 'unpinned' && failure === 'instance') {
      host.replies.push(() => ({ status: 200, body: { ok: true } }));
      await expect(client.invoke(WRITE_ENTRY, ['retry-after-restart'])).resolves.toBeUndefined();
      expect(host.ipc).toHaveLength(2);
      expect(host.ipc[1]!.headers['x-cindy-host-instance']).toBe('host-b');
    }
  });

  it('refreshes auth once and does not retry a write on owner_scope_changed', async () => {
    const { host, proxy, applied } = fakeHost();
    host.offered.set(WRITE_ENTRY.channel, WRITE_FP);
    const client = proxy();
    host.auth = { dataOwnerId: 'owner-2', ownerGeneration: 2, canEnterApp: true };
    host.replies.push(() => ({ status: 409, body: { ok: false, error: { code: 'owner_scope_changed', message: 'Active account changed' } } }));
    await expect(client.invoke(WRITE_ENTRY, ['value'])).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
    await vi.waitFor(() => expect(applied).toHaveLength(1));
    expect(host.ipc).toHaveLength(1);
  });

  it('refreshes auth once and drops a read answer on owner_scope_changed', async () => {
    const { host, proxy, applied } = fakeHost();
    const client = proxy();
    host.replies.push(() => ({ status: 409, body: { ok: false, error: { code: 'owner_scope_changed', message: 'Active account changed' } } }));
    await expect(client.invoke(ENTRY, ['parent'])).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
    await vi.waitFor(() => expect(applied).toHaveLength(1));
    expect(host.ipc).toHaveLength(1);
  });

  it('does not let a concurrent write failure mask a same-Host ownerGeneration bump during read reattach', async () => {
    const { host, proxy } = fakeHost();
    host.offered.set(WRITE_ENTRY.channel, WRITE_FP);
    const client = proxy(null);
    await expect(client.invoke(ENTRY, ['warm'])).resolves.toEqual([{ id: 'child' }]);

    host.auth = { dataOwnerId: 'owner-1', ownerGeneration: 2, canEnterApp: true };
    let releaseAuth!: () => void;
    let authStarted!: () => void;
    const authStartedP = new Promise<void>((resolve) => { authStarted = resolve; });
    const authGate = new Promise<void>((resolve) => { releaseAuth = resolve; });
    host.authOnce.push(async () => {
      authStarted();
      await authGate;
      return { status: 200, body: host.auth };
    });

    let failWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => { failWrite = resolve; });
    host.replies.push(
      () => ({ status: 503, body: { error: 'host_stopping' } }),
      async () => {
        await writeGate;
        return { status: 503, body: { error: 'host_stopping' } };
      },
    );

    const readP = client.invoke(ENTRY, ['read']);
    const writeP = client.invoke(WRITE_ENTRY, ['write']);

    await authStartedP;
    failWrite();
    await expect(writeP).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });

    releaseAuth();
    await expect(readP).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
    expect(host.ipc).toHaveLength(3);
  });

  it('does not let a stale write failure clobber a newer Host instance already attached by a concurrent read', async () => {
    const { host, proxy } = fakeHost();
    host.offered.set(WRITE_ENTRY.channel, WRITE_FP);
    const client = proxy(null);
    await expect(client.invoke(ENTRY, ['warm'])).resolves.toEqual([{ id: 'child' }]);

    let failStaleWrite!: () => void;
    const staleWriteGate = new Promise<void>((resolve) => { failStaleWrite = resolve; });
    host.replies.push(
      async () => {
        await staleWriteGate;
        return { status: 409, body: { error: 'host_instance_changed' } };
      },
      () => {
        host.instanceId = 'host-b';
        return { status: 409, body: { error: 'host_instance_changed' } };
      },
      () => ({ status: 200, body: { ok: true, result: [{ id: 'on-b' }] } }),
      () => ({ status: 200, body: { ok: true, result: [{ id: 'still-on-b' }] } }),
    );

    const writeP = client.invoke(WRITE_ENTRY, ['stale-on-a']);
    const readP = client.invoke(ENTRY, ['moves-to-b']);

    await expect(readP).resolves.toEqual([{ id: 'on-b' }]);
    const attachmentsAfterMove = host.counts.attachment;
    const manifestsAfterMove = host.counts.manifest;

    failStaleWrite();
    await expect(writeP).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });

    await expect(client.invoke(ENTRY, ['after-stale-write'])).resolves.toEqual([{ id: 'still-on-b' }]);
    expect(host.counts.attachment).toBe(attachmentsAfterMove);
    expect(host.counts.manifest).toBe(manifestsAfterMove);
    expect(host.ipc.at(-1)!.headers['x-cindy-host-instance']).toBe('host-b');
  });
});

it('formats a structured release refusal using the supplied application language', async () => {
  const { host, proxy } = fakeHost(() => 'App locale precondition');
  host.replies.push(() => ({ status: 409, body: { ok: false, error: {
    code: 'PRECONDITION_FAILED', reason: 'HOST_PROFILE_RELEASE_FAILED', message: '/private/example',
  } } }));
  await expect(proxy().invoke(ENTRY, ['parent'])).rejects.toThrow('[PRECONDITION_FAILED] App locale precondition');
});

describe('registerHostIpcProxies event entries and main-shell sender admission', () => {
  it('forwards ipcKind=event entries in sender order and silently drops untrusted senders', async () => {
    const eventEntry = findHostIpcEntry('ghosts:session-focused')!;
    const mainShellEntry = findHostIpcEntry('ghosts:activate-browser')!;
    const calls: Array<{ channel: string; args: readonly unknown[] }> = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const proxy = {
      invoke: vi.fn(async (entry: HostIpcEntry, args: readonly unknown[]) => {
        if (entry.channel === eventEntry.channel && calls.length === 0) {
          calls.push({ channel: entry.channel, args });
          await firstGate;
          return undefined;
        }
        calls.push({ channel: entry.channel, args });
        return { ok: true };
      }),
      captureEvent: (entry: HostIpcEntry, args: readonly unknown[], document?: Parameters<ReturnType<typeof createHostIpcProxy>['captureEvent']>[2]) => async () => {
        const invoke = () => proxy.invoke(entry, args);
        await (document?.focus ? document.focus.withLegacyOrder(invoke) : invoke());
      },
      invalidate: vi.fn(),
    };
    const handles = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const listeners = new Map<string, (event: unknown, ...args: unknown[]) => void>();
    registerHostIpcProxies({
      ipcMain: {
        removeHandler: (ch) => { handles.delete(ch); },
        handle: (ch, fn) => { handles.set(ch, fn as (event: unknown, ...args: unknown[]) => unknown); },
        removeAllListeners: (ch) => { listeners.delete(ch); },
        on: (ch, fn) => { listeners.set(ch, fn as (event: unknown, ...args: unknown[]) => void); },
      },
      proxy,
      entries: [eventEntry, mainShellEntry],
      admit: {
        'trusted-app-renderer': (event) => {
          if (!(event as unknown as { trusted?: boolean }).trusted) throw new Error('untrusted');
        },
        'trusted-main-shell-renderer': (event) => {
          if (!(event as unknown as { mainShell?: boolean }).mainShell) throw new Error('not main shell');
        },
        'trusted-main-window-main-frame': () => { throw new Error('not the main window'); },
      },
    });

    expect(handles.has(eventEntry.channel)).toBe(false);
    expect(listeners.has(eventEntry.channel)).toBe(true);
    expect(handles.has(mainShellEntry.channel)).toBe(true);

    const sender = new EventEmitter();
    expect(() => listeners.get(eventEntry.channel)!({ trusted: false, sender }, 's-bad')).not.toThrow();
    expect(calls).toHaveLength(0);

    listeners.get(eventEntry.channel)!({ trusted: true, sender }, 's-1');
    listeners.get(eventEntry.channel)!({ trusted: true, sender }, 's-2');
    await vi.waitFor(() => {
      expect(calls).toEqual([{ channel: eventEntry.channel, args: ['s-1'] }]);
    });
    releaseFirst();
    await vi.waitFor(() => {
      expect(calls).toEqual([
        { channel: eventEntry.channel, args: ['s-1'] },
        { channel: eventEntry.channel, args: ['s-2'] },
      ]);
    });

    await expect(handles.get(mainShellEntry.channel)!({ mainShell: false, sender }, 'helper')).rejects.toThrow('not main shell');
    await expect(handles.get(mainShellEntry.channel)!({ mainShell: true, sender }, 'helper')).resolves.toEqual({ ok: true });
  });

  it('records focus locally without registering a second plugin focus dispatcher', async () => {
    const entry = findHostIpcEntry('ghosts:session-focused')!;
    const ipc = new EventEmitter();
    const sender = new EventEmitter();
    const record = vi.fn();
    const dispatch = vi.fn();
    const forwarded = vi.fn(async (..._args: unknown[]) => {});
    const admit = () => {};
    registerHostIpcProxies({
      ipcMain: { handle() {}, removeHandler() {}, on: ipc.on.bind(ipc), removeAllListeners: ipc.removeAllListeners.bind(ipc) },
      proxy: { invoke: vi.fn(), captureEvent: (_entry, args) => () => forwarded(...args), invalidate() {} },
      admit: { 'trusted-app-renderer': admit, 'trusted-main-shell-renderer': admit, 'trusted-main-window-main-frame': admit },
      entries: [entry],
      observeEvent: (_channel, event, [sessionId]) => { record(event.sender, sessionId); },
    });
    registerEmbeddedGhostSessionFocus({
      hostOwnsFocus: true,
      on: ipc.on.bind(ipc),
      admit: () => true,
      record: (window, id) => { record(window, id); return id as string; },
      dispatch,
    });
    expect(ipc.listenerCount(entry.channel)).toBe(1);
    ipc.emit(entry.channel, { sender }, 'focused');
    await Promise.resolve();
    expect(record.mock.calls).toEqual([[sender, 'focused']]);
    expect(forwarded.mock.calls).toEqual([['focused']]);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each(['owner', 'generation', 'connection'] as const)('drops queued focus after %s changes', async (boundary) => {
    const fixture = fakeHost();
    const { host } = fixture;
    const proxy = fixture.proxy();
    const entry = findHostIpcEntry('ghosts:session-focused')!;
    host.offered.set(entry.channel, hostIpcFingerprint(entry));
    let receive!: (...args: unknown[]) => void;
    const sender = new EventEmitter();
    let resolveFirst!: (reply: Reply) => void;
    let firstSent!: () => void;
    let nextSent!: () => void;
    const first = new Promise<void>(resolve => { firstSent = resolve; });
    const next = new Promise<void>(resolve => { nextSent = resolve; });
    const ok = { status: 200, body: { ok: true } };
    host.replies.push(() => new Promise(resolve => { resolveFirst = resolve; firstSent(); }));
    host.replies.push(call => { if (call.body.args[0] === 'current') nextSent(); return ok; });
    host.replies.push(() => { nextSent(); return ok; });
    registerHostIpcProxies({ proxy, entries: [entry],
      admit: { 'trusted-app-renderer': () => {}, 'trusted-main-shell-renderer': () => {}, 'trusted-main-window-main-frame': () => {} },
      ipcMain: { handle: () => {}, removeHandler: () => {}, on: (_channel, listener) => {
        receive = (...args) => listener({ sender } as never, ...args);
      } },
    });
    receive('first');
    await first;
    receive('stale');
    if (boundary === 'connection') proxy.invalidate();
    else fixture.setView({ ...host.auth, ownerGeneration: 2,
      dataOwnerId: boundary === 'owner' ? 'owner-2' : host.auth.dataOwnerId });
    receive('current');
    resolveFirst(ok);
    await next;
    expect(host.ipc.map(call => call.body.args)).toEqual([['first'], ['current']]);
  });

  it('rechecks the received owner after asynchronous focus capability negotiation', async () => {
    const fixture = fakeHost();
    const entry = findHostIpcEntry('ghosts:session-focused')!;
    let manifestRequested!: () => void;
    let release!: (reply: Reply) => void;
    const requested = new Promise<void>(resolve => { manifestRequested = resolve; });
    fixture.host.manifestOnce.push(() => new Promise(resolve => { release = resolve; manifestRequested(); }));
    const send = fixture.proxy().captureEvent(entry, ['stale']);
    const result = send();
    await requested;
    fixture.setView({ ...fixture.host.auth, ownerGeneration: 2 });
    release({ status: 200, body: { protocol: 1, instanceId: fixture.host.instanceId,
      entries: [{ channel: entry.channel, fingerprint: hostIpcFingerprint(entry) }] } });
    await result;
    expect(fixture.host.ipc).toEqual([]);
  });
});

describe('host IPC proxy · background task control on mixed Host versions', () => {
  const channels = ['maker:agent-task:stop', 'maker:pi-subagent:control', 'maker:background-task:output-tail', 'maker:get-workflow-progress'];
  const entries = channels.map((channel) => findHostIpcEntry(channel)!);
  const args = [['s', 't'], [{ sessionId: 's', taskId: 't', action: 'stop' }], ['s', 't'], ['s', 't']];

  it('an older Host without the family gets no request and every channel stays unsupported', async () => {
    const { host, proxy } = fakeHost();
    const client = proxy();
    for (const [index, entry] of entries.entries()) {
      await expect(client.invoke(entry, args[index]!)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    }
    expect(host.ipc).toHaveLength(0);
  });

  it('a mismatched fingerprint is not forwarded, while matching ones forward once with the owner stamp', async () => {
    const { host, proxy } = fakeHost();
    for (const entry of entries) host.offered.set(entry.channel, hostIpcFingerprint(entry));
    host.offered.set(entries[0]!.channel, 'tampered');
    const client = proxy();
    await expect(client.invoke(entries[0]!, args[0]!)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(host.ipc).toHaveLength(0);
    host.replies.push(() => ({ status: 200, body: { ok: true, result: { ok: true, controlled: 1 } } }));
    await expect(client.invoke(entries[1]!, args[1]!)).resolves.toEqual({ ok: true, controlled: 1 });
    expect(host.ipc).toHaveLength(1);
    expect(host.ipc[0]!.headers).toMatchObject({ 'x-cindy-ipc-contract': hostIpcFingerprint(entries[1]!) });
    expect(host.ipc[0]!.body).toEqual({ args: args[1], owner: { dataOwnerId: 'owner-1', ownerGeneration: 1 } });
  });
});

describe('host IPC proxy · chat embedding settings in client mode', () => {
  const channels = ['maker:chat-embedding:get', 'maker:chat-embedding:set', 'maker:chat-embedding:reset'];
  const entries = channels.map((channel) => findHostIpcEntry(channel)!);
  const stamp = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
  const args = [[], [false, stamp], [stamp]];

  it('an older Host without the family gets no request, so the setting is never written locally or remotely', async () => {
    const { host, proxy } = fakeHost();
    const client = proxy();
    for (const [index, entry] of entries.entries()) {
      await expect(client.invoke(entry, args[index]!)).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    }
    expect(host.ipc).toHaveLength(0);
  });

  it('claims all three channels, refuses an untrusted sender before the Host, and forwards a trusted write once', async () => {
    const { host, proxy } = fakeHost();
    for (const entry of entries) host.offered.set(entry.channel, hostIpcFingerprint(entry));
    const handles = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const refuse = () => { throw new Error('not the main window'); };
    const routed = registerHostIpcProxies({
      ipcMain: { removeHandler: (ch) => { handles.delete(ch); }, handle: (ch, fn) => { handles.set(ch, fn as never); } },
      proxy: proxy(), entries,
      admit: {
        'trusted-app-renderer': (event) => { if (!(event as { trusted?: boolean }).trusted) throw new Error('untrusted'); },
        'trusted-main-shell-renderer': refuse, 'trusted-main-window-main-frame': refuse,
      },
    });
    expect([...routed].sort()).toEqual([...channels].sort());
    const sender = Object.assign(new EventEmitter(), { id: 1 });
    await expect(handles.get(channels[1]!)!({ sender, trusted: false }, false, stamp)).rejects.toThrow('untrusted');
    expect(host.ipc).toHaveLength(0);
    const wire = { enabled: false, isCustomized: true, defaultEnabled: false, available: false, configuredEnabled: false };
    host.replies.push(() => ({ status: 200, body: { ok: true, result: wire } }));
    await expect(handles.get(channels[1]!)!({ sender, trusted: true }, false, stamp)).resolves.toEqual(wire);
    expect(host.ipc).toHaveLength(1);
    expect(host.ipc[0]!.headers).toMatchObject({ 'x-cindy-ipc-contract': hostIpcFingerprint(entries[1]!) });
    expect(host.ipc[0]!.body).toEqual({ args: [false, stamp], owner: stamp });
  });
});

it.each([false, true])('drops a breakdown after owner ABA at delivery, reattach=%s', async reattach => {
  const { host, proxy, setView } = fakeHost();
  const entry = findHostIpcEntry('maker:get-context-breakdown')!;
  host.offered.set(entry.channel, hostIpcFingerprint(entry));
  if (reattach) host.replies.push(() => ({ status: 409, body: { error: 'host_instance_changed' } }));
  host.replies.push(() => {
    setView({ ...host.auth, ownerGeneration: host.auth.ownerGeneration + 2 });
    return { status: 200, body: { ok: true, result: null } };
  });
  await expect(proxy().invoke(entry, ['task'])).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
});

it.each([false, true])('drops a breakdown during a pending owner boundary at delivery, reattach=%s', async reattach => {
  const { host, proxy } = fakeHost();
  const entry = findHostIpcEntry('maker:get-context-breakdown')!;
  host.offered.set(entry.channel, hostIpcFingerprint(entry));
  const requested = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Reply>();
  let boundaryPending = false;
  if (reattach) host.replies.push(() => ({ status: 409, body: { error: 'host_instance_changed' } }));
  host.replies.push(() => {
    requested.resolve();
    return reply.promise;
  });
  const result = expect(proxy('host-a', () => boundaryPending).invoke(entry, ['task'])).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
  await requested.promise;
  boundaryPending = true;
  reply.resolve({ status: 200, body: { ok: true, result: null } });
  await result;
});

it('negotiates model-context-limit v2 for remote agentDeviceId targets and rejects legacy Host when agentDeviceId is set', async () => {
  const v1 = findHostIpcEntry('maker:model-context-limit:set')!;
  const v2 = findHostIpcEntry('maker:model-context-limit:set:v2')!;
  const resultPayload = {
    catalogDefault: 200_000,
    catalogMax: 400_000,
    verified: true,
    override: 300_000,
    effective: 300_000,
    isCustomized: true,
    compaction: { pct: 90, isCustomized: false },
  };
  const { host, proxy } = fakeHost();
  host.offered.set(v1.channel, hostIpcFingerprint(v1));
  host.offered.set(v2.channel, hostIpcFingerprint(v2));
  host.replies.push(() => ({ status: 200, body: { ok: true, result: resultPayload } }));
  await expect(proxy().invoke(v1, [{ providerId: 'share:s1', agent: 'claude-code', modelId: 'm1', agentDeviceId: 'dev-host' }, 300_000]))
    .resolves.toEqual(resultPayload);
  expect(host.ipc[0]?.headers[HOST_IPC_CONTRACT_HEADER]).toBe(hostIpcFingerprint(v2));

  const legacy = fakeHost();
  legacy.host.offered.set(v1.channel, hostIpcFingerprint(v1));
  await expect(legacy.proxy().invoke(v1, [{ providerId: 'share:s1', agent: 'claude-code', modelId: 'm1', agentDeviceId: 'dev-host' }, 300_000]))
    .rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  expect(legacy.host.ipc).toHaveLength(0);
  legacy.host.replies.push(() => ({ status: 200, body: { ok: true, result: resultPayload } }));
  await expect(legacy.proxy().invoke(v1, [{ providerId: 'anthropic', agent: 'claude-code', modelId: 'm1' }, 300_000]))
    .resolves.toEqual(resultPayload);
  expect(legacy.host.ipc[0]?.headers[HOST_IPC_CONTRACT_HEADER]).toBe(hostIpcFingerprint(v1));
});

it('negotiates shared-prefs v2 for worktreeMode and fails closed on legacy Host', async () => {
  const getV1 = findHostIpcEntry('maker:hook-control:shared-prefs-get')!;
  const getV2 = findHostIpcEntry('maker:hook-control:shared-prefs-get:v2')!;
  const setV1 = findHostIpcEntry('maker:hook-control:shared-prefs-set')!;
  const setV2 = findHostIpcEntry('maker:hook-control:shared-prefs-set:v2')!;
  const v2Result = {
    prefs: {
      prefs: [{
        workspace: 'p4repo', teamId: null, model: null, effort: null, agentKind: null, permissionMode: null,
        worktreeMode: 'direct',
      }],
    },
  };
  const makeConnectionProxy = (offered: readonly HostIpcEntry[], replyResult: unknown) => {
    const owner = { dataOwnerId: 'owner-1', ownerGeneration: 1, canEnterApp: true };
    const controller = new AbortController();
    const stream = { id: 'stream', instance: 'host-a', owner, signal: controller.signal };
    const ipc: Array<{ channel: string; contract: string | null }> = [];
    const proxy = createHostIpcProxy({
      baseUrl: 'http://127.0.0.1:1', token: 'tok', instanceId: stream.instance,
      readOwner: () => owner, applyAuthState() {}, modelConnection: () => stream,
      fetch: async (url, init) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === '/control/ipc-manifest') {
          return Response.json({
            protocol: 1, instanceId: stream.instance,
            entries: offered.map((entry) => ({ channel: entry.channel, fingerprint: hostIpcFingerprint(entry) })),
          });
        }
        if (pathname.endsWith('document-lifetime')) {
          return Response.json({ ok: true, result: 'ticket' });
        }
        const channel = decodeURIComponent(pathname.slice('/api/ipc/'.length));
        ipc.push({ channel, contract: new Headers(init?.headers).get(HOST_IPC_CONTRACT_HEADER) });
        return Response.json({ ok: true, result: replyResult });
      },
    });
    const doc = { id: 'window', signal: controller.signal };
    return { proxy, doc, ipc, close: () => controller.abort() };
  };

  const current = makeConnectionProxy([getV1, getV2, setV1, setV2], v2Result);
  try {
    await expect(current.proxy.invoke(setV1, [{ workspace: 'p4repo', patch: { worktreeMode: 'direct' } }], current.doc))
      .resolves.toEqual(v2Result);
    await expect(current.proxy.invoke(getV1, [], current.doc)).resolves.toEqual(v2Result);
    expect(current.ipc).toEqual([
      { channel: setV2.channel, contract: hostIpcFingerprint(setV2) },
      { channel: getV2.channel, contract: hostIpcFingerprint(getV2) },
    ]);
  } finally {
    current.close();
  }

  const v1Result = { prefs: { prefs: [] } };
  const legacy = makeConnectionProxy([getV1, setV1], v1Result);
  try {
    await expect(legacy.proxy.invoke(setV1, [{ workspace: 'p4repo', patch: { worktreeMode: 'direct' } }], legacy.doc))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(legacy.ipc).toHaveLength(0);
    await expect(legacy.proxy.invoke(setV1, [{ workspace: 'p4repo', patch: { model: 'm1' } }], legacy.doc))
      .resolves.toEqual(v1Result);
    expect(legacy.ipc).toEqual([{ channel: setV1.channel, contract: hostIpcFingerprint(setV1) }]);
  } finally {
    legacy.close();
  }
});

it('negotiates nav-index v2 when the Host offers it and keeps the old contract on legacy Host', async () => {
  const v1 = findHostIpcEntry('local-db:messages:nav-index')!;
  const v2 = findHostIpcEntry('local-db:messages:nav-index:v2')!;
  const v2Result = {
    entries: [{
      id: 'u-img', sender: { createdAt: '2026-01-01T00:00:00.000Z' }, isOwn: true,
      preview: '', attachmentsOnly: 1, attachmentKind: 'image',
    }],
    hasMore: false, nextCursor: null, clearedAtMs: null,
  };
  const current = fakeHost();
  current.host.offered.set(v1.channel, hostIpcFingerprint(v1));
  current.host.offered.set(v2.channel, hostIpcFingerprint(v2));
  current.host.replies.push(() => ({ status: 200, body: { ok: true, result: v2Result } }));
  await expect(current.proxy().invoke(v1, ['s1'])).resolves.toEqual(v2Result);
  expect(current.host.ipc[0]?.headers[HOST_IPC_CONTRACT_HEADER]).toBe(hostIpcFingerprint(v2));

  const v1Result = {
    entries: [{
      id: 'u-img', sender: { createdAt: '2026-01-01T00:00:00.000Z' }, isOwn: true,
      preview: '', attachmentsOnly: 1,
    }],
    hasMore: false, nextCursor: null, clearedAtMs: null,
  };
  const legacy = fakeHost();
  legacy.host.offered.set(v1.channel, hostIpcFingerprint(v1));
  legacy.host.replies.push(() => ({ status: 200, body: { ok: true, result: v1Result } }));
  await expect(legacy.proxy().invoke(v1, ['s1'])).resolves.toEqual(v1Result);
  expect(legacy.host.ipc[0]?.headers[HOST_IPC_CONTRACT_HEADER]).toBe(hostIpcFingerprint(v1));
});

it('keeps GitHub release sign-in in Desktop while forwarding install, check and update to Host', async () => {
  const installEntry = findHostIpcEntry('ghosts:install-github-release')!;
  const releaseEntry = findHostIpcEntry('ghosts:github-release')!;
  const owner = { dataOwnerId: 'owner-1', ownerGeneration: 1, canEnterApp: true };
  const controller = new AbortController();
  const stream = { id: 'stream-gh', instance: 'host-a', owner, signal: controller.signal };
  const ipc: Array<{ channel: string; contract: string | null; args: unknown[] }> = [];
  const currentRelease = { status: 'current', release: { version: '1.0.0', assetId: 1, sha256: 'a'.repeat(64), size: 100, prerelease: false } };
  const replies = [
    currentRelease,
    { status: 'installed', instanceId: 'local:demo', version: '1.0.0' },
  ];
  const proxy = createHostIpcProxy({
    baseUrl: 'http://127.0.0.1:1', token: 'tok', instanceId: stream.instance,
    readOwner: () => owner, applyAuthState() {}, modelConnection: () => stream,
    fetch: async (url, init) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === '/control/ipc-manifest') {
        return Response.json({
          protocol: 1, instanceId: stream.instance,
          entries: [installEntry, releaseEntry].map((entry) => ({ channel: entry.channel, fingerprint: hostIpcFingerprint(entry) })),
        });
      }
      if (pathname.endsWith('document-lifetime')) {
        return Response.json({ ok: true, result: 'ticket' });
      }
      const channel = decodeURIComponent(pathname.slice('/api/ipc/'.length));
      const body = JSON.parse(String(init?.body ?? '{}')) as { args?: unknown[] };
      ipc.push({ channel, contract: new Headers(init?.headers).get(HOST_IPC_CONTRACT_HEADER), args: body.args ?? [] });
      return Response.json({ ok: true, result: replies.shift() });
    },
  });
  const handles = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const openGithubSignIn = vi.fn(() => true);
  const refuse = () => { throw new Error('unexpected sender tier'); };
  registerHostIpcProxies({
    ipcMain: { removeHandler: (ch) => { handles.delete(ch); }, handle: (ch, fn) => { handles.set(ch, fn as never); } },
    proxy,
    entries: [installEntry, releaseEntry],
    openGithubSignIn,
    admit: {
      'trusted-app-renderer': (event) => { if (!(event as { trusted?: boolean }).trusted) throw new Error('untrusted'); },
      'trusted-main-shell-renderer': refuse,
      'trusted-main-window-main-frame': refuse,
    },
  });

  try {
    const sender = Object.assign(new EventEmitter(), { id: 7 });
    await expect(handles.get(installEntry.channel)!({ sender, trusted: false }, 'sign-in')).rejects.toThrow('untrusted');
    await expect(handles.get(releaseEntry.channel)!({ sender, trusted: false }, 'sign-in', 'local:demo')).rejects.toThrow('untrusted');
    expect(openGithubSignIn).not.toHaveBeenCalled();

    await expect(handles.get(installEntry.channel)!({ sender, trusted: true }, 'sign-in')).resolves.toBe(true);
    await expect(handles.get(releaseEntry.channel)!({ sender, trusted: true }, 'sign-in', 'local:demo')).resolves.toBe(true);
    expect(openGithubSignIn).toHaveBeenCalledTimes(2);
    expect(ipc).toHaveLength(0);

    await expect(handles.get(releaseEntry.channel)!({ sender, trusted: true }, 'check', 'local:demo')).resolves.toEqual(currentRelease);
    await expect(handles.get(installEntry.channel)!({ sender, trusted: true }, 'install', 'https://github.com/acme/demo', 'install:11111111-1111-1111-1111-111111111111'))
      .resolves.toEqual({ status: 'installed', instanceId: 'local:demo', version: '1.0.0' });
    expect(ipc.map(call => ({ channel: call.channel, contract: call.contract }))).toEqual([
      { channel: releaseEntry.channel, contract: hostIpcFingerprint(releaseEntry) },
      { channel: installEntry.channel, contract: hostIpcFingerprint(installEntry) },
    ]);
  } finally {
    controller.abort();
  }
});
