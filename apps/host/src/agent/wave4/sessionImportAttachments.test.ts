import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { captureProjectRoot } from '@cindy/maker-core/at-resources';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { forgetProjectRootIdentity, recordProjectRoot } from '../../../../desktop/src/main/projectDirectoryStore.js';
import { antigravityAdapter } from '../../../../desktop/src/main/session-import/sources/antigravity.js';
import { deepseekAdapter } from '../../../../desktop/src/main/session-import/sources/deepseek.js';
import { opencodeAdapter, parseOpenCodeMessage } from '../../../../desktop/src/main/session-import/sources/opencode.js';
import { captureImportRequest, ImportAdmissionError, installImportRuntime, withImportRequest } from '../../../../desktop/src/main/session-import/sessionImportOwnership.js';
import type { ImportJobView, SourceAdapter } from '../../../../desktop/src/main/session-import/types.js';
import { createMessageSink } from '../../../../desktop/src/main/session-import/writer.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { pinDirectory } from '../../../../desktop/src/main/utils/pinnedDirectory.js';
import { createHostDocumentRegistry, getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import { hostBlobStore, hostMediaJournal } from '../../media-store.js';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { bindSessionImportAttachment } from './sessionImportAttachmentCore.js';
import { createHostSessionImportRuntime } from './sessionImportRuntime.js';

const probeEntry = fileURLToPath(new URL('../../../../desktop/src/main/session-import/importDirectoryProcess.ts', import.meta.url));
const timeout = 60_000;

const LOCAL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6g2AAAAAASUVORK5CYII=',
  'base64',
);
const INLINE_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const INLINE_PNG = Buffer.from(INLINE_PNG_B64, 'base64');
const SECRET_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function strictDestinationPin(profile: string, current: () => boolean) {
  const identity = fs.lstatSync(profile, { bigint: true });
  const importsRoot = ownerScopedUserDataPath('session-imports');
  const refused = (): never => { throw Object.assign(Error('destination refused'), { code: 'PRECONDITION_FAILED' }); };
  return (directory: string) => {
    if (!current() || directory !== profile) refused();
    const lock = ownerScopedUserDataPath('project-operation-locks');
    fs.mkdirSync(lock, { recursive: true });
    const directories = new Map([[lock, pinDirectory(profile, lock, { allowChildChanges: true })]]);
    const verify = () => {
      if (!current()) refused();
      for (const [name, pin] of directories) {
        const stat = fs.lstatSync(name, { bigint: true });
        if (!stat.isDirectory() || !stat.ino || stat.dev !== pin.stat.dev || stat.ino !== pin.stat.ino) refused();
      }
    };
    return {
      identity: identity.dev + ':' + identity.ino,
      assertCurrent: verify,
      pathFor(file: string) {
        verify();
        if (!path.isAbsolute(file) || path.resolve(file) !== file) refused();
        const relative = path.relative(importsRoot, file).split(path.sep).join('/');
        if (relative !== '' && !/^[\w-]+\.json$/.test(relative)) refused();
        let parent = path.dirname(file);
        while (!fs.lstatSync(parent, { bigint: true, throwIfNoEntry: false })) parent = path.dirname(parent);
        const pin = directories.get(parent) ?? pinDirectory(path.parse(parent).root, parent, { allowChildChanges: true });
        directories.set(parent, pin);
        return path.join(pin.path, path.relative(parent, file));
      },
      close() {
        for (const pin of directories.values()) pin.close();
        directories.clear();
      },
    };
  };
}

async function createAttachmentFixture(t: TestContext, sources: readonly SourceAdapter[]) {
  const cleanup = lifoCleanup(t);
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'session-import-att-')));
  const prevEnv = {
    CINDY_HOST_APP_DATA_DIR: process.env.CINDY_HOST_APP_DATA_DIR,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    DSH_HOME: process.env.DSH_HOME,
    ANTIGRAVITY_HOME: process.env.ANTIGRAVITY_HOME,
    OPENCODE_DB: process.env.OPENCODE_DB,
  };
  const home = path.join(base, 'home');
  const profile = path.join(base, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const retired = path.join(base, 'retired');
  const authorizedDir = path.join(base, 'authorized-project');
  const assetsDir = path.join(authorizedDir, 'assets');
  const outsideDir = path.join(base, 'outside-secret-vault');
  const lockRoot = path.join(profile, 'locks');
  for (const dir of [home, profile, retired, assetsDir, outsideDir]) fs.mkdirSync(dir, { recursive: true });

  process.env.CINDY_HOST_APP_DATA_DIR = base;
  process.env.XDG_DATA_HOME = path.join(home, '.local', 'share');
  process.env.DSH_HOME = path.join(home, '.dsh');
  process.env.ANTIGRAVITY_HOME = path.join(home, '.gemini', 'antigravity-cli');
  delete process.env.OPENCODE_DB;

  const allowedImage = path.join(assetsDir, 'allowed.png');
  const missingImage = path.join(assetsDir, 'missing-never-created.png');
  const unreadableImage = path.join(assetsDir, 'unreadable-secret.png');
  const hardlinkTarget = path.join(assetsDir, 'hardlink-peer.png');
  const hardlinkImage = path.join(assetsDir, 'hardlink.png');
  const symlinkImage = path.join(assetsDir, 'symlink-to-vault.png');
  const symlinkDir = path.join(authorizedDir, 'symlinked-parent');
  const symlinkParentImage = path.join(symlinkDir, 'vault-secret.png');
  const outsideImage = path.join(outsideDir, 'vault-secret.png');

  fs.writeFileSync(allowedImage, LOCAL_PNG);
  fs.writeFileSync(unreadableImage, SECRET_PNG);
  if (process.platform !== 'win32') fs.chmodSync(unreadableImage, 0o000);
  fs.writeFileSync(hardlinkTarget, SECRET_PNG);
  fs.linkSync(hardlinkTarget, hardlinkImage);
  fs.writeFileSync(outsideImage, SECRET_PNG);
  if (process.platform !== 'win32') {
    fs.symlinkSync(outsideImage, symlinkImage);
    fs.symlinkSync(outsideDir, symlinkDir);
  }

  cleanup.after(() => {
    if (process.platform !== 'win32' && fs.existsSync(unreadableImage)) fs.chmodSync(unreadableImage, 0o644);
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(base, { recursive: true, force: true });
  });

  const state = { active: true, held: false, generation: 0, refusal: '' };
  const occupancy = await admitHostProfile(profile, base, {
    target: profile,
    importSource: retired,
    assertCurrent() { if (!state.active) throw Error('retired'); },
    async verifyRetirement(root) {
      return { profile: root, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => state.held);
  cleanup.after(() => occupancy.release());
  const lease = occupancy.admission!;
  assert.ok(lease);

  configureHostOwner({ userDataDir: profile, ownerId: 'first' });
  configureAppDataDir(base);
  fs.mkdirSync(lockRoot, { recursive: true });

  const dbPath = path.join(profile, 'account.db');
  const raw = new Database(dbPath);
  const client = createDbClientForHandle({ db: raw, drizzle: drizzle(raw, { schema }) });
  setCurrentDbClient(client, 'first');
  cleanup.after(() => { clearCurrentDbClient(client); if (raw.open) raw.close(); });

  for (const table of [schema.sessions, schema.messages, schema.sessionImports, schema.sessionPrRefs, schema.ghostCards, schema.mediaBlobs, schema.mediaRefs]) {
    const { name, columns } = getTableConfig(table);
    raw.exec('CREATE TABLE "' + name + '" (' + columns.map(c => '"' + c.name + '" ' + c.getSQLType() + (c.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
  }
  raw.exec('CREATE UNIQUE INDEX msgs ON messages(session_id,client_id)');
  await recordProjectRoot(await captureProjectRoot(authorizedDir), () => lease.assertCurrent());

  const documents = createHostDocumentRegistry();
  const progress: ImportJobView[] = [];
  const settled = new Map<string, PromiseWithResolvers<ImportJobView>>();
  const pinImport = strictDestinationPin(profile, () => state.active && !state.held);

  const runtime = createHostSessionImportRuntime({
    profileDir: profile,
    lockRoot,
    probeEntry,
    homeDir: home,
    sources,
    admission: () => state.active ? lease : null,
    maker: () => null,
    hostWriteRefusal: () => state.refusal || (state.held ? 'held' : null),
    profileHoldReason: () => state.held ? 'held' : null,
    profileHoldGeneration: () => state.generation,
    pinImport,
    listProviders: async () => [],
    codexAuthInjection: () => { throw Error('unexpected Codex route'); },
    sessionCreated() {},
    sendProgress(view) {
      progress.push(view);
      if (view.status !== 'running') settled.get(view.requestId)?.resolve(view);
    },
  });
  cleanup.after(() => runtime.drain());

  const scope = { instance: 'host', document: randomUUID(), owner: getActiveDataOwnerPushStamp() };
  const ticket = documents.control(scope, 'open', Date.now(), undefined, undefined);
  cleanup.after(() => { documents.control(scope, 'retire', null, null, null); });
  const callCtx = (): HostIpcHandlerContext => {
    const ctrl = new AbortController();
    const ctx: HostIpcHandlerContext = {
      caller: 'local',
      callerDocument: scope.document,
      owner: scope.owner,
      signal: ctrl.signal,
      assertCallerAuthorized() { getHostDocumentLifetime(ctx); },
      registerReplyCheck() {},
    };
    documents.bind(ctx, scope, ticket, () => true, false, []);
    return ctx;
  };

  const waitTerminal = async (requestId: string) => {
    const existing = progress.find(v => v.requestId === requestId && v.status !== 'running');
    if (existing) return existing;
    const p = Promise.withResolvers<ImportJobView>();
    settled.set(requestId, p);
    return p.promise;
  };

  return {
    base, home, profile, authorizedDir, assetsDir, outsideDir,
    allowedImage, missingImage, unreadableImage, hardlinkImage, symlinkImage, symlinkParentImage, outsideImage,
    state, lease, raw, client, runtime, callCtx, waitTerminal, pinImport, progress,
    readUserMessages() {
      return raw.prepare("SELECT content FROM messages WHERE role='user' ORDER BY created_at, id").pluck().all() as string[];
    },
    readMediaHashes() {
      return raw.prepare('SELECT hash FROM media_refs ORDER BY hash').pluck().all() as string[];
    },
    countCommittedSessions() {
      return Number(raw.prepare('SELECT count(*) FROM sessions WHERE hidden_at IS NULL').pluck().get());
    },
    countAllSessions() {
      return Number(raw.prepare('SELECT count(*) FROM sessions').pluck().get());
    },
  };
}

function writeOpenCodeFixture(home: string, projectDir: string, images: Array<{ mime: string; url: string }>) {
  const storage = path.join(home, '.local', 'share', 'opencode', 'storage');
  const sessionId = 'oc_mix_1';
  const msgId = 'msg_1';
  fs.mkdirSync(path.join(storage, 'session', 'proj'), { recursive: true });
  fs.mkdirSync(path.join(storage, 'message', sessionId), { recursive: true });
  fs.mkdirSync(path.join(storage, 'part', msgId), { recursive: true });
  fs.writeFileSync(path.join(storage, 'session', 'proj', `${sessionId}.json`), JSON.stringify({
    id: sessionId, title: 'OpenCode Mixed Images', directory: projectDir, time: { created: 1000, updated: 2000 },
  }));
  fs.writeFileSync(path.join(storage, 'message', sessionId, `${msgId}.json`), JSON.stringify({
    id: msgId, role: 'user', time: { created: 1100 },
  }));
  fs.writeFileSync(path.join(storage, 'part', msgId, 'p00.json'), JSON.stringify({
    id: 'p00', type: 'text', text: 'OpenCode mixed text',
  }));
  images.forEach((img, idx) => {
    fs.writeFileSync(path.join(storage, 'part', msgId, `p${String(idx + 1).padStart(2, '0')}.json`), JSON.stringify({
      id: `p${idx + 1}`, type: 'file', mime: img.mime, url: img.url,
    }));
  });
  return `opencode:${sessionId}`;
}

function writeDeepSeekFixture(home: string, projectDir: string, messages: Array<{ text: string; images: Array<Record<string, unknown>> }>) {
  const sessionId = 'ds_mix_1';
  const dir = path.join(home, '.dsh', 'sessions', sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const rows: unknown[] = [{ type: 'session', id: sessionId, cwd: projectDir, version: 1, createdAt: 1000 }];
  messages.forEach((msg, idx) => {
    rows.push({
      type: 'user/message',
      seq: idx + 1,
      time: 1100 + idx * 100,
      data: {
        content: [
          { type: 'text', text: msg.text },
          ...msg.images.map(att => ({ type: 'image', attachment: att })),
        ],
      },
    });
  });
  fs.writeFileSync(path.join(dir, 'session.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  return `deepseek:${sessionId}`;
}

function writeAntigravityFixture(home: string, projectDir: string, media: Array<{ uri: string; mime_type: string }>) {
  const convId = 'ag_mix_1';
  const agyRoot = path.join(home, '.gemini', 'antigravity-cli');
  const logsDir = path.join(agyRoot, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), JSON.stringify({
    type: 'USER_INPUT',
    timestamp: '2026-12-01T10:00:00Z',
    content: '<USER_REQUEST>Antigravity mixed text</USER_REQUEST>',
    media,
  }) + '\n');
  const sumDb = new Database(path.join(agyRoot, 'conversation_summaries.db'));
  sumDb.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, nesting_depth INTEGER, parent_conversation_id TEXT, created_time INTEGER, last_modified_time INTEGER)');
  sumDb.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?)').run(
    convId, 'Antigravity Mixed Images', JSON.stringify([pathToFileURL(projectDir).href]), 0, null, 1700000000000, 1700000005000,
  );
  sumDb.close();
  return `antigravity:${convId}`;
}

test('OpenCode, DeepSeek, and Antigravity import valid local and inline images while safely skipping unauthorized, missing, unreadable, symlink, and hardlink images', { timeout }, async t => {
  const f = await createAttachmentFixture(t, [opencodeAdapter, deepseekAdapter, antigravityAdapter]);

  const pin = f.pinImport(f.profile);
  try {
    assert.throws(() => pin.pathFor(f.allowedImage), { code: 'PRECONDITION_FAILED' });
    assert.throws(() => pin.pathFor(f.outsideImage), { code: 'PRECONDITION_FAILED' });
  } finally {
    pin.close();
  }

  const ocKey = writeOpenCodeFixture(f.home, f.authorizedDir, [
    { mime: 'image/png', url: pathToFileURL(f.allowedImage).href },
    { mime: 'image/png', url: `data:image/png;base64,${INLINE_PNG_B64}` },
    { mime: 'image/png', url: pathToFileURL(f.outsideImage).href },
    { mime: 'image/png', url: pathToFileURL(f.missingImage).href },
    ...(process.platform !== 'win32' ? [
      { mime: 'image/png', url: pathToFileURL(f.unreadableImage).href },
      { mime: 'image/png', url: pathToFileURL(f.symlinkImage).href },
      { mime: 'image/png', url: pathToFileURL(f.symlinkParentImage).href },
    ] : []),
    { mime: 'image/png', url: pathToFileURL(f.hardlinkImage).href },
  ]);

  const dsKey = writeDeepSeekFixture(f.home, f.authorizedDir, [
    {
      text: 'DeepSeek mixed text',
      images: [
        { path: f.allowedImage, mimeType: 'image/png' },
        { data: INLINE_PNG_B64, mimeType: 'image/png' },
        { path: f.outsideImage, mimeType: 'image/png' },
        { path: f.missingImage, mimeType: 'image/png' },
      ],
    },
    {
      text: 'DeepSeek text survives skipped image',
      images: [{ path: f.outsideImage, mimeType: 'image/png' }],
    },
  ]);

  const agKey = writeAntigravityFixture(f.home, f.authorizedDir, [
    { uri: pathToFileURL(f.allowedImage).href, mime_type: 'image/png' },
    { uri: pathToFileURL(f.outsideImage).href, mime_type: 'image/png' },
    { uri: pathToFileURL(f.missingImage).href, mime_type: 'image/png' },
    ...(process.platform !== 'win32' ? [{ uri: pathToFileURL(f.symlinkImage).href, mime_type: 'image/png' }] : []),
  ]);

  const openedForbidden: string[] = [];
  const origOpen = fs.promises.open;
  const origReadFile = fs.promises.readFile;
  const stderrChunks: string[] = [];
  const origStderrWrite = process.stderr.write.bind(process.stderr);

  t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof fs.promises.open>) => {
    const p = String(args[0]);
    if (p.includes('outside-secret-vault') || p.includes('vault-secret.png') || p.includes('hardlink.png') || p.includes('symlink-to-vault.png')) {
      openedForbidden.push(p);
    }
    return origOpen.apply(fs.promises, args);
  });
  t.mock.method(fs.promises, 'readFile', async (...args: Parameters<typeof fs.promises.readFile>) => {
    const p = String(args[0]);
    if (p.includes('outside-secret-vault') || p.includes('vault-secret.png')) openedForbidden.push(p);
    return origReadFile.apply(fs.promises, args);
  });
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return (origStderrWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  t.after(() => { process.stderr.write = origStderrWrite; });

  const job = await f.runtime.start(f.callCtx(), [ocKey, dsKey, agKey]);
  const terminal = await f.waitTerminal(job.requestId);
  assert.equal(terminal.status, 'done');
  assert.deepEqual(
    terminal.items.map(i => [i.key, i.status]),
    [[ocKey, 'ready'], [dsKey, 'ready'], [agKey, 'ready']],
  );
  assert.deepEqual(openedForbidden, []);

  const stderrText = stderrChunks.join('');
  assert.equal(stderrText.includes('outside-secret-vault'), false);
  assert.equal(stderrText.includes('vault-secret.png'), false);
  assert.equal(stderrText.includes('unreadable-secret.png'), false);
  assert.equal(stderrText.includes('missing-never-created.png'), false);

  const parsed = f.readUserMessages().map(raw => JSON.parse(raw));
  const ocMsg = parsed.find(m => typeof m === 'object' && m?.text === 'OpenCode mixed text');
  assert.ok(ocMsg, 'expected OpenCode message');
  assert.equal(ocMsg.images.length, 2);
  const ocBytes = ocMsg.images.map((img: { url: string }) => fs.readFileSync(hostBlobStore.resolveSafe(img.url).absPath));
  assert.deepEqual(ocBytes, [LOCAL_PNG, INLINE_PNG]);

  const dsMsg1 = parsed.find(m => typeof m === 'object' && m?.text === 'DeepSeek mixed text');
  assert.ok(dsMsg1, 'expected DeepSeek mixed message');
  assert.equal(dsMsg1.images.length, 2);
  const dsBytes = dsMsg1.images.map((img: { url: string }) => fs.readFileSync(hostBlobStore.resolveSafe(img.url).absPath));
  assert.deepEqual(dsBytes, [LOCAL_PNG, INLINE_PNG]);

  const dsMsg2 = parsed.find(m => m === 'DeepSeek text survives skipped image');
  assert.equal(dsMsg2, 'DeepSeek text survives skipped image');

  const agMsg = parsed.find(m => typeof m === 'object' && m?.text === 'Antigravity mixed text');
  assert.ok(agMsg, 'expected Antigravity message');
  assert.equal(agMsg.images.length, 1);
  assert.deepEqual(fs.readFileSync(hostBlobStore.resolveSafe(agMsg.images[0].url).absPath), LOCAL_PNG);

  const hashes = f.readMediaHashes();
  assert.equal(hashes.length, 5);
  assert.equal(f.countCommittedSessions(), 3);
});

const RENAME_RESTRICTION_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function isRenameRestrictionError(error: unknown): error is NodeJS.ErrnoException {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && RENAME_RESTRICTION_CODES.has(code);
}

function cloneStatWithChangedIdentity(stat: fs.BigIntStats): fs.BigIntStats {
  const cloned = Object.assign(Object.create(Object.getPrototypeOf(stat)), stat) as fs.BigIntStats;
  cloned.ino = stat.ino + 1n;
  cloned.ctimeNs = stat.ctimeNs + 1n;
  return cloned;
}

type MidFlightFault =
  | 'revoke-grant'
  | 'revoke-during-eacces'
  | 'account-switch'
  | 'stale-generation'
  | 'hold'
  | 'write-loss'
  | 'cancel'
  | 'root-swap'
  | 'file-swap';

interface MidFlightFaultOptions {
  simulateRenameError?: 'EPERM' | 'EBUSY' | 'EACCES' | 'EIO' | 'PRECONDITION_FAILED';
  onObserver?: (state: MidFlightFaultObserver) => void;
}

interface MidFlightFaultObserver {
  triggered: boolean;
  faultDoneSettled: boolean;
  renameAttempts: number;
  renameRestrictionCode: string | null;
  swapMode: 'none' | 'real-rename' | 'controlled-identity-change';
  identityCheckHits: number;
  openedHandleCloseCount: number;
  replacementExistsAfter: boolean;
}

async function runMidFlightFaultCase(
  t: TestContext,
  fault: MidFlightFault,
  options: MidFlightFaultOptions = {},
): Promise<MidFlightFaultObserver> {
  const f = await createAttachmentFixture(t, [deepseekAdapter]);
  const targetFile = fault === 'revoke-during-eacces' ? f.unreadableImage : f.allowedImage;
  const dsKey = writeDeepSeekFixture(f.home, f.authorizedDir, [
    { text: 'Should abort on ' + fault, images: [{ path: targetFile, mimeType: 'image/png' }] },
  ]);

  const observer: MidFlightFaultObserver = {
    triggered: false,
    faultDoneSettled: false,
    renameAttempts: 0,
    renameRestrictionCode: null,
    swapMode: 'none',
    identityCheckHits: 0,
    openedHandleCloseCount: 0,
    replacementExistsAfter: false,
  };
  options.onObserver?.(observer);

  let activeJobId = '';
  let injectionError: unknown;
  let controlledIdentityTarget: 'dir' | 'file' | null = null;
  const ctx = f.callCtx();
  const origOpen = fs.promises.open;
  const origLstatSync = fs.lstatSync;
  const origRenameSync = fs.renameSync;
  const origDirStat = fs.lstatSync(f.assetsDir, { bigint: true });
  const origFileStat = fs.lstatSync(f.allowedImage, { bigint: true });
  const replacementPath = path.join(f.assetsDir, 'swapped.png');

  if (fault === 'root-swap' || fault === 'file-swap') {
    t.mock.method(fs, 'lstatSync', ((...args: Parameters<typeof fs.lstatSync>) => {
      const stat = origLstatSync.apply(fs, args);
      if (!stat || !controlledIdentityTarget || typeof stat.dev !== 'bigint' || typeof stat.ino !== 'bigint') return stat;
      const bigStat = stat as fs.BigIntStats;
      const matchesDir = controlledIdentityTarget === 'dir'
        && bigStat.isDirectory()
        && bigStat.dev === origDirStat.dev
        && bigStat.ino === origDirStat.ino;
      const matchesFile = controlledIdentityTarget === 'file'
        && bigStat.isFile()
        && bigStat.dev === origFileStat.dev
        && bigStat.ino === origFileStat.ino;
      if (matchesDir || matchesFile) {
        observer.identityCheckHits++;
        return cloneStatWithChangedIdentity(bigStat);
      }
      return stat;
    }) as typeof fs.lstatSync);
  }

  if (options.simulateRenameError) {
    const simulatedCode = options.simulateRenameError;
    t.mock.method(fs, 'renameSync', ((oldPath: fs.PathLike, newPath: fs.PathLike) => {
      const matchesTarget = (fault === 'root-swap' && String(oldPath) === f.authorizedDir)
        || (fault === 'file-swap' && String(newPath) === f.allowedImage);
      if (matchesTarget) {
        throw Object.assign(new Error(`simulated rename failure (${simulatedCode})`), { code: simulatedCode });
      }
      return origRenameSync.call(fs, oldPath, newPath);
    }) as typeof fs.renameSync);
  }

  const faultDone = Promise.withResolvers<void>();
  faultDone.promise.catch(() => {});
  const settleResolve = () => {
    if (!observer.faultDoneSettled) {
      observer.faultDoneSettled = true;
      faultDone.resolve();
    }
  };
  const settleReject = (error: unknown) => {
    if (!observer.faultDoneSettled) {
      observer.faultDoneSettled = true;
      faultDone.reject(error);
    }
  };

  t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof fs.promises.open>) => {
    const p = String(args[0]);
    if (!observer.triggered && path.basename(p) === path.basename(targetFile)) {
      observer.triggered = true;
      let openedHandle: fs.promises.FileHandle | undefined;
      try {
        if (fault === 'revoke-grant' || fault === 'revoke-during-eacces') {
          await forgetProjectRootIdentity(f.authorizedDir, () => f.lease.assertCurrent());
        } else if (fault === 'account-switch') {
          commitVolatileAppSession('cloud', 'second', true);
        } else if (fault === 'stale-generation') {
          commitVolatileAppSession('cloud', 'first', true);
        } else if (fault === 'hold') {
          f.state.held = true;
          f.state.generation++;
        } else if (fault === 'write-loss') {
          f.state.active = false;
        } else if (fault === 'cancel') {
          assert.equal(await f.runtime.cancel(ctx, activeJobId), true);
        } else if (fault === 'root-swap') {
          const moved = f.authorizedDir + '-moved';
          observer.renameAttempts++;
          try {
            fs.renameSync(f.authorizedDir, moved);
            fs.mkdirSync(f.authorizedDir, { recursive: true });
            observer.swapMode = 'real-rename';
          } catch (error) {
            if (!isRenameRestrictionError(error)) throw error;
            observer.renameRestrictionCode = error.code ?? null;
            observer.swapMode = 'controlled-identity-change';
            controlledIdentityTarget = 'dir';
          }
          openedHandle = await origOpen.apply(fs.promises, args);
          const origClose = openedHandle.close.bind(openedHandle);
          openedHandle.close = async () => {
            observer.openedHandleCloseCount++;
            return origClose();
          };
          settleResolve();
          return openedHandle;
        } else if (fault === 'file-swap') {
          openedHandle = await origOpen.apply(fs.promises, args);
          const origClose = openedHandle.close.bind(openedHandle);
          openedHandle.close = async () => {
            observer.openedHandleCloseCount++;
            return origClose();
          };
          fs.writeFileSync(replacementPath, SECRET_PNG);
          observer.renameAttempts++;
          try {
            fs.renameSync(replacementPath, f.allowedImage);
            observer.swapMode = 'real-rename';
          } catch (error) {
            fs.rmSync(replacementPath, { force: true });
            if (!isRenameRestrictionError(error)) throw error;
            observer.renameRestrictionCode = error.code ?? null;
            observer.swapMode = 'controlled-identity-change';
            controlledIdentityTarget = 'file';
          }
          settleResolve();
          return openedHandle;
        }
        settleResolve();
      } catch (error) {
        injectionError = error;
        if (openedHandle) await openedHandle.close().catch(() => {});
        settleReject(error);
        throw error;
      }
    }
    return origOpen.apply(fs.promises, args);
  });

  const pausesWithoutDbWrite = fault === 'account-switch' || fault === 'stale-generation' || fault === 'hold' || fault === 'write-loss';
  const job = await f.runtime.start(ctx, [dsKey]);
  activeJobId = job.requestId;
  try {
    if (pausesWithoutDbWrite) {
      await Promise.race([faultDone.promise, f.waitTerminal(job.requestId)]);
    } else {
      await Promise.race([
        faultDone.promise,
        f.waitTerminal(job.requestId).then(() => {
          if (!observer.triggered) {
            throw Error('Import reached terminal state before fault injection triggered: ' + fault);
          }
        }),
      ]);
      await faultDone.promise;
      await f.waitTerminal(job.requestId);
    }
  } finally {
    controlledIdentityTarget = null;
    await f.runtime.drain();
    observer.replacementExistsAfter = fs.existsSync(replacementPath);
  }
  if (injectionError !== undefined) throw injectionError;

  assert.equal(observer.triggered, true);
  assert.equal(observer.faultDoneSettled, true);
  assert.equal(f.countCommittedSessions(), 0);
  assert.equal(f.readUserMessages().length, 0);
  assert.equal(f.readMediaHashes().length, 0);
  if (pausesWithoutDbWrite) {
    assert.equal(f.progress.some(v => v.status === 'done'), false);
  } else if (fault === 'cancel') {
    assert.equal(f.countAllSessions(), 0);
    assert.equal(f.progress.at(-1)?.status, 'cancelled');
  } else {
    assert.equal(f.countAllSessions(), 0);
    assert.equal(f.progress.at(-1)?.items[0]?.status, 'failed');
  }
  if (fault === 'root-swap' || fault === 'file-swap') {
    assert.equal(observer.openedHandleCloseCount, 1);
    assert.equal(observer.replacementExistsAfter, false);
  }
  return observer;
}

for (const fault of ['revoke-grant', 'revoke-during-eacces', 'account-switch', 'stale-generation', 'hold', 'write-loss', 'cancel', 'root-swap', 'file-swap'] as const) {
  if (fault === 'revoke-during-eacces' && process.platform === 'win32') continue;
  test('mid-flight attachment fault strictly aborts import without swallowing: ' + fault, { timeout }, async t => {
    const observer = await runMidFlightFaultCase(t, fault);
    if (fault === 'root-swap' || fault === 'file-swap') {
      assert.equal(observer.renameAttempts, 1);
      if (process.platform !== 'win32') {
        assert.equal(observer.swapMode, 'real-rename');
      } else if (observer.swapMode === 'controlled-identity-change') {
        assert.ok(observer.renameRestrictionCode && RENAME_RESTRICTION_CODES.has(observer.renameRestrictionCode));
        assert.ok(observer.identityCheckHits >= 1);
      } else {
        assert.equal(observer.swapMode, 'real-rename');
      }
    }
  });
}

test('root-swap under directory-lock rename restriction (simulated EPERM) enforces production write refusal via controlled identity change', { timeout }, async t => {
  const observer = await runMidFlightFaultCase(t, 'root-swap', { simulateRenameError: 'EPERM' });
  assert.equal(observer.renameAttempts, 1);
  assert.equal(observer.renameRestrictionCode, 'EPERM');
  assert.equal(observer.swapMode, 'controlled-identity-change');
  assert.ok(observer.identityCheckHits >= 1);
});

test('file-swap under open-file rename restriction (simulated EBUSY) cleans replacement, closes handle, and enforces production write refusal', { timeout }, async t => {
  const observer = await runMidFlightFaultCase(t, 'file-swap', { simulateRenameError: 'EBUSY' });
  assert.equal(observer.renameAttempts, 1);
  assert.equal(observer.renameRestrictionCode, 'EBUSY');
  assert.equal(observer.swapMode, 'controlled-identity-change');
  assert.ok(observer.identityCheckHits >= 1);
  assert.equal(observer.openedHandleCloseCount, 1);
  assert.equal(observer.replacementExistsAfter, false);
});

test('unexpected fault-injection errors fail fast, settle faultDone, close opened handles, and are never mistaken for product rejection', { timeout }, async t => {
  const cases = [
    { fault: 'root-swap' as const, code: 'EIO' as const },
    { fault: 'file-swap' as const, code: 'EIO' as const },
    { fault: 'file-swap' as const, code: 'PRECONDITION_FAILED' as const },
  ];
  for (const { fault, code } of cases) {
    await t.test(`${fault} (${code})`, async st => {
      let observed: MidFlightFaultObserver | undefined;
      await assert.rejects(
        runMidFlightFaultCase(st, fault, {
          simulateRenameError: code,
          onObserver: state => { observed = state; },
        }),
        { code },
      );
      assert.ok(observed);
      assert.equal(observed.triggered, true);
      assert.equal(observed.faultDoneSettled, true);
      assert.equal(observed.renameAttempts, 1);
      assert.equal(observed.swapMode, 'none');
      assert.equal(observed.identityCheckHits, 0);
      assert.equal(observed.replacementExistsAfter, false);
      if (fault === 'file-swap') {
        assert.equal(observed.openedHandleCloseCount, 1);
      }
    });
  }
});

test('bindSessionImportAttachment enforces grant checks, releases handles, and rejects post-close use', { timeout }, async t => {
  const f = await createAttachmentFixture(t, []);
  const check = () => f.lease.assertCurrent();
  assert.equal(bindSessionImportAttachment('relative/path.png', check), null);
  assert.equal(bindSessionImportAttachment(f.outsideImage, check), null);
  assert.equal(bindSessionImportAttachment(f.missingImage, check), null);
  assert.equal(bindSessionImportAttachment(f.hardlinkImage, check), null);
  if (process.platform !== 'win32') {
    assert.equal(bindSessionImportAttachment(f.symlinkImage, check), null);
    assert.equal(bindSessionImportAttachment(f.symlinkParentImage, check), null);
  }
  const bound = bindSessionImportAttachment(f.allowedImage, check);
  assert.ok(bound);
  try {
    assert.ok(bound.path().endsWith(path.basename(f.allowedImage)));
    bound.assertAuthorized?.();
  } finally {
    bound.close();
    bound.close();
  }
  assert.throws(() => bound.assertAuthorized?.(), { code: 'PRECONDITION_FAILED' });
  assert.throws(() => bound.path(), { code: 'PRECONDITION_FAILED' });
});

test('desktop message sink skips missing or unreadable local images without logging paths and still propagates account switch', { timeout }, async t => {
  const f = await createAttachmentFixture(t, []);
  const ingested: Buffer[] = [];
  installImportRuntime({
    scanPaths: () => ({ userData: f.profile, appData: f.base, dialogues: [], homeDir: f.home }),
    allocateDialogueWorkspace: async (sessionId) => path.join(f.profile, 'dialogues', sessionId),
    startProbe: () => { throw Error('unexpected probe'); },
    resolveRoute: async () => ({ agentKind: 'cc', model: 'test', providerId: null, effort: 'high', permissionMode: 'ask' }),
    sessionCreated() {},
    sendProgress() {},
    codex: async () => { throw Error('unexpected codex'); },
    modelProvider: async () => 'test',
    media: async () => ({
      ingest: async input => {
        if (!input.buffer) throw Error('expected bytes');
        ingested.push(Buffer.from(input.buffer));
        return { hash: 'b'.repeat(64), ext: '.png', mimeType: input.mimeType, bytes: input.buffer.length,
          url: 'cindy-media://blobs/desktop-fixture.png', deduplicated: false, refIds: [] };
      },
      refs: async () => null,
      capture: () => hostMediaJournal.captureMediaRefCompensationScope(),
    }),
  });

  const stderrChunks: string[] = [];
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return (origStderrWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  t.after(() => { process.stderr.write = origStderrWrite; });

  const req = captureImportRequest();
  await withImportRequest(req, async () => {
    const sink = createMessageSink({ sessionId: 'desktop-s1', agentKind: null });
    await sink.push({
      key: 'm1',
      role: 'user',
      content: 'Desktop fallback text',
      createdAt: 1000,
      images: [
        { mimeType: 'image/png', filePath: f.allowedImage },
        { mimeType: 'image/png', filePath: f.missingImage },
        ...(process.platform !== 'win32' ? [{ mimeType: 'image/png', filePath: f.unreadableImage }] : []),
      ],
    });
    await sink.flush();
  });
  assert.deepEqual(ingested, [LOCAL_PNG]);
  const stderrText = stderrChunks.join('');
  assert.equal(stderrText.includes('missing-never-created.png'), false);
  assert.equal(stderrText.includes('unreadable-secret.png'), false);

  const req2 = captureImportRequest();
  await withImportRequest(req2, async () => {
    const sink = createMessageSink({ sessionId: 'desktop-s2', agentKind: null });
    commitVolatileAppSession('cloud', 'switched-desktop', true);
    await assert.rejects(
      sink.push({
        key: 'm2',
        role: 'user',
        content: 'Desktop switch',
        createdAt: 2000,
        images: [{ mimeType: 'image/png', filePath: f.missingImage }],
      }),
      ImportAdmissionError,
    );
  });
});

test('parseOpenCodeMessage converts local file URLs with spaces and escapes on Windows and POSIX while rejecting UNC, plain, and malformed URLs', () => {
  const winExpected = 'D:\\work space\\repo\\image #1.png';
  const winUrl = pathToFileURL(winExpected, { windows: true }).href;
  const winLocalhostExpected = 'D:\\work space\\repo\\image #1%20copy.png';
  const winLocalhostUrl = 'file://localhost/D:/work%20space/repo/image%20%231%2520copy.png';
  const winRejected = [
    'file://server/share/image.png',
    'file://127.0.0.1/D:/image.png',
    'file:////server/share/image.png',
    'file:///%5C%5Cserver%5Cshare%5Cimage.png',
    'file://user:pass@localhost/D:/image.png',
    'file:///D:/image.png?v=1',
    'file:///D:/image.png#frag',
    'file:///D:/bad%ZZ.png',
    'file:///D:/nul%00.png',
    'file:///D:/a%2Fb.png',
    'file:///D:/a%5Cb.png',
    'file:/D:/image.png',
    'file:///tmp/image.png',
    winExpected,
    '/tmp/work space/repo/image #1.png',
    'https://example.com/image.png',
  ];
  const winMsgs = parseOpenCodeMessage({
    id: 'oc-win',
    role: 'user',
    createdAt: 1000,
    data: {},
    parts: [
      { type: 'text', text: 'win images' },
      { type: 'file', mime: 'image/png', url: winUrl },
      { type: 'file', mime: 'image/png', url: winLocalhostUrl },
      { type: 'file', mime: 'image/png', url: `data:image/png;base64,${INLINE_PNG_B64}` },
      ...winRejected.map(url => ({ type: 'file', mime: 'image/png', url })),
    ],
  }, { windows: true });
  assert.equal(winMsgs.length, 1);
  assert.deepEqual(winMsgs[0]!.images, [
    { mimeType: 'image/png', filePath: winExpected },
    { mimeType: 'image/png', filePath: winLocalhostExpected },
    { mimeType: 'image/png', base64Data: INLINE_PNG_B64 },
  ]);
  for (const img of winMsgs[0]!.images!.slice(0, 2)) {
    assert.ok(img.filePath);
    assert.equal(path.win32.isAbsolute(img.filePath), true);
    assert.equal(path.win32.resolve(img.filePath), img.filePath);
  }

  const posixExpected = '/tmp/work space/repo/image #1.png';
  const posixUrl = pathToFileURL(posixExpected, { windows: false }).href;
  const posixLocalhostExpected = '/tmp/work space/repo/image #1%20copy.png';
  const posixLocalhostUrl = 'file://localhost/tmp/work%20space/repo/image%20%231%2520copy.png';
  const posixRejected = [
    'file://server/share/image.png',
    'file://127.0.0.1/tmp/image.png',
    'file:////server/share/image.png',
    'file://user:pass@localhost/tmp/image.png',
    'file:///tmp/image.png?v=1',
    'file:///tmp/image.png#frag',
    'file:///tmp/bad%ZZ.png',
    'file:///tmp/nul%00.png',
    'file:///tmp/a%2Fb.png',
    'file:/tmp/image.png',
    posixExpected,
    'https://example.com/image.png',
  ];
  const posixMsgs = parseOpenCodeMessage({
    id: 'oc-posix',
    role: 'user',
    createdAt: 1000,
    data: {},
    parts: [
      { type: 'text', text: 'posix images' },
      { type: 'file', mime: 'image/png', url: posixUrl },
      { type: 'file', mime: 'image/png', url: posixLocalhostUrl },
      ...posixRejected.map(url => ({ type: 'file', mime: 'image/png', url })),
    ],
  }, { windows: false });
  assert.equal(posixMsgs.length, 1);
  assert.deepEqual(posixMsgs[0]!.images, [
    { mimeType: 'image/png', filePath: posixExpected },
    { mimeType: 'image/png', filePath: posixLocalhostExpected },
  ]);
  for (const img of posixMsgs[0]!.images!) {
    assert.ok(img.filePath);
    assert.equal(path.posix.isAbsolute(img.filePath), true);
    assert.equal(path.posix.resolve(img.filePath), img.filePath);
  }
});

test('OpenCode host import accepts escaped local file URLs with spaces and # while ignoring UNC, plain, and malformed URLs', { timeout }, async t => {
  const f = await createAttachmentFixture(t, [opencodeAdapter]);
  const spacedDir = path.join(f.authorizedDir, 'work space');
  fs.mkdirSync(spacedDir, { recursive: true });
  const escapedImage = path.join(spacedDir, 'image #1.png');
  fs.writeFileSync(escapedImage, LOCAL_PNG);

  const ocKey = writeOpenCodeFixture(f.home, f.authorizedDir, [
    { mime: 'image/png', url: pathToFileURL(escapedImage).href },
    { mime: 'image/png', url: `data:image/png;base64,${INLINE_PNG_B64}` },
    { mime: 'image/png', url: f.allowedImage },
    { mime: 'image/png', url: 'file://server/share/vault-secret.png' },
    { mime: 'image/png', url: 'file:///D:/bad%ZZ.png' },
    { mime: 'image/png', url: `${pathToFileURL(f.allowedImage).href}?v=1` },
    { mime: 'image/png', url: `${pathToFileURL(f.allowedImage).href}#frag` },
    { mime: 'image/png', url: pathToFileURL(f.outsideImage).href },
  ]);

  const openedForbidden: string[] = [];
  const origOpen = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof fs.promises.open>) => {
    const p = String(args[0]);
    if (p.includes('outside-secret-vault') || p.includes('vault-secret.png') || p.includes('allowed.png')) {
      openedForbidden.push(p);
    }
    return origOpen.apply(fs.promises, args);
  });

  const job = await f.runtime.start(f.callCtx(), [ocKey]);
  const terminal = await f.waitTerminal(job.requestId);
  assert.equal(terminal.status, 'done');
  assert.deepEqual(terminal.items.map(i => [i.key, i.status]), [[ocKey, 'ready']]);
  assert.deepEqual(openedForbidden, []);

  const parsed = f.readUserMessages().map(raw => JSON.parse(raw));
  const ocMsg = parsed.find(m => typeof m === 'object' && m?.text === 'OpenCode mixed text');
  assert.ok(ocMsg, 'expected OpenCode message');
  assert.equal(ocMsg.images.length, 2);
  const ocBytes = ocMsg.images.map((img: { url: string }) => fs.readFileSync(hostBlobStore.resolveSafe(img.url).absPath));
  assert.deepEqual(ocBytes, [LOCAL_PNG, INLINE_PNG]);
  assert.equal(f.countCommittedSessions(), 1);
});

test('mid-ingest source grant revocation during blob write or ref compensation aborts without persisting refs, messages, or sessions while unrevoked and inline imports stay intact', { timeout }, async t => {
  await t.test('revoke during blobStore.writeBlob rejects without writing blobs, refs, messages, or sessions', async st => {
    const f = await createAttachmentFixture(st, [deepseekAdapter]);
    const dsKey = writeDeepSeekFixture(f.home, f.authorizedDir, [
      { text: 'Revoke during blob write', images: [{ path: f.allowedImage, mimeType: 'image/png' }] },
    ]);

    let revokedDuringBlobWrite = false;
    const origOpen = fs.promises.open;
    st.mock.method(fs.promises, 'open', async (...args: Parameters<typeof fs.promises.open>) => {
      const p = String(args[0]);
      if (!revokedDuringBlobWrite && p.includes('cindy-media') && path.basename(p).startsWith('.tmp-')) {
        revokedDuringBlobWrite = true;
        await forgetProjectRootIdentity(f.authorizedDir, () => f.lease.assertCurrent());
      }
      return origOpen.apply(fs.promises, args);
    });

    const job = await f.runtime.start(f.callCtx(), [dsKey]);
    const terminal = await f.waitTerminal(job.requestId);
    await f.runtime.drain();

    assert.equal(revokedDuringBlobWrite, true);
    assert.equal(terminal.items[0]?.status, 'failed');
    assert.equal(f.countCommittedSessions(), 0);
    assert.equal(f.countAllSessions(), 0);
    assert.equal(f.readUserMessages().length, 0);
    assert.equal(f.readMediaHashes().length, 0);
    assert.equal(Number(f.raw.prepare('SELECT count(*) FROM media_blobs').pluck().get()), 0);
  });

  await t.test('revoke after addRef triggers compensation rollback and leaves zero refs, messages, sessions, or pending journals', async st => {
    const f = await createAttachmentFixture(st, [deepseekAdapter]);
    const dsKey = writeDeepSeekFixture(f.home, f.authorizedDir, [
      { text: 'Revoke after addRef', images: [{ path: f.allowedImage, mimeType: 'image/png' }] },
    ]);

    let sawInsertedRef = false;
    let revokedAfterAddRef = false;
    const baseDrizzle = f.client.drizzle;
    f.client.drizzleWithPreSend = (preSend: () => void) => new Proxy(baseDrizzle, {
      get(target, prop, receiver) {
        if (prop === 'insert') {
          return (table: Parameters<typeof baseDrizzle.insert>[0]) => {
            const builder = target.insert(table);
            return new Proxy(builder, {
              get(bTarget, bProp, bReceiver) {
                if (bProp === 'values') {
                  return (...valuesArgs: Parameters<typeof builder.values>) => {
                    const query = bTarget.values(...valuesArgs);
                    const wrapRun = (q: typeof query) => new Proxy(q, {
                      get(qTarget, qProp, qReceiver) {
                        if (qProp === 'onConflictDoUpdate') {
                          return (...conflictArgs: Parameters<typeof qTarget.onConflictDoUpdate>) =>
                            wrapRun(qTarget.onConflictDoUpdate(...conflictArgs) as unknown as typeof query);
                        }
                        if (qProp === 'run') {
                          return async (...runArgs: unknown[]) => {
                            preSend();
                            const result = (qTarget.run as (...a: unknown[]) => unknown)(...runArgs);
                            if (table === schema.mediaRefs && !revokedAfterAddRef) {
                              sawInsertedRef = f.readMediaHashes().length === 1;
                              revokedAfterAddRef = true;
                              await forgetProjectRootIdentity(f.authorizedDir, () => f.lease.assertCurrent());
                            }
                            return result;
                          };
                        }
                        const member = Reflect.get(qTarget, qProp, qReceiver);
                        return typeof member === 'function' ? member.bind(qTarget) : member;
                      },
                    });
                    return wrapRun(query);
                  };
                }
                const member = Reflect.get(bTarget, bProp, bReceiver);
                return typeof member === 'function' ? member.bind(bTarget) : member;
              },
            });
          };
        }
        const member = Reflect.get(target, prop, receiver);
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });

    const job = await f.runtime.start(f.callCtx(), [dsKey]);
    const terminal = await f.waitTerminal(job.requestId);
    await f.runtime.drain();

    assert.equal(sawInsertedRef, true);
    assert.equal(revokedAfterAddRef, true);
    assert.equal(terminal.items[0]?.status, 'failed');
    assert.equal(f.countCommittedSessions(), 0);
    assert.equal(f.countAllSessions(), 0);
    assert.equal(f.readUserMessages().length, 0);
    assert.equal(f.readMediaHashes().length, 0);
    const scope = hostMediaJournal.captureMediaRefCompensationScope();
    const leftover = fs.existsSync(scope.journalDir)
      ? fs.readdirSync(scope.journalDir).filter(name => name.endsWith('.json'))
      : [];
    assert.deepEqual(leftover, []);
  });

  await t.test('unrevoked local image succeeds with guarded ingest', async st => {
    const f = await createAttachmentFixture(st, [deepseekAdapter]);
    const dsKey = writeDeepSeekFixture(f.home, f.authorizedDir, [
      { text: 'Unrevoked local image', images: [{ path: f.allowedImage, mimeType: 'image/png' }] },
    ]);

    const job = await f.runtime.start(f.callCtx(), [dsKey]);
    const terminal = await f.waitTerminal(job.requestId);
    await f.runtime.drain();

    assert.equal(terminal.status, 'done');
    assert.deepEqual(terminal.items.map(i => [i.key, i.status]), [[dsKey, 'ready']]);
    assert.equal(f.countCommittedSessions(), 1);
    assert.equal(f.readMediaHashes().length, 1);
    const parsed = f.readUserMessages().map(raw => JSON.parse(raw));
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].images.length, 1);
    assert.deepEqual(fs.readFileSync(hostBlobStore.resolveSafe(parsed[0].images[0].url).absPath), LOCAL_PNG);
  });

  await t.test('inline image ingest remains unaffected by unrelated project grant revocation', async st => {
    const f = await createAttachmentFixture(st, [deepseekAdapter]);
    const dsKey = writeDeepSeekFixture(f.home, f.authorizedDir, [
      {
        text: 'Inline survives project revoke',
        images: [{ data: INLINE_PNG_B64, mimeType: 'image/png' }],
      },
    ]);

    let revokedDuringInlineBlobWrite = false;
    const origOpen = fs.promises.open;
    st.mock.method(fs.promises, 'open', async (...args: Parameters<typeof fs.promises.open>) => {
      const p = String(args[0]);
      if (!revokedDuringInlineBlobWrite && p.includes('cindy-media') && path.basename(p).startsWith('.tmp-')) {
        revokedDuringInlineBlobWrite = true;
        await forgetProjectRootIdentity(f.authorizedDir, () => f.lease.assertCurrent());
      }
      return origOpen.apply(fs.promises, args);
    });

    const job = await f.runtime.start(f.callCtx(), [dsKey]);
    const terminal = await f.waitTerminal(job.requestId);
    await f.runtime.drain();

    assert.equal(revokedDuringInlineBlobWrite, true);
    assert.equal(terminal.status, 'done');
    assert.deepEqual(terminal.items.map(i => [i.key, i.status]), [[dsKey, 'ready']]);
    assert.equal(f.countCommittedSessions(), 1);
    assert.equal(f.readMediaHashes().length, 1);
    const parsed = f.readUserMessages().map(raw => JSON.parse(raw));
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].images.length, 1);
    assert.deepEqual(fs.readFileSync(hostBlobStore.resolveSafe(parsed[0].images[0].url).absPath), INLINE_PNG);
  });

  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
    assert.ok(trace && trace.first.some(ms => ms > 0));
    t.diagnostic('positive fs delay ms=' + Math.max(...trace.first));
  }
});
