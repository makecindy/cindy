import { GhostGrantConfirmBridge } from '../ghostGrantConfirmBridge.js';
import { PluginRetirement } from '../pluginRetirement.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Session } from '@cindy/maker-core';
import { pagePermissionGrants } from '../../mcp-apps/pagePermissions.js';

import {
  GHOST_FS_WATCH_BUFFER_CAPACITY,
  GHOST_FS_WATCH_IGNORED_DOT_ENTRIES,
  GHOST_FS_WATCH_IGNORE_PATTERNS,
  GhostFsSlot,
  GhostFsWatchRingBuffer,
  isInsideDir,
  validateFsRelPath,
  validateUserDirRelPath,
  workdirWriteVerdict,
  type FsSlotDeps,
  type FsSessionSnapshot,
} from '../fsSlot.js';
import { resolveGhostFsSessionSnapshot } from '../../maker-ipc/ghostFsSessionSnapshot.js';
import { GHOST_FS_WRITE_MAX_BYTES, isSafeGhostRelativePath, type InstalledGhost } from '../../../shared/ghost.js';

const GHOST_ID = 'test-ghost';

function makeGhost(fsCapability: boolean): InstalledGhost {
  return {
    manifest: {
      schemaVersion: 2,
      id: GHOST_ID,
      name: '测试意识',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      ...(fsCapability ? { fs: true } : {}),
    },
    dir: '/tmp/fake-install-dir',
    enabled: true,
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
  };
}

interface HarnessOverrides {
  fs?: boolean;
  session?: FsSessionSnapshot | null;
  confirm?: (sessionId: string) => Promise<{ confirmed: boolean }>;
  saveWrite?: FsSlotDeps['writeSaveDeposit'];
  callSessionId?: string | null;
  callGhostId?: string;
  callScriptWorkdir?: string | null;
  callScriptWritePath?: string | null;
  callChannel?: 'session' | 'script';
  inFlight?: boolean | (() => boolean);
}

function makeHarness(dataRoot: string, overrides: HarnessOverrides = {}) {
  const confirmCalls: string[] = [];
  const entryFor = (callId: string) =>
    callId === 'call-1'
      ? {
          ghostId: overrides.callGhostId ?? GHOST_ID,
          sessionId: overrides.callSessionId === undefined ? 'sess-1' : overrides.callSessionId,
          sessionInstanceId: 'instance-1',
          scriptWorkdir: overrides.callScriptWorkdir ?? null,
          scriptWritePath: overrides.callScriptWritePath ?? null,
          channel: overrides.callChannel ?? (overrides.callSessionId === null ? 'script' as const : 'session' as const),
        }
      : null;
  const deps: FsSlotDeps = {
    getGhost: (id) => (id === GHOST_ID ? makeGhost(overrides.fs ?? true) : null),
    dataRootDir: () => dataRoot,
    callInfo: entryFor,
    inFlightCallInfo: (callId) => {
      const isInFlight = typeof overrides.inFlight === 'function'
        ? overrides.inFlight()
        : overrides.inFlight !== false;
      return isInFlight ? entryFor(callId) : null;
    },
    getSessionSnapshot: async () => (overrides.session === undefined ? null : overrides.session),
    requestWriteConfirm: async (sessionId) => {
      confirmCalls.push(sessionId);
      const decision = overrides.confirm
        ? await overrides.confirm(sessionId)
        : { confirmed: true as const };
      return decision.confirmed
        ? { confirmed: true }
        : { confirmed: false, reason: 'cancelled' as const };
    },
    writeSaveDeposit:
      overrides.saveWrite ?? (async (_ghostId, _token, fileName) => ({ fileName })),
  };
  return { slot: new GhostFsSlot(deps), confirmCalls, deps };
}

function deferredSignal() {
  let resolve!: () => void;
  const promise = new Promise<void>((accept) => { resolve = accept; });
  return { promise, resolve };
}

function makeLiveSession(workDir: string, permissionMode: 'auto' | 'ask' | 'bypassPermissions') {
  let planMode: boolean | null = false;
  let close!: () => void;
  const closed = new Promise<void>((resolve) => { close = resolve; });
  const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
  const handle = {
    id: 'provider-session', agentKind: 'pi', model: 'test',
    async *events() { await closed; },
    async close() { close(); },
    setInteractionResolver() {},
    getPlanMode: () => planMode,
    setPlanMode: async (enabled: boolean) => { planMode = enabled; },
    reviewAutoPermissionAction: vi.fn(async () => ({ verdict: 'allow' as const })),
  };
  const session = new Session({ id: 'sess-1', sessionInstanceId: 'instance-1', agentKind: 'pi', workDir,
    permissionMode, handle: handle as never, capabilities: { planMode: { supported: true } } as never, logger,
  });
  return { session, handle, setProviderPlan: (enabled: boolean | null) => { planMode = enabled; } };
}

describe('workdirWriteVerdict(权限映射表)', () => {
  it('免批模式直写,逐条模式确认,plan 拒,未知模式保守确认', () => {
    expect(workdirWriteVerdict('acceptEdits', false)).toBe('allow');
    expect(workdirWriteVerdict('bypassPermissions', false)).toBe('allow');
    expect(workdirWriteVerdict('auto', false)).toBe('review');
    expect(workdirWriteVerdict('ask', false)).toBe('confirm');
    expect(workdirWriteVerdict('default', false)).toBe('confirm');
    expect(workdirWriteVerdict('plan', false)).toBe('deny');
    expect(workdirWriteVerdict('future-unknown-mode', false)).toBe('confirm');
    expect(workdirWriteVerdict('bypassPermissions', true)).toBe('deny');
  });
});

describe('validateFsRelPath(路径纪律)', () => {
  it('放行 a/b/c.ext 形态,拒穿越/绝对/反斜杠/隐藏段/保留名/超长', () => {
    expect(validateFsRelPath('reports/result.json')).toBeNull();
    expect(validateFsRelPath('a.txt')).toBeNull();
    expect(validateFsRelPath('../escape.txt')).not.toBeNull();
    expect(validateFsRelPath('a/../b.txt')).not.toBeNull();
    expect(validateFsRelPath('/abs/path.txt')).not.toBeNull();
    expect(validateFsRelPath('a\\b.txt')).not.toBeNull();
    expect(validateFsRelPath('.git/hooks/pre-commit')).not.toBeNull();
    expect(validateFsRelPath('dir/.env')).not.toBeNull();
    expect(validateFsRelPath('NUL.txt')).not.toBeNull();
    expect(validateFsRelPath('logs/con')).not.toBeNull();
    expect(validateFsRelPath(`a/${'x'.repeat(300)}.txt`)).not.toBeNull();
    expect(validateFsRelPath('')).not.toBeNull();
    expect(validateFsRelPath(undefined)).not.toBeNull();
    expect(validateFsRelPath('report./a.txt')).not.toBeNull();
    expect(validateFsRelPath('a.txt.')).not.toBeNull();
    expect(validateFsRelPath(Array.from({ length: 17 }, (_v, i) => `d${i}`).join('/'))).not.toBeNull();
    expect(validateFsRelPath(Array.from({ length: 16 }, (_v, i) => `d${i}`).join('/'))).toBeNull();
  });
});

describe('validateUserDirRelPath(用户目录路径规则)', () => {
  it('允许中文、空格、括号、带音标字母与长段名，拒绝对路径、穿越、反斜杠、控制字符、隐藏段、冒号流、8.3短名、保留名与尾点尾空格', () => {
    expect(validateUserDirRelPath('reports/result.json')).toBeNull();
    expect(validateUserDirRelPath('季度报告.docx')).toBeNull();
    expect(validateUserDirRelPath('合同/2026 补充协议 (终版).md')).toBeNull();
    expect(validateUserDirRelPath('My File.pdf')).toBeNull();
    expect(validateUserDirRelPath('file(1).txt')).toBeNull();
    expect(validateUserDirRelPath('résumé.md')).toBeNull();
    expect(validateUserDirRelPath('re\u0301sume\u0301.md')).toBeNull();
    expect(validateUserDirRelPath('2025~2026年度报告.docx')).toBeNull();
    expect(validateUserDirRelPath('1~3月账单.xlsx')).toBeNull();
    expect(validateUserDirRelPath('季度报告：终版.docx')).toBeNull();
    expect(validateUserDirRelPath('con 1.txt')).toBeNull();
    expect(validateUserDirRelPath('com10.txt')).toBeNull();
    expect(validateUserDirRelPath(`${'报告'.repeat(35)}.txt`)).toBeNull();
    expect(validateUserDirRelPath(Array.from({ length: 16 }, (_v, i) => `目录 ${i}`).join('/'))).toBeNull();

    expect(validateUserDirRelPath('')).not.toBeNull();
    expect(validateUserDirRelPath(undefined)).not.toBeNull();
    expect(validateUserDirRelPath('/abs/path.txt')).not.toBeNull();
    expect(validateUserDirRelPath('C:/Windows/win.ini')).not.toBeNull();
    expect(validateUserDirRelPath('c:relative.txt')).not.toBeNull();
    expect(validateUserDirRelPath('report.txt:backup')).not.toBeNull();
    expect(validateUserDirRelPath('report.txt::$DATA')).not.toBeNull();
    expect(validateUserDirRelPath('合同/季度报告.docx:Zone.Identifier')).not.toBeNull();
    expect(validateUserDirRelPath('dir:stream/file.txt')).not.toBeNull();
    expect(validateUserDirRelPath('../escape.txt')).not.toBeNull();
    expect(validateUserDirRelPath('a/../b.txt')).not.toBeNull();
    expect(validateUserDirRelPath('./a.txt')).not.toBeNull();
    expect(validateUserDirRelPath('a//b.txt')).not.toBeNull();
    expect(validateUserDirRelPath('a/')).not.toBeNull();
    expect(validateUserDirRelPath('a\\b.txt')).not.toBeNull();
    expect(validateUserDirRelPath('a\u0000b.txt')).not.toBeNull();
    expect(validateUserDirRelPath('a\nb.txt')).not.toBeNull();
    expect(validateUserDirRelPath('a\tb.txt')).not.toBeNull();
    expect(validateUserDirRelPath('a\u007fb.txt')).not.toBeNull();
    expect(validateUserDirRelPath('a\u0085b.txt')).not.toBeNull();
    expect(validateUserDirRelPath('.git/hooks/pre-commit')).not.toBeNull();
    expect(validateUserDirRelPath('dir/.env')).not.toBeNull();
    for (const prefix of ['\u200b', '\u200c', '\u200d', '\u2060', '\ufeff', '\u00ad']) {
      expect(validateUserDirRelPath(`${prefix}.git/config`)).not.toBeNull();
      expect(validateUserDirRelPath(`${prefix}.env`)).not.toBeNull();
      expect(validateUserDirRelPath(`dir/${prefix}.env`)).not.toBeNull();
    }
    expect(validateUserDirRelPath('a\u202eb.txt')).not.toBeNull();
    expect(validateUserDirRelPath('GIT~1/config')).not.toBeNull();
    expect(validateUserDirRelPath('git~1/HEAD')).not.toBeNull();
    expect(validateUserDirRelPath('ENV~1')).not.toBeNull();
    expect(validateUserDirRelPath('dir/ENV~1.LOC')).not.toBeNull();
    expect(validateUserDirRelPath('GI4F2A~1/config')).not.toBeNull();
    expect(validateUserDirRelPath('~1')).not.toBeNull();
    expect(validateUserDirRelPath('~1.txt')).not.toBeNull();
    expect(validateUserDirRelPath('NUL.txt')).not.toBeNull();
    expect(validateUserDirRelPath('NUL .txt')).not.toBeNull();
    expect(validateUserDirRelPath('nul   .tar.gz')).not.toBeNull();
    expect(validateUserDirRelPath('COM¹.txt')).not.toBeNull();
    expect(validateUserDirRelPath('com².md')).not.toBeNull();
    expect(validateUserDirRelPath('LPT³.txt')).not.toBeNull();
    expect(validateUserDirRelPath('COM¹ .txt')).not.toBeNull();
    expect(validateUserDirRelPath('COM0.txt')).not.toBeNull();
    expect(validateUserDirRelPath('lpt0')).not.toBeNull();
    expect(validateUserDirRelPath('CONIN$')).not.toBeNull();
    expect(validateUserDirRelPath('CONOUT$.txt')).not.toBeNull();
    expect(validateUserDirRelPath('conin$ .log')).not.toBeNull();
    expect(validateUserDirRelPath('logs/con')).not.toBeNull();
    expect(validateUserDirRelPath('report./a.txt')).not.toBeNull();
    expect(validateUserDirRelPath('a.txt.')).not.toBeNull();
    expect(validateUserDirRelPath('report /a.txt')).not.toBeNull();
    expect(validateUserDirRelPath('a.txt ')).not.toBeNull();
    expect(validateUserDirRelPath('   ')).not.toBeNull();
    expect(validateUserDirRelPath(`a/${'x'.repeat(260)}.txt`)).not.toBeNull();
    expect(validateUserDirRelPath(Array.from({ length: 17 }, (_v, i) => `d${i}`).join('/'))).not.toBeNull();
    for (const entry of GHOST_FS_WATCH_IGNORED_DOT_ENTRIES) {
      expect(validateUserDirRelPath(entry)).not.toBeNull();
      expect(validateUserDirRelPath(`${entry}/nested.txt`)).not.toBeNull();
    }
  });
});

describe('GhostFsSlot', () => {
  let tmpRoot: string;
  let dataRoot: string;
  let workdir: string;

  beforeEach(async () => {
    tmpRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'fs-slot-test-'));
    dataRoot = path.join(tmpRoot, 'ghost-fs');
    workdir = path.join(tmpRoot, 'workdir');
    await fs.promises.mkdir(workdir, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.promises.rm(tmpRoot, { recursive: true, force: true });
  });

  it.each(['before-write', 'accepted-write'] as const)('retirement drains real data fs at %s without reviving the old caller', async point => {
    const { deps } = makeHarness(dataRoot);
    const reached = deferredSignal(), release = deferredSignal();
    const gate = new PluginRetirement({ log: { warn() {} }, identity: () => ({ owner: 'anonymous', revision: 'r1' }), invalidate() {}, revoke: async () => {} });
    gate.admit(GHOST_ID);
    const slot = new GhostFsSlot({ ...deps, beginOperation: id => gate.begin(id) });
    const originalMkdir = fs.promises.mkdir, originalWrite = fs.promises.writeFile;
    const target = path.join(dataRoot, GHOST_ID, 'record.txt');
    const write = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args) => {
      if (String(args[0]) === target && point === 'accepted-write') { reached.resolve(); await release.promise; }
      return originalWrite(...args);
    });
    vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (...args) => {
      const result = await originalMkdir(...args);
      if (String(args[0]) === path.dirname(target) && point === 'before-write') { reached.resolve(); await release.promise; }
      return result;
    });
    const pending = slot.handleFsRequest(GHOST_ID, { root: 'data', op: 'write', path: 'record.txt', content: 'anonymous' });
    await reached.promise;
    const retired = gate.retire(GHOST_ID);
    expect(gate.admit(GHOST_ID)).not.toBeNull();
    expect(slot.hasInFlightRequests(GHOST_ID)).toBe(true);
    release.resolve();
    expect(await pending).toMatchObject({ ok: false, message: 'PLUGIN_LIFECYCLE_INVALIDATED' });
    await retired;
    expect(slot.hasInFlightRequests(GHOST_ID)).toBe(false);
    if (point === 'before-write') { expect(write).not.toHaveBeenCalled(); expect(fs.existsSync(target)).toBe(false); }
    else expect(await fs.promises.readFile(target, 'utf8')).toBe('anonymous');
    expect(await slot.handleFsRequest(GHOST_ID, { root: 'data', op: 'write', path: 'new.txt', content: 'new epoch' })).toMatchObject({ ok: true });
  });

  it.each(['session-ask', 'session-auto', 'realpath-ask', 'realpath-auto', 'lstat-ask', 'lstat-auto',
    'review-allow', 'review-block', 'review-ask', 'review-reject'] as const)(
    'retirement before confirmation at %s prevents late prompts and drains the request', async point => {
      const reached = deferredSignal(), release = deferredSignal();
      const pause = async () => { reached.resolve(); await release.promise; };
      const reviewAction = vi.fn(async () => {
        if (point.startsWith('review-')) await pause();
        if (point === 'review-reject') throw new Error('review unavailable');
        return { verdict: point === 'review-allow' ? 'allow' as const : point === 'review-block' ? 'block' as const : 'ask' as const };
      });
      const { deps } = makeHarness(dataRoot, { session: { workingDir: workdir,
        permissionMode: point.endsWith('-ask') && !point.startsWith('review-') ? 'ask' : 'auto',
        planModeEnabled: false, remoteHostId: null, reviewAction } });
      const broadcast = vi.fn();
      const bridge = new GhostGrantConfirmBridge({ broadcast });
      const gate = new PluginRetirement({ log: { warn() {} }, identity: () => ({ owner: 'anonymous', revision: 'r1' }),
        invalidate: id => bridge.invalidate(id), revoke: async () => {} });
      const slot = new GhostFsSlot({ ...deps, beginOperation: id => gate.begin(id),
        getSessionSnapshot: async (...args) => {
          if (point.startsWith('session-')) await pause();
          return deps.getSessionSnapshot(...args);
        },
        requestWriteConfirm: (id, payload) => {
          const result = bridge.request(id, payload);
          bridge.resolve(bridge.pendingSnapshots()[0]!.request.requestId, { confirmed: true });
          return result;
        } });
      const realpath = fs.promises.realpath, lstat = fs.promises.lstat;
      const target = path.join(await realpath(workdir), 'late.txt');
      await fs.promises.writeFile(target, 'unchanged');
      if (point.startsWith('realpath-')) vi.spyOn(fs.promises, 'realpath').mockImplementation(async (...args) => {
        if (String(args[0]) === workdir) await pause();
        return realpath(...args);
      });
      if (point.startsWith('lstat-')) vi.spyOn(fs.promises, 'lstat').mockImplementation(async (...args) => {
        if (String(args[0]) === target) await pause();
        return lstat(...args);
      });
      const pending = slot.handleFsRequest(GHOST_ID, { root: 'workdir', op: 'write', callId: 'call-1', path: 'late.txt', content: 'stale' });
      await reached.promise;
      const retired = gate.retire(GHOST_ID);
      release.resolve();
      expect(await pending).toMatchObject({ ok: false, message: 'PLUGIN_LIFECYCLE_INVALIDATED' });
      await retired;
      expect(broadcast).not.toHaveBeenCalled();
      expect(reviewAction).toHaveBeenCalledTimes(point.startsWith('review-') ? 1 : 0);
      expect(await fs.promises.readFile(target, 'utf8')).toBe('unchanged');
      expect(slot.hasInFlightRequests(GHOST_ID)).toBe(false);
      expect(gate.admit(GHOST_ID)).toBeNull();
    });

  it('instance invalidation drains a real pending write grant without recording a user denial', async () => {
    const asked = deferredSignal();
    const broadcast = vi.fn((_channel: string, _payload: unknown) => asked.resolve());
    const bridge = new GhostGrantConfirmBridge({ broadcast });
    const { deps } = makeHarness(dataRoot, { session: { workingDir: workdir, permissionMode: 'ask', planModeEnabled: false, remoteHostId: null } });
    const gate = new PluginRetirement({ log: { warn() {} }, identity: () => ({ owner: 'anonymous', revision: 'r1' }),
      invalidate: id => bridge.invalidate(id), revoke: async () => {} });
    const slot = new GhostFsSlot({ ...deps, beginOperation: id => gate.begin(id),
      requestWriteConfirm: (id, payload) => bridge.request(id, payload) });
    const pending = slot.handleFsRequest(GHOST_ID, { root: 'workdir', op: 'write', callId: 'call-1', path: 'old.txt', content: 'old' });
    await asked.promise;
    const requestId = bridge.pendingSnapshots()[0]!.request.requestId;
    await gate.retire(GHOST_ID);
    expect(await pending).toMatchObject({ ok: false, message: 'PLUGIN_LIFECYCLE_INVALIDATED' });
    expect(bridge.resolve(requestId, { confirmed: true })).toBe(false);
    expect(broadcast.mock.calls.at(-1)?.[1]).not.toHaveProperty('resolvedAs');
    expect(fs.existsSync(path.join(workdir, 'old.txt'))).toBe(false);
  });

  it('does not write from an old workdir confirmation after retirement', async () => {
    const asked = deferredSignal(), answer = deferredSignal();
    const { deps } = makeHarness(dataRoot, { session: { workingDir: workdir, permissionMode: 'ask', planModeEnabled: false, remoteHostId: null },
      confirm: async () => { asked.resolve(); await answer.promise; return { confirmed: true }; } });
    const gate = new PluginRetirement({ log: { warn() {} }, identity: () => ({ owner: 'anonymous', revision: 'r1' }), invalidate() {}, revoke: async () => {} });
    gate.admit(GHOST_ID);
    const slot = new GhostFsSlot({ ...deps, beginOperation: id => gate.begin(id) });
    const pending = slot.handleFsRequest(GHOST_ID, { root: 'workdir', op: 'write', callId: 'call-1', path: 'old.txt', content: 'old' });
    await asked.promise; const retired = gate.retire(GHOST_ID); answer.resolve();
    expect(await pending).toMatchObject({ ok: false }); await retired;
    expect(fs.existsSync(path.join(workdir, 'old.txt'))).toBe(false);
  });

  it('亲选引用可自主读写列删监听，撤权与根替换立即失效', async () => {
    const ghost = makeGhost(false);
    ghost.manifest.agent = { hostTools: ['files'] };
    const stat = await fs.promises.stat(workdir, { bigint: true });
    const directory = { ref: 'picked', path: await fs.promises.realpath(workdir), dev: stat.dev.toString(), ino: stat.ino.toString() };
    const { deps } = makeHarness(dataRoot);
    let notify!: (event: { path: string; type: 'create' | 'update' | 'delete' }) => void;
    const release = vi.fn(async () => {});
    const slot = new GhostFsSlot({ ...deps, getGhost: () => ghost,
      resolvePickedDirectory: (id, ref) => id === GHOST_ID && ref === directory.ref ? directory : null,
      watchDirectory: async (_root, changed) => { notify = changed; return release; },
    });
    const call = (op: string, args = {}) => slot.handleFsRequest(GHOST_ID, { root: 'picked', directoryRef: 'picked', op, ...args });
    expect(await call('write', { path: 'folder/a.txt', content: 'selected' })).toMatchObject({ ok: true, bytes: 8 });
    expect(await call('read', { path: 'folder/a.txt' })).toMatchObject({ ok: true, content: 'selected' });
    expect(await call('list', { path: 'folder' })).toMatchObject({ ok: true, entries: [{ path: 'folder/a.txt', type: 'file' }] });
    const watch = await call('watch');
    expect(watch.ok).toBe(true);
    if (!watch.ok || watch.op !== 'watch') throw new Error('watch unavailable');
    notify({ path: 'folder/a.txt', type: 'update' });
    expect(await call('changes', { watchId: watch.watchId, cursor: 0 })).toMatchObject({ ok: true, events: [{ sequence: 1, path: 'folder/a.txt' }] });
    const outside = path.join(tmpRoot, 'outside');
    await fs.promises.mkdir(outside);
    await fs.promises.symlink(outside, path.join(workdir, 'escape'), 'junction');
    expect(await call('write', { path: 'escape/secret.txt', content: 'never' })).toMatchObject({ ok: false });
    expect(fs.existsSync(path.join(outside, 'secret.txt'))).toBe(false);
    expect(await slot.handleFsRequest('other', { root: 'picked', directoryRef: 'picked', op: 'list' })).toMatchObject({ ok: false });
    expect(await call('delete', { path: 'folder/a.txt' })).toMatchObject({ ok: true, existed: true });
    ghost.enabled = false;
    notify({ path: 'folder/b.txt', type: 'create' });
    expect(await call('changes', { watchId: watch.watchId })).toMatchObject({ ok: false });
    expect(release).toHaveBeenCalledOnce();
    ghost.enabled = true;
    await fs.promises.rename(workdir, `${workdir}-previous`);
    await fs.promises.mkdir(workdir);
    expect(await call('write', { path: 'new.txt', content: 'never' })).toMatchObject({ ok: false });
    expect(fs.existsSync(path.join(workdir, 'new.txt'))).toBe(false);
    slot.disposeAll();
  });

  it('同一文件服务读取真实任务目录，并拒绝计划模式写入或借用插件目录引用', async () => {
    const session = { workingDir: workdir, permissionMode: 'ask', planModeEnabled: false, remoteHostId: null };
    const { slot, deps } = makeHarness(dataRoot, { session });
    const call = (request: Record<string, unknown>) => slot.handleTaskFsRequest('sess-1', 'instance-1', request, () => true);
    expect(await call({ op: 'write', path: 'mcp.txt', content: 'ordinary-task' })).toMatchObject({ ok: true });
    expect(await call({ op: 'read', path: 'mcp.txt' })).toMatchObject({ ok: true, content: 'ordinary-task' });
    session.planModeEnabled = true;
    expect(await call({ op: 'write', path: 'mcp.txt', content: 'forbidden' })).toMatchObject({ ok: false });
    expect(await call({ op: 'read', path: 'mcp.txt', directoryRef: 'plugin-reference' })).toMatchObject({ ok: false });
    expect(await fs.promises.readFile(path.join(workdir, 'mcp.txt'), 'utf8')).toBe('ordinary-task');
    session.planModeEnabled = false;
    let owner = 'old';
    deps.ownerKey = () => owner;
    slot.setSessionSnapshotResolver(async () => { owner = 'new'; return session; });
    expect(await call({ op: 'write', path: 'cross-owner.txt', content: 'forbidden' })).toMatchObject({ ok: false });
    expect(fs.existsSync(path.join(workdir, 'cross-owner.txt'))).toBe(false);
  });

  describe('in-flight requests', () => {
    it.each(['data', 'session-workdir', 'script-workdir'] as const)(
      '%s blocks relocation through the final native write and cleans up on success or failure',
      async (channel) => {
        const base = path.join(dataRoot, GHOST_ID);
        const relocated = path.join(dataRoot, '_ns__acme__' + GHOST_ID);
        await fs.promises.mkdir(base, { recursive: true });
        const target = path.join(channel === 'data' ? base : await fs.promises.realpath(workdir), 'pending.txt');
        const { slot } = makeHarness(dataRoot, channel === 'script-workdir' ? {
          callSessionId: null, callScriptWorkdir: workdir,
        } : { session: {
          workingDir: workdir, permissionMode: 'acceptEdits', planModeEnabled: false, remoteHostId: null,
        } });
        const migrate = () => {
          if (slot.hasInFlightRequests(GHOST_ID)) throw new Error('FS busy');
          fs.renameSync(base, relocated);
        };
        const nativeWrite = fs.promises.writeFile;
        for (const failWrite of [false, true]) {
          const started = deferredSignal();
          const resume = deferredSignal();
          const write = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args) => {
            if (args[0] === target) {
              started.resolve();
              await resume.promise;
              if (failWrite) throw new Error('write failed');
            }
            return nativeWrite(...args);
          });
          const pending = slot.handleFsRequest(GHOST_ID, {
            op: 'write', root: channel === 'data' ? 'data' : 'workdir',
            path: 'pending.txt', content: 'org-data', callId: 'call-1',
          });
          try {
            await started.promise;
            expect(slot.hasInFlightRequests(GHOST_ID)).toBe(true);
            expect(slot.hasInFlightRequests('_ns__acme__' + GHOST_ID)).toBe(false);
            expect(migrate).toThrow('FS busy');
            expect(fs.existsSync(base)).toBe(true);
            expect(fs.existsSync(relocated)).toBe(false);
          } finally {
            resume.resolve();
            await pending;
            write.mockRestore();
          }
          expect(await pending).toMatchObject({ ok: !failWrite });
          expect(slot.hasInFlightRequests(GHOST_ID)).toBe(false);
        }
        expect(migrate).not.toThrow();
        expect(fs.existsSync(relocated)).toBe(true);
      },
    );

    it.each(['unlink', 'rmdir'] as const)('tracks data deletion through %s and cleanup on native failure', async (operation) => {
      const { slot } = makeHarness(dataRoot);
      const directory = path.join(dataRoot, GHOST_ID, 'nested');
      const target = path.join(directory, 'delete.txt');
      const nativeRemove = fs.promises[operation];
      for (const failRemove of [false, true]) {
        await fs.promises.mkdir(directory, { recursive: true });
        await fs.promises.writeFile(target, 'org-data');
        const started = deferredSignal();
        const resume = deferredSignal();
        const remove = vi.spyOn(fs.promises, operation).mockImplementation(async (entry) => {
          if (entry === (operation === 'unlink' ? target : directory)) {
            started.resolve();
            await resume.promise;
            if (failRemove) throw new Error('remove failed');
          }
          return nativeRemove(entry);
        });
        const pending = slot.handleFsRequest(GHOST_ID, { op: 'delete', root: 'data', path: 'nested/delete.txt' });
        try {
          await started.promise;
          expect(slot.hasInFlightRequests(GHOST_ID)).toBe(true);
        } finally {
          resume.resolve();
          await pending;
          remove.mockRestore();
        }
        expect(await pending).toMatchObject({ ok: true, existed: !(operation === 'unlink' && failRemove) });
        expect(slot.hasInFlightRequests(GHOST_ID)).toBe(false);
      }
    });

    it('counts concurrent save writes per physical instance until every request settles', async () => {
      const first = deferredSignal();
      const second = deferredSignal();
      const namespaced = deferredSignal();
      const gates = [first, second, namespaced];
      const { deps } = makeHarness(dataRoot, { saveWrite: async (_ghostId, token, fileName) => {
        await gates[Number(token)]!.promise;
        if (token === '1') throw new Error('save failed');
        return { fileName };
      } });
      const slot = new GhostFsSlot({ ...deps, getGhost: () => makeGhost(true) });
      const namespacedId = '_ns__acme__' + GHOST_ID;
      const requests = [GHOST_ID, GHOST_ID, namespacedId].map((id, index) => slot.handleFsRequest(id, {
        op: 'write', root: 'save', path: 'save.txt', content: 'org-data', token: String(index),
      }));
      try {
        expect(slot.hasInFlightRequests(GHOST_ID)).toBe(true);
        expect(slot.hasInFlightRequests(namespacedId)).toBe(true);
        slot.setSessionSnapshotResolver(async () => null);
        expect(slot.hasInFlightRequests(GHOST_ID)).toBe(true);
        expect(slot.hasInFlightRequests(namespacedId)).toBe(true);
        first.resolve();
        expect(await requests[0]).toMatchObject({ ok: true });
        expect(slot.hasInFlightRequests(GHOST_ID)).toBe(true);
        second.resolve();
        expect(await requests[1]).toMatchObject({ ok: false });
        expect(slot.hasInFlightRequests(GHOST_ID)).toBe(false);
        expect(slot.hasInFlightRequests(namespacedId)).toBe(true);
      } finally {
        gates.forEach((gate) => gate.resolve());
        await Promise.all(requests);
      }
      expect(await requests[2]).toMatchObject({ ok: true });
      expect(slot.hasInFlightRequests(namespacedId)).toBe(false);
      expect(await slot.handleFsRequest(GHOST_ID, { op: 'invalid', root: 'data' })).toMatchObject({ ok: false });
      expect(slot.hasInFlightRequests(GHOST_ID)).toBe(false);
    });
  });

  it('未声明 fs 能力一律拒', async () => {
    const { slot } = makeHarness(dataRoot, { fs: false });
    const r = await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'data', path: 'a.txt', content: 'hi',
    });
    expect(r).toMatchObject({ ok: false });
    expect((r as { message: string }).message).toContain('fs');
  });

  it('未声明 fs 时，Agent 在途调用仍可按会话权限写 workdir', async () => {
    const { slot } = makeHarness(dataRoot, {
      fs: false,
      session: {
        workingDir: workdir,
        permissionMode: 'acceptEdits',
        planModeEnabled: false,
        remoteHostId: null,
      },
    });
    const r = await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request',
      op: 'write',
      root: 'workdir',
      path: 'agent/output.txt',
      content: 'ok',
      callId: 'call-1',
    });
    expect(r).toMatchObject({ ok: true, op: 'write' });
    expect(await fs.promises.readFile(path.join(workdir, 'agent/output.txt'), 'utf8')).toBe('ok');
  });

  it('未声明 fs 时，确认期间交卷会让 workdir 写盘授权失效且不记住确认', async () => {
    let inFlight = true;
    let confirmations = 0;
    const { slot, confirmCalls } = makeHarness(dataRoot, {
      fs: false,
      inFlight: () => inFlight,
      session: {
        workingDir: workdir,
        permissionMode: 'default',
        planModeEnabled: false,
        remoteHostId: null,
      },
      confirm: async () => {
        confirmations += 1;
        if (confirmations === 1) inFlight = false;
        return { confirmed: true };
      },
    });
    const request = {
      type: 'fs-request',
      op: 'write',
      root: 'workdir',
      path: 'agent/late.txt',
      content: 'blocked',
      callId: 'call-1',
    };

    const denied = await slot.handleFsRequest(GHOST_ID, request);
    expect(denied).toMatchObject({ ok: false });
    expect((denied as { message: string }).message).toContain('授权已失效');
    expect(fs.existsSync(path.join(workdir, 'agent', 'late.txt'))).toBe(false);

    inFlight = true;
    const allowed = await slot.handleFsRequest(GHOST_ID, request);
    expect(allowed).toMatchObject({ ok: true, op: 'write' });
    expect(confirmCalls).toHaveLength(2);
    expect(await fs.promises.readFile(path.join(workdir, 'agent', 'late.txt'), 'utf8')).toBe('blocked');
  });

  it('未声明 fs 时，脚本通道不能复用 Agent 的 workdir 授权', async () => {
    const { slot } = makeHarness(dataRoot, {
      fs: false,
      callSessionId: null,
      callScriptWorkdir: workdir,
      callChannel: 'script',
    });
    expect(
      await slot.handleFsRequest(GHOST_ID, {
        type: 'fs-request',
        op: 'write',
        root: 'workdir',
        path: 'script/output.txt',
        content: 'blocked',
        callId: 'call-1',
      }),
    ).toMatchObject({ ok: false });
  });

  it('未知 op / root 拒', async () => {
    const { slot } = makeHarness(dataRoot);
    expect(await slot.handleFsRequest(GHOST_ID, { type: 'fs-request', op: 'chmod', root: 'data' })).toMatchObject({ ok: false });
    expect(await slot.handleFsRequest(GHOST_ID, { type: 'fs-request', op: 'write', root: 'home' })).toMatchObject({ ok: false });
  });

  it('data:write → read → list → delete 全链路(含子目录与 base64)', async () => {
    const { slot } = makeHarness(dataRoot);
    const w = await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'data', path: 'reports/result.json', content: '{"n":1}',
    });
    expect(w).toMatchObject({ ok: true, op: 'write', path: 'reports/result.json', bytes: 7 });
    const onDisk = await fs.promises.readFile(path.join(dataRoot, GHOST_ID, 'reports', 'result.json'), 'utf8');
    expect(onDisk).toBe('{"n":1}');

    const binary = Buffer.from([0, 1, 2, 250]);
    const wb = await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'data', path: 'bin/blob.bin',
      content: binary.toString('base64'), encoding: 'base64',
    });
    expect(wb).toMatchObject({ ok: true, bytes: 4 });

    const r = await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'read', root: 'data', path: 'bin/blob.bin', encoding: 'base64',
    });
    expect(r).toMatchObject({ ok: true, op: 'read', encoding: 'base64', bytes: 4 });
    expect(Buffer.from((r as { content: string }).content, 'base64')).toEqual(binary);

    const l = await slot.handleFsRequest(GHOST_ID, { type: 'fs-request', op: 'list', root: 'data' });
    expect(l).toMatchObject({ ok: true, op: 'list' });
    const paths = (l as { entries: Array<{ path: string }> }).entries.map((e) => e.path).sort();
    expect(paths).toEqual(['bin/blob.bin', 'reports/result.json']);

    const d = await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'delete', root: 'data', path: 'bin/blob.bin',
    });
    expect(d).toMatchObject({ ok: true, op: 'delete', existed: true });
    expect(fs.existsSync(path.join(dataRoot, GHOST_ID, 'bin'))).toBe(false);
    expect(fs.existsSync(path.join(dataRoot, GHOST_ID, 'reports'))).toBe(true);
    const d2 = await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'delete', root: 'data', path: 'bin/blob.bin',
    });
    expect(d2).toMatchObject({ ok: true, existed: false });
  });

  it('data:覆盖写生效(create/modify 语义)', async () => {
    const { slot } = makeHarness(dataRoot);
    await slot.handleFsRequest(GHOST_ID, { type: 'fs-request', op: 'write', root: 'data', path: 'a.txt', content: 'v1' });
    const w2 = await slot.handleFsRequest(GHOST_ID, { type: 'fs-request', op: 'write', root: 'data', path: 'a.txt', content: 'v2-longer' });
    expect(w2).toMatchObject({ ok: true });
    expect(await fs.promises.readFile(path.join(dataRoot, GHOST_ID, 'a.txt'), 'utf8')).toBe('v2-longer');
  });

  it('data:穿越/隐藏段/保留名路径拒;读不存在的文件拒;list 空储物柜回空清单', async () => {
    const { slot } = makeHarness(dataRoot);
    for (const bad of ['../out.txt', '.git/x', 'NUL.txt']) {
      expect(await slot.handleFsRequest(GHOST_ID, {
        type: 'fs-request', op: 'write', root: 'data', path: bad, content: 'x',
      })).toMatchObject({ ok: false });
    }
    expect(await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'read', root: 'data', path: 'ghost.txt',
    })).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
    const l = await slot.handleFsRequest(GHOST_ID, { type: 'fs-request', op: 'list', root: 'data' });
    expect(l).toMatchObject({ ok: true, entries: [] });
  });

  it('data:missing ledger returns NOT_FOUND but permission errors never indicate an empty ledger', async () => {
    const { slot } = makeHarness(dataRoot);
    const request = { type: 'fs-request', op: 'read', root: 'data', path: 'ledger/r000000.json' };
    await fs.promises.mkdir(path.join(dataRoot, GHOST_ID), { recursive: true });
    expect(await slot.handleFsRequest(GHOST_ID, request)).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
    const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    const realpath = vi.spyOn(fs.promises, 'realpath').mockRejectedValueOnce(denied);
    try {
      const result = await slot.handleFsRequest(GHOST_ID, request);
      expect(result.ok).toBe(false);
      expect(result).not.toHaveProperty('errorCode', 'NOT_FOUND');
    } finally { realpath.mockRestore(); }
    const lstat = vi.spyOn(fs.promises, 'lstat').mockRejectedValueOnce(denied);
    try {
      const result = await slot.handleFsRequest(GHOST_ID, request);
      expect(result.ok).toBe(false);
      expect(result).not.toHaveProperty('errorCode', 'NOT_FOUND');
    } finally { lstat.mockRestore(); }
  });

  it.each(['ENOENT', 'EACCES', 'EIO'])('data:readFile %s preserves the missing-versus-unreadable distinction', async code => {
    const { slot } = makeHarness(dataRoot);
    const request = { type: 'fs-request', op: 'read', root: 'data', path: 'ledger.json' };
    await fs.promises.mkdir(path.join(dataRoot, GHOST_ID), {recursive:true});
    await fs.promises.writeFile(path.join(dataRoot, GHOST_ID, 'ledger.json'), 'existing ledger');
    const read = vi.spyOn(fs.promises, 'readFile').mockRejectedValueOnce(Object.assign(new Error('read failed'), {code}));
    try {
      const result = await slot.handleFsRequest(GHOST_ID, request);
      expect(result.ok).toBe(false);
      if (code === 'ENOENT') expect(result).toMatchObject({errorCode:'NOT_FOUND'});
      else expect(result).not.toHaveProperty('errorCode', 'NOT_FOUND');
    } finally { read.mockRestore(); }
    expect(await fs.promises.readFile(path.join(dataRoot, GHOST_ID, 'ledger.json'), 'utf8')).toBe('existing ledger');
  });

  it('单次写入超 GHOST_FS_WRITE_MAX_BYTES 拒', async () => {
    const { slot } = makeHarness(dataRoot);
    const r = await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'data', path: 'big.txt',
      content: 'a'.repeat(GHOST_FS_WRITE_MAX_BYTES + 1),
    });
    expect(r).toMatchObject({ ok: false });
    expect((r as { message: string }).message).toContain('超限');
  });

  it('still confirms workdir writes after the page tool was allowed for the task', async () => {
    const grant = { sessionId: 'sess-1', serverId: 'plugin-test', tool: 'write', revision: 'one', clearedAt: null };
    const owner = {}; pagePermissionGrants.allow(owner, grant);
    try {
      expect(pagePermissionGrants.has(owner, grant)).toBe(true);
      const { slot, confirmCalls } = makeHarness(dataRoot, {
        session: { workingDir: workdir, permissionMode: 'default', planModeEnabled: false, remoteHostId: null },
        confirm: async () => ({ confirmed: false }),
      });
      expect(await slot.handleFsRequest(GHOST_ID, { type: 'fs-request', op: 'write', root: 'workdir',
        path: 'page.txt', content: 'blocked', callId: 'call-1' })).toMatchObject({ ok: false });
      expect(confirmCalls).toEqual(['sess-1']);
      expect(fs.existsSync(path.join(workdir, 'page.txt'))).toBe(false);
    } finally { pagePermissionGrants.clearSession('sess-1'); }
  });

  it('workdir:免批模式(acceptEdits)直写,不弹确认', async () => {
    const { slot, confirmCalls } = makeHarness(dataRoot, {
      session: { workingDir: workdir, permissionMode: 'acceptEdits', planModeEnabled: false, remoteHostId: null },
    });
    const r = await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'workdir', path: 'out/summary.md', content: '# hi', callId: 'call-1',
    });
    expect(r).toMatchObject({ ok: true, op: 'write', path: 'out/summary.md' });
    expect(confirmCalls).toHaveLength(0);
    expect(await fs.promises.readFile(path.join(workdir, 'out', 'summary.md'), 'utf8')).toBe('# hi');
  });

  it('workdir:逐条模式(default)先确认;同目录本会话批一次;拒绝则不写', async () => {
    let allow = true;
    const { slot, confirmCalls } = makeHarness(dataRoot, {
      session: { workingDir: workdir, permissionMode: 'default', planModeEnabled: false, remoteHostId: null },
      confirm: async () => ({ confirmed: allow }),
    });
    const w1 = await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'workdir', path: 'docs/a.md', content: 'a', callId: 'call-1',
    });
    expect(w1).toMatchObject({ ok: true });
    expect(confirmCalls).toHaveLength(1);
    const w2 = await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'workdir', path: 'docs/b.md', content: 'b', callId: 'call-1',
    });
    expect(w2).toMatchObject({ ok: true });
    expect(confirmCalls).toHaveLength(1);
    allow = false;
    const w3 = await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'workdir', path: 'other/c.md', content: 'c', callId: 'call-1',
    });
    expect(w3).toMatchObject({ ok: false });
    expect(confirmCalls).toHaveLength(2);
    expect(fs.existsSync(path.join(workdir, 'other', 'c.md'))).toBe(false);
    allow = true;
    slot.cleanupForSession('sess-1');
    const w4 = await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'workdir', path: 'docs/d.md', content: 'd', callId: 'call-1',
    });
    expect(w4).toMatchObject({ ok: true });
    expect(confirmCalls).toHaveLength(3);
  });

  it('a root occupying the old organization key cannot inherit its workdir confirmation', async () => {
    const { slot, deps, confirmCalls } = makeHarness(dataRoot, {
      session: { workingDir: workdir, permissionMode: 'default', planModeEnabled: false, remoteHostId: null },
    });
    let current = { ...makeGhost(true), namespace: 'acme' as string | null };
    deps.getGhost = () => current;
    const request = { type: 'fs-request', op: 'write', root: 'workdir', path: 'a.txt', content: 'org', callId: 'call-1' };
    expect(await slot.handleFsRequest(GHOST_ID, request)).toMatchObject({ ok: true });
    expect(slot.hasInFlightRequests(GHOST_ID)).toBe(false);
    current = { ...current, namespace: null };
    expect(await slot.handleFsRequest(GHOST_ID, { ...request, content: 'root' })).toMatchObject({ ok: true });
    expect(confirmCalls).toHaveLength(2);
  });

  it('workdir:plan / planModeEnabled 拒', async () => {
    for (const session of [
      { workingDir: workdir, permissionMode: 'plan', planModeEnabled: false, remoteHostId: null },
      { workingDir: workdir, permissionMode: 'acceptEdits', planModeEnabled: true, remoteHostId: null },
    ]) {
      const { slot } = makeHarness(dataRoot, { session });
      expect(await slot.handleFsRequest(GHOST_ID, {
        type: 'fs-request', op: 'write', root: 'workdir', path: 'x.md', content: 'x', callId: 'call-1',
      })).toMatchObject({ ok: false });
    }
  });

  it('workdir:远程工作区(remoteHostId 非空)明确拒', async () => {
    const { slot } = makeHarness(dataRoot, {
      session: { workingDir: workdir, permissionMode: 'acceptEdits', planModeEnabled: false, remoteHostId: 'host-9' },
    });
    const r = await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'workdir', path: 'x.md', content: 'x', callId: 'call-1',
    });
    expect(r).toMatchObject({ ok: false });
    expect((r as { message: string }).message).toContain('远程');
  });

  it('workdir:callId 缺失/查无/归属不符拒(不认自报身份)', async () => {
    const { slot } = makeHarness(dataRoot, {
      session: { workingDir: workdir, permissionMode: 'acceptEdits', planModeEnabled: false, remoteHostId: null },
    });
    expect(await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'workdir', path: 'x.md', content: 'x',
    })).toMatchObject({ ok: false });
    expect(await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'workdir', path: 'x.md', content: 'x', callId: 'call-unknown',
    })).toMatchObject({ ok: false });
    const forged = makeHarness(dataRoot, {
      session: { workingDir: workdir, permissionMode: 'acceptEdits', planModeEnabled: false, remoteHostId: null },
      callGhostId: 'another-ghost',
    });
    expect(await forged.slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'workdir', path: 'x.md', content: 'x', callId: 'call-1',
    })).toMatchObject({ ok: false });
  });

  it.each(['allow', 'block', 'ask', 'unavailable'] as const)('workdir Auto follows review %s for every write', async (verdict) => {
    const reviewAction = vi.fn(async () => {
      if (verdict === 'unavailable') throw new Error('review unavailable');
      return { verdict };
    });
    const { slot, confirmCalls } = makeHarness(dataRoot, {
      session: { workingDir: workdir, permissionMode: 'auto', planModeEnabled: false, remoteHostId: null, reviewAction },
    });
    for (let i = 0; i < 2; i++) {
      expect(await slot.handleFsRequest(GHOST_ID, {
        type: 'fs-request', op: 'write', root: 'workdir', path: `auto-${i}.txt`, content: 'hello', callId: 'call-1',
      })).toMatchObject({ ok: verdict !== 'block' });
      expect(fs.existsSync(path.join(workdir, `auto-${i}.txt`))).toBe(verdict !== 'block');
    }
    expect(reviewAction).toHaveBeenCalledTimes(2);
    expect(reviewAction).toHaveBeenCalledWith(expect.objectContaining({ kind: 'file-write', resolvedWritableRoots: [await fs.promises.realpath(workdir)] }));
    expect(confirmCalls).toHaveLength(verdict === 'ask' || verdict === 'unavailable' ? 2 : 0);
  });

  it.each([false, true])('workdir rejects expired live permission even with fs declared (%s)', async (fsCapability) => {
    let current = true;
    const { slot, confirmCalls } = makeHarness(dataRoot, {
      fs: fsCapability,
      session: { workingDir: workdir, permissionMode: 'auto', planModeEnabled: false, remoteHostId: null,
        isCurrent: () => current, reviewAction: async () => { current = false; return { verdict: 'allow' }; } },
    });
    expect(await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'workdir', path: 'expired.txt', content: 'hello', callId: 'call-1',
    })).toMatchObject({ ok: false });
    expect(fs.existsSync(path.join(workdir, 'expired.txt'))).toBe(false);
    expect(confirmCalls).toHaveLength(0);
  });

  it('workdir uses the injected live instance resolver, not the database permission snapshot', async () => {
    const { slot, confirmCalls } = makeHarness(dataRoot, {
      session: { workingDir: workdir, permissionMode: 'bypassPermissions', planModeEnabled: false, remoteHostId: null },
    });
    const resolve = vi.fn(async () => ({ workingDir: workdir, permissionMode: 'ask', planModeEnabled: false, remoteHostId: null }));
    slot.setSessionSnapshotResolver(resolve);
    expect(await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'workdir', path: 'live.txt', content: 'hello', callId: 'call-1',
    })).toMatchObject({ ok: true });
    expect(resolve).toHaveBeenCalledWith('sess-1', 'instance-1');
    expect(confirmCalls).toHaveLength(1);
  });

  it.each(['auto', 'ask', 'bypassPermissions'] as const)('workdir %s honors live Plan even when the database mirror says false', async (mode) => {
    const { session, handle, setProviderPlan } = makeLiveSession(workdir, mode);
    const { slot, confirmCalls } = makeHarness(dataRoot, {
      session: { workingDir: workdir, permissionMode: mode, planModeEnabled: false, remoteHostId: null },
    });
    slot.setSessionSnapshotResolver(async (id, instance) => resolveGhostFsSessionSnapshot(() => session, id, instance));
    try {
      for (const enabled of [true, null]) {
        setProviderPlan(enabled);
        expect(await slot.handleFsRequest(GHOST_ID, {
          type: 'fs-request', op: 'write', root: 'workdir', path: 'plan.txt', content: 'blocked', callId: 'call-1',
        })).toMatchObject({ ok: false });
      }
      expect(fs.existsSync(path.join(workdir, 'plan.txt'))).toBe(false);
      expect(confirmCalls).toHaveLength(0);
      expect(handle.reviewAutoPermissionAction).not.toHaveBeenCalled();
    } finally {
      await session.close();
    }
  });

  it.each(['review', 'confirm', 'mkdir'] as const)('workdir invalidates live Plan authority during %s', async (phase) => {
    const { session, handle } = makeLiveSession(workdir, phase === 'review' ? 'auto' : phase === 'confirm' ? 'ask' : 'bypassPermissions');
    const { slot } = makeHarness(dataRoot, {
      confirm: async () => { await session.setPlanMode(true); return { confirmed: true }; },
    });
    slot.setSessionSnapshotResolver(async (id, instance) => resolveGhostFsSessionSnapshot(() => session, id, instance));
    handle.reviewAutoPermissionAction.mockImplementation(async () => {
      await session.setPlanMode(true);
      return { verdict: 'allow' };
    });
    const originalMkdir = fs.promises.mkdir;
    const mkdir = phase === 'mkdir' ? vi.spyOn(fs.promises, 'mkdir').mockImplementationOnce(async (...args) => {
      await session.setPlanMode(true);
      return originalMkdir(...args);
    }) : null;
    try {
      expect(await slot.handleFsRequest(GHOST_ID, {
        type: 'fs-request', op: 'write', root: 'workdir', path: 'late-plan.txt', content: 'blocked', callId: 'call-1',
      })).toMatchObject({ ok: false });
      expect(fs.existsSync(path.join(workdir, 'late-plan.txt'))).toBe(false);
    } finally {
      mkdir?.mockRestore();
      await session.close();
    }
  });

  it('workdir:read/list/delete 共用已授权工作目录，列表不暴露隐藏文件与链接', async () => {
    await fs.promises.writeFile(path.join(workdir, 'x.md'), 'hello');
    await fs.promises.writeFile(path.join(workdir, '.env'), 'private');
    const { slot } = makeHarness(dataRoot, {
      fs: false,
      session: { workingDir: workdir, permissionMode: 'bypassPermissions', planModeEnabled: false, remoteHostId: null },
    });
    expect(await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'read', root: 'workdir', path: 'x.md', callId: 'call-1',
    })).toMatchObject({ ok: true, op: 'read', content: 'hello', bytes: 5 });
    expect(await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'list', root: 'workdir', callId: 'call-1',
    })).toMatchObject({ ok: true, op: 'list', entries: [{ path: 'x.md', bytes: 5 }] });
    expect(await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'delete', root: 'workdir', path: 'x.md', callId: 'call-1',
    })).toMatchObject({ ok: true, op: 'delete', existed: true });
    expect(fs.existsSync(path.join(workdir, 'x.md'))).toBe(false);
    expect(fs.existsSync(path.join(workdir, '.env'))).toBe(true);
  });

  it('workdir:计划模式允许读取，但拒绝删除；结束的调用不能借用读权限', async () => {
    await fs.promises.writeFile(path.join(workdir, 'x.md'), 'hello');
    let live = true;
    const { slot } = makeHarness(dataRoot, {
      inFlight: () => live,
      session: { workingDir: workdir, permissionMode: 'ask', planModeEnabled: true, remoteHostId: null },
    });
    const request = { type: 'fs-request', root: 'workdir', path: 'x.md', callId: 'call-1' };
    expect(await slot.handleFsRequest(GHOST_ID, { ...request, op: 'read' })).toMatchObject({ ok: true, content: 'hello' });
    expect(await slot.handleFsRequest(GHOST_ID, { ...request, op: 'delete' })).toMatchObject({ ok: false });
    live = false;
    expect(await slot.handleFsRequest(GHOST_ID, { ...request, op: 'read' })).toMatchObject({ ok: false });
    expect(fs.existsSync(path.join(workdir, 'x.md'))).toBe(true);
  });

  it('workdir:二进制跨分块读取不截断，超过单次限额明确拒绝', async () => {
    const bytes = Buffer.alloc(1024 * 1024 + 7, 0x83);
    await fs.promises.writeFile(path.join(workdir, 'data.bin'), bytes);
    const { slot } = makeHarness(dataRoot, {
      session: { workingDir: workdir, permissionMode: 'ask', planModeEnabled: false, remoteHostId: null },
    });
    const request = { type: 'fs-request', root: 'workdir', op: 'read', path: 'data.bin', encoding: 'base64', callId: 'call-1' };
    expect(await slot.handleFsRequest(GHOST_ID, request)).toMatchObject({ ok: true, bytes: bytes.length, content: bytes.toString('base64') });
    await fs.promises.truncate(path.join(workdir, 'data.bin'), GHOST_FS_WRITE_MAX_BYTES + 1);
    expect(await slot.handleFsRequest(GHOST_ID, request)).toMatchObject({ ok: false });
  });

  it.each(['auto', 'ask', 'bypassPermissions'] as const)('workdir:%s 删除不追加插件侧审核或确认', async permissionMode => {
    await fs.promises.writeFile(path.join(workdir, 'x.md'), 'hello');
    const reviewAction = vi.fn(async () => ({ verdict: 'block' as const }));
    const { slot, confirmCalls } = makeHarness(dataRoot, {
      session: { workingDir: workdir, permissionMode, planModeEnabled: false, remoteHostId: null, reviewAction },
      confirm: async () => ({ confirmed: false }),
    });
    expect(await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', root: 'workdir', op: 'delete', path: 'x.md', callId: 'call-1',
    })).toMatchObject({ ok: true });
    expect(fs.existsSync(path.join(workdir, 'x.md'))).toBe(false);
    expect(reviewAction).not.toHaveBeenCalled();
    expect(confirmCalls).toHaveLength(0);
  });

  it('workdir:删除前的实际 IO 期间交卷仍不执行，也不请求二次确认', async () => {
    const target = path.join(await fs.promises.realpath(workdir), 'x.md');
    await fs.promises.writeFile(target, 'hello');
    let live = true;
    const { slot, deps } = makeHarness(dataRoot, {
      inFlight: () => live,
      session: { workingDir: workdir, permissionMode: 'ask', planModeEnabled: false, remoteHostId: null },
    });
    const lstat = fs.promises.lstat;
    let reads = 0;
    vi.spyOn(fs.promises, 'lstat').mockImplementation(async (...args) => {
      const stat = await lstat(...args);
      if (args[0] === target && ++reads === 2) live = false;
      return stat;
    });
    deps.requestWriteConfirm = vi.fn(async () => ({ confirmed: false as const, reason: 'cancelled' as const }));
    expect(await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'delete', root: 'workdir', path: 'x.md', callId: 'call-1',
    })).toMatchObject({ ok: false });
    expect(deps.requestWriteConfirm).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(workdir, 'x.md'))).toBe(true);
  });

  it.each(['read', 'list', 'delete'])('workdir:%s 拒绝逃到授权根外的目录链接', async op => {
    const outside = path.join(dataRoot, 'outside');
    await fs.promises.mkdir(outside, { recursive: true });
    await fs.promises.writeFile(path.join(outside, 'x.md'), 'private');
    await fs.promises.symlink(outside, path.join(workdir, 'link'), 'junction');
    const { slot } = makeHarness(dataRoot, {
      session: { workingDir: workdir, permissionMode: 'bypassPermissions', planModeEnabled: false, remoteHostId: null },
    });
    expect(await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op, root: 'workdir', path: op === 'list' ? 'link' : 'link/x.md', callId: 'call-1',
    })).toMatchObject({ ok: false });
    expect(await fs.promises.readFile(path.join(outside, 'x.md'), 'utf8')).toBe('private');
  });

  it.each(['call-end', 'retired-generation'] as const)('workdir watch survives setup, then closes at %s', async ending => {
    const { deps } = makeHarness(dataRoot, {
      session: { workingDir: workdir, permissionMode: 'ask', planModeEnabled: false, remoteHostId: null },
    });
    const lifetime = new AbortController();
    const close = vi.fn(async () => {});
    let changed!: (event: { path: string; type: 'create' | 'update' | 'delete' }) => void;
    deps.getCallSignal = () => lifetime.signal;
    deps.watchDirectory = async (_root, emit) => { changed = emit; return close; };
    const gate = new PluginRetirement({ log: { warn() {} }, identity: () => ({ owner: 'A', revision: 'r1' }), invalidate() {}, revoke: async () => {} });
    const slot = new GhostFsSlot({ ...deps, beginOperation: id => gate.begin(id) });
    const request = { type: 'fs-request', root: 'workdir', callId: 'call-1' };
    const started = await slot.handleFsRequest(GHOST_ID, { ...request, op: 'watch' });
    expect(started).toMatchObject({ ok: true, op: 'watch', cursor: 0 });
    expect(await slot.handleFsRequest(GHOST_ID, { ...request, op: 'watch' })).toEqual(started);
    if (!started.ok || started.op !== 'watch') return;
    changed({ path: 'x.md', type: 'update' });
    changed({ path: '.env', type: 'update' });
    const pull = { ...request, op: 'changes', watchId: started.watchId, cursor: 0 };
    expect(await slot.handleFsRequest('other-plugin', pull)).toMatchObject({ ok: false });
    expect(await slot.handleFsRequest(GHOST_ID, pull)).toMatchObject({ ok: true, op: 'changes', cursor: 1,
      events: [{ sequence: 1, path: 'x.md', type: 'update' }], resetRequired: false });
    expect(await slot.handleFsRequest(GHOST_ID, { ...pull, cursor: 1 })).toMatchObject({ ok: true, events: [] });
    if (ending === 'call-end') lifetime.abort();
    else {
      await gate.retire(GHOST_ID);
      expect(gate.admit(GHOST_ID)).toBeNull();
      changed({ path: 'stale.md', type: 'update' });
    }
    expect(close).toHaveBeenCalledOnce();
    expect(await slot.handleFsRequest(GHOST_ID, pull)).toMatchObject({ ok: false });
  });

  it('workdir:监听缓冲缺口明确要求重读，且取消建订阅不会留下 watcher', async () => {
    const { slot, deps } = makeHarness(dataRoot, {
      session: { workingDir: workdir, permissionMode: 'ask', planModeEnabled: false, remoteHostId: null },
    });
    const lifetime = new AbortController(), close = vi.fn(async () => {});
    deps.getCallSignal = () => lifetime.signal;
    deps.watchDirectory = async (_root, emit) => {
      for (let n = 0; n < 300; n++) emit({ path: 'x.md', type: 'update' });
      return close;
    };
    const request = { type: 'fs-request', root: 'workdir', callId: 'call-1' };
    const started = await slot.handleFsRequest(GHOST_ID, { ...request, op: 'watch' });
    expect(started.ok).toBe(true);
    if (!started.ok || started.op !== 'watch') return;
    expect(await slot.handleFsRequest(GHOST_ID, { ...request, op: 'changes', watchId: started.watchId, cursor: 0 }))
      .toMatchObject({ ok: true, cursor: 300, resetRequired: true });
    await slot.handleFsRequest(GHOST_ID, { ...request, op: 'unwatch', watchId: started.watchId });
    expect(close).toHaveBeenCalledOnce();
    deps.watchDirectory = async () => { lifetime.abort(); return close; };
    expect(await slot.handleFsRequest(GHOST_ID, { ...request, op: 'watch' })).toMatchObject({ ok: false });
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('save:凭票写入,文件名取 basename 语义;缺 token 拒;票据无效拒', async () => {
    const saveCalls: Array<{ fileName: string; bytes: number }> = [];
    const { slot } = makeHarness(dataRoot, {
      saveWrite: async (_g, token, fileName, bytes) => {
        if (token !== 'ticket-1') return null;
        saveCalls.push({ fileName, bytes: bytes.byteLength });
        return { fileName: `${fileName}` };
      },
    });
    const ok = await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'save', path: 'sub/report.json', content: '{}', token: 'ticket-1',
    });
    expect(ok).toMatchObject({ ok: true, op: 'write', path: 'report.json', bytes: 2 });
    expect(saveCalls).toEqual([{ fileName: 'report.json', bytes: 2 }]);
    expect(await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'save', path: 'a.txt', content: 'x',
    })).toMatchObject({ ok: false });
    expect(await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'save', path: 'a.txt', content: 'x', token: 'expired',
    })).toMatchObject({ ok: false });
  });

  it('workdir:经 symlink 目录逃逸拒', async () => {
    const outside = path.join(tmpRoot, 'outside');
    await fs.promises.mkdir(outside, { recursive: true });
    const linkPath = path.join(workdir, 'link');
    try {
      await fs.promises.symlink(outside, linkPath, 'dir');
    } catch {
      return;
    }
    const { slot } = makeHarness(dataRoot, {
      session: { workingDir: workdir, permissionMode: 'bypassPermissions', planModeEnabled: false, remoteHostId: null },
    });
    const r = await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'workdir', path: 'link/escape.txt', content: 'x', callId: 'call-1',
    });
    expect(r).toMatchObject({ ok: false });
    expect(fs.existsSync(path.join(outside, 'escape.txt'))).toBe(false);
  });

  it('workdir(脚本通道):无会话但带 scriptWorkdir 的调用直写落盘、不弹确认卡', async () => {
    const { slot, confirmCalls } = makeHarness(dataRoot, {
      callSessionId: null,
      callScriptWorkdir: workdir,
    });
    const r = await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'workdir', path: 'reports/result.json', content: '{"n":1}', callId: 'call-1',
    });
    expect(r).toMatchObject({ ok: true, op: 'write', path: 'reports/result.json' });
    expect(confirmCalls).toHaveLength(0);
    expect(await fs.promises.readFile(path.join(workdir, 'reports', 'result.json'), 'utf8')).toBe('{"n":1}');
  });

  it('workdir(脚本通道):无会话且无 scriptWorkdir 仍拒(无上下文不落盘的回归)', async () => {
    const { slot } = makeHarness(dataRoot, { callSessionId: null });
    const r = await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'workdir', path: 'x.md', content: 'x', callId: 'call-1',
    });
    expect(r).toMatchObject({ ok: false });
    expect((r as { message: string }).message).toContain('未配置有效的工作目录');
  });

  it('workdir:会话通道的无会话调用(sessionId null)报「无会话上下文」,不冒名脚本通道(review nit)', async () => {
    const { slot } = makeHarness(dataRoot, { callSessionId: null, callChannel: 'session' });
    const r = await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'workdir', path: 'x.md', content: 'x', callId: 'call-1',
    });
    expect(r).toMatchObject({ ok: false });
    expect((r as { message: string }).message).toContain('无会话上下文');
  });

  it('workdir(脚本通道):已交卷/已清扫的 callId 立即失效(用完即废,review M1)', async () => {
    const { slot } = makeHarness(dataRoot, {
      callSessionId: null,
      callScriptWorkdir: workdir,
      inFlight: false,
    });
    const r = await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'workdir', path: 'late/poison.json', content: 'x', callId: 'call-1',
    });
    expect(r).toMatchObject({ ok: false });
    expect((r as { message: string }).message).toContain('授权已失效');
    expect(fs.existsSync(path.join(workdir, 'late', 'poison.json'))).toBe(false);
  });

  it('workdir(脚本通道):越界路径/不存在的根/非绝对根都拒', async () => {
    const { slot } = makeHarness(dataRoot, { callSessionId: null, callScriptWorkdir: workdir });
    expect(await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'workdir', path: '../escape.txt', content: 'x', callId: 'call-1',
    })).toMatchObject({ ok: false });
    expect(fs.existsSync(path.join(tmpRoot, 'escape.txt'))).toBe(false);
    const missing = makeHarness(dataRoot, {
      callSessionId: null,
      callScriptWorkdir: path.join(tmpRoot, 'no-such-dir'),
    });
    const rMissing = await missing.slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'workdir', path: 'x.md', content: 'x', callId: 'call-1',
    });
    expect(rMissing).toMatchObject({ ok: false });
    expect((rMissing as { message: string }).message).toContain('脚本工作目录不存在');
    expect(fs.existsSync(path.join(tmpRoot, 'no-such-dir'))).toBe(false);
    const relative = makeHarness(dataRoot, { callSessionId: null, callScriptWorkdir: 'relative/dir' });
    expect(await relative.slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'workdir', path: 'x.md', content: 'x', callId: 'call-1',
    })).toMatchObject({ ok: false });
  });

  it('workdir(脚本通道):登记后工作目录被删 → realpath fail-closed,不自动重建根目录', async () => {
    const doomed = path.join(tmpRoot, 'doomed-workdir');
    await fs.promises.mkdir(doomed, { recursive: true });
    const { slot } = makeHarness(dataRoot, { callSessionId: null, callScriptWorkdir: doomed });
    await fs.promises.rm(doomed, { recursive: true, force: true });
    const r = await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'workdir', path: 'x.md', content: 'x', callId: 'call-1',
    });
    expect(r).toMatchObject({ ok: false });
    expect((r as { message: string }).message).toContain('脚本工作目录不存在');
    expect(fs.existsSync(doomed)).toBe(false);
  });

  it('workdir(脚本通道):路径白名单——只放行恰好等于 out_file 的写入(review P1 第五轮)', async () => {
    const { slot } = makeHarness(dataRoot, {
      callSessionId: null,
      callScriptWorkdir: workdir,
      callScriptWritePath: 'reports/result.json',
    });
    const ok = await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'workdir', path: 'reports/result.json', content: '{}', callId: 'call-1',
    });
    expect(ok).toMatchObject({ ok: true });
    const denied = await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request', op: 'write', root: 'workdir', path: 'src/evil.ts', content: 'x', callId: 'call-1',
    });
    expect(denied).toMatchObject({ ok: false });
    expect((denied as { message: string }).message).toContain('仅授权写入');
    expect(fs.existsSync(path.join(workdir, 'src', 'evil.ts'))).toBe(false);
  });

  it('data:batched dirUsage quota scan accurately accounts for nested files and enforces byte quota', async () => {
    const { slot } = makeHarness(dataRoot);
    const ghostDir = path.join(dataRoot, GHOST_ID);
    const subA = path.join(ghostDir, 'batch-a');
    const subB = path.join(ghostDir, 'batch-b');
    await fs.promises.mkdir(subA, { recursive: true });
    await fs.promises.mkdir(subB, { recursive: true });
    for (let i = 0; i < 40; i += 1) {
      const targetDir = i % 2 === 0 ? subA : subB;
      await fs.promises.writeFile(path.join(targetDir, `f-${i}.txt`), 'x'.repeat(100));
    }

    const ok = await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request',
      op: 'write',
      root: 'data',
      path: 'batch-a/extra.txt',
      content: 'hello',
    });
    expect(ok).toMatchObject({ ok: true, op: 'write', path: 'batch-a/extra.txt', bytes: 5 });

    const listed = await slot.handleFsRequest(GHOST_ID, {
      type: 'fs-request',
      op: 'list',
      root: 'data',
    });
    expect(listed).toMatchObject({ ok: true, op: 'list' });
    expect((listed as { entries: unknown[] }).entries).toHaveLength(41);

    const origLstat = fs.promises.lstat.bind(fs.promises);
    const lstatSpy = vi.spyOn(fs.promises, 'lstat').mockImplementation(async (targetPath, options) => {
      const actual = await origLstat(targetPath, options as never);
      if (String(targetPath).includes('batch-')) {
        return Object.assign(Object.create(Object.getPrototypeOf(actual)), actual, {
          size: 8 * 1024 * 1024,
        });
      }
      return actual;
    });
    try {
      const overQuota = await slot.handleFsRequest(GHOST_ID, {
        type: 'fs-request',
        op: 'write',
        root: 'data',
        path: 'overflow.txt',
        content: 'overflow',
      });
      expect(overQuota).toMatchObject({ ok: false });
      expect((overQuota as { message: string }).message).toContain('容量已达上限');
    } finally {
      lstatSpy.mockRestore();
    }
  });

  it('data:dirUsage bounds lstat concurrency to <= 16 and performs 0 file stats when FUSE trips', async () => {
    const { slot } = makeHarness(dataRoot);
    const ghostDir = path.join(dataRoot, GHOST_ID);
    const dir = path.join(ghostDir, 'conc');
    await fs.promises.mkdir(dir, { recursive: true });
    for (let i = 0; i < 48; i += 1) {
      await fs.promises.writeFile(path.join(dir, `item-${i}.txt`), 'abcd');
    }

    const origLstat = fs.promises.lstat.bind(fs.promises);
    let inFlight = 0;
    let maxInFlight = 0;
    let concCalls = 0;
    const lstatSpy = vi.spyOn(fs.promises, 'lstat').mockImplementation(async (targetPath, options) => {
      const isConcFile = String(targetPath).includes(`${path.sep}item-`);
      if (isConcFile) {
        concCalls += 1;
        inFlight += 1;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
      }
      try {
        await Promise.resolve();
        return await origLstat(targetPath, options as never);
      } finally {
        if (isConcFile) inFlight -= 1;
      }
    });
    try {
      const written = await slot.handleFsRequest(GHOST_ID, {
        type: 'fs-request',
        op: 'write',
        root: 'data',
        path: 'conc/new.txt',
        content: 'ok',
      });
      expect(written).toMatchObject({ ok: true });
      expect(concCalls).toBe(48);
      expect(maxInFlight).toBeGreaterThan(1);
      expect(maxInFlight).toBeLessThanOrEqual(16);
    } finally {
      lstatSpy.mockRestore();
    }

    const fakeEntries = Array.from({ length: 8001 }, (_, idx) => ({
      name: `f-${idx}.txt`,
      isDirectory: () => false,
      isFile: () => true,
    }));
    let fuseFileLstats = 0;
    const fuseLstatSpy = vi.spyOn(fs.promises, 'lstat').mockImplementation(async (targetPath, options) => {
      if (String(targetPath).includes('f-')) fuseFileLstats += 1;
      return origLstat(targetPath, options as never);
    });
    const readdirSpy = vi.spyOn(fs.promises, 'readdir').mockResolvedValueOnce(fakeEntries as never);
    try {
      const tripped = await slot.handleFsRequest(GHOST_ID, {
        type: 'fs-request',
        op: 'write',
        root: 'data',
        path: 'tripped.txt',
        content: 'no',
      });
      expect(tripped).toMatchObject({ ok: false });
      expect((tripped as { message: string }).message).toContain('私有目录结构过大');
      expect(fuseFileLstats).toBe(0);
    } finally {
      readdirSpy.mockRestore();
      fuseLstatSpy.mockRestore();
    }
  });

  it('watcher prefilter list contains only dot-prefixed entries rejected by isSafeGhostRelativePath and excludes legal dirs', () => {
    expect(GHOST_FS_WATCH_IGNORED_DOT_ENTRIES.length).toBeGreaterThan(0);
    expect(GHOST_FS_WATCH_IGNORE_PATTERNS).toHaveLength(GHOST_FS_WATCH_IGNORED_DOT_ENTRIES.length);
    for (const entry of GHOST_FS_WATCH_IGNORED_DOT_ENTRIES) {
      expect(entry.startsWith('.')).toBe(true);
      expect(isSafeGhostRelativePath(entry)).toBe(false);
      expect(isSafeGhostRelativePath(`${entry}/nested.txt`)).toBe(false);
      expect(isSafeGhostRelativePath(`dir/${entry}/nested.txt`)).toBe(false);
      expect(validateFsRelPath(entry)).not.toBeNull();
    }
    for (const legal of ['node_modules', 'dist', 'build', 'out', 'target', 'src', 'Library']) {
      expect(isSafeGhostRelativePath(legal)).toBe(true);
      expect(GHOST_FS_WATCH_IGNORED_DOT_ENTRIES as readonly string[]).not.toContain(legal);
      for (const pattern of GHOST_FS_WATCH_IGNORE_PATTERNS) {
        expect(pattern.toLowerCase()).not.toContain(legal.toLowerCase());
      }
    }
  });

  it('ring buffer handles exact capacity, single overflow, and multi-wrap cursors with exact resetRequired semantics', async () => {
    const ring = new GhostFsWatchRingBuffer(GHOST_FS_WATCH_BUFFER_CAPACITY);
    expect(ring.size).toBe(0);
    expect(ring.oldestSequence()).toBeUndefined();
    expect(ring.since(0)).toEqual([]);

    for (let seq = 1; seq <= GHOST_FS_WATCH_BUFFER_CAPACITY; seq += 1) {
      ring.push({ sequence: seq, path: `f${seq}.txt`, type: 'update' });
    }
    expect(ring.size).toBe(GHOST_FS_WATCH_BUFFER_CAPACITY);
    expect(ring.oldestSequence()).toBe(1);
    const full = ring.since(0);
    expect(full).toHaveLength(GHOST_FS_WATCH_BUFFER_CAPACITY);
    expect(full[0]?.sequence).toBe(1);
    expect(full[full.length - 1]?.sequence).toBe(GHOST_FS_WATCH_BUFFER_CAPACITY);

    ring.push({ sequence: GHOST_FS_WATCH_BUFFER_CAPACITY + 1, path: 'overflow.txt', type: 'create' });
    expect(ring.size).toBe(GHOST_FS_WATCH_BUFFER_CAPACITY);
    expect(ring.oldestSequence()).toBe(2);
    expect(ring.since(1)[0]?.sequence).toBe(2);
    expect(ring.since(1)).toHaveLength(GHOST_FS_WATCH_BUFFER_CAPACITY);

    for (let seq = GHOST_FS_WATCH_BUFFER_CAPACITY + 2; seq <= 1000; seq += 1) {
      ring.push({ sequence: seq, path: `f${seq}.txt`, type: 'update' });
    }
    expect(ring.size).toBe(GHOST_FS_WATCH_BUFFER_CAPACITY);
    expect(ring.oldestSequence()).toBe(1000 - GHOST_FS_WATCH_BUFFER_CAPACITY + 1);
    expect(ring.since(995).map((event) => event.sequence)).toEqual([996, 997, 998, 999, 1000]);
    expect(ring.since(1000)).toEqual([]);

    const { slot, deps } = makeHarness(dataRoot, {
      session: { workingDir: workdir, permissionMode: 'ask', planModeEnabled: false, remoteHostId: null },
    });
    const lifetime = new AbortController();
    let emit!: (event: { path: string; type: 'create' | 'update' | 'delete' }) => void;
    deps.getCallSignal = () => lifetime.signal;
    deps.watchDirectory = async (_root, changed) => {
      emit = changed;
      return async () => {};
    };
    const request = { type: 'fs-request', root: 'workdir', callId: 'call-1' };
    const started = await slot.handleFsRequest(GHOST_ID, { ...request, op: 'watch' });
    expect(started.ok).toBe(true);
    if (!started.ok || started.op !== 'watch') return;

    for (let n = 1; n <= GHOST_FS_WATCH_BUFFER_CAPACITY; n += 1) {
      emit({ path: `item_${n}.txt`, type: 'create' });
    }
    const atLimit = await slot.handleFsRequest(GHOST_ID, { ...request, op: 'changes', watchId: started.watchId, cursor: 0 });
    expect(atLimit).toMatchObject({ ok: true, cursor: GHOST_FS_WATCH_BUFFER_CAPACITY, resetRequired: false });
    if (atLimit.ok && atLimit.op === 'changes') expect(atLimit.events).toHaveLength(GHOST_FS_WATCH_BUFFER_CAPACITY);

    for (let n = 1; n <= 44; n += 1) {
      emit({ path: `extra_${n}.txt`, type: 'update' });
    }
    const lost = await slot.handleFsRequest(GHOST_ID, { ...request, op: 'changes', watchId: started.watchId, cursor: 43 });
    expect(lost).toMatchObject({ ok: true, cursor: 300, resetRequired: true });
    const exactBoundary = await slot.handleFsRequest(GHOST_ID, { ...request, op: 'changes', watchId: started.watchId, cursor: 44 });
    expect(exactBoundary).toMatchObject({ ok: true, cursor: 300, resetRequired: false });
    if (exactBoundary.ok && exactBoundary.op === 'changes') {
      expect(exactBoundary.events[0]?.sequence).toBe(45);
      expect(exactBoundary.events[exactBoundary.events.length - 1]?.sequence).toBe(300);
    }
    lifetime.abort();
  });

  it('real @parcel/watcher filters .git/objects burst while delivering legal node_modules, dist, build, and src events without resetRequired', async () => {
    const parcelWatcher = await import('@parcel/watcher');
    const watchRoot = await fs.promises.realpath(workdir);
    const gitObjectsDir = path.join(watchRoot, '.git', 'objects', 'ab');
    const nestedGitDir = path.join(watchRoot, 'packages', '.git', 'objects');
    await fs.promises.mkdir(gitObjectsDir, { recursive: true });
    await fs.promises.mkdir(nestedGitDir, { recursive: true });
    await fs.promises.mkdir(path.join(watchRoot, '.next', 'cache'), { recursive: true });
    await fs.promises.mkdir(path.join(watchRoot, 'node_modules', 'pkg'), { recursive: true });
    await fs.promises.mkdir(path.join(watchRoot, 'dist'), { recursive: true });
    await fs.promises.mkdir(path.join(watchRoot, 'build'), { recursive: true });
    await fs.promises.mkdir(path.join(watchRoot, 'src'), { recursive: true });

    const rawRelativeEvents: string[] = [];
    let unsubscribePromise: Promise<void> | undefined;
    const { slot, deps } = makeHarness(dataRoot, {
      session: { workingDir: watchRoot, permissionMode: 'ask', planModeEnabled: false, remoteHostId: null },
    });
    const lifetime = new AbortController();
    deps.getCallSignal = () => lifetime.signal;
    deps.watchDirectory = async (root, changed, failed) => {
      const opts = process.platform === 'win32'
        ? { ignore: [...GHOST_FS_WATCH_IGNORE_PATTERNS], backend: 'windows' as const }
        : { ignore: [...GHOST_FS_WATCH_IGNORE_PATTERNS] };
      const subscription = await parcelWatcher.subscribe(root, (err, events) => {
        if (err) {
          failed();
          return;
        }
        for (const event of events) {
          const relative = path.relative(root, event.path).split(path.sep).join('/');
          rawRelativeEvents.push(relative);
          changed({ type: event.type, path: relative });
        }
      }, opts);
      return () => {
        unsubscribePromise ??= subscription.unsubscribe();
        return unsubscribePromise;
      };
    };

    const request = { type: 'fs-request', root: 'workdir', callId: 'call-1' };
    const started = await slot.handleFsRequest(GHOST_ID, { ...request, op: 'watch' });
    expect(started.ok).toBe(true);
    if (!started.ok || started.op !== 'watch') return;

    try {
      await fs.promises.mkdir(path.join(watchRoot, '.cache', 'nested'), { recursive: true });
      const gitWrites: Array<Promise<void>> = [];
      for (let i = 0; i < 300; i += 1) {
        gitWrites.push(fs.promises.writeFile(path.join(gitObjectsDir, `obj_${i}`), String(i)));
      }
      gitWrites.push(fs.promises.writeFile(path.join(nestedGitDir, 'nested_obj'), 'n'));
      gitWrites.push(fs.promises.writeFile(path.join(watchRoot, '.next', 'cache', 'chunk.bin'), 'c'));
      gitWrites.push(fs.promises.writeFile(path.join(watchRoot, '.cache', 'nested', 'item.bin'), 'k'));
      gitWrites.push(fs.promises.writeFile(path.join(watchRoot, '.DS_Store'), 'd'));
      gitWrites.push(fs.promises.writeFile(path.join(watchRoot, '.xdt-tmp'), 't'));
      await Promise.all(gitWrites);

      await Promise.all([
        fs.promises.writeFile(path.join(watchRoot, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;'),
        fs.promises.writeFile(path.join(watchRoot, 'dist', 'bundle.js'), 'bundle'),
        fs.promises.writeFile(path.join(watchRoot, 'build', 'out.js'), 'out'),
        fs.promises.writeFile(path.join(watchRoot, 'src', 'app.ts'), 'export const ok = true;'),
      ]);

      await vi.waitFor(async () => {
        const res = await slot.handleFsRequest(GHOST_ID, {
          ...request, op: 'changes', watchId: started.watchId, cursor: 0,
        });
        expect(res.ok).toBe(true);
        if (!res.ok || res.op !== 'changes') return;
        const paths = new Set(res.events.map((event) => event.path));
        expect(paths.has('node_modules/pkg/index.js')).toBe(true);
        expect(paths.has('dist/bundle.js')).toBe(true);
        expect(paths.has('build/out.js')).toBe(true);
        expect(paths.has('src/app.ts')).toBe(true);
        expect(res.resetRequired).toBe(false);
      }, { timeout: 8_000 });

      expect(rawRelativeEvents.filter((rel) => rel.split('/').some((seg) => seg.startsWith('.')))).toEqual([]);
    } finally {
      await slot.handleFsRequest(GHOST_ID, { ...request, op: 'unwatch', watchId: started.watchId });
      lifetime.abort();
      await unsubscribePromise;
    }
  }, 15_000);

  it('picked:支持中文名、空格、括号和带音标路径的列举、监听、读写删，并继续拒绝隐藏路径、链接与越界', async () => {
    const ghost = makeGhost(false);
    ghost.manifest.agent = { hostTools: ['files'] };
    const realWorkdir = await fs.promises.realpath(workdir);
    const stat = await fs.promises.stat(realWorkdir, { bigint: true });
    const directory = { ref: 'picked-unicode', path: realWorkdir, dev: stat.dev.toString(), ino: stat.ino.toString() };
    await fs.promises.mkdir(path.join(realWorkdir, '合同'), { recursive: true });
    await fs.promises.writeFile(path.join(realWorkdir, '季度报告.docx'), 'q4-report');
    await fs.promises.writeFile(path.join(realWorkdir, 'My File.pdf'), 'pdf-body');
    await fs.promises.writeFile(path.join(realWorkdir, 'file(1).txt'), 'paren-body');
    await fs.promises.writeFile(path.join(realWorkdir, 'résumé.md'), 'cv-body');
    await fs.promises.writeFile(path.join(realWorkdir, '.env'), 'secret');
    const outside = path.join(tmpRoot, 'outside-picked');
    await fs.promises.mkdir(outside, { recursive: true });
    await fs.promises.writeFile(path.join(outside, '外部文档.txt'), 'outside');
    await fs.promises.symlink(outside, path.join(realWorkdir, '外部链接'), 'junction');

    const { deps } = makeHarness(dataRoot);
    let notify!: (event: { path: string; type: 'create' | 'update' | 'delete' }) => void;
    const slot = new GhostFsSlot({
      ...deps,
      getGhost: () => ghost,
      resolvePickedDirectory: (id, ref) => (id === GHOST_ID && ref === directory.ref ? directory : null),
      watchDirectory: async (_root, changed) => {
        notify = changed;
        return async () => {};
      },
    });
    const call = (op: string, args = {}) =>
      slot.handleFsRequest(GHOST_ID, { root: 'picked', directoryRef: directory.ref, op, ...args });

    const listed = await call('list');
    expect(listed.ok).toBe(true);
    if (!listed.ok || listed.op !== 'list') throw new Error('picked list failed');
    const listedPaths = listed.entries.map((entry) => entry.path).sort();
    expect(listedPaths).toEqual(['My File.pdf', 'file(1).txt', 'résumé.md', '合同', '季度报告.docx'].sort());

    expect(await call('read', { path: '季度报告.docx' })).toMatchObject({ ok: true, content: 'q4-report' });
    expect(await call('read', { path: 'My File.pdf' })).toMatchObject({ ok: true, content: 'pdf-body' });
    expect(await call('read', { path: 'file(1).txt' })).toMatchObject({ ok: true, content: 'paren-body' });
    expect(await call('read', { path: 'résumé.md' })).toMatchObject({ ok: true, content: 'cv-body' });

    expect(await call('write', { path: '合同/2026 补充协议 (终版).md', content: 'signed' })).toMatchObject({
      ok: true,
      op: 'write',
      path: '合同/2026 补充协议 (终版).md',
    });
    expect(await call('read', { path: '合同/2026 补充协议 (终版).md' })).toMatchObject({ ok: true, content: 'signed' });

    const longChineseName = `${'报'.repeat(80)}.txt`;
    const stagedTmpPaths: string[] = [];
    const nativeOpen = fs.promises.open.bind(fs.promises);
    const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation(async (file, flags, mode) => {
      const filePath = String(file);
      if (filePath.endsWith('.xdt-tmp')) stagedTmpPaths.push(filePath);
      return nativeOpen(file, flags, mode);
    });
    try {
      expect(await call('write', { path: longChineseName, content: 'long-v1' })).toMatchObject({
        ok: true,
        op: 'write',
        path: longChineseName,
      });
      expect(await call('write', { path: longChineseName, content: 'long-v2' })).toMatchObject({
        ok: true,
        op: 'write',
        path: longChineseName,
      });
      expect(await call('read', { path: longChineseName })).toMatchObject({ ok: true, content: 'long-v2' });
      expect(stagedTmpPaths).toHaveLength(2);
      for (const staged of stagedTmpPaths) {
        expect(path.dirname(staged)).toBe(realWorkdir);
        expect(Buffer.byteLength(path.basename(staged), 'utf8')).toBeLessThanOrEqual(64);
      }
      expect(await call('delete', { path: longChineseName })).toMatchObject({ ok: true, existed: true });
    } finally {
      openSpy.mockRestore();
    }

    const watched = await call('watch');
    expect(watched.ok).toBe(true);
    if (!watched.ok || watched.op !== 'watch') throw new Error('picked watch failed');
    notify({ path: '季度报告.docx', type: 'update' });
    notify({ path: 'My File.pdf', type: 'create' });
    notify({ path: 'file(1).txt', type: 'update' });
    notify({ path: 'résumé.md', type: 'delete' });
    notify({ path: '.env', type: 'update' });
    notify({ path: '../逃逸.txt', type: 'create' });
    notify({ path: 'bad\u0000name.txt', type: 'create' });
    notify({ path: '结尾空格 .txt', type: 'create' });
    notify({ path: 'trailing space ', type: 'create' });
    const changes = await call('changes', { watchId: watched.watchId, cursor: 0 });
    expect(changes).toMatchObject({
      ok: true,
      resetRequired: false,
      events: [
        { sequence: 1, path: '季度报告.docx', type: 'update' },
        { sequence: 2, path: 'My File.pdf', type: 'create' },
        { sequence: 3, path: 'file(1).txt', type: 'update' },
        { sequence: 4, path: 'résumé.md', type: 'delete' },
        { sequence: 5, path: '结尾空格 .txt', type: 'create' },
      ],
    });

    expect(await call('delete', { path: '合同/2026 补充协议 (终版).md' })).toMatchObject({ ok: true, existed: true });
    expect(fs.existsSync(path.join(realWorkdir, '合同', '2026 补充协议 (终版).md'))).toBe(false);

    expect(await call('read', { path: '.env' })).toMatchObject({ ok: false });
    expect(await call('read', { path: '外部链接/外部文档.txt' })).toMatchObject({ ok: false });
    expect(await call('write', { path: '外部链接/写入.txt', content: 'no' })).toMatchObject({ ok: false });
    expect(await call('read', { path: '../outside-picked/外部文档.txt' })).toMatchObject({ ok: false });
    expect(await call('write', { path: 'CON.txt', content: 'no' })).toMatchObject({ ok: false });
    expect(await call('write', { path: '末尾空格.txt ', content: 'no' })).toMatchObject({ ok: false });
    expect(await call('write', { path: '末尾点.txt.', content: 'no' })).toMatchObject({ ok: false });
    expect(await call('write', { path: '含控制符\n.txt', content: 'no' })).toMatchObject({ ok: false });
    expect(await call('read', { path: 'GIT~1/config' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('短文件名'),
    });
    expect(await call('write', { path: 'ENV~1.LOC', content: 'no' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('短文件名'),
    });
    expect(await call('write', { path: 'report.txt:backup', content: 'no' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('冒号'),
    });
    expect(await call('write', { path: 'report.txt::$DATA', content: 'no' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('冒号'),
    });
    expect(await call('read', { path: '\u200c.git/config' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('格式控制字符'),
    });
    expect(await call('write', { path: '\ufeff.env', content: 'no' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('格式控制字符'),
    });
    expect(fs.existsSync(path.join(outside, '写入.txt'))).toBe(false);
    slot.disposeAll();
  });

  it('workdir:支持中文名、空格、括号和带音标路径的列举、监听、读写删，data 私有目录继续使用原路径规则', async () => {
    const realWorkdir = await fs.promises.realpath(workdir);
    await fs.promises.mkdir(path.join(realWorkdir, '合同'), { recursive: true });
    await fs.promises.writeFile(path.join(realWorkdir, '季度报告.docx'), 'wd-report');
    await fs.promises.writeFile(path.join(realWorkdir, 'My File.pdf'), 'wd-pdf');
    await fs.promises.writeFile(path.join(realWorkdir, 'file(1).txt'), 'wd-paren');
    await fs.promises.writeFile(path.join(realWorkdir, 'résumé.md'), 'wd-cv');
    await fs.promises.writeFile(path.join(realWorkdir, '.env'), 'secret');
    const outside = path.join(tmpRoot, 'outside-workdir');
    await fs.promises.mkdir(outside, { recursive: true });
    await fs.promises.writeFile(path.join(outside, '机密.txt'), 'secret');
    await fs.promises.symlink(outside, path.join(realWorkdir, '越界链接'), 'junction');

    const { slot, deps } = makeHarness(dataRoot, {
      session: { workingDir: realWorkdir, permissionMode: 'bypassPermissions', planModeEnabled: false, remoteHostId: null },
    });
    const lifetime = new AbortController();
    let notify!: (event: { path: string; type: 'create' | 'update' | 'delete' }) => void;
    deps.getCallSignal = () => lifetime.signal;
    deps.watchDirectory = async (_root, changed) => {
      notify = changed;
      return async () => {};
    };
    const call = (op: string, args = {}) =>
      slot.handleFsRequest(GHOST_ID, { type: 'fs-request', root: 'workdir', callId: 'call-1', op, ...args });

    const listed = await call('list');
    expect(listed.ok).toBe(true);
    if (!listed.ok || listed.op !== 'list') throw new Error('workdir list failed');
    expect(listed.entries.map((entry) => entry.path).sort()).toEqual(
      ['My File.pdf', 'file(1).txt', 'résumé.md', '合同', '季度报告.docx'].sort(),
    );

    expect(await call('read', { path: '季度报告.docx' })).toMatchObject({ ok: true, content: 'wd-report' });
    expect(await call('read', { path: 'My File.pdf' })).toMatchObject({ ok: true, content: 'wd-pdf' });
    expect(await call('read', { path: 'file(1).txt' })).toMatchObject({ ok: true, content: 'wd-paren' });
    expect(await call('read', { path: 'résumé.md' })).toMatchObject({ ok: true, content: 'wd-cv' });

    expect(await call('write', { path: '合同/会议纪要 (1).md', content: 'notes' })).toMatchObject({
      ok: true,
      op: 'write',
      path: '合同/会议纪要 (1).md',
    });
    expect(await call('read', { path: '合同/会议纪要 (1).md' })).toMatchObject({ ok: true, content: 'notes' });

    const watched = await call('watch');
    expect(watched.ok).toBe(true);
    if (!watched.ok || watched.op !== 'watch') throw new Error('workdir watch failed');
    notify({ path: '合同/会议纪要 (1).md', type: 'update' });
    notify({ path: 'résumé.md', type: 'create' });
    notify({ path: '.git/HEAD', type: 'update' });
    expect(await call('changes', { watchId: watched.watchId, cursor: 0 })).toMatchObject({
      ok: true,
      resetRequired: false,
      events: [
        { sequence: 1, path: '合同/会议纪要 (1).md', type: 'update' },
        { sequence: 2, path: 'résumé.md', type: 'create' },
      ],
    });

    expect(await call('delete', { path: '合同/会议纪要 (1).md' })).toMatchObject({ ok: true, existed: true });
    expect(
      await slot.handleTaskFsRequest('sess-1', 'instance-1', { op: 'read', path: '季度报告.docx' }, () => true),
    ).toMatchObject({ ok: true, content: 'wd-report' });
    expect(await call('read', { path: '.env' })).toMatchObject({ ok: false });
    expect(await call('read', { path: '越界链接/机密.txt' })).toMatchObject({ ok: false });
    expect(await call('write', { path: '越界链接/写入.txt', content: 'no' })).toMatchObject({ ok: false });
    expect(await call('write', { path: '../逃逸.txt', content: 'no' })).toMatchObject({ ok: false });
    expect(await call('read', { path: 'GIT~1/config' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('短文件名'),
    });
    expect(await call('write', { path: 'GIT~1/config', content: 'no' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('短文件名'),
    });
    expect(await call('write', { path: 'report.txt:backup', content: 'no' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('冒号'),
    });
    expect(await call('write', { path: 'report.txt::$DATA', content: 'no' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('冒号'),
    });
    expect(await call('write', { path: 'NUL .txt', content: 'no' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('保留设备名'),
    });
    expect(await call('write', { path: 'COM¹.txt', content: 'no' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('保留设备名'),
    });
    expect(await call('write', { path: 'LPT³.txt', content: 'no' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('保留设备名'),
    });
    expect(await call('read', { path: '\u200c.git/config' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('格式控制字符'),
    });
    expect(await call('write', { path: '\u200b.env', content: 'no' })).toMatchObject({
      ok: false,
      message: expect.stringContaining('格式控制字符'),
    });
    expect(fs.existsSync(path.join(outside, '写入.txt'))).toBe(false);

    expect(
      await slot.handleFsRequest(GHOST_ID, {
        type: 'fs-request',
        root: 'data',
        op: 'write',
        path: '季度报告.docx',
        content: 'blocked',
      }),
    ).toMatchObject({ ok: false });
    expect(
      await slot.handleFsRequest(GHOST_ID, {
        type: 'fs-request',
        root: 'data',
        op: 'write',
        path: 'My File.pdf',
        content: 'blocked',
      }),
    ).toMatchObject({ ok: false });

    lifetime.abort();
  });

  it('allows workdir list, read, and write when session workingDir is the filesystem root while still rejecting symlink escapes', async () => {
    const realWorkdir = await fs.promises.realpath(workdir);
    const fsRoot = path.parse(realWorkdir).root;
    const relWorkdir = path.relative(fsRoot, realWorkdir).split(path.sep).join('/');
    await fs.promises.writeFile(path.join(realWorkdir, 'seed.txt'), 'from-root', 'utf8');

    const { slot } = makeHarness(dataRoot, {
      session: { workingDir: fsRoot, permissionMode: 'acceptEdits', planModeEnabled: false, remoteHostId: null },
    });

    const listed = await slot.handleFsRequest(GHOST_ID, {
      root: 'workdir', op: 'list', callId: 'call-1', path: relWorkdir,
    });
    expect(listed).toMatchObject({ ok: true, op: 'list' });

    const read = await slot.handleFsRequest(GHOST_ID, {
      root: 'workdir', op: 'read', callId: 'call-1', path: `${relWorkdir}/seed.txt`,
    });
    expect(read).toMatchObject({ ok: true, op: 'read', content: 'from-root' });

    const written = await slot.handleFsRequest(GHOST_ID, {
      root: 'workdir', op: 'write', callId: 'call-1', path: `${relWorkdir}/out.txt`, content: 'written-at-root',
    });
    expect(written).toMatchObject({ ok: true, op: 'write' });
    expect(await fs.promises.readFile(path.join(realWorkdir, 'out.txt'), 'utf8')).toBe('written-at-root');

    const outside = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ghost_outside_')));
    try {
      await fs.promises.symlink(outside, path.join(realWorkdir, 'escape'), 'junction');
      const { slot: scopedSlot } = makeHarness(dataRoot, {
        session: { workingDir: realWorkdir, permissionMode: 'acceptEdits', planModeEnabled: false, remoteHostId: null },
      });
      const escapedWrite = await scopedSlot.handleFsRequest(GHOST_ID, {
        root: 'workdir', op: 'write', callId: 'call-1', path: 'escape/pwn.txt', content: 'nope',
      });
      expect(escapedWrite).toMatchObject({ ok: false, message: 'path 越界' });
      expect(fs.existsSync(path.join(outside, 'pwn.txt'))).toBe(false);
    } finally {
      await fs.promises.rm(outside, { recursive: true, force: true });
    }
  });

  it('evaluates isInsideDir for posix root and win32 drive roots with case folding', () => {
    expect(isInsideDir('/', '/dir/file.txt', path.posix)).toBe(true);
    expect(isInsideDir('/', '/', path.posix)).toBe(true);
    expect(isInsideDir('/a', '/ab/file.txt', path.posix)).toBe(false);
    expect(isInsideDir('C:\\', 'C:\\dir\\file.txt', path.win32)).toBe(true);
    expect(isInsideDir('C:\\', 'C:\\', path.win32)).toBe(true);
    expect(isInsideDir('C:\\Work', 'c:\\work\\sub\\file.txt', path.win32)).toBe(true);
    expect(isInsideDir('C:\\', 'D:\\file.txt', path.win32)).toBe(false);
    expect(isInsideDir('C:\\a', 'C:\\ab\\file.txt', path.win32)).toBe(false);
  });
});
