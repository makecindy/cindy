import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  HOST_INSTANCE_HEADER, HOST_IPC_CONTRACT_HEADER, HOST_IPC_FAMILIES, checkHostIpcValue, findHostIpcEntry, hostIpcFingerprint,
} from '@cindy/maker-shared/host-ipc-registry';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import {
  botDirectMessages, botDirectMessageThreads, messages, orcaTeams, orcaWorkers, sessions,
} from '../../../desktop/src/main/localDb/schema.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from '../assembly/manifest.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const ownerId = 'wave2-owner';
const around = 'local-db:messages:around';
const navIndex = 'local-db:messages:nav-index';
const recentOutputs = 'local-db:messages:recent-outputs';
const thread = 'maker:bot-direct-message-thread:get';
const branchPref = 'maker:get-new-maker-worktree-branch-pref';
const label = 'maker:worker:project-label';
const families = ['session-reads', 'bot-direct-messages', 'new-maker-preferences', 'orca-members'];
type Reply = { status: number; body: { ok: boolean; result?: unknown; error?: { code: string } } };

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const profileDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-wave2-reads-')));
  cleanup.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  configureUserDataDir(profileDir);
  configureAppDataDir(path.join(profileDir, 'app'));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profileDir, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  setCurrentDbClient(client, ownerId);
  const otherSqlite = new Database(':memory:');
  const otherClient = createDbClientForHandle({ db: otherSqlite, drizzle: drizzle(otherSqlite) });
  cleanup.after(() => {
    clearCurrentDbClient(getCurrentDbClientSnapshot()?.client);
    otherSqlite.close();
    opened.db.close();
  });
  let owner = { dataOwnerId: ownerId, ownerGeneration: 1 };
  const admission = {
    readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false, profileHoldGeneration: () => 0,
    assertWritable() {},
  };
  const memberOrca = { controllerInvoke: (_check: () => void, run: () => unknown) => run() };
  const assembly = testAssemblyContext({ profileDir, runtime: { owner: ownerId }, localDbAdmission: admission,
    assertWritable: admission.assertWritable, memberOrca: () => memberOrca });
  const assembled = assembleHostFamilies(HOST_FAMILY_ASSEMBLY, assembly);
  const mismatches: string[] = [];
  let afterRead: (() => void | Promise<void>) | undefined;
  const bindings = Object.fromEntries(families.flatMap(family => Object.entries(assembled[family] ?? {})).map(([channel, bind]) =>
    [channel, async (args: readonly unknown[], ctx: Parameters<typeof bind>[1]) => {
      const result = await bind(args, ctx);
      const hook = afterRead;
      afterRead = undefined;
      await hook?.();
      return result;
    }]));
  const entries = families.flatMap(family => HOST_IPC_FAMILIES[family] ?? []);
  const route = createHostIpcRoute({
    ...admission, instanceId: 'wave2', entries, bindings, captureReplyScope: createHostReplyScopes(assembly),
    log(event) { if (event.outcome === 'result_mismatch') mismatches.push(event.channel); },
  });
  cleanup.after(() => assert.deepEqual(mismatches, []));
  const invoke = async (channel: string, ...args: unknown[]): Promise<Reply> => {
    const entry = entries.find(item => item.channel === channel)!;
    const routed = await route.handle({ channel, caller: 'local-api:wave2', trustedNativeClient: true,
      headers: { [HOST_INSTANCE_HEADER]: 'wave2', [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry) },
      body: { args, owner: { ...owner } } }) as Reply & { prepareReply?: () => Promise<() => Reply> };
    return routed.prepareReply ? (await routed.prepareReply())() : routed;
  };
  return {
    profileDir, db: client.drizzle, invoke,
    afterRead: (hook: () => void | Promise<void>) => { afterRead = hook; },
    replaceDb: (userId = ownerId) => setCurrentDbClient(otherClient, userId),
    restoreDb: () => setCurrentDbClient(client, ownerId),
    advanceOwnerGeneration: () => { owner = { ...owner, ownerGeneration: owner.ownerGeneration + 1 }; },
    switchOwner: (dataOwnerId: string) => { owner = { dataOwnerId, ownerGeneration: owner.ownerGeneration + 1 }; },
  };
}

const ok = (reply: Reply) => {
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  return reply.body.result;
};
const code = (reply: Reply) => [reply.status, reply.body.error?.code];

async function assertOwnerBoundary(h: Awaited<ReturnType<typeof fixture>>, channel: string, args: unknown[], refused: string) {
  h.replaceDb('another-owner');
  assert.equal(code(await h.invoke(channel, ...args))[1], refused, `${channel} read another account's database`);
  h.restoreDb();
  h.switchOwner('owner-b');
  assert.equal(code(await h.invoke(channel, ...args))[1], refused, `${channel} served owner A's database to owner B`);
  h.switchOwner(ownerId);
  h.afterRead(() => h.replaceDb());
  assert.equal(code(await h.invoke(channel, ...args))[1], 'owner_scope_changed', `${channel} replied after a database swap`);
  h.restoreDb();
  h.afterRead(h.advanceOwnerGeneration);
  assert.deepEqual(code(await h.invoke(channel, ...args)), [409, 'owner_scope_changed'], `${channel} replied to a stale owner`);
}

test('messages:around reads the visible window from the owner database and stops at the owner boundary', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  h.db.insert(sessions).values({ id: 's1', workingDir: h.profileDir, createdAt: 1, updatedAt: 1, clearedAt: 150 }).run();
  const row = (id: string, createdAt: number, extra = {}) =>
    ({ id, clientId: `c-${id}`, sessionId: 's1', role: 'user' as const, content: JSON.stringify(id), createdAt, ...extra });
  h.db.insert(messages).values([row('cleared', 100), row('a', 200), row('b', 300), row('rewound', 350, { rewindAt: 400 }),
    row('c', 400), row('d', 500)]).run();
  const read = ok(await h.invoke(around, 's1', 'b', { radius: 1 })) as Array<{ id: string; rowid: number }>;
  assert.deepEqual(read.map(item => item.id), ['a', 'b', 'c']);
  assert.ok(read.every(item => typeof item.rowid === 'number'));
  assert.match(checkHostIpcValue(findHostIpcEntry(around)!.result, [{ ...read[0], rowid: undefined }]) ?? '', /rowid/);
  assert.deepEqual((ok(await h.invoke(around, 's1', 'a')) as Array<{ id: string }>).map(item => item.id), ['a', 'b', 'c', 'd']);
  assert.deepEqual(code(await h.invoke(around, 's1', 'cleared')), [404, 'NOT_FOUND']);
  assert.deepEqual(code(await h.invoke(around, 'missing', 'a')), [404, 'NOT_FOUND']);
  assert.deepEqual(code(await h.invoke(around, ' ', 'a')), [400, 'INVALID_PARAMS']);
  assert.deepEqual(code(await h.invoke(around, 's1', 'a', { radius: 'all' })), [400, 'INVALID_PARAMS']);
  const shot = path.join(h.profileDir, 'old shot.png');
  fs.writeFileSync(shot, Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4b90000000049454e44ae426082', 'hex'));
  const legacy = JSON.stringify(`![shot](${encodeURI(shot)})`);
  h.db.insert(messages).values(row('img', 600, { role: 'assistant', content: legacy })).run();
  const files = () => fs.readdirSync(h.profileDir, { recursive: true }).map(String).filter(name => !/\.(?:db|sqlite)(?:-wal|-shm)?$/.test(name)).sort();
  const before = files();
  const withImage = ok(await h.invoke(around, 's1', 'img', { radius: 1 })) as Array<{ id: string; content: unknown }>;
  assert.deepEqual(withImage.map(item => item.id), ['d', 'img']);
  assert.equal(JSON.stringify(withImage[1].content), legacy);
  assert.equal(h.db.select({ content: messages.content }).from(messages).where(eq(messages.id, 'img')).get()?.content, legacy);
  assert.deepEqual(files(), before);
  await assertOwnerBoundary(h, around, ['s1', 'b'], 'PRECONDITION_FAILED');
});

test('messages:nav-index reads paginated nav index from the owner database and stops at the owner boundary', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  h.db.insert(sessions).values({ id: 's-nav', workingDir: h.profileDir, createdAt: 1, updatedAt: 1, clearedAt: 150 }).run();
  const row = (id: string, createdAt: number, extra: Partial<typeof messages.$inferInsert> = {}) =>
    ({ id, clientId: `c-${id}`, sessionId: 's-nav', role: 'user' as const, content: JSON.stringify(`prompt ${id}`), createdAt, ...extra });
  h.db.insert(messages).values([
    row('cleared', 100),
    row('u1', 200),
    row('a1-sealed-empty', 210, { role: 'assistant', content: JSON.stringify(''), agentMeta: JSON.stringify({ turnCompleted: true }) }),
    row('a1-late-unsealed', 220, { role: 'assistant', content: JSON.stringify('should not leak after empty seal') }),
    row('rewound', 250, { rewindAt: 260 }),
    row('ask1', 300, {
      role: 'ask_user',
      content: JSON.stringify({
        status: 'answered',
        requestId: 'req-nav-1',
        questions: [{ id: 'q1', question: 'Env?' }],
        answers: { q1: 'Staging' },
      }),
    }),
    row('a-ask1', 310, { role: 'assistant', content: JSON.stringify('Deploying staging'), agentMeta: JSON.stringify({ turnCompleted: true }) }),
    row('u2', 400),
    row('a2', 410, { role: 'assistant', content: JSON.stringify('Reply two'), agentMeta: JSON.stringify({ turnCompleted: true }) }),
  ]).run();

  const page1 = ok(await h.invoke(navIndex, 's-nav', { limit: 2 })) as {
    entries: Array<{ id: string; preview: string; answerExcerpt?: string }>;
    hasMore: boolean;
    nextCursor: { createdAt: number; rowid: number } | null;
    clearedAtMs: number | null;
  };
  assert.equal(page1.clearedAtMs, 150);
  assert.equal(page1.hasMore, true);
  assert.ok(page1.nextCursor !== null);
  assert.deepEqual(
    page1.entries.map(e => [e.id, e.preview, e.answerExcerpt]),
    [
      ['c-ask1', 'Staging', 'Deploying staging'],
      ['c-u2', 'prompt u2', 'Reply two'],
    ],
  );

  const page2 = ok(await h.invoke(navIndex, 's-nav', {
    limit: 2,
    before: page1.nextCursor,
    clearedAtMs: page1.clearedAtMs,
  })) as typeof page1;
  assert.equal(page2.hasMore, false);
  assert.equal(page2.nextCursor, null);
  assert.deepEqual(
    page2.entries.map(e => [e.id, e.preview, e.answerExcerpt]),
    [['c-u1', 'prompt u1', undefined]],
  );

  h.db.insert(messages).values([
    row('img-only', 500, { content: JSON.stringify({ text: '', images: [{ mediaId: 'img-1' }], files: [] }) }),
    row('file-only', 510, { content: JSON.stringify({ text: '', images: [], files: [{ name: 'notes.pdf', path: '/tmp/notes.pdf' }] }) }),
  ]).run();
  const legacyPage = ok(await h.invoke(navIndex, 's-nav', { limit: 10 })) as { entries: Array<Record<string, unknown>> };
  const v2Page = ok(await h.invoke(`${navIndex}:v2`, 's-nav', { limit: 10 })) as { entries: Array<Record<string, unknown>> };
  const byId = (page: typeof legacyPage, id: string) => page.entries.find(entry => entry.id === id)!;
  assert.equal(byId(legacyPage, 'c-img-only').attachmentKind, undefined);
  assert.equal(byId(legacyPage, 'c-file-only').attachmentKind, undefined);
  assert.equal(byId(v2Page, 'c-img-only').attachmentKind, 'image');
  assert.equal(byId(v2Page, 'c-file-only').attachmentKind, 'file');
  assert.equal(checkHostIpcValue(findHostIpcEntry(navIndex)!.result, legacyPage), null);
  assert.equal(checkHostIpcValue(findHostIpcEntry(`${navIndex}:v2`)!.result, v2Page), null);

  const emptyMissing = ok(await h.invoke(navIndex, 'missing-session')) as typeof page1;
  assert.deepEqual(emptyMissing, { entries: [], hasMore: false, nextCursor: null, clearedAtMs: null });
  assert.deepEqual(code(await h.invoke(navIndex, ' ')), [400, 'INVALID_PARAMS']);
  assert.deepEqual(code(await h.invoke(navIndex, 's-nav', { limit: 0 })), [400, 'INVALID_PARAMS']);
  assert.deepEqual(code(await h.invoke(navIndex, 's-nav', { limit: 501 })), [400, 'INVALID_PARAMS']);
  await assertOwnerBoundary(h, navIndex, ['s-nav', { limit: 2 }], 'PRECONDITION_FAILED');
});

test('messages:recent-outputs lists files made by local tasks from the owner database and stops at the owner boundary', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  const file = path.join(h.profileDir, 'harvest.csv');
  fs.writeFileSync(file, 'a');
  h.db.insert(sessions).values({ id: 's-out', title: 'Harvest', workingDir: h.profileDir, createdAt: 1, updatedAt: 1 }).run();
  const row = (id: string, role: 'user' | 'tool_use' | 'tool_result', content: unknown, createdAt: number, toolUseId?: string) =>
    ({ id, clientId: `c-${id}`, sessionId: 's-out', role, content: JSON.stringify(content), createdAt, toolUseId });
  h.db.insert(messages).values([
    row('ask', 'user', 'Count the harvest', 100),
    row('use', 'tool_use', { toolName: 'Write', toolUseId: 'call', input: { file_path: 'harvest.csv', content: 'a' } }, 110, 'call'),
    row('result', 'tool_result', 'done', 120, 'call'),
  ]).run();

  const page = ok(await h.invoke(recentOutputs)) as { items: Array<Record<string, unknown>>; nextCursor: unknown };
  assert.equal(page.nextCursor, null);
  assert.deepEqual(page.items, [{
    key: page.items[0]!.key, path: file, name: 'harvest.csv', createdAt: 110, missing: false, delivered: false,
    sessionId: 's-out', sessionTitle: 'Harvest', anchor: { messageId: 'ask', messageClientId: 'c-ask' },
  }]);
  assert.deepEqual((ok(await h.invoke(recentOutputs, { query: 'poster' })) as typeof page).items, []);
  assert.deepEqual(code(await h.invoke(recentOutputs, { limit: 0 })), [400, 'INVALID_PARAMS']);
  await assertOwnerBoundary(h, recentOutputs, [{ limit: 2 }], 'PRECONDITION_FAILED');
});

test('a buddy thread is served only to one of its two buddies and only from the owner database', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  const now = Date.now();
  h.db.insert(botDirectMessageThreads).values({ id: 't1', botAId: 'bot-a', botBId: 'bot-b', maxMessages: 20,
    expiresAt: now + 60_000, createdAt: now, updatedAt: now }).run();
  h.db.insert(botDirectMessages).values([
    { id: 'm1', threadId: 't1', sequence: 1, senderBotId: 'bot-a', recipientBotId: 'bot-b', senderName: 'Ada',
      recipientName: 'Bo', deliveryStatus: 'delivered', content: 'hi', createdAt: now },
    { id: 'm2', threadId: 't1', sequence: 2, senderBotId: 'bot-b', recipientBotId: 'bot-a', deliveryStatus: 'pending',
      content: 'queued', createdAt: now },
  ]).run();
  const seen = ok(await h.invoke(thread, 't1', 'bot-b')) as { ok: true; thread: Record<string, unknown> };
  assert.equal(seen.ok, true);
  assert.deepEqual([seen.thread.botAName, seen.thread.botBName, seen.thread.status, seen.thread.messageCount],
    ['Ada', 'Bo', 'active', 1]);
  assert.deepEqual((seen.thread.messages as Array<{ content: string }>).map(item => item.content), ['hi']);
  assert.notEqual(checkHostIpcValue(findHostIpcEntry(thread)!.result, { ok: true, thread: { id: seen.thread.id } }), null);
  assert.deepEqual(ok(await h.invoke(thread, 't1', 'bot-c')), { ok: false, errorCode: 'NOT_FOUND', message: '找不到这条伙伴对话' });
  assert.equal((ok(await h.invoke(thread, 'missing', 'bot-a')) as { errorCode: string }).errorCode, 'NOT_FOUND');
  assert.deepEqual(code(await h.invoke(thread, '', 'bot-a')), [400, 'INVALID_PARAMS']);
  assert.deepEqual(code(await h.invoke(thread, 't1', 'x'.repeat(129))), [400, 'INVALID_PARAMS']);
  await assertOwnerBoundary(h, thread, ['t1', 'bot-a'], 'PRECONDITION_FAILED');
});

test('the worktree branch preference is a key lookup that never touches the repository path', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  const real = path.join(h.profileDir, 'real-repo');
  const link = path.join(h.profileDir, 'linked-repo');
  fs.mkdirSync(real);
  fs.symlinkSync(real, link);
  const missing = path.join(h.profileDir, 'never-created', 'repo');
  const preferences = { [missing]: { baseRepo: missing, sourceBranch: 'main', revision: 2 },
    [real]: { baseRepo: real, sourceBranch: 'dev', revision: 1 } };
  fs.writeFileSync(path.join(h.profileDir, 'new-maker-worktree-branch-preferences.json'), JSON.stringify({ preferences }));
  assert.deepEqual(ok(await h.invoke(branchPref, { baseRepo: `  ${missing}/ ` })), preferences[missing]);
  assert.equal(fs.existsSync(missing), false);
  assert.equal(ok(await h.invoke(branchPref, { baseRepo: link })), null, 'a symlink is looked up by its own path');
  for (const baseRepo of ['relative/repo', `${real}\0x`, '/' + 'x'.repeat(4096), '   ']) {
    assert.deepEqual(code(await h.invoke(branchPref, { baseRepo })), [400, 'INVALID_PARAMS'], baseRepo.slice(0, 20));
  }
  assert.deepEqual(code(await h.invoke(branchPref, { baseRepo: real, extra: 1 })), [400, 'INVALID_PARAMS']);
  h.afterRead(() => h.switchOwner('another-owner'));
  assert.deepEqual(code(await h.invoke(branchPref, { baseRepo: real })), [409, 'owner_scope_changed']);
  h.afterRead(h.advanceOwnerGeneration);
  assert.deepEqual(code(await h.invoke(branchPref, { baseRepo: real })), [409, 'owner_scope_changed']);
});

test('a Worker project label follows the captured root and refuses a symlinked or swapped directory', { timeout: 60_000 }, async t => {
  const h = await fixture(t);
  const repo = path.join(h.profileDir, 'project');
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-wave2-outside-')));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  for (const dir of [repo, outside]) execFileSync('git', ['init', '-q', dir]);
  const link = path.join(h.profileDir, 'project-link');
  fs.symlinkSync(outside, link);
  const session = (id: string, extra: Partial<typeof sessions.$inferInsert>) =>
    ({ id, workingDir: repo, createdAt: 1, updatedAt: 1, ...extra });
  h.db.insert(sessions).values([
    session('lead', { orcaRole: 'lead' }), session('worker', { orcaRole: 'worker' }),
    session('linked', { orcaRole: 'worker', workingDir: link }),
    session('gone', { orcaRole: 'worker', workingDir: path.join(h.profileDir, 'gone') }),
    session('loner', { orcaRole: 'worker' }), session('plain', {}),
  ]).run();
  h.db.insert(orcaTeams).values({ id: 'team', leadSessionId: 'lead', createdAt: 1, updatedAt: 1 }).run();
  h.db.insert(orcaWorkers).values(['worker', 'linked', 'gone'].map(id =>
    ({ id: `w-${id}`, teamId: 'team', sessionId: id, label: id, createdAt: 1, updatedAt: 1 }))).run();

  const project = ok(await h.invoke(label, 'worker')) as { name: string; path: string };
  assert.deepEqual({ ...project, path: path.normalize(project.path) }, { name: 'project', path: repo });
  assert.deepEqual(ok(await h.invoke(label, 'gone')), { name: 'gone', path: path.join(h.profileDir, 'gone') });
  assert.equal(ok(await h.invoke(label, 'loner')), null);
  assert.equal(ok(await h.invoke(label, 'plain')), null);
  assert.deepEqual(code(await h.invoke(label, 'missing')), [400, 'INVALID_PARAMS']);
  assert.deepEqual(code(await h.invoke(label, '')), [400, 'INVALID_PARAMS']);

  const linked = await h.invoke(label, 'linked');
  assert.equal(linked.body.error?.code, 'PERMISSION_DENIED');
  assert.ok(!JSON.stringify(linked.body).includes(outside), 'the symlink target must not leak');

  h.afterRead(() => {
    fs.renameSync(repo, `${repo}-moved`);
    fs.symlinkSync(outside, repo);
  });
  const swapped = await h.invoke(label, 'worker');
  assert.equal(swapped.body.error?.code, 'PERMISSION_DENIED', 'a directory swapped for a symlink after the read is refused');
  assert.ok(!JSON.stringify(swapped.body).includes(outside));
  fs.rmSync(repo);
  fs.renameSync(`${repo}-moved`, repo);

  await assertOwnerBoundary(h, label, ['worker'], 'OWNER_CHANGED');
});
