import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { isOrcaWorkerPermissionMode, type OrcaWorkerPermissionMode } from '../../../desktop/src/shared/orca-worker-permission-mode.js';
import { createAsyncJsonSettings } from '../agent/async-json-settings.js';
import { applyNewMakerWorktreeBranchPreference, getNewMakerWorktreeBranchPreference } from '../agent/worktree-branch-preferences.js';
import { createHostSessionTools, type SessionToolsPorts } from './session-tools-stage5.js';

const SLOW_FS = Symbol.for('cindy.testSlowFs');
type Revision = { revision: number };
const question = { messages: [{ role: 'user', content: 'Where are providers?' }], locale: 'en' };

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'cindy-session-tools-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ownerDir = path.join(root, 'owner');
  const project = path.join(root, 'project');
  await mkdir(ownerDir);
  await mkdir(project);
  configureUserDataDir(root);
  let owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  let hold = 0;
  let held = false;
  const counts = { model: 0, reset: 0, setExpanded: 0 };
  const published: { channel: string; payload: unknown }[] = [];
  const permissions = createAsyncJsonSettings<OrcaWorkerPermissionMode | null>({
    filePath: () => path.join(ownerDir, 'orca-worker-creation.json'),
    defaults: () => null,
    normalize: value => isOrcaWorkerPermissionMode(value) ? value : null,
    log: { warn() {} },
    label: 'Worker permissions',
  });
  const ports: SessionToolsPorts = {
    authority: {
      readOwnerStamp: () => owner,
      isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => hold,
      assertWritable() { if (held) throw Object.assign(new Error('profile held'), { code: 'PRECONDITION_FAILED' }); },
    },
    ownerDir: () => ownerDir,
    profileDir: () => root,
    publish: (channel, payload) => { published.push({ channel, payload }); },
    async setQueueExpanded(sessionId, expanded) { counts.setExpanded += 1; return { sessionId, expanded }; },
    branchPreferences: { get: getNewMakerWorktreeBranchPreference, apply: applyNewMakerWorktreeBranchPreference },
    workerPermission: { read: () => permissions.read(), reset: (check, validate) => permissions.reset(check, validate) },
    memory: () => ({ async resetAll() { counts.reset += 1; return { removedCount: 3 }; } }),
    help: {
      maker: {
        listAvailableAgents: () => { counts.model += 1; return ['codex']; },
        async getAgentAuthState() { return { authenticated: true } as never; },
        async oneShot() { counts.model += 1; return 'Open providers <action tab="providers" />'; },
      },
      agentSupportsOneShot: () => true,
      readOwnerScopeKey: () => `${owner.dataOwnerId}:${owner.ownerGeneration}`,
      isBoundaryPending: () => false,
      readAuxiliaryChain: () => ({ source: 'auto', snapshot: 'chain' }),
      readRecentSessionAgent: async () => 'codex',
      async requestUtilityText() { counts.model += 1; return { ok: false }; },
      isAgentOneShotRouteDisabled: async () => false,
    },
    issues: {
      readLedger: () => [],
      fetchPlatformIssues: async () => ({ ok: true, page: { issues: [], totalCount: 0 } }),
      resolveGithubEnhancement: async () => null,
      searchAuthoredIssues: async () => ({ issues: [], totalCount: 0 }),
    },
  };
  const tools = createHostSessionTools(ports);
  const call = (authorized = true) => ({
    owner, signal: new AbortController().signal, callerDocument: 'doc-1',
    ...(authorized ? { assertCallerAuthorized() {} } : {}),
  });
  return {
    root, ownerDir, project, tools, ports, counts, published, permissions, call,
    switchOwner() { owner = { dataOwnerId: 'owner-b', ownerGeneration: owner.ownerGeneration + 1 }; },
    setHeld(value: boolean) { held = value; hold += 1; },
  };
}

test('untrusted callers reach no help model, draft file, memory reset, or conversion write', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.project, 'CLAUDE.md'), '# Rules\n');
  const detected = await f.tools['maker:cross-agent:detect'](f.call(), f.project, 'codex');
  const refused = { ...f.call(), assertCallerAuthorized() { throw Object.assign(new Error('untrusted'), { code: 'PERMISSION_DENIED' }); } };
  for (const caller of [f.call(false), refused]) {
    await assert.rejects(async () => f.tools['maker:help:ask'](caller, question), { code: 'PERMISSION_DENIED' });
    await assert.rejects(async () => f.tools['maker:help:feedback:create'](caller, { question: 'q', answer: '', title: 't', body: '', locale: 'en' }), { code: 'PERMISSION_DENIED' });
    await assert.rejects(async () => f.tools['maker:maker-memory:reset'](caller), { code: 'PERMISSION_DENIED' });
    await assert.rejects(async () => f.tools['maker:cross-agent:convert'](caller, detected.items), { code: 'PERMISSION_DENIED' });
  }
  assert.deepEqual(f.counts, { model: 0, reset: 0, setExpanded: 0 });
  assert.equal(existsSync(path.join(f.root, 'help-feedback-drafts.json')), false);
  assert.equal(existsSync(path.join(f.project, 'AGENTS.md')), false);
  assert.deepEqual(await f.tools['maker:cross-agent:convert'](f.call(), detected.items), { total: 1, successCount: 1, skippedCount: 0, failedCount: 0 });
  assert.deepEqual(await f.tools['maker:help:ask'](f.call(), question), { kind: 'ai', answer: 'Open providers', action: { kind: 'settings-tab', tab: 'providers' } });
});

test('memory reset refuses a held profile, a new hold generation, or a new account before touching memory', async t => {
  const f = await fixture(t);
  f.setHeld(true);
  await assert.rejects(async () => f.tools['maker:maker-memory:reset'](f.call()), { code: 'PRECONDITION_FAILED' });
  f.setHeld(false);
  const stale = f.call();
  f.switchOwner();
  await assert.rejects(async () => f.tools['maker:maker-memory:reset'](stale), { code: 'OWNER_CHANGED' });
  assert.equal(f.counts.reset, 0);
  assert.deepEqual(await f.tools['maker:maker-memory:reset'](f.call()), { removedCount: 3 });
  assert.equal(f.counts.reset, 1);
});

test('a Host worker permission reset clears the file and pushes the cleared value to windows', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.ownerDir, 'orca-worker-creation.json'), '"auto"\n');
  const mirror: { mode: OrcaWorkerPermissionMode | null } = { mode: 'auto' };
  const channel = 'maker:worker-permission-preference';
  await assert.rejects(async () => f.tools[channel](f.call(), { kind: 'reset' }), { code: 'PERMISSION_DENIED' });
  f.setHeld(true);
  await assert.rejects(async () => f.tools[channel](f.call(), { kind: 'reset', confirmedFullAccess: true }), { code: 'PRECONDITION_FAILED' });
  f.setHeld(false);
  assert.equal(await f.permissions.read(), 'auto');
  assert.equal(f.published.length, 0);
  assert.deepEqual(await f.tools[channel](f.call(), { kind: 'reset', confirmedFullAccess: true }), {
    defaultMode: 'bypassPermissions', override: null, canSkipFullAccessConfirmation: true, followsLeadPermissionDefault: true,
  });
  for (const { channel: name, payload } of f.published)
    if (name === 'maker:worker-creation-prefs:apply') mirror.mode = (payload as { workerPermissionMode: null }).workerPermissionMode;
  assert.equal(f.published.length, 1);
  assert.deepEqual((f.published[0].payload as { ownerStamp: unknown }).ownerStamp, { dataOwnerId: 'owner-a', ownerGeneration: 1 });
  assert.equal(mirror.mode, await f.permissions.read());
  assert.equal((await f.tools[channel](f.call(), undefined)).override, mirror.mode);
});

test('branch preference apply and get share one writer across 100 interleavings and drop replies after an account switch', async t => {
  const f = await fixture(t);
  const baseRepo = path.join(f.root, 'repo');
  const get = 'maker:get-new-maker-worktree-branch-pref';
  const apply = 'maker:apply-new-maker-worktree-branch-pref';
  const pairs = Array.from({ length: 100 }, (_, i) => (async () => {
    const applied = await f.tools[apply](f.call(), { baseRepo, sourceBranch: `topic-${i}` }) as Revision;
    const read = await f.tools[get](f.call(), { baseRepo }) as Revision;
    assert.ok(read.revision >= applied.revision);
    return applied.revision;
  })());
  const revisions = (await Promise.all(pairs)).sort((a, b) => a - b);
  assert.deepEqual(revisions, Array.from({ length: 100 }, (_, i) => i + 1));
  assert.equal((await f.tools[get](f.call(), { baseRepo }) as Revision).revision, 100);
  assert.equal(f.published.filter(event => event.channel === 'maker:new-maker-worktree-branch:changed').length, 100);
  const stale = f.call();
  f.switchOwner();
  await assert.rejects(async () => f.tools[get](stale, { baseRepo }), { code: 'OWNER_CHANGED' });
  await assert.rejects(async () => f.tools[apply](stale, { baseRepo, sourceBranch: 'late' }), { code: 'OWNER_CHANGED' });
  const stored = JSON.parse(await readFile(path.join(f.root, 'new-maker-worktree-branch-preferences.json'), 'utf8'));
  assert.deepEqual(await f.tools[get](f.call(), { baseRepo }), stored.preferences[path.resolve(baseRepo)]);
  assert.equal(f.published.length, 100);
});

test('branch preference writes recheck write admission after queuing and before publication', async t => {
  const f = await fixture(t);
  const baseRepo = path.join(f.root, 'repo');
  const apply = async (sourceBranch: string) => f.tools['maker:apply-new-maker-worktree-branch-pref'](f.call(), { baseRepo, sourceBranch }) as Promise<Revision>;
  const staged = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = fs.writeFile;
  let stagingCount = 0;
  t.mock.method(fs, 'writeFile', async (...args: Parameters<typeof fs.writeFile>) => {
    await original(...args);
    if (++stagingCount !== 1) return;
    staged.resolve();
    await release.promise;
  });
  const first = assert.rejects(apply('in-flight'), { code: 'PRECONDITION_FAILED' });
  await staged.promise;
  const queued = assert.rejects(apply('queued'), { code: 'PRECONDITION_FAILED' });
  f.setHeld(true);
  f.setHeld(false);
  release.resolve();
  await Promise.all([first, queued]);
  assert.equal(stagingCount, 1);
  assert.equal(f.published.length, 0);
  assert.deepEqual((await readdir(f.root)).sort(), ['owner', 'project']);
  const applied = await apply('current');
  assert.equal(applied.revision, 1);
  assert.equal(f.published.length, 1);
});

test('branch preference rejects a stale reply and push after the preference was committed', async context => {
  const state = await fixture(context);
  const baseRepo = path.join(state.root, 'repo');
  const file = path.join(state.root, 'new-maker-worktree-branch-preferences.json');
  const rename = fs.rename;
  context.mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
    await rename(...args);
    if (args[1] === file) {
      state.setHeld(true);
      state.setHeld(false);
    }
  });
  await assert.rejects(async () => state.tools['maker:apply-new-maker-worktree-branch-pref'](state.call(), {
    baseRepo, sourceBranch: 'committed',
  }), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(state.published, []);
  assert.deepEqual(await state.tools['maker:get-new-maker-worktree-branch-pref'](state.call(), { baseRepo }), {
    baseRepo, sourceBranch: 'committed', revision: 1,
  });
});

test('feedback draft rejects a stale owner reply without rolling back the committed draft', async context => {
  const state = await fixture(context);
  const file = path.join(state.root, 'help-feedback-drafts.json');
  const rename = fs.rename;
  context.mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
    await rename(...args);
    if (args[1] === file) state.switchOwner();
  });
  const draft = { question: 'q', answer: '', title: 'feedback', body: 'details', locale: 'en' };
  await assert.rejects(async () => state.tools['maker:help:feedback:create'](state.call(), draft), { code: 'OWNER_CHANGED' });
  const stored = JSON.parse(await readFile(file, 'utf8')) as { id: string; title: string }[];
  assert.equal(stored.length, 1);
  assert.equal(stored[0]?.title, draft.title);
  assert.ok(stored[0]?.id);
  assert.deepEqual((await readdir(state.root)).sort(), ['help-feedback-drafts.json', 'owner', 'project']);
});

for (const code of ['OWNER_CHANGED', 'PRECONDITION_FAILED'] as const) {
  test('conversion withholds the terminal step and summary after ' + code, async context => {
    const state = await fixture(context);
    const target = path.join(state.project, 'AGENTS.md');
    await writeFile(path.join(state.project, 'CLAUDE.md'), '# Rules\n');
    const detected = await state.tools['maker:cross-agent:detect'](state.call(), state.project, 'codex');
    assert.equal(detected.items.length, 1);
    const stage = fs.writeFile;
    context.mock.method(fs, 'writeFile', async (...args: Parameters<typeof fs.writeFile>) => {
      await stage(...args);
      if (args[0] !== target) return;
      if (code === 'OWNER_CHANGED') state.switchOwner();
      else {
        state.setHeld(true);
        state.setHeld(false);
      }
    });
    await assert.rejects(async () => state.tools['maker:cross-agent:convert'](state.call(), detected.items), { code });
    assert.equal(await readFile(target, 'utf8'), '# Rules\n');
    assert.deepEqual(state.published, [{
      channel: 'maker:cross-agent:step', payload: { itemId: detected.items[0]?.id, status: 'running' },
    }]);
  });
}

test('read paths recheck the account and hold generation and never rewrite a snapshot', async t => {
  const f = await fixture(t);
  const snapshotFile = path.join(f.ownerDir, 'my-issues-snapshot.json');
  await writeFile(snapshotFile, '{"snapshot":');
  assert.equal(await f.tools['maker:issues:snapshot-mine'](f.call()), null);
  assert.equal(await readFile(snapshotFile, 'utf8'), '{"snapshot":');
  const original = f.ports.help.readRecentSessionAgent;
  f.ports.help.readRecentSessionAgent = async () => { f.setHeld(false); return original(); };
  const tools = createHostSessionTools(f.ports);
  assert.deepEqual(await tools['maker:help:ask'](f.call(), question), { kind: 'no-answer' });
  f.ports.issues.fetchPlatformIssues = async () => { f.setHeld(false); return { ok: true, page: { issues: [], totalCount: 0 } }; };
  await assert.rejects(async () => createHostSessionTools(f.ports)['maker:issues:list-mine'](f.call(), { force: true }),
    { code: 'PRECONDITION_FAILED' });
  assert.equal(await readFile(snapshotFile, 'utf8'), '{"snapshot":');
  assert.deepEqual((await readdir(f.ownerDir)).sort(), ['my-issues-snapshot.json']);
  const slow = (globalThis as Record<symbol, { first: number[] } | undefined>)[SLOW_FS];
  if (process.env.CINDY_TEST_SLOW_FS === '1') assert.ok(slow?.first.some(delay => delay > 0));
});
