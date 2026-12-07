/*
 * Integration. Desktop proxy → real loopback HTTP → production SkillHub binding
 * and a loopback Hub/OSS fixture. A single renamed project Skill is enough to
 * reproduce a committed remote publication whose local profile becomes held.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { SKILLHUB_IPC, SKILLHUB_PUBLISH_PROGRESS } from '@cindy/maker-shared/host-channel-contract';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { ServerApiError } from '../../../desktop/src/main/serverApiClient.ts';
import { getSnapshotPath } from '../../../desktop/src/main/skillhub/snapshot.ts';
import * as registryService from '../../../desktop/src/main/skillhub/registry/registryService.ts';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { holdError } from '../agent/profile-hold.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { skillhubIpcBindings } from './skillhub.ts';

const digest = data => createHash('sha256').update(data).digest('hex');

function fingerprint(root) {
  return fs.readdirSync(root, { recursive: true }).map(String).sort().map(entry => {
    const file = path.join(root, entry);
    const stat = fs.lstatSync(file, { bigint: true });
    return [entry, stat.isDirectory() ? null : stat.isSymbolicLink() ? fs.readlinkSync(file) : digest(fs.readFileSync(file))];
  });
}

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

test('publish keeps the remote success through hold and reconciles the verified bytes without another commit', { timeout: 15_000 }, async context => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-skill-publish-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const project = path.join(root, 'project');
  let absolutePath = path.join(project, '.claude', 'skills', 'fixture');
  let name = 'fixture';
  const original = '---\nname: fixture\ndescription: publish fixture\n---\nhello';
  fs.mkdirSync(absolutePath, { recursive: true });
  fs.mkdirSync(profile);
  fs.writeFileSync(path.join(absolutePath, 'SKILL.md'), original);
  configureUserDataDir(profile);
  configureAppDataDir(path.join(root, 'app-data'));
  let owner = { dataOwnerId: 'fixture-a', ownerGeneration: 1 };
  let windowOwner = owner;
  let held = false;
  let holdGeneration = 0;
  const commits = [];
  const requests = [];
  const progress = [];
  const reviewDone = Promise.withResolvers();
  const events = createEventHub();
  const assertWritable = () => { if (held) throw holdError('Fixture profile hold'); };
  let holdAtCommit = true;
  let holdAtVisibility = false;
  let visibility = 'public';
  let wrongDigest = false;
  let dropCommitReply = false;
  let raceOnce = false;
  let holdAtUpload = false;
  let pauseNextReview;
  let reviewClose;
  let reviewSignal;
  let blockedUpload;
  let blockedCommit;
  let orgMode = false;
  let rejectVisibility = false;
  let snapshot;
  const hub = createServer(async (req, res) => {
    const route = req.url;
    requests.push([req.method, route]);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const reply = value => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (route.endsWith('/publish/init')) return reply({ nextVersion: '1.1.0', ossKey: 'fixture-oss', uploadUrl: hubUrl + '/oss' });
    if (route === '/oss') {
      assert.equal(req.method, 'PUT');
      assert.equal(req.headers.authorization, undefined);
      assert.equal(bytes.subarray(0, 2).toString(), 'PK');
      if (blockedUpload) {
        blockedUpload.seen.resolve();
        await blockedUpload.release.promise;
      }
      if (holdAtUpload) {
        held = true;
        holdGeneration++;
        snapshot = fingerprint(root);
      }
      res.writeHead(200).end();
      return;
    }
    if (route.endsWith('/publish/commit')) {
      commits.push(JSON.parse(bytes.toString()));
      if (blockedCommit) {
        blockedCommit.seen.resolve();
        await blockedCommit.release.promise;
      }
      if (raceOnce) {
        raceOnce = false;
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'VERSION_RACE' }));
        return;
      }
      if (dropCommitReply) { res.destroy(); return; }
      if (holdAtCommit) {
        held = true;
        holdGeneration++;
        snapshot = fingerprint(root);
      }
      return reply({});
    }
    if (route.includes('/scan?')) {
      if (pauseNextReview) {
        res.once('close', () => reviewClose.resolve());
        await pauseNextReview.promise;
      }
      return reply({ status: 'pending' });
    }
    if (route.includes('/files?')) {
      const md = '---\nname: renamed\ndescription: publish fixture\nversion: 1.1.0\n---\nhello\n';
      return reply({ slug: name, version: '1.1.0', files: [
        { path: 'SKILL.md', size: Buffer.byteLength(md), sha256: digest(wrongDigest ? 'unrelated version' : md), language: 'markdown', truncated: false },
      ] });
    }
    if (route.includes('/set-visibility')) {
      if (rejectVisibility) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'PERMISSION_DENIED' }));
        return;
      }
      visibility = JSON.parse(bytes.toString()).visibility;
      if (holdAtVisibility) {
        held = true;
        holdGeneration++;
        snapshot = fingerprint(root);
      }
      return reply({ slug: name, visibility });
    }
    if (req.method === 'GET') {
      return reply({ slug: name, version: '1.1.0', visibility,
      owner: { slug: orgMode ? 'acme' : 'fixture-author', name: orgMode ? 'Acme' : 'Fixture' }, isMine: true, canManage: orgMode });
    }
    return reply({});
  });
  const hubUrl = await listen(t, hub);
  const logs = [];
  const bindings = () => skillhubIpcBindings({ skillhub: {
    getMaker: () => ({ listCustomizations: async () => ({ errors: [], items: [
      { kind: 'skill', engine: 'claude-code', scope: 'project', name, absolutePath,
        mdPath: path.join(absolutePath, 'SKILL.md'), workingDir: project },
    ] }) }),
    getProjectRoots: async () => [project], getProjectRootsSync: () => [project],
    getManagedSkillRoots: () => [], getBuiltInSkills: () => [],
    isOwnerBoundaryPending: () => false, isOwnerCurrent: stamp =>
      stamp.dataOwnerId === owner.dataOwnerId && stamp.ownerGeneration === owner.ownerGeneration,
    assertWritable, profileHoldGeneration: () => holdGeneration, onUsageRefreshed() {}, onLocalStateChanged() {},
    publication: {
      owner: () => ({ id: owner.dataOwnerId, authorId: orgMode ? 'acme' : 'fixture-author' }),
      canPublish: () => true, policy: () => ({ canWrite: true, allowedVisibilities: ['PUBLIC', 'PRIVATE', 'DEPARTMENT_SCOPED'] }),
      upload: (url, init, check) => { check(); assert.ok(url.startsWith(hubUrl + '/')); return fetch(url, init); },
      pollIntervalMs: 5,
      onProgress(ownerStamp, payload) {
        progress.push(payload);
        events.publish({ type: 'plugin_push', channel: SKILLHUB_PUBLISH_PROGRESS, ownerStamp, payload });
        if (payload.phase === 'scan-result') reviewDone.resolve(payload);
      },
    },
    fetch: ctx => async (route, opts) => {
      assert.match(route, /^\/api\/skills-hub\//);
      opts?.beforeHop?.(hubUrl);
      opts?.beforeDispatch?.();
      if (route.includes('/scan?') && pauseNextReview) reviewSignal = opts?.signal;
      const res = await fetch(hubUrl + route, {
        method: opts?.method ?? 'GET', signal: opts?.signal ?? ctx.signal,
        ...(opts?.body && { body: JSON.stringify(opts.body) }),
      }).catch(() => { throw new ServerApiError('NETWORK_ERROR', 0, 'Fixture connection ended'); });
      const data = await res.json();
      if (!res.ok) throw new ServerApiError(data.code, res.status, 'Fixture commit rejected');
      return data;
    },
  } });
  const newRoute = () => createHostIpcRoute({
    instanceId: 'fixture-host', readOwnerStamp: () => owner,
    entries: SKILLHUB_IPC, bindings: bindings(), assertWritable, log: event => logs.push(event),
  });
  let route = newRoute();
  const ipcRoute = { manifest: () => route.manifest(), handle: args => route.handle(args) };
  const token = 'fixture-local-token';
  const server = createHostServer({ instanceId: 'fixture-host', token, isOwnerReady: () => true,
    probe: () => ({}), ipcRoute, events, getAuthState: () => ({ ...owner, canEnterApp: true }) });
  const baseUrl = await listen(t, server);
  const proxy = createHostIpcProxy({ instanceId: 'fixture-host', token, baseUrl, readOwner: () => ({ ...windowOwner, canEnterApp: true }),
    applyAuthState: state => { windowOwner = state; } });
  const document = { id: 'original-document', signal: new AbortController().signal };
  const invoke = (channel, args = [], caller = document) => proxy.invoke(findHostIpcEntry('skillhub:' + channel), args, caller);
  const scan = () => invoke('scan', [{ projects: [{ projectRoot: project, hash: 'fixture' }] }]);
  const publish = (version = '1.1.0', caller = document) => invoke('publish', [{
    name, absolutePath, version, isFirstPublish: true, visibility: 'PUBLIC',
  }], caller);

  await scan();
  await assert.rejects(publish('1.1.0', { ...document, id: 'ungranted' }), { code: 'PRECONDITION_FAILED' });
  const renamed = await invoke('rename-local', [{ absolutePath, newName: 'renamed' }]);
  assert.equal(renamed.success, true);
  absolutePath = renamed.newAbsolutePath;
  name = 'renamed';
  const afterRename = fs.readFileSync(path.join(absolutePath, 'SKILL.md'), 'utf8');
  assert.match(afterRename, /name: renamed/);

  const published = await publish();
  assert.deepEqual(published, { success: true, result: { name, version: '1.1.0' } });
  assert.deepEqual(fingerprint(root), snapshot);
  assert.equal(fs.existsSync(getSnapshotPath(name, owner.dataOwnerId)), false);
  await assert.rejects(publish(), { code: 'PRECONDITION_FAILED' });
  assert.equal((await reviewDone.promise).status, 'pending');
  assert.ok(progress.some(event => event.phase === 'done'));
  assert.equal(commits.length, 1);
  // The same replay cursor exposes progress only to authenticated native Main.
  async function replay(native) {
    const controller = new AbortController();
    const runtime = events.replay({ since: null, runtime: null }).runtime;
    const res = await fetch(baseUrl + '/events?protocol=2&since=0&runtime=' + runtime, { signal: controller.signal, headers: {
      authorization: 'Bearer ' + token, ...(native && { 'x-cindy-host-instance': 'fixture-host' }),
    } });
    try {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let text = '';
      while (!text.includes('"phase":"ready"')) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
        if (text.includes('"phase":"end"')) break;
      }
      return text;
    } finally { controller.abort(); }
  }
  const nativeReplay = await replay(true);
  assert.match(nativeReplay, /skillhub:publish-progress/);
  assert.doesNotMatch(await replay(false), /skillhub:publish-progress/);

  // A fresh binding has no in-memory acknowledgement and must prove the exact
  // published version through Hub GETs rather than sending the commit again.
  route = newRoute();
  held = false;
  holdGeneration++;
  orgMode = true;
  wrongDigest = true;
  const beforeRecovery = fingerprint(root);
  assert.equal((await scan()).success, true);
  assert.deepEqual(fingerprint(root), beforeRecovery);
  assert.equal(commits.length, 1);
  wrongDigest = false;
  route = newRoute();
  assert.equal((await scan()).success, true);
  assert.equal(commits.length, 1);
  for (let attempt = 0; attempt < 20 && !fs.existsSync(path.join(getSnapshotPath(name, owner.dataOwnerId), 'SKILL.md')); attempt++) {
    // real-wait: allow the bounded background recovery flight to publish its snapshot.
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(fs.existsSync(path.join(getSnapshotPath(name, owner.dataOwnerId), 'SKILL.md')), true);
  assert.equal((await invoke('registry:get-by-name', [{ name }])).manifest.installs[absolutePath].authorId, 'acme');
  assert.match(fs.readFileSync(path.join(absolutePath, 'SKILL.md'), 'utf8'), /version: 1\.1\.0/);
  const registry = await invoke('registry:get-by-name', [{ name }]);
  assert.equal(registry.manifest.installs[absolutePath].version, '1.1.0');

  pauseNextReview = Promise.withResolvers();
  reviewClose = Promise.withResolvers();
  const reviewEntry = Promise.withResolvers();
  hub.on('request', req => { if (req.url.includes('/scan?')) reviewEntry.resolve(); });
  try {
    assert.equal((await invoke('start-scan-poll', [{ slug: name, version: '1.1.0' }])).success, true);
    await reviewEntry.promise;
    assert.equal((await invoke('stop-scan-poll')).success, true);
    assert.equal(reviewSignal?.aborted, true);
    await reviewClose.promise;
  } finally { pauseNextReview.resolve(); pauseNextReview = undefined; }
  assert.equal((await invoke('cancel-publish')).success, true);
  assert.equal((await invoke('update-published', [{ name, fields: { summary: 'Edited' } }])).success, true);
  holdAtVisibility = true;
  assert.equal((await invoke('set-published-visibility', [{ name, visibility: 'shared' }], null)).success, true);
  assert.deepEqual(fingerprint(root), snapshot);
  held = false;
  holdGeneration++;
  holdAtVisibility = false;
  assert.equal((await scan()).success, true);
  assert.equal((await invoke('registry:get-by-name', [{ name }])).manifest.installs[absolutePath].catalogScope, undefined);
  assert.equal(requests.filter(([, request]) => request.endsWith('/set-visibility')).length, 1);
  assert.equal((await invoke('set-published-visibility', [{ name, visibility: 'shared' }], null)).success, true);
  assert.equal((await invoke('registry:get-by-name', [{ name }])).manifest.installs[absolutePath].catalogScope, 'team');
  assert.equal(requests.filter(([, request]) => request.endsWith('/set-visibility')).length, 2);
  rejectVisibility = true;
  const rejectedVisibility = await invoke('set-published-visibility', [{ name, visibility: 'private' }], null);
  assert.equal(rejectedVisibility.success, false);
  rejectVisibility = false;
  holdAtCommit = false;
  route = newRoute();
  await scan();
  assert.deepEqual(await publish('1.1.0'), { success: true, result: { name, version: '1.1.0' } });
  assert.equal(commits.length, 2);
  assert.equal((await invoke('unpublish-published', [{ name }])).success, true);
  assert.equal((await invoke('delete-published', [{ name }], null)).success, true);
  // A confirmed remote delete is a terminal journal outcome. A fresh publish
  // must be accepted immediately and remain accepted after the next binding.
  holdAtCommit = false;
  assert.deepEqual(await publish('1.1.0'), { success: true, result: { name, version: '1.1.0' } });
  route = newRoute();
  await scan();
  assert.deepEqual(await publish('1.1.0'), { success: true, result: { name, version: '1.1.0' } });
  assert.equal(logs.some(event => event.outcome === 'result_mismatch'), false);

  holdAtUpload = true;
  await assert.rejects(publish('1.2.0'), { code: 'PRECONDITION_FAILED' });
  assert.equal(commits.length, 4);
  assert.deepEqual(fingerprint(root), snapshot);
  holdAtUpload = held = false;
  holdGeneration++;
  await scan();
  blockedUpload = { seen: Promise.withResolvers(), release: Promise.withResolvers() };
  const cancelled = publish('1.2.0');
  await blockedUpload.seen.promise;
  try {
    assert.equal((await invoke('cancel-publish')).success, true);
    assert.deepEqual(await cancelled, { success: false, errorCode: 'CANCELLED' });
    assert.equal(commits.length, 4);
  } finally { blockedUpload.release.resolve(); blockedUpload = undefined; }
  await scan();
  raceOnce = dropCommitReply = true;
  await assert.rejects(publish('1.2.0'), { code: 'REMOTE_RESULT_UNKNOWN' });
  assert.equal(commits.length, 6);
  await assert.rejects(publish('1.2.0'), { code: 'REMOTE_RESULT_UNKNOWN' });
  assert.equal(commits.length, 6);
  // A detached response never triggers replay. The unproved receipt blocks a
  // rerun for this Skill until authoritative facts reconcile it.
  owner = { ...owner, ownerGeneration: 2 };
  await assert.rejects(invoke('stop-scan-poll'), { code: 'OWNER_CHANGED' });
  assert.equal(logs.at(-1).outcome, 'owner_scope_changed');
  windowOwner = owner;
  const publishedSkill = { name, absolutePath };
  name = 'handoff-fixture';
  absolutePath = path.join(project, '.claude', 'skills', name);
  fs.mkdirSync(absolutePath);
  fs.writeFileSync(path.join(absolutePath, 'SKILL.md'), original.replace('name: fixture', 'name: handoff-fixture'));
  dropCommitReply = false;
  await scan();
  blockedCommit = { seen: Promise.withResolvers(), release: Promise.withResolvers() };
  const staleResult = assert.rejects(publish(), { code: 'OWNER_CHANGED' });
  await blockedCommit.seen.promise;
  // A later owner/version in the shared project is the registry baseline that
  // a delayed A recovery must never overwrite.
  await registryService.addInstall(name, absolutePath, { authorId: 'acme-b', version: '2.0.0', folderHash: 'b'.repeat(64), installedAt: 2, updatedAt: 2, origin: 'published' }, { strict: false });
  const beforeHandoff = fingerprint(root);
  const beforeProgress = progress.length;
  owner = { dataOwnerId: 'fixture-b', ownerGeneration: 3 };
  blockedCommit.release.resolve();
  await staleResult;
  assert.equal(commits.length, 7);
  assert.equal(progress.length, beforeProgress);
  assert.deepEqual(fingerprint(root), beforeHandoff);
  // Re-open A after B's successor exists. The delayed A journal must observe
  // the per-skill baseline and leave B's registry row untouched.
  owner = { dataOwnerId: 'fixture-a', ownerGeneration: 4 };
  windowOwner = owner;
  route = newRoute();
  await scan();
  assert.equal((await invoke('registry:get-by-name', [{ name }])).manifest.installs[absolutePath].version, '2.0.0');
  owner = { dataOwnerId: 'fixture-b', ownerGeneration: 5 };
  windowOwner = owner;
  route = newRoute();
  ({ name, absolutePath } = publishedSkill);
  windowOwner = owner;
  assert.equal((await scan()).success, true);
  assert.deepEqual(await invoke('has-snapshot', [{ name }]), { success: true, exists: false });
  assert.deepEqual(await invoke('get-snapshot-diff', [{ absolutePath, name }]),
    { success: true, hasSnapshot: false, changes: [] });
});
