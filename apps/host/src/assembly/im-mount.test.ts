import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import { checkHostIpcArgs, checkHostIpcValue, findHostIpcEntry, HOST_IPC_MANIFEST_PATH, HOST_IPC_PROTOCOL, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createHostDiscord } from '../discord.js';
import { createHostFeishu } from '../feishu.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { imMountFamily } from './im-mount.js';
import { hostAssemblySources } from './wiring/index.js';
import { createSessionControlAdmission } from './wiring/services.js';

test('mounted IM keeps queued writes with the original native document, generation and physical writer', async t => {
  const profileDir = await realpath(await mkdtemp(path.join(tmpdir(), 'im-mount-')));
  const occupancy = await acquireHostAdmission(profileDir, { async verifyRetirement() {}, async fenceDatabases() {} }, true);
  const owner = { dataOwnerId: 'fixture', ownerGeneration: 3 };
  let generation = owner.ownerGeneration;
  let hold = 0;
  const stamp = () => ({ ...owner, ownerGeneration: generation });
  let held = false;
  const lease = occupancy.admission!;
  const admission = { ...lease, assertDeliveryCurrent: lease.assertCurrent, assertCurrent() {
    lease.assertCurrent();
    assert.ok(!held, 'profile held');
  } };
  const session = createSessionControlAdmission(admission, stamp, () => () => {});
  const effects: string[] = [];
  let afterCommit = () => {};
  const transport = {
    profileDir, ownerRoot: profileDir, ownerId: owner.dataOwnerId, isCurrent: () => true,
    assertWritable() { assert.ok(!held, 'profile held'); },
    credentials: { encrypt: (s: string) => s, decrypt: (s: string) => s },
    attach: () => ({ async drain() {}, unregister() {} }), media: {} as never, files: {} as never,
  };
  const discord = createHostDiscord({ ...transport, resolveImageUrl: value => value,
    makeRequest: async () => { throw Error('Unexpected Discord request'); } });
  const feishu = createHostFeishu({ ...transport, createIm: () => ({
    async init() {}, async pause() {}, async dispose() {}, getStatus: () => ({ kind: 'idle' }), getOwnerOpenId: () => null,
    async saveCredentials(_creds: unknown, check: () => void) { check(); effects.push('save'); afterCommit(); return { verdict: 'pending' }; },
    async reconnect(check: () => void) { check(); effects.push('reconnect'); afterCommit(); return { verdict: 'connected' }; },
  }) as never });
  t.after(async () => {
    try { await Promise.all([discord.close(), feishu.close()]); }
    finally { session?.dispose(); occupancy.release(); await rm(profileDir, { recursive: true, force: true }); }
  });
  const wired = {
    profileDir, admission, sessionControlAdmission: session,
    telegram: { discordControl: discord.control, feishuControl: feishu.control },
    taskWriteAdmission: { readOwnerStamp: stamp, isOwnerBoundaryPending: () => false, profileHoldGeneration: () => hold, assertWritable() {} },
  };
  const unused = new Proxy(function () {}, { get: () => unused });
  const sources = hostAssemblySources(new Proxy(wired, { get: (target, key) => Reflect.has(target, key) ? Reflect.get(target, key) : unused }) as never);
  const table = imMountFamily.bind(testAssemblyContext({ personalIm: sources.personalIm }));
  const document = new AbortController();
  const ctx: HostIpcHandlerContext = { owner, caller: 'local', callerDocument: 'settings', signal: document.signal };
  const run = (key: keyof typeof table, args: unknown[] = [], caller = ctx) => Promise.resolve().then(() => table[key](args, caller));
  discord.start();
  feishu.start();
  const access = { channels: [{ guildId: '123', channelId: '456' }] };
  const set = 'discordBot:set-channel-access';
  const save = 'feishuBot:save';
  const creds = [{ appId: 'cli_0000000000000001', appSecret: 'fixture', service: 'feishu' }];
  assert.deepEqual(await run('discordBot:list-channels'), { status: { kind: 'idle' }, guilds: [] });
  const replies: (() => boolean)[] = [];
  const callerWithReply = { ...ctx, registerReplyCheck: (guard: () => boolean) => replies.push(guard) };
  held = true;
  await assert.rejects(run(set, [access]), /profile held/);
  held = false;
  const result = await run(set, [{ get channels() {
    queueMicrotask(() => { held = true; });
    return access.channels;
  } }], callerWithReply);
  assert.equal(held, true);
  assert.equal(replies.length, 1);
  assert.equal(replies[0](), true);
  held = false;
  assert.equal(checkHostIpcValue(findHostIpcEntry(set)!.result, result), null);
  assert.deepEqual(await run('discordBot:get-channel-access'), result);
  const accessWithBots = { channels: access.channels, allowedBotUserIds: ['100000000000000888'] };
  assert.equal(checkHostIpcArgs(findHostIpcEntry(set)!, [accessWithBots]), null);
  const withBotsResult = await run(set, [accessWithBots]);
  assert.equal(checkHostIpcValue(findHostIpcEntry(set)!.result, withBotsResult), null);
  assert.deepEqual(withBotsResult, accessWithBots);
  const readWithBots = await run('discordBot:get-channel-access');
  assert.equal(checkHostIpcValue(findHostIpcEntry('discordBot:get-channel-access')!.result, readWithBots), null);
  assert.deepEqual(readWithBots, accessWithBots);
  const file = path.join(profileDir, 'discord-channel-access.json');
  assert.deepEqual(JSON.parse((await readFile(file)).toString()).allowedBotUserIds, ['100000000000000888']);
  const clearedBots = await run(set, [access]);
  assert.equal(checkHostIpcValue(findHostIpcEntry(set)!.result, clearedBots), null);
  assert.deepEqual(clearedBots, access);
  assert.equal('allowedBotUserIds' in JSON.parse((await readFile(file)).toString()), false);
  const bytes = await readFile(file);
  assert.deepEqual(JSON.parse(bytes.toString()).channels, access.channels);
  afterCommit = () => { held = true; hold++; };
  assert.deepEqual(await run(save, creds, callerWithReply), { verdict: 'pending' });
  assert.equal(replies[1](), true);
  await assert.rejects(run(save, creds), /profile held/);
  held = false;
  assert.deepEqual(await run('feishuBot:reconnect', [], callerWithReply), { verdict: 'connected' });
  assert.equal(replies[2](), true);
  held = false;
  const retiredDocument = new AbortController();
  afterCommit = () => retiredDocument.abort();
  await assert.rejects(run('feishuBot:reconnect', [], { ...ctx, signal: retiredDocument.signal }), { name: 'AbortError' });
  afterCommit = () => {};
  const entry = findHostIpcEntry(save)!;
  const proxy = createHostIpcProxy({
    instanceId: 'fixture', baseUrl: 'http://127.0.0.1', token: 'fixture',
    readOwner: () => ({ ...stamp(), canEnterApp: true }), applyAuthState() {},
    async fetch(url, init) {
      if (String(url).endsWith(HOST_IPC_MANIFEST_PATH))
        return Response.json({ instanceId: 'fixture', protocol: HOST_IPC_PROTOCOL, entries: [{ channel: save, fingerprint: hostIpcFingerprint(entry) }] });
      const { args } = JSON.parse(String(init?.body));
      await run(save, args);
      throw new TypeError('Receipt lost');
    },
  });
  await assert.rejects(proxy.invoke(entry, creds, { id: 'settings', signal: ctx.signal }), { code: 'RESULT_UNKNOWN' });
  assert.deepEqual(effects, ['save', 'reconnect', 'reconnect', 'save']);
  for (const cause of ['document', 'owner', 'hold', 'lease'] as const) {
    const abort = new AbortController();
    const caller = { ...ctx, owner: stamp(), signal: abort.signal };
    const write = table[set]([{ channels: [] }], caller);
    const connect = table[save](creds, caller);
    if (cause === 'document') abort.abort();
    if (cause === 'owner') generation++;
    if (cause === 'hold') hold++;
    if (cause === 'lease') occupancy.release();
    await Promise.all([assert.rejects(Promise.resolve(write)), assert.rejects(Promise.resolve(connect))]);
    assert.deepEqual(await readFile(file), bytes);
  }
  assert.deepEqual(effects, ['save', 'reconnect', 'reconnect', 'save']);
  await assert.rejects(run(set, [access], { ...ctx, callerDocument: undefined }), { code: 'PERMISSION_DENIED' });
});
