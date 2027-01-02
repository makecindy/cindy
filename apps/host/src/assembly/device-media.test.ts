import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import WebSocket from 'ws';
import { buildAttachmentOssRef, DeviceLinkClient, DL_MEDIA_FETCH_CHANNEL as channel, PROTOCOL_VERSION, sharedTaskGuestPeer } from '@cindy/device-link';
import { beginAppSessionBoundary, commitVolatileAppSession, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { withAgentNetMediaTarget } from '../../../desktop/src/main/device-link/agentNetMediaRouting.js';
import { readDeviceLinkInvokeSourceDevice, runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createRemoteControlAccess } from '../../../desktop/src/main/device-link/remoteControlAccessCore.js';
import { setSharedTaskDispatchHost } from '../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import { createImageCacheStore } from '../../../desktop/src/main/imageCacheStore.js';
import { adoptStagedInboundFiles, stageInboundFile } from '../../../desktop/src/main/im/shared/inboundFileStaging.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { messageCreateToRow } from '../../../desktop/src/main/localDb/mapper.js';
import { botProfiles, botSessionLinks, mediaBlobs, mediaRefs, messages, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { botGroupAttachmentsPath, botGroupFolderPath } from '../../../desktop/src/main/maker-ipc/botGroupWorkDir.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { getSharp } from '../../../desktop/src/main/utils/lazySharp.js';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { clearHostComposerDraftForLifecycle, configureHostComposerDraftAttachmentDownloader, mutateHostComposerDraft,
  resetHostComposerDraftsCacheForTest } from '../agent/composer-drafts.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostDeviceLink } from '../device-link.js';
import { hostBlobStore } from '../media-store.js';
import { resolveHostRegion } from '../profile-path.mjs';
import { startClassicDeviceLinkRelay } from '../test-support/classic-device-link-relay.mjs';
import { assembleDeviceMedia, wireDeviceMediaSource } from './device-media.js';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'device-media-')));
const home = path.join(base, 'home');
process.env.HOME = process.env.USERPROFILE = home;
process.once('exit', () => fs.rmSync(base, { recursive: true, force: true }));

const guestPeer = sharedTaskGuestPeer('shared', 'member', 'guest');
const byPath = (file: string, scheme = 'xdt-file') => `${scheme}://open?path=${encodeURIComponent(file)}`;
const denied = /PERMISSION_DENIED|敏感目录/;
type Reply = { ossKey: string; size: number; mimeType: string; version?: string; inlineBase64?: string; transferRequired?: boolean;
  supportsFileExport?: boolean; transferId?: string };

function openAccount(t: TestContext, root: string, id: string, rows: Record<string, unknown>[]) {
  configureHostOwner({ userDataDir: root, ownerId: id });
  fs.mkdirSync(ownerScopedUserDataPath(), { recursive: true });
  const sql = new Database(':memory:');
  sql.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (const table of [sessions, messages, mediaBlobs, mediaRefs, botProfiles, botSessionLinks])
    sql.exec(`CREATE TABLE ${getTableName(table)} (${Object.values(getTableColumns(table)).map(c => `${c.name} ${c.getSQLType()}`).join(',')})`);
  const insert = (table: string, row: Record<string, unknown>) =>
    sql.prepare(`INSERT INTO ${table} (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row));
  for (const row of rows) insert('sessions', { status: 'idle', source: 'desktop', ...row, working_dir: normalizeWorkingDirForStorage(row.working_dir as string) });
  const db = createDbClientForHandle({ db: sql, drizzle: drizzle(sql) as never });
  t.after(() => sql.close());
  return { insert, db, signIn() { configureHostOwner({ userDataDir: root, ownerId: id }); setCurrentDbClient(db, id); } };
}

async function setup(t: TestContext, linkedProfile = false) {
  const root = fs.mkdtempSync(path.join(base, 'case-'));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  if (linkedProfile) {
    fs.mkdirSync(path.dirname(profile));
    fs.mkdirSync(path.join(root, 'original'));
    fs.symlinkSync(path.join(root, 'original'), profile, 'junction');
  }
  const dirs = { repo: path.join(root, 'repo'), other: path.join(root, 'other'), companion: path.join(root, 'team', 'companion'),
    plain: path.join(root, 'plain'), chat: ownerScopedPath(profile, 'A', 'dialogues', '2026-12-27', 'chat'), ssh: path.join(home, '.ssh') };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
  for (const dir of [...Object.values(dirs), profile]) fs.writeFileSync(path.join(dir, 'note.txt'), 'note of ' + path.basename(dir));
  configureAppDataDir(root);
  const a = openAccount(t, profile, 'A', [{ id: 'task', working_dir: dirs.repo }, { id: 'second', working_dir: dirs.other },
    { id: 'chat', working_dir: dirs.chat }, { id: 'hidden', working_dir: dirs.companion, source: 'bot' },
    { id: 'remote', working_dir: '/srv/project', remote_host_id: 'ssh-1' }]);
  const b = openAccount(t, profile, 'B', []);
  a.signIn();
  t.after(() => { clearCurrentDbClient(); commitVolatileAppSession('signed-out', null, true); setSharedTaskDispatchHost(null); });

  const picture = await getSharp()({ create: { width: 1600, height: 900, channels: 3, background: '#336699' } }).png().toBuffer();
  const blob = await hostBlobStore.writeBlob({ buffer: picture, mimeType: 'image/png' });
  a.insert('media_blobs', { hash: blob.hash, ext: '.png', mime_type: 'image/png', bytes: picture.length, is_cache: 0, created_at: 1, last_access_at: 1 });
  a.insert('media_refs', { id: 'ref', hash: blob.hash, ref_kind: 'message', ref_id: 'm1', origin_session_id: 'task', created_at: 1 });
  const pdf = Buffer.from('%PDF-1.4 report');
  const attachment = path.join(dirs.repo, 'report.pdf');
  fs.writeFileSync(attachment, pdf);
  const images = createImageCacheStore(() => profile);
  const { url: attached } = await images.copyFromPath({ sessionId: 'task', sourcePath: attachment, originalName: 'report.pdf' });
  const media = (kind: string, name: string) => {
    const file = path.join(profile, 'cc-agent', ...kind.split('/'), name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'bytes of ' + name);
    return file;
  };
  const videoFile = media('lizi-art-media/videos', 'clip.mp4');
  const unseenFile = media('lizi-art-media/videos', 'unseen.mp4');
  media('feishu-media/images', 'seen.png');
  const video = 'xdt-video://lizi-art-media-videos/clip.mp4';
  const seen = 'xdt-image://feishu-media-images/seen.png';
  const say = (sessionId: string, content: string, role = 'assistant') =>
    a.insert('messages', { id: `${sessionId}-${content.length}-${role}`, session_id: sessionId, role, content, created_at: 2 });
  say('task', `![result](${video}) and ${seen}`);
  const large = path.join(dirs.repo, 'large.bin');
  fs.writeFileSync(large, Buffer.alloc(300_000, 'large file '));
  return { ...dirs, root, profile, a, b, say, picture, pdf, attached, attachedFile: images.resolveSafe(attached).absPath, attachment, video, videoFile, unseenFile, seen,
    blob: blob.url, blobFile: hostBlobStore.resolveSafe(blob.url).absPath, large };
}
type World = Awaited<ReturnType<typeof setup>>;

async function cloud(t: TestContext) {
  const state = { bodies: new Map<string, Buffer>(), requests: [] as Record<string, unknown>[], removed: [] as string[], onPut: async () => {}, onBytes: () => {} };
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of request) { chunks.push(chunk); state.onBytes(); }
    } catch { return; }
    await state.onPut();
    state.bodies.set(request.url!.slice(1), Buffer.concat(chunks));
    response.writeHead(200).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const { port } = server.address() as { port: number };
  const serverApi = async (_path: string, { method, body, baseUrl }: { method: string; body: Record<string, unknown>; baseUrl: string }) => {
    assert.match(baseUrl, /^https:/);
    if (method === 'DELETE') { state.removed.push(String(body.key)); return { deleted: true }; }
    const key = 'object-' + state.requests.push(body);
    return { key, putUrl: `http://127.0.0.1:${port}/${key}`, expiresAt: '' };
  };
  return { account: { realm: resolveHostRegion() }, serverApi, state };
}

async function routed(t: TestContext, w: World) {
  const { state, ...source } = await cloud(t);
  const settings = { remoteControlEnabled: true, revokedControllers: [] as string[], controllerRevocationVersions: {} as Record<string, number>, value: {} as object };
  const hostWriteRefusal = () => null;
  wireDeviceMediaSource({ hostWriteRefusal, ...source } as never);
  const fetch = assembleDeviceMedia({ profileDir: w.profile, hostWriteRefusal,
    access: createRemoteControlAccess({ readDeviceLinkSettings: () => settings } as never),
    inspectDeviceLinkSettings: () => ({ status: 'ready', value: settings.value }) as never });
  const guest = { live: true, sessionId: 'task' };
  const phone = (request: object, peer = 'phone') => withAgentNetMediaTarget(peer, () => fetch(request)) as Promise<Reply>;
  const visitor = (request: object) => {
    const capture = { author: { sharedTaskId: 'shared', memberId: 'member', sessionId: guest.sessionId, accountId: 'other', displayName: 'Guest' },
      isCurrent: () => guest.live, authorize: (permission: string) => guest.live && permission === 'attachment.read' };
    return runDeviceLinkInvokeContext({ controllerDeviceId: guestPeer, channel, sharedTask: capture } as never, () => phone(request, guestPeer));
  };
  return { phone, visitor, guest, settings, state };
}

const inline = (reply: Reply) => Buffer.from(reply.inlineBase64 ?? '', 'base64').toString();

async function stageText(t: TestContext) {
  const name = 'notes.txt';
  const text = 'A note from the phone.\n';
  const mimeType = 'text/plain';
  t.after(resetHostComposerDraftsCacheForTest);
  configureHostComposerDraftAttachmentDownloader(async (_key, destination) => fs.promises.writeFile(destination, text));
  const remoteRef = buildAttachmentOssRef({ ossKey: 'cindy/device-link/att/notes.txt', originalName: name, mimeType });
  const result = await mutateHostComposerDraft({
    op: 'addAttachment', sessionKey: 'task',
    attachment: { id: 'note', name, category: 'text', size: text.length, ext: '.txt', mimeType, remoteRef },
  }, { caller: 'remote', sourceDeviceId: 'phone' });
  assert.ok(result.attachment?.stagedPath);
  const file = { name: result.attachment.name, path: result.attachment.stagedPath };
  const content = JSON.stringify({ text: '', images: [], files: [file] });
  const sourceDevice = runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', controllerPlatform: 'android',
    channel: 'maker:input:enqueue' }, readDeviceLinkInvokeSourceDevice);
  assert.equal(sourceDevice?.platform, 'mobile');
  return { file, text, content, sourceDevice };
}

test('a phone can reopen a sent draft attachment from history, but a draft or a mention grants no access', async t => {
  const w = await setup(t);
  const { phone, visitor, state } = await routed(t, w);
  const { file, text, content, sourceDevice } = await stageText(t);
  const request = { url: byPath(file.path), prepareOnly: true };
  await assert.rejects(phone(request), denied);
  w.say('task', JSON.stringify({ text: content, files: [] }), 'user');
  w.say('task', content, 'user');
  w.say('task', content);
  await assert.rejects(phone(request), denied);
  const row = messageCreateToRow('sent', 'task', { clientId: 'send', role: 'user', content, agentMeta: { sourceDevice } }, 3);
  await w.a.db.drizzle.insert(messages).values(row).run();
  await clearHostComposerDraftForLifecycle('task', 'sent');
  resetHostComposerDraftsCacheForTest();
  const [saved] = await w.a.db.query<{ content: string }>("SELECT content FROM messages WHERE id = 'sent'");
  const [reopened] = JSON.parse(saved.content).files;
  assert.deepEqual(reopened, file);
  assert.equal(reopened.name, 'notes.txt');
  for (const skipCache of [false, true]) {
    assert.equal(inline(await phone({ url: byPath(reopened.path), prepareOnly: true, skipCache })), text);
  }
  await assert.rejects(visitor(request), denied);
  await assert.rejects(phone(request, guestPeer), denied);
  const finish = beginAppSessionBoundary();
  try {
    await assert.rejects(phone(request), denied);
  } finally {
    finish();
  }
  w.b.signIn();
  w.b.insert('sessions', { id: 'task', source: 'desktop', working_dir: w.repo });
  await w.b.db.drizzle.insert(messages).values(row).run();
  await assert.rejects(phone(request), denied);
  w.a.signIn();
  assert.equal(inline(await phone(request)), text);
  await w.a.db.drizzle.update(messages).set({ rewindAt: 4 }).run();
  await assert.rejects(phone(request), denied);
  assert.equal(state.requests.length, 0);
});

test('only the exact device attachment in visible local history can be read and its directory cannot redirect it', async t => {
  const w = await setup(t);
  const { phone } = await routed(t, w);
  const { file, content, sourceDevice } = await stageText(t);
  const read = () => phone({ url: byPath(file.path), prepareOnly: true });
  const send = (sessionId: string, body = content, agentMeta = JSON.stringify({ sourceDevice })) =>
    w.a.insert('messages', { session_id: sessionId, role: 'user', content: body, agent_meta: agentMeta, created_at: 3 });
  send('hidden');
  send('remote');
  send('missing');
  send('task', content, '{');
  send('task', content, JSON.stringify({ sourceDevice, sourcePlugin: { pluginId: 'mcp-app:example' } }));
  send('task', content, JSON.stringify({ sourceDevice, sharedTaskAuthor: { memberId: 'visitor' } }));
  send('task', JSON.stringify({ text: file.path, files: [{ name: file.name, path: file.path + '.bak' }] }));
  w.a.insert('sessions', { id: 'cleared', source: 'desktop', cleared_at: 3 });
  send('cleared');
  await assert.rejects(read(), denied);
  send('task');
  const link = path.join(w.repo, 'second-name');
  fs.linkSync(file.path, link);
  await assert.rejects(read(), denied);
  fs.unlinkSync(link);
  const drafts = path.dirname(file.path);
  fs.renameSync(drafts, drafts + '-original');
  fs.symlinkSync(w.plain, drafts, 'junction');
  fs.writeFileSync(file.path, 'redirected');
  await assert.rejects(read(), denied);
});

test('a sent file follows a startup-approved profile link but not a replacement target', async t => {
  const w = await setup(t, true);
  const { phone } = await routed(t, w);
  const { file, text, content, sourceDevice } = await stageText(t);
  w.a.insert('messages', { session_id: 'task', role: 'user', content, agent_meta: JSON.stringify({ sourceDevice }), created_at: 3 });
  await clearHostComposerDraftForLifecycle('task', 'sent');
  const read = () => phone({ url: byPath(file.path), prepareOnly: true });
  assert.equal(inline(await read()), text);
  fs.unlinkSync(w.profile);
  fs.symlinkSync(w.plain, w.profile, 'junction');
  fs.mkdirSync(path.dirname(file.path), { recursive: true });
  fs.writeFileSync(file.path, 'different profile');
  await assert.rejects(read(), denied);
});

test('a phone of the account gets original pictures, attachments, videos and large files', async t => {
  const w = await setup(t);
  const { phone, state } = await routed(t, w);
  const uploaded = async (request: object) => {
    const reply = await phone(request);
    return { ...reply, body: state.bodies.get(reply.ossKey) };
  };
  const original = await uploaded({ url: w.blob });
  assert.deepEqual([original.mimeType, original.size], ['image/png', w.picture.length]);
  assert.ok(original.body?.equals(w.picture));
  assert.equal((await phone({ url: w.blob })).ossKey, original.ossKey, 'the same picture is uploaded once');
  const small = await phone({ url: w.blob, thumbnail: true });
  assert.equal((await getSharp()(Buffer.from(small.inlineBase64!, 'base64')).metadata()).width, 1024);
  for (const url of [w.attached, byPath(w.attachedFile), byPath(w.attachment), byPath(w.attachment, 'xdt-audio')])
    assert.equal(inline(await phone({ url, prepareOnly: true })), w.pdf.toString(), url);
  assert.ok((await uploaded({ url: byPath(w.attachment) })).body?.equals(w.pdf));
  assert.deepEqual(await phone({ url: byPath(w.blobFile), prepareOnly: true, metadataOnly: true }).then(reply => reply.size), w.picture.length);
  assert.equal((await uploaded({ url: w.video })).body?.toString(), 'bytes of clip.mp4');
  assert.equal(inline(await phone({ url: w.seen, prepareOnly: true })), 'bytes of seen.png');
  assert.equal(inline(await phone({ url: byPath(path.join(w.chat, 'note.txt')), prepareOnly: true })), 'note of chat');
  assert.equal(inline(await phone({ url: byPath(path.join(w.plain, 'note.txt')), prepareOnly: true })), 'note of plain');
  const metadata = await phone({ url: byPath(w.large), prepareOnly: true });
  assert.deepEqual([metadata.transferRequired, metadata.supportsFileExport, metadata.inlineBase64], [true, true, undefined]);
  assert.ok((await uploaded({ url: byPath(w.large) })).body?.equals(fs.readFileSync(w.large)));
  const clip = path.join(w.plain, 'clip.mp4'), sent = state.requests.length;
  fs.writeFileSync(clip, 'a clip');
  const cover = await phone({ url: byPath(clip), prepareOnly: true, metadataOnly: true, thumbnail: true });
  assert.deepEqual([cover.inlineBase64, cover.mimeType, cover.size, state.requests.length], [undefined, 'video/mp4', 6, sent]);
});

test('a large file is handed over once, only to the device that asked for it', async t => {
  const w = await setup(t);
  const { phone, state, settings } = await routed(t, w);
  const url = byPath(w.large);
  const { version } = await phone({ url, prepareOnly: true, metadataOnly: true });
  const start = async () => (await phone({ url, fileExport: { action: 'start', version } })).transferId;
  const transferId = await start();
  const step = (action: string, peer?: string, id = transferId) => phone({ fileExport: { action, transferId: id } }, peer);
  await assert.rejects(step('status', 'tablet'), /FILE_EXPORT_UNAVAILABLE/);
  const done = await step('status');
  assert.ok(state.bodies.get(done.ossKey)?.equals(fs.readFileSync(w.large)));
  await step('accept');
  assert.deepEqual(state.removed, []);
  const second = await start();
  const { ossKey } = await step('status', 'phone', second);
  await step('cancel', 'phone', second);
  assert.deepEqual(state.removed, [ossKey]);
  settings.revokedControllers.push('phone');
  await assert.rejects(phone({ url, fileExport: { action: 'start', version } }), /ACCESS_REVOKED/);
});

test('stored media stays with the account that has it, also by path and after an upload', async t => {
  const w = await setup(t);
  const { phone, state } = await routed(t, w);
  const first = await phone({ url: w.blob });
  const urls = [w.blob, w.attached, w.video, w.seen, byPath(w.blobFile), byPath(w.attachedFile), byPath(path.join(w.chat, 'note.txt'))];
  w.b.signIn();
  for (const url of urls) for (const options of [{}, { thumbnail: true }, { prepareOnly: true }])
    await assert.rejects(phone({ url, ...options }), denied, url);
  assert.equal(state.requests.length, 1);
  w.b.insert('media_blobs', { hash: path.parse(w.blobFile).name, ext: '.png', mime_type: 'image/png', bytes: 1, is_cache: 0, created_at: 1, last_access_at: 1 });
  assert.notEqual((await phone({ url: w.blob })).ossKey, first.ossKey);
  w.a.signIn();
  state.onPut = async () => w.b.signIn();
  await assert.rejects(phone({ url: byPath(w.large) }), /SCOPE_CHANGED|OWNER_CHANGED|another account/);
  assert.deepEqual(state.removed, [], 'the other account was asked to remove the copy');
});

test('a phone cannot read sign-ins, unowned caches or a hidden companion by path', async t => {
  const w = await setup(t);
  const { phone, state } = await routed(t, w);
  const link = path.join(w.repo, 'link');
  fs.symlinkSync(w.profile, link, 'junction');
  const files = [w.ssh, w.profile, w.companion, link].map(dir => path.join(dir, 'note.txt'));
  if (process.platform === 'darwin') files.push(path.join('/System/Volumes/Data', w.ssh, 'note.txt'), path.join('/System/Volumes/Data', w.companion, 'note.txt'));
  for (const file of [...files, w.videoFile]) for (const options of [{}, { prepareOnly: true }])
    await assert.rejects(phone({ url: byPath(file), ...options }), denied, file);
  w.say('task', 'mine is xdt-video://lizi-art-media-videos/unseen.mp4', 'user');
  await assert.rejects(phone({ url: 'xdt-video://lizi-art-media-videos/unseen.mp4' }), denied);
  await assert.rejects(phone({ url: 'xdt-image://someone/else.png' }), denied);
  assert.equal(state.requests.length, 0);
});

test('a request limited to a folder stays inside it, and sensitive folders are refused with or without that limit', async t => {
  const w = await setup(t);
  const { phone, state } = await routed(t, w);
  const limited = (file: string, folder: string) => `${byPath(file)}&baseDir=${encodeURIComponent(folder)}`;
  const read = (url: string) => phone({ url, prepareOnly: true });
  fs.symlinkSync(w.plain, path.join(w.repo, 'away'), 'junction');
  fs.symlinkSync(w.ssh, path.join(w.repo, 'keys'), 'junction');
  assert.equal(inline(await read(limited(w.attachment, w.repo))), w.pdf.toString());
  for (const file of [path.join(w.plain, 'note.txt'), path.join(w.repo, 'away', 'note.txt')]) {
    assert.equal(inline(await read(byPath(file))), 'note of plain');
    await assert.rejects(read(limited(file, w.repo)), /基目录/, file);
  }
  for (const file of [path.join(w.ssh, 'note.txt'), path.join(w.repo, 'keys', 'note.txt')])
    for (const url of [byPath(file), limited(file, w.repo), limited(file, home)]) await assert.rejects(read(url), /敏感目录/, url);
  assert.equal(state.requests.length, 0);
});

test('a sensitive folder that becomes a link while Host is running cannot be fetched from its new place', async t => {
  const w = await setup(t);
  const { phone, visitor, state } = await routed(t, w);
  await assert.rejects(phone({ url: byPath(path.join(w.ssh, 'note.txt')), prepareOnly: true }), denied);
  const open = [path.join(w.repo, 'note.txt'), path.join(w.plain, 'note.txt')];
  for (const [index, folder] of [w.repo, w.plain].entries()) {
    const moved = path.join(folder, 'moved');
    fs.renameSync(w.ssh, moved);
    fs.symlinkSync(moved, w.ssh, 'junction');
    try {
      const file = path.join(moved, 'note.txt');
      for (const url of [byPath(file), byPath(file, 'xdt-audio'), `${byPath(file)}&baseDir=${encodeURIComponent(folder)}`])
        for (const request of [{ url }, { url, prepareOnly: true }]) await assert.rejects(phone(request), denied, url);
      await assert.rejects(visitor({ url: byPath(file), prepareOnly: true }), denied);
      assert.equal(inline(await phone({ url: byPath(open[index]), prepareOnly: true })), 'note of ' + path.basename(folder));
    } finally {
      fs.unlinkSync(w.ssh);
      fs.renameSync(moved, w.ssh);
    }
  }
  assert.equal(state.requests.length, 0);
});

test('files that arrived for a task open, but not in another account', async t => {
  const w = await setup(t);
  const { phone, visitor, state } = await routed(t, w);
  const { absPath } = await stageInboundFile({ integration: 'telegram', buffer: w.pdf, fileName: 'invoice.pdf' });
  const attachment = { kind: 'file' as const, absPath, originalName: 'invoice.pdf', mimeType: 'application/pdf' };
  await adoptStagedInboundFiles('task', [attachment]);
  const saved = (...parts: string[]) => {
    const file = path.join(...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, w.pdf);
    return file;
  };
  const files = [attachment.absPath, saved(w.profile, 'cc-agent', 'shared-media', 'task', 'spec.pdf'), saved(w.profile, 'hook-attachments', 'task', 'order.pdf'),
    saved(botGroupAttachmentsPath(ownerScopedPath(w.profile, 'A'), 'group'), 'one', 'plan.pdf')];
  for (const file of files.slice(0, 3)) w.say('task', `[document](${byPath(file)})`);
  w.say('task', JSON.stringify({ text: 'see plan', files: [{ path: files[3] }] }), 'user');
  for (const ask of [phone, visitor]) for (const file of files) assert.equal(inline(await ask({ url: byPath(file), prepareOnly: true })), w.pdf.toString(), file);
  w.b.signIn();
  w.b.insert('sessions', { id: 'other', working_dir: w.plain, source: 'desktop', status: 'idle' });
  for (const file of files) await assert.rejects(phone({ url: byPath(file), prepareOnly: true }), denied, file);
  w.b.insert('sessions', { id: 'task', working_dir: w.plain, source: 'desktop', status: 'idle' });
  for (const file of [files[0], files[3]]) await assert.rejects(phone({ url: byPath(file), prepareOnly: true }), denied, file);
  assert.equal(state.requests.length, 0);
});

test('no Cindy profile on this computer opens because a task was started in or above it', async t => {
  const w = await setup(t);
  const { phone, visitor, guest } = await routed(t, w);
  const put = (...parts: string[]) => {
    const file = path.join(...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'private');
    return file;
  };
  const hosts = path.dirname(w.profile);
  const files = [path.join(hosts, 'cn'), path.join(hosts, 'global'), path.join(w.root, 'Cindy'), path.join(w.root, 'CindyGlobal'), path.join(w.root, 'CindyClient', 'global')]
    .flatMap(profile => [put(profile, 'cindy-A.db'), put(profile, 'codex-home', 'auth.json'), put(ownerScopedPath(profile, 'B', 'dialogues', '2026-12-27', 'theirs'), 'plan.txt')]);
  const owned = ownerScopedPath(w.profile, 'A');
  files.push(put(owned, 'bots', 'one', 'environment.json'), put(owned, 'bot-groups', 'group', 'state.json'), put(w.profile, 'bot-groups', 'group', 'attachments', 'one', 'plan.pdf'), put(w.profile, 'dialogues', '2026-12-27', 'plan.txt'),
    ...['records', 'receipts', 'receiving-one'].map(name => put(owned, 'task-copies', name, 'task.json')));
  w.a.insert('sessions', { id: 'wide', working_dir: w.root, source: 'desktop', status: 'idle' });
  for (const file of files) for (let dir = path.dirname(file); dir !== w.root; dir = path.dirname(dir))
    w.a.insert('sessions', { id: dir, working_dir: normalizeWorkingDirForStorage(dir), source: 'desktop', status: 'idle' });
  guest.sessionId = 'wide';
  for (const ask of [phone, visitor]) for (const file of files) await assert.rejects(ask({ url: byPath(file), prepareOnly: true }), denied, file);
  for (const folder of [ownerScopedPath(path.join(w.root, 'Cindy'), 'A', 'bots', 'one', 'workspace'), path.join(owned, 'task-copies', 'project-one'), botGroupFolderPath(owned, 'group')]) {
    const kept = put(folder, 'result.txt');
    w.a.insert('sessions', { id: folder, working_dir: normalizeWorkingDirForStorage(folder), source: 'desktop', status: 'idle' });
    guest.sessionId = folder;
    for (const ask of [phone, visitor]) assert.equal(inline(await ask({ url: byPath(kept), prepareOnly: true })), 'private', folder);
  }
});

test('a hidden companion stays hidden from a guest whose task is outside of it', async t => {
  const w = await setup(t);
  const { visitor, guest } = await routed(t, w);
  const note = byPath(path.join(w.companion, 'note.txt'));
  w.a.insert('sessions', { id: 'team', working_dir: path.dirname(w.companion), source: 'desktop', status: 'idle' });
  guest.sessionId = 'team';
  await assert.rejects(visitor({ url: note, prepareOnly: true }), denied);
  guest.sessionId = 'hidden';
  assert.equal(inline(await visitor({ url: note, prepareOnly: true })), 'note of companion');
});

test('a guest gets what the shared task shows and nothing else', async t => {
  const w = await setup(t);
  const { visitor, guest, state } = await routed(t, w);
  const delivered = path.join(w.plain, 'delivered.pdf');
  fs.writeFileSync(delivered, w.pdf);
  w.say('task', `Saved to [the report](${byPath(delivered)})`);
  assert.ok(state.bodies.get((await visitor({ url: w.blob })).ossKey)?.equals(w.picture));
  assert.equal(state.requests[0].sharedTaskId, 'shared');
  for (const url of [w.attached, byPath(w.attachment), byPath(delivered)])
    assert.equal(inline(await visitor({ url, prepareOnly: true })), w.pdf.toString(), url);
  assert.equal(inline(await visitor({ url: w.video, prepareOnly: true })), 'bytes of clip.mp4');
  assert.ok(state.bodies.get((await visitor({ url: byPath(w.large) })).ossKey)?.equals(fs.readFileSync(w.large)));
  fs.symlinkSync(w.other, path.join(w.repo, 'away'), 'junction');
  const { version } = await visitor({ url: byPath(w.large), prepareOnly: true });
  await assert.rejects(visitor({ url: byPath(w.large), fileExport: { action: 'start', version } }), /FILE_EXPORT_UNAVAILABLE/);
  for (const file of [path.join(w.other, 'note.txt'), path.join(w.plain, 'note.txt'), path.join(w.repo, 'away', 'note.txt'), path.join(w.ssh, 'note.txt'), w.blobFile])
    await assert.rejects(visitor({ url: byPath(file), prepareOnly: true }), denied, file);
  const sent = state.requests.length;
  guest.sessionId = 'second';
  for (const url of [w.blob, w.attached, w.video, w.seen, byPath(w.attachment), byPath(delivered)])
    await assert.rejects(visitor({ url }), denied, url);
  guest.sessionId = 'task';
  guest.live = false;
  await assert.rejects(visitor({ url: w.blob }), denied);
  assert.equal(state.requests.length, sent);
});

test('a failure never names a path on this computer, and files of an SSH task answer clearly', async t => {
  const w = await setup(t);
  const { phone, visitor, guest } = await routed(t, w);
  const missing = path.join(w.repo, 'gone.png');
  fs.symlinkSync(path.join(w.other, 'gone'), path.join(w.repo, 'dangling'));
  fs.rmSync(w.videoFile);
  fs.rmSync(w.blobFile);
  const failure = async (run: Promise<unknown>) => run.then(() => assert.fail('expected a failure'), (error: Error) => {
    assert.ok(!error.message.includes(base) && !error.message.includes(w.root), error.message);
    return error.message;
  });
  for (const ask of [phone, visitor]) {
    for (const url of [w.video, w.blob, byPath(missing), byPath(path.join(w.repo, 'dangling'))])
      for (const options of [{}, { prepareOnly: true }]) assert.match(await failure(ask({ url, ...options })), /MEDIA_SOURCE_MISSING|不可读/, url);
    for (const options of [{}, { prepareOnly: true }, { thumbnail: true }])
      for (const file of [w.repo, path.join(w.attachment, 'inner.pdf')]) await failure(ask({ url: byPath(file), ...options }));
  }
  const origin = new URLSearchParams({ sessionId: 'remote', remoteHostId: 'ssh-1', workdir: '/srv/project', path: '/srv/project/plot.png' });
  assert.match(await failure(phone({ url: 'xdt-file://open?' + origin })), /REMOTE_UNSUPPORTED/);
  guest.sessionId = 'remote';
  assert.match(await failure(visitor({ url: 'xdt-file://open?' + origin })), /REMOTE_UNSUPPORTED/);
  guest.sessionId = 'task';
  fs.renameSync(w.repo, w.repo + '-moved');
  await failure(visitor({ url: byPath(w.attachment) }));
});

test('an upload for a guest stops when the guest loses access', async t => {
  const w = await setup(t);
  const { visitor, guest, state } = await routed(t, w);
  const movie = path.join(w.repo, 'movie.zip');
  fs.writeFileSync(movie, Buffer.alloc(32 << 20));
  state.onBytes = () => { guest.live = false; };
  await assert.rejects(visitor({ url: byPath(movie) }), denied);
  assert.deepEqual([state.removed, state.bodies.size], [['object-1'], 0], 'the rest of the file was still sent');
});

test('an upload stops when the device that asked for it is revoked or remote control is turned off', async t => {
  const w = await setup(t);
  const { phone, visitor, settings, state } = await routed(t, w);
  const movie = path.join(w.repo, 'movie.zip');
  fs.writeFileSync(movie, Buffer.alloc(32 << 20));
  for (const stop of [() => { settings.revokedControllers = ['phone']; }, () => { settings.remoteControlEnabled = false; },
    () => { settings.controllerRevocationVersions = { phone: 1 }; }]) {
    state.onBytes = stop;
    await assert.rejects(phone({ url: byPath(movie) }), /ACCESS_REVOKED/);
    assert.equal(state.removed.length, state.requests.length);
    assert.equal(state.bodies.size, 0, 'the rest of the file was still sent');
    settings.revokedControllers = [];
    settings.remoteControlEnabled = true;
  }
  state.onBytes = () => { settings.revokedControllers = ['phone']; };
  assert.ok((await phone({ url: byPath(w.large) }, 'tablet')).ossKey);
  state.onBytes = () => { settings.remoteControlEnabled = false; };
  assert.ok((await visitor({ url: w.blob })).ossKey, 'a shared task does not depend on remote control');
  assert.equal(settings.remoteControlEnabled, false);
  state.onBytes = () => {};
  settings.remoteControlEnabled = true;
  settings.revokedControllers = [];
  assert.ok((await phone({ url: w.attached })).ossKey);
  settings.revokedControllers = ['phone'];
  await assert.rejects(phone({ url: w.attached }), /ACCESS_REVOKED/);
});

test('a device that waits for the same upload still gets the file when the first one is revoked', async t => {
  const w = await setup(t);
  const { phone, visitor, guest, settings, state } = await routed(t, w);
  const second = { live: true };
  const other = (request: object) => runDeviceLinkInvokeContext({ controllerDeviceId: guestPeer, channel, sharedTask: {
    author: { sharedTaskId: 'shared', memberId: 'second', sessionId: 'task', accountId: 'third', displayName: 'Second' },
    isCurrent: () => second.live, authorize: (permission: string) => second.live && permission === 'attachment.read' } } as never,
  () => phone(request, guestPeer));
  const cases = [
    { url: w.blob, first: phone, next: (request: object) => phone(request, 'tablet'), revoke: () => { settings.revokedControllers = ['phone']; }, refused: /ACCESS_REVOKED/ },
    { url: w.attached, first: visitor, next: other, revoke: () => { guest.live = false; }, refused: denied },
  ];
  for (const { url, first, next, revoke, refused } of cases) {
    const uploads = state.requests.length;
    let waiting: Promise<Reply> | undefined;
    state.onBytes = () => {
      if (waiting) return;
      waiting = next({ url });
      waiting.catch(() => {});
    };
    state.onPut = async () => {
      if (state.requests.length !== uploads + 1) return;
      for (let turn = 0; turn < 2_000; turn++) await new Promise(resolve => setImmediate(resolve));
      revoke();
    };
    await assert.rejects(first({ url }), refused);
    const { ossKey } = await waiting!;
    assert.equal(state.requests.length, uploads + 2, 'the second device did not share the first upload');
    assert.equal(ossKey, 'object-' + state.requests.length);
    assert.ok(state.bodies.get(ossKey)?.length);
    assert.equal(state.removed.at(-1), 'object-' + (uploads + 1));
  }
});

test('nothing is uploaded unencrypted while encryption is required, and a running upload stops', async t => {
  const w = await setup(t);
  const { phone, settings, state } = await routed(t, w);
  settings.value = { agentNetEnabled: true, agentNetOnlyEncrypted: true };
  await assert.rejects(phone({ url: byPath(w.large) }), /encrypted-only-required/);
  assert.equal(inline(await phone({ url: byPath(w.attachment), prepareOnly: true })), w.pdf.toString());
  assert.equal(state.requests.length, 0);
  settings.value = {};
  state.onPut = async () => { settings.value = { agentNetEnabled: true, agentNetOnlyEncrypted: true }; };
  await assert.rejects(phone({ url: byPath(w.large) }), /encrypted-only-required/);
  assert.deepEqual(state.removed, ['object-1']);
  settings.value = {};
  state.onPut = async () => {};
  state.onBytes = () => { settings.value = { agentNetEnabled: true, agentNetOnlyEncrypted: true }; };
  const movie = path.join(w.repo, 'movie.zip');
  fs.writeFileSync(movie, Buffer.alloc(32 << 20));
  await assert.rejects(phone({ url: byPath(movie) }), /encrypted-only-required/);
  assert.deepEqual(state.removed, ['object-1', 'object-2']);
  assert.equal(state.bodies.has('object-2'), false, 'the rest of the file was still sent');
});

test('an object uploaded before encryption was required is not handed out afterwards', async t => {
  const w = await setup(t);
  const { phone, visitor, settings, state } = await routed(t, w);
  const url = byPath(w.large);
  const { version } = await phone({ url, prepareOnly: true, metadataOnly: true });
  const { transferId } = await phone({ url, fileExport: { action: 'start', version } });
  const requests = [() => phone({ url: w.blob }), () => visitor({ url: w.blob }), () => phone({ url: w.attached }), () => phone({ url, reusable: true }),
    () => phone({ fileExport: { action: 'status', transferId } })];
  const keys = async () => { const found: string[] = []; for (const ask of requests) found.push((await ask()).ossKey); return found; };
  const before = await keys();
  assert.ok(before.every(Boolean));
  const uploads = state.requests.length;
  settings.value = { agentNetEnabled: true, agentNetOnlyEncrypted: true };
  for (const ask of requests) await assert.rejects(ask(), /encrypted-only-required/);
  assert.equal(inline(await phone({ url: byPath(w.attachment), prepareOnly: true })), w.pdf.toString());
  settings.value = {};
  assert.deepEqual(await keys(), before);
  assert.equal(state.requests.length, uploads, 'the objects were not reused');
});

test('a real phone link and a shared-task guest read media through the Host dispatcher', async t => {
  const w = await setup(t);
  const { state, ...source } = await cloud(t);
  const hold = () => null;
  wireDeviceMediaSource({ hostWriteRefusal: hold, ...source } as never);
  const share = { live: true };
  const capture = { author: { sharedTaskId: 'shared', memberId: 'member', sessionId: 'task', accountId: 'other', displayName: 'Guest' },
    isCurrent: () => share.live, authorize: (permission: string) => share.live && permission === 'attachment.read' };
  setSharedTaskDispatchHost({ capturePeer: (id: string) => id === guestPeer && share.live ? capture : null, peerStatus: () => share.live ? 'active' : 'revoked' } as never);
  const relay = await startClassicDeviceLinkRelay({ devices: ['host', 'phone'] } as never);
  const unused = async () => { throw new Error('Not part of this test'); };
  const host = createHostDeviceLink({
    profileDir: w.profile, worktree: createHostWorktreeLifecycle(w.profile), businessWriteHold: hold, profileHold: hold, profileHoldGeneration: () => 0,
    version: 'test', sessionInTurn: () => false, getWsUrl: () => relay.url, getToken: async () => 'synthetic-host',
    canRegister: () => true, invoke: async () => ({ status: 404, body: {} }), subscribe: () => () => {},
    createRuntimeSession: unused, closeRuntimeSession: unused, disableShareAvailability: unused, deviceDirectory: async () => ['host', 'phone'],
  } as never);
  const phone = new DeviceLinkClient({ getWsUrl: () => relay.url, getToken: async () => 'synthetic-phone',
    getHello: () => ({ deviceName: 'phone', platform: 'ios', appVersion: 'test', remoteControlEnabled: false }),
    createWebSocket: (address: string, headers: Record<string, string>) => new WebSocket(address, { headers }) } as never);
  t.after(async () => { phone.stop(); await host.stop(); await relay.close(); });
  await host.setEnabled(true);
  phone.start();
  for (let turn = 0; host.state().status !== 'online' || phone.getStatus() !== 'online'; turn++) {
    assert.ok(turn < 200_000, 'the link did not come up');
    await new Promise(resolve => setImmediate(resolve));
  }
  await phone.openLink('host', { controllerName: 'phone', protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: [] });
  type Result = { ok: boolean; result: Reply; error?: { message: string } };
  const ask = (request: object) => phone.invoke('host', { channel, args: [request] }, 10_000) as Promise<Result>;
  const visit = (request: object): Promise<Result> => host.dispatchDaemonBusinessInvoke(guestPeer, channel, [request]).then(
    result => ({ ok: true, result: result as Reply }), (error: Error) => ({ ok: false, result: undefined as never, error: { message: error.message } }));
  const { file, text, content, sourceDevice } = await stageText(t);
  const note = { url: byPath(file.path), prepareOnly: true };
  assert.match((await ask(note)).error!.message, denied);
  w.a.insert('messages', { session_id: 'task', role: 'user', content, agent_meta: JSON.stringify({ sourceDevice }), created_at: 3 });
  await clearHostComposerDraftForLifecycle('task', 'sent');
  assert.equal(inline((await ask(note)).result), text);
  assert.match((await visit(note)).error!.message, denied);
  for (const read of [ask, visit]) {
    const original = await read({ url: w.blob, skipCache: true });
    assert.ok(original.ok, JSON.stringify(original.error));
    assert.ok(state.bodies.get(original.result.ossKey)?.equals(w.picture));
    assert.equal(inline((await read({ url: byPath(w.attachment), prepareOnly: true })).result), w.pdf.toString());
    const refused = await read({ url: byPath(path.join(w.profile, 'note.txt')) });
    assert.equal(refused.ok, false);
    assert.match(refused.error!.message, denied);
  }
  assert.equal((await visit({ url: byPath(w.large), prepareOnly: true, playbackRange: {} })).ok, false);
  state.onPut = async () => { share.live = false; };
  const late = await visit({ url: byPath(w.large) });
  assert.deepEqual([late.ok, late.result], [false, undefined]);
});
