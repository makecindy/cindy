import { PluginLifecycleInvalidated, type PluginOperation } from './pluginRetirement.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AutoReviewDecision, ReviewableAction } from '@cindy/maker-core';
import { isLooseBase64Chars } from '@cindy/maker-shared';
import { deleteEntry, listDir, readFileChunk, writeFileBytes } from '@cindy/file-browser-core';

import {
  GHOST_FS_DATA_MAX_FILES,
  GHOST_FS_DATA_MAX_TOTAL_BYTES,
  GHOST_FS_LIST_MAX_ENTRIES,
  GHOST_FS_OPS,
  GHOST_FS_PATH_MAX_CHARS,
  GHOST_FS_READ_MAX_BYTES,
  GHOST_FS_ROOTS,
  GHOST_FS_WRITE_MAX_BYTES,
  isSafeGhostRelativePath,
  type GhostFsListEntry,
  type GhostFsOp,
  type GhostFsRoot,
  type GhostPipeFsResult,
  type InstalledGhost,
} from '../../shared/ghost.js';
import type { GhostGrantConfirmDecision, GhostGrantConfirmPayload } from './ghostGrantConfirmBridge.js';
import { installedGhostMutationTargetToken } from '../../shared/pluginIdentity.js';
import { hasPluginHostToolGroupApproval } from './taskCapability.js';
import type { PickedDirectory } from './pickGrantsStore.js';
import { isSameOrInside } from '../git-snapshot/pathContainment.js';
import { trackManualTeammateWrite } from '../maker-ipc/memoryTidyWriteActivityCore.js';

export interface FsSessionSnapshot {
  workingDir: string | null;
  permissionMode: string;
  planModeEnabled: boolean;
  remoteHostId: string | null;
  reviewAction?: (action: ReviewableAction) => Promise<AutoReviewDecision>;
  isCurrent?: () => boolean;
}

export interface FsSlotDeps {
  beginOperation?(id: string): PluginOperation;
  getGhost(id: string): InstalledGhost | null;
  ownerKey?(): string;
  resolvePickedDirectory?(ghostId: string, ref: string): PickedDirectory | null;
  getCallSignal?(ghostId: string, callId: string): AbortSignal | null;
  watchDirectory?(root: string, changed: (event: { path: string; type: 'create' | 'update' | 'delete' }) => void,
    failed: () => void): Promise<() => Promise<void>>;
  dataRootDir(): string;
  callInfo(callId: string): { ghostId: string; sessionId: string | null; scriptWorkdir: string | null } | null;
  inFlightCallInfo(callId: string): {
    ghostId: string;
    sessionId: string | null;
    sessionInstanceId?: string;
    scriptWorkdir: string | null;
    scriptWritePath: string | null;
    channel: 'session' | 'script';
  } | null;
  getSessionSnapshot(sessionId: string, sessionInstanceId?: string): Promise<FsSessionSnapshot | null>;
  requestWriteConfirm(
    sessionId: string,
    payload: GhostGrantConfirmPayload,
  ): Promise<GhostGrantConfirmDecision>;
  writeSaveDeposit(
    ghostId: string,
    token: string,
    fileName: string,
    bytes: Uint8Array,
  ): Promise<{ fileName: string } | null>;
  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
}

export type FsWorkdirVerdict = 'allow' | 'review' | 'confirm' | 'deny';

export function workdirWriteVerdict(permissionMode: string, planModeEnabled: boolean): FsWorkdirVerdict {
  if (planModeEnabled) return 'deny';
  switch (permissionMode) {
    case 'acceptEdits':
    case 'bypassPermissions':
      return 'allow';
    case 'auto':
      return 'review';
    case 'ask':
    case 'default':
      return 'confirm';
    case 'plan':
      return 'deny';
    default:
      return 'confirm';
  }
}

const WINDOWS_RESERVED_BASENAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

const FS_PATH_MAX_SEGMENTS = 16;

export const GHOST_FS_WATCH_IGNORED_DOT_ENTRIES = [
  '.git',
  '.svn',
  '.hg',
  '.next',
  '.turbo',
  '.cache',
  '.vs',
  '.idea',
  '.cindy-worktrees',
  '.DS_Store',
  '.xdt-tmp',
] as const;

function caseInsensitiveGlobSegment(name: string): string {
  return [...name]
    .map((ch) => (/[A-Za-z]/.test(ch) ? `[${ch.toLowerCase()}${ch.toUpperCase()}]` : ch))
    .join('');
}

export function buildGhostFsWatchIgnorePatterns(
  entries: readonly string[] = GHOST_FS_WATCH_IGNORED_DOT_ENTRIES,
): string[] {
  return entries.map((entry) => `**/${caseInsensitiveGlobSegment(entry)}/**`);
}

export const GHOST_FS_WATCH_IGNORE_PATTERNS: readonly string[] =
  buildGhostFsWatchIgnorePatterns();

export interface GhostFsWatchEvent {
  sequence: number;
  path: string;
  type: 'create' | 'update' | 'delete';
}

export const GHOST_FS_WATCH_BUFFER_CAPACITY = 256;

export class GhostFsWatchRingBuffer {
  private readonly slots: Array<GhostFsWatchEvent | undefined>;
  private head = 0;
  private count = 0;

  constructor(readonly capacity = GHOST_FS_WATCH_BUFFER_CAPACITY) {
    this.slots = new Array<GhostFsWatchEvent | undefined>(capacity);
  }

  get size(): number {
    return this.count;
  }

  push(event: GhostFsWatchEvent): void {
    if (this.count < this.capacity) {
      this.slots[(this.head + this.count) % this.capacity] = event;
      this.count += 1;
      return;
    }
    this.slots[this.head] = event;
    this.head = (this.head + 1) % this.capacity;
  }

  oldestSequence(): number | undefined {
    if (this.count === 0) return undefined;
    return this.slots[this.head]?.sequence;
  }

  since(cursor: number): GhostFsWatchEvent[] {
    if (this.count === 0) return [];
    const oldest = this.slots[this.head]!.sequence;
    const newest = this.slots[(this.head + this.count - 1) % this.capacity]!.sequence;
    if (cursor >= newest) return [];
    let offset = cursor < oldest ? 0 : cursor - oldest + 1;
    if (offset < 0) offset = 0;
    if (offset >= this.count) return [];
    if (this.slots[(this.head + offset) % this.capacity]!.sequence <= cursor) {
      offset = 0;
    }
    const events: GhostFsWatchEvent[] = [];
    for (let i = offset; i < this.count; i += 1) {
      const item = this.slots[(this.head + i) % this.capacity]!;
      if (item.sequence > cursor) events.push(item);
    }
    return events;
  }

  clear(): void {
    this.slots.fill(undefined);
    this.head = 0;
    this.count = 0;
  }
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

const USER_DIR_IGNORABLE_OR_FORMAT_CHAR_RE = /[\p{Default_Ignorable_Code_Point}\p{Cf}]/u;

const USER_DIR_WINDOWS_RESERVED_DEVICE_RE =
  /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])$/i;

function isUserDirWindowsReservedSegment(seg: string): boolean {
  const dot = seg.indexOf('.');
  const base = (dot === -1 ? seg : seg.slice(0, dot)).replace(/[. ]+$/, '');
  return USER_DIR_WINDOWS_RESERVED_DEVICE_RE.test(base);
}

function isWindowsShortNameSegment(seg: string): boolean {
  const dot = seg.indexOf('.');
  if (dot === -1) {
    return seg.length <= 8 && /~\d+$/.test(seg);
  }
  if (seg.indexOf('.', dot + 1) !== -1) return false;
  const base = seg.slice(0, dot);
  const ext = seg.slice(dot + 1);
  return base.length <= 8 && ext.length >= 1 && ext.length <= 3 && /~\d+$/.test(base);
}

export function validateUserDirRelPath(p: unknown): string | null {
  if (typeof p !== 'string' || p.length === 0) return 'path 必填(相对路径,如 "reports/result.json")';
  if (p.length > GHOST_FS_PATH_MAX_CHARS) return `path 超长(上限 ${GHOST_FS_PATH_MAX_CHARS} 字符)`;
  if (p.includes('\\')) return 'path 不允许包含反斜杠';
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) return 'path 必须是相对路径,不能是绝对路径';
  if (hasControlChar(p)) return 'path 不允许包含控制字符';
  const segments = p.split('/');
  if (segments.length > FS_PATH_MAX_SEGMENTS) {
    return `path 层级过深(上限 ${FS_PATH_MAX_SEGMENTS} 段)`;
  }
  for (const seg of segments) {
    if (seg.length === 0) return 'path 不能包含空段或尾随斜杠';
    if (USER_DIR_IGNORABLE_OR_FORMAT_CHAR_RE.test(seg)) {
      return `path 段不允许包含可忽略或格式控制字符:${seg}`;
    }
    if (seg.includes(':')) return `path 段不允许包含冒号:${seg}`;
    const forms = [seg, seg.normalize('NFC'), seg.normalize('NFD')];
    for (const form of forms) {
      if (form === '.' || form === '..') return 'path 不允许包含 "." 或 ".."';
      if (form.startsWith('.')) return 'path 不允许访问以 "." 开头的隐藏路径';
      if (isUserDirWindowsReservedSegment(form)) {
        return `path 含 Windows 保留设备名段:${seg}`;
      }
    }
    if (isWindowsShortNameSegment(seg)) {
      return `path 含 Windows 8.3 短文件名段:${seg}`;
    }
    if (seg.endsWith('.') || seg.endsWith(' ')) {
      return `path 段不允许以点或空格结尾:${seg}`;
    }
  }
  return null;
}

export function validateFsRelPath(p: unknown): string | null {
  if (typeof p !== 'string' || p.length === 0) return 'path 必填(相对路径,如 "reports/result.json")';
  if (p.length > GHOST_FS_PATH_MAX_CHARS) return `path 超长(上限 ${GHOST_FS_PATH_MAX_CHARS} 字符)`;
  if (!isSafeGhostRelativePath(p)) {
    return 'path 必须是安全相对路径:正斜杠分段、无 "."/".."、每段以字母/数字/下划线开头(写不了隐藏文件是刻意限制)';
  }
  const segments = p.split('/');
  if (segments.length > FS_PATH_MAX_SEGMENTS) {
    return `path 层级过深(上限 ${FS_PATH_MAX_SEGMENTS} 段)`;
  }
  for (const seg of segments) {
    if (WINDOWS_RESERVED_BASENAME_RE.test(seg)) {
      return `path 含 Windows 保留设备名段:${seg}`;
    }
    if (seg.endsWith('.')) {
      return `path 段不允许以点结尾(Windows 会静默剥掉尾点):${seg}`;
    }
  }
  return null;
}

function foldCase(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

export function isInsideDir(
  base: string,
  target: string,
  pathOps: Pick<typeof path, 'resolve' | 'parse' | 'sep'> = path,
): boolean {
  if (!base || !target) return false;
  const fold = (value: string) =>
    pathOps === path.win32 || (pathOps === path && process.platform === 'win32')
      ? value.toLowerCase()
      : value;
  return isSameOrInside(fold(pathOps.resolve(base)), fold(pathOps.resolve(target)), pathOps);
}

async function deepestExistingAncestorInside(realBase: string, target: string): Promise<boolean> {
  let probe = target;
  for (;;) {
    const parent = path.dirname(probe);
    try {
      const real = await fs.promises.realpath(parent);
      return isInsideDir(realBase, real);
    } catch {
      if (parent === probe) return false;
      probe = parent;
    }
  }
}

function decodeContent(
  content: unknown,
  encoding: unknown,
): { bytes: Buffer } | { error: string } {
  if (typeof content !== 'string') return { error: 'write 需要 content(字符串)' };
  if (encoding !== undefined && encoding !== 'utf8' && encoding !== 'base64') {
    return { error: 'encoding 只支持 "utf8" / "base64"' };
  }
  const overLimit = `内容超限(上限 ${GHOST_FS_WRITE_MAX_BYTES} 字节);请拆分成多个文件`;
  let bytes: Buffer;
  if (encoding === 'base64') {
    if (content.length > (GHOST_FS_WRITE_MAX_BYTES * 4) / 3 + 8) return { error: overLimit };
    if (!isLooseBase64Chars(content, { allowEmpty: true, allowLineBreaks: true })) return { error: 'content 不是合法 base64' };
    bytes = Buffer.from(content, 'base64');
  } else {
    if (content.length > GHOST_FS_WRITE_MAX_BYTES) return { error: overLimit };
    bytes = Buffer.from(content, 'utf8');
  }
  if (bytes.byteLength > GHOST_FS_WRITE_MAX_BYTES) return { error: overLimit };
  return { bytes };
}

const DIR_USAGE_STAT_CONCURRENCY = 16;

async function dirUsage(root: string): Promise<{ files: number; bytes: number; tripped: boolean }> {
  let files = 0;
  let bytes = 0;
  const stack = [root];
  const filePaths: string[] = [];
  const FUSE = GHOST_FS_DATA_MAX_FILES * 4;
  let visited = 0;
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (++visited > FUSE) return { files, bytes, tripped: true };
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) {
        files += 1;
        filePaths.push(full);
      }
    }
  }
  for (let index = 0; index < filePaths.length; index += DIR_USAGE_STAT_CONCURRENCY) {
    const batch = filePaths.slice(index, index + DIR_USAGE_STAT_CONCURRENCY);
    const sizes = await Promise.all(
      batch.map((filePath) => fs.promises.lstat(filePath).then((st) => (st.isFile() ? st.size : 0)).catch(() => 0)),
    );
    for (const size of sizes) bytes += size;
  }
  return { files, bytes, tripped: false };
}

const fail = (message: string): GhostPipeFsResult => ({ ok: false, message });

export class GhostFsSlot {
  private readonly watches = new Map<string, {
    ghostId: string; callId: string; sessionId: string | null; path: string; current(): boolean;
    sequence: number; events: GhostFsWatchRingBuffer;
    resetRequired: boolean; close(): void;
  }>();
  private readonly workdirGrants = new Set<string>();
  private readonly inFlightRequests = new Map<string, number>();
  private taskInFlightRequests = 0;

  private sessionSnapshotResolver: FsSlotDeps['getSessionSnapshot'];

  constructor(private readonly deps: FsSlotDeps) {
    this.sessionSnapshotResolver = deps.getSessionSnapshot;
  }

  setSessionSnapshotResolver(resolve: FsSlotDeps['getSessionSnapshot']): void {
    this.sessionSnapshotResolver = resolve;
  }

  hasInFlightRequests(ghostId: string): boolean {
    return this.inFlightRequests.has(ghostId);
  }

  inFlightCount(): number {
    let count = this.taskInFlightRequests;
    for (const active of this.inFlightRequests.values()) count += active;
    return count;
  }

  async handleTaskFsRequest(sessionId: string, instanceId: string | undefined, req: Record<string, unknown>,
    isCurrent: () => boolean, signal?: AbortSignal): Promise<GhostPipeFsResult> {
    this.taskInFlightRequests += 1;
    try {
      const owner = this.deps.ownerKey?.();
      const session = await this.sessionSnapshotResolver(sessionId, instanceId);
      if (!session || session.remoteHostId || !session.workingDir || req.directoryRef !== undefined) return fail('当前任务没有可用的本机工作目录');
      const current = () => isCurrent() && session.isCurrent?.() !== false && this.deps.ownerKey?.() === owner && !signal?.aborted;
      const mutation = req.op === 'write' || req.op === 'delete';
      if (mutation && (session.planModeEnabled || session.permissionMode === 'plan')) return fail('计划模式不能修改文件');
      const op = req.op as GhostFsOp;
      if (!current() || !GHOST_FS_OPS.includes(op)) return fail('当前任务或文件操作已失效');
      return await this.handleDirectoryOperation(`task:${sessionId}`, op, req, { key: `task:${sessionId}:${instanceId ?? ''}`,
        sessionId, session, root: await fs.promises.realpath(session.workingDir), current, signal, mutationApproved: true,
        verify: async () => { if (!current()) throw new Error('TASK_AUTHORIZATION_EXPIRED'); },
      });
    } finally {
      this.taskInFlightRequests -= 1;
    }
  }

  async handleFsRequest(ghostId: string, payload: unknown, pageCurrent: () => boolean = () => true): Promise<GhostPipeFsResult> {
    this.inFlightRequests.set(ghostId, (this.inFlightRequests.get(ghostId) ?? 0) + 1);
    let operation: PluginOperation | undefined;
    try {
      const ghost = this.deps.getGhost(ghostId);
      const owner = this.deps.ownerKey?.();
      const token = ghost ? installedGhostMutationTargetToken(ghost, '') : null;
      operation = this.deps.beginOperation?.(ghostId);
      const current = () => {
        if (!pageCurrent() || (operation && !operation.generationCurrent()) || this.deps.ownerKey?.() !== owner || token === null) return false;
        const latest = this.deps.getGhost(ghostId);
        return latest !== null && installedGhostMutationTargetToken(latest, '') === token;
      };
      if (!current() || operation?.current() === false) throw new PluginLifecycleInvalidated();
      const result = await this.dispatch(ghostId, payload, current);
      if (!current() || operation?.current() === false) throw new PluginLifecycleInvalidated();
      return result;
    } catch (err) {
      if (err instanceof PluginLifecycleInvalidated) return fail(err.message);
      this.deps.log?.warn('ghost fs-request unexpected failure', {
        ghostId,
        error: err instanceof Error ? err.message : String(err),
      });
      return fail('文件操作失败(主机内部错误)');
    } finally {
      operation?.release();
      const remaining = this.inFlightRequests.get(ghostId)! - 1;
      if (remaining > 0) this.inFlightRequests.set(ghostId, remaining);
      else this.inFlightRequests.delete(ghostId);
    }
  }

  private async dispatch(ghostId: string, payload: unknown, pageCurrent: () => boolean): Promise<GhostPipeFsResult> {
    const ghost = this.deps.getGhost(ghostId);
    if (!ghost) return fail('意识未装入');
    const req = (payload ?? {}) as Record<string, unknown>;
    const op = req.op as GhostFsOp;
    const root = req.root as GhostFsRoot;
    if (!GHOST_FS_OPS.includes(op)) return fail(`op 必须是 ${GHOST_FS_OPS.join(' / ')}`);
    if (!GHOST_FS_ROOTS.includes(root)) return fail(`root 必须是 ${GHOST_FS_ROOTS.join(' / ')}`);
    if (root === 'picked') return this.handlePickedDirectory(ghostId, ghost, op, req, pageCurrent);

    if (ghost.manifest.fs !== true) {
      const callId = typeof req.callId === 'string' ? req.callId : null;
      const callInfo = callId ? this.deps.inFlightCallInfo(callId) : null;
      const agentMediatedWorkdir =
        root === 'workdir'
        && callInfo?.ghostId === ghostId
        && callInfo.channel === 'session'
        && callInfo.sessionId !== null;
      if (!agentMediatedWorkdir && root !== 'save') {
        return fail('本操作不在当前 Agent 授权调用中，且插件未声明自主 fs 能力');
      }
    }

    if (root === 'data') return ['write', 'read', 'list', 'delete'].includes(op)
      ? this.handleData(ghostId, op, req, pageCurrent) : fail('私有目录不支持此操作');
    if (root === 'save') return op === 'write' ? this.handleSaveWrite(ghostId, req, pageCurrent) : fail('root:"save" 只支持 op:"write"');
    if (op !== 'write') return this.handleWorkdirOperation(ghostId, ghost, op, req, pageCurrent);
    return this.handleWorkdirWrite(ghostId, ghost, req, pageCurrent);
  }

  private async handlePickedDirectory(ghostId: string, ghost: InstalledGhost, op: GhostFsOp,
    req: Record<string, unknown>, pageCurrent: () => boolean): Promise<GhostPipeFsResult> {
    if (!hasPluginHostToolGroupApproval(ghost, 'files') || typeof req.directoryRef !== 'string') return fail('亲选目录操作需要有效安装批准、files 声明和 directoryRef');
    const ref = req.directoryRef;
    const directory = this.deps.resolvePickedDirectory?.(ghostId, ref);
    if (!directory) return fail('目录引用不存在或已撤销，请重新选择');
    const owner = this.deps.ownerKey?.(), installation = installedGhostMutationTargetToken(ghost, '');
    const current = () => {
      const latest = this.deps.getGhost(ghostId), selected = this.deps.resolvePickedDirectory?.(ghostId, ref);
      return pageCurrent() && hasPluginHostToolGroupApproval(latest, 'files') && latest?.dir === ghost.dir
        && installedGhostMutationTargetToken(latest!, '') === installation && this.deps.ownerKey?.() === owner
        && selected?.path === directory.path && selected.dev === directory.dev && selected.ino === directory.ino;
    };
    const verify = async () => {
      try {
        if (!current()) throw new Error('DIRECTORY_AUTHORIZATION_EXPIRED');
        const [real, stat] = await Promise.all([fs.promises.realpath(directory.path), fs.promises.lstat(directory.path, { bigint: true })]);
        if (real !== directory.path || !stat.isDirectory() || stat.isSymbolicLink() || stat.dev.toString() !== directory.dev || stat.ino.toString() !== directory.ino || !current()) throw new Error('DIRECTORY_IDENTITY_CHANGED');
      } catch (error) {
        for (const watcher of this.watches.values()) if (watcher.ghostId === ghostId && watcher.callId === `picked:${ref}`) watcher.close();
        throw error;
      }
    };
    await verify();
    const result = await this.handleDirectoryOperation(ghostId, op, req, {
      key: `picked:${ref}`, sessionId: null, session: null, root: directory.path, current, verify,
    });
    await verify();
    return result;
  }

  private async handleWorkdirOperation(
    ghostId: string, ghost: InstalledGhost, op: GhostFsOp, req: Record<string, unknown>, pageCurrent: () => boolean,
  ): Promise<GhostPipeFsResult> {
    const callId = typeof req.callId === 'string' ? req.callId : '';
    const info = this.deps.inFlightCallInfo(callId);
    if (!info || info.ghostId !== ghostId || info.channel !== 'session' || !info.sessionId) {
      return fail('工作目录操作需要当前 Agent 在途调用的 callId');
    }
    const owner = this.deps.ownerKey?.();
    const installation = installedGhostMutationTargetToken(ghost, '');
    const session = await this.sessionSnapshotResolver(info.sessionId, info.sessionInstanceId);
    if (!session || session.remoteHostId || !session.workingDir || !path.isAbsolute(session.workingDir)) {
      return fail('本次调用没有本机工作目录，SSH 目录不能在控制端读取');
    }
    const current = () => {
      if (!pageCurrent()) return false;
      const live = this.deps.inFlightCallInfo(callId), latest = this.deps.getGhost(ghostId);
      return session.isCurrent?.() !== false && latest?.enabled === true && latest.dir === ghost.dir
        && installedGhostMutationTargetToken(latest, '') === installation && this.deps.ownerKey?.() === owner
        && live?.ghostId === ghostId && live.channel === 'session' && live.sessionId === info.sessionId
        && live.sessionInstanceId === info.sessionInstanceId;
    };
    if (!current()) return fail('调用或安装授权已失效');
    return this.handleDirectoryOperation(ghostId, op, req, { key: `workdir:${callId}`, sessionId: info.sessionId,
      session, root: await fs.promises.realpath(session.workingDir), current,
      signal: this.deps.getCallSignal?.(ghostId, callId) ?? undefined,
      verify: async () => { if (!current()) throw new Error('CALL_EXPIRED'); },
    });
  }

  private async handleDirectoryOperation(ghostId: string, op: GhostFsOp, req: Record<string, unknown>,
    scope: { key: string; sessionId: string | null; session: FsSessionSnapshot | null; root: string; current(): boolean;
      verify(): Promise<void>; signal?: AbortSignal; mutationApproved?: true }): Promise<GhostPipeFsResult> {
    const { key: callId, sessionId, session, root, current, signal } = scope;
    if (op === 'changes' || op === 'unwatch') {
      const watchId = typeof req.watchId === 'string' ? req.watchId : '';
      const watcher = this.watches.get(watchId);
      if (!watcher || watcher.ghostId !== ghostId || watcher.callId !== callId) return fail('监听不存在或不属于当前调用');
      if (!watcher.current()) { watcher.close(); return fail('监听授权已失效'); }
      if (op === 'unwatch') { watcher.close(); return { ok: true, op, watchId }; }
      const cursor = req.cursor ?? 0;
      if (!Number.isSafeInteger(cursor) || (cursor as number) < 0 || (cursor as number) > watcher.sequence) return fail('cursor 无效');
      return { ok: true, op, watchId, cursor: watcher.sequence,
        events: watcher.events.since(cursor as number),
        resetRequired: watcher.resetRequired || (cursor as number) < (watcher.events.oldestSequence() ?? 1) - 1 };
    }
    const rel = req.path === undefined && (op === 'list' || op === 'watch') ? '' : req.path;
    if (rel !== '') {
      const reason = validateUserDirRelPath(rel);
      if (reason) return fail(reason);
    } else if (op !== 'list' && op !== 'watch') return fail('path 必须是非空相对路径');
    const relPath = rel as string;
    const target = path.join(root, ...relPath.split('/'));
    if (!isInsideDir(root, target) || (relPath !== '' && !await deepestExistingAncestorInside(root, target))) return fail('path 越界');
    if (op === 'write') {
      const decoded = decodeContent(req.content, req.encoding);
      if ('error' in decoded) return fail(decoded.error);
      await trackManualTeammateWrite(
        { path: target },
        () => writeFileBytes(root, relPath, decoded.bytes, scope.verify),
      );
      return { ok: true, op: 'write', path: relPath, bytes: decoded.bytes.byteLength };
    }
    let stat: fs.Stats;
    try { stat = await fs.promises.lstat(target); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (op === 'delete') return current() ? { ok: true, op: 'delete', path: relPath, existed: false } : fail('调用已结束');
      return { ok: false, errorCode: 'NOT_FOUND', message: '文件或目录不存在' };
    }
    if (stat.isSymbolicLink()) return fail('目标是符号链接');
    if (!current()) return fail('调用已结束');

    if (op === 'watch') {
      if (!stat.isDirectory() || (sessionId !== null && !signal) || signal?.aborted || !this.deps.watchDirectory) return fail('当前调用无法建立目录监听');
      for (const [watchId, watcher] of this.watches) {
        if (watcher.ghostId === ghostId && watcher.callId === callId && watcher.path === relPath && watcher.current()) {
          return { ok: true, op: 'watch', watchId, cursor: watcher.sequence };
        }
      }
      if ([...this.watches.values()].filter(watcher => watcher.ghostId === ghostId).length >= 32) return fail('目录监听数已达上限，请释放不再使用的监听');
      const watchId = randomUUID();
      let release: (() => Promise<void>) | undefined;
      let closed = false;
      const entry = {
        ghostId, callId, sessionId, path: relPath, current: () => current() && !signal?.aborted,
        sequence: 0, events: new GhostFsWatchRingBuffer(), resetRequired: false,
        close: () => {
          if (closed) return;
          closed = true;
          this.watches.delete(watchId);
          entry.events.clear();
          signal?.removeEventListener('abort', entry.close);
          if (release) void release().catch(() => this.deps.log?.warn('file watcher release failed', { ghostId }));
        },
      };
      this.watches.set(watchId, entry);
      signal?.addEventListener('abort', entry.close, { once: true });
      try {
        release = await this.deps.watchDirectory(target, event => {
          if (closed) return;
          if (!entry.current()) { entry.close(); return; }
          const relative = relPath ? `${relPath}/${event.path}` : event.path;
          if (validateUserDirRelPath(relative)) return;
          entry.events.push({ ...event, path: relative, sequence: ++entry.sequence });
        }, () => { entry.resetRequired = true; });
        if (closed || !entry.current()) {
          if (closed) await release(); else entry.close();
          return fail('监听建立期间调用已结束');
        }
        return { ok: true, op: 'watch', watchId, cursor: 0 };
      } catch {
        entry.close();
        return fail('宿主无法建立目录监听');
      }
    }

    if (op === 'list') {
      const entries = await listDir(root, relPath, null, { maxEntries: GHOST_FS_LIST_MAX_ENTRIES });
      if (!current()) return fail('调用已结束');
      return { ok: true, op: 'list', entries: entries.filter(entry => !validateUserDirRelPath(entry.relPath)).map(entry => ({
        path: entry.relPath, bytes: entry.size, mtime: Math.round(entry.mtimeMs), type: entry.type,
      })) };
    }
    if (op === 'read') {
      if (!stat.isFile() || stat.size > GHOST_FS_READ_MAX_BYTES) return fail('目标不是普通文件或超过单次读取上限');
      const chunks: Buffer[] = [];
      let offset = 0;
      do {
        const chunk = await readFileChunk(root, relPath, offset, Math.min(1024 * 1024, GHOST_FS_READ_MAX_BYTES - offset));
        if (!current()) return fail('调用已结束');
        if (chunk.size > GHOST_FS_READ_MAX_BYTES) return fail('文件超过单次读取上限');
        chunks.push(chunk.data);
        offset += chunk.data.byteLength;
        if (chunk.eof) break;
        if (chunk.data.byteLength === 0 || offset >= GHOST_FS_READ_MAX_BYTES) return fail('文件在读取期间发生变化');
      } while (true);
      const bytes = Buffer.concat(chunks), encoding = req.encoding === 'base64' ? 'base64' : 'utf8';
      return { ok: true, op: 'read', path: relPath, content: bytes.toString(encoding), encoding, bytes: bytes.byteLength };
    }
    if (op !== 'delete') return fail('不支持的工作目录操作');
    if (session && !scope.mutationApproved && (session.planModeEnabled || session.permissionMode === 'plan')) return fail('当前会话处于计划/只读模式，不允许删除');
    if (!current() || !await deepestExistingAncestorInside(root, target)) return fail('目录或调用授权已失效');
    const latest = await fs.promises.lstat(target);
    if (latest.isSymbolicLink() || latest.dev !== stat.dev || latest.ino !== stat.ino || !current()) return fail('删除目标已变化');
    await scope.verify();
    await trackManualTeammateWrite({ path: target }, () => deleteEntry(root, relPath));
    return current() ? { ok: true, op: 'delete', path: relPath, existed: true } : fail('调用已结束');
  }

  private async handleData(
    ghostId: string,
    op: GhostFsOp,
    req: Record<string, unknown>,
    pageCurrent: () => boolean,
  ): Promise<GhostPipeFsResult> {
    const base = path.join(this.deps.dataRootDir(), ghostId);
    const verify = () => { if (!pageCurrent()) throw new PluginLifecycleInvalidated(); };

    if (op === 'list') {
      const sub = req.path === undefined ? '' : String(req.path);
      if (sub !== '') {
        const reason = validateFsRelPath(sub);
        if (reason) return fail(reason);
      }
      const listRoot = sub === '' ? base : path.join(base, ...sub.split('/'));
      if (!isInsideDir(base, listRoot)) return fail('path 越界');
      const entries: GhostFsListEntry[] = [];
      let truncated = false;
      const stack = [listRoot];
      while (stack.length > 0 && !truncated) {
        const dir = stack.pop()!;
        let dirents: fs.Dirent[];
        try {
          dirents = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of dirents) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            stack.push(full);
            continue;
          }
          if (!entry.isFile()) continue;
          if (entries.length >= GHOST_FS_LIST_MAX_ENTRIES) {
            truncated = true;
            break;
          }
          try {
            const stat = await fs.promises.stat(full);
            entries.push({
              path: path.relative(base, full).split(path.sep).join('/'),
              bytes: stat.size,
              mtime: Math.round(stat.mtimeMs),
            });
          } catch {
          }
        }
      }
      return { ok: true, op: 'list', entries, ...(truncated ? { truncated: true } : {}) };
    }

    const reason = validateFsRelPath(req.path);
    if (reason) return fail(reason);
    const relPath = req.path as string;
    const target = path.join(base, ...relPath.split('/'));
    if (!isInsideDir(base, target)) return fail('path 越界');

    if (op === 'read' || op === 'delete') {
      let realBase: string;
      try {
        realBase = await fs.promises.realpath(base);
      } catch (error) {
        if (op === 'delete') return { ok: true, op: 'delete', path: relPath, existed: false };
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return { ok: false, errorCode: 'NOT_FOUND', message: `文件不存在:${relPath}` };
      }
      if (!(await deepestExistingAncestorInside(realBase, target))) return fail('path 越界');
    }

    if (op === 'read') {
      let stat: fs.Stats;
      try {
        stat = await fs.promises.lstat(target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return { ok: false, errorCode: 'NOT_FOUND', message: `文件不存在:${relPath}` };
      }
      if (!stat.isFile()) return fail(`不是文件:${relPath}`);
      if (stat.size > GHOST_FS_READ_MAX_BYTES) {
        return fail(`文件超读取上限(${stat.size} 字节 > ${GHOST_FS_READ_MAX_BYTES});请分文件存`);
      }
      const encoding = req.encoding === 'base64' ? 'base64' : 'utf8';
      try {
        const buf = await fs.promises.readFile(target);
        return { ok: true, op: 'read', path: relPath, content: buf.toString(encoding), encoding, bytes: buf.byteLength };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return { ok: false, errorCode: 'NOT_FOUND', message: '文件不存在:' + relPath };
      }
    }

    if (op === 'delete') {
      try {
        const stat = await fs.promises.lstat(target);
        if (!stat.isFile()) return fail(`不是文件,不可删除:${relPath}`);
        verify();
        await fs.promises.unlink(target);
      } catch (error) {
        if (error instanceof PluginLifecycleInvalidated) throw error;
        return { ok: true, op: 'delete', path: relPath, existed: false };
      }
      let dir = path.dirname(target);
      while (isInsideDir(base, dir) && foldCase(dir) !== foldCase(path.resolve(base))) {
        try {
          verify();
          await fs.promises.rmdir(dir);
        } catch (error) {
          if (error instanceof PluginLifecycleInvalidated) throw error;
          break;
        }
        dir = path.dirname(dir);
      }
      return { ok: true, op: 'delete', path: relPath, existed: true };
    }

    const decoded = decodeContent(req.content, req.encoding);
    if ('error' in decoded) return fail(decoded.error);
    verify();
    await fs.promises.mkdir(base, { recursive: true });
    const realBase = await fs.promises.realpath(base);
    if (!(await deepestExistingAncestorInside(realBase, target))) return fail('path 越界');
    try {
      const st = await fs.promises.lstat(target);
      if (st.isSymbolicLink()) return fail('目标是符号链接,拒绝穿透写入');
      if (st.isDirectory()) return fail(`目标是目录:${relPath}`);
    } catch {
    }
    const usage = await dirUsage(realBase);
    if (usage.tripped) {
      return fail('私有目录结构过大,无法核算配额;请清理旧文件/目录后再写');
    }
    let existingSize = 0;
    let isNewFile = true;
    try {
      const st = await fs.promises.stat(target);
      existingSize = st.size;
      isNewFile = false;
    } catch {
    }
    if (isNewFile && usage.files + 1 > GHOST_FS_DATA_MAX_FILES) {
      return fail(`私有目录文件数已达上限(${GHOST_FS_DATA_MAX_FILES});请删除旧文件后再写`);
    }
    if (usage.bytes - existingSize + decoded.bytes.byteLength > GHOST_FS_DATA_MAX_TOTAL_BYTES) {
      return fail(`私有目录容量已达上限(${GHOST_FS_DATA_MAX_TOTAL_BYTES} 字节);请删除旧文件后再写`);
    }
    verify();
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    verify();
    await fs.promises.writeFile(target, decoded.bytes);
    this.deps.log?.info('ghost fs write (data)', { ghostId, relPath, bytes: decoded.bytes.byteLength });
    return { ok: true, op: 'write', path: relPath, bytes: decoded.bytes.byteLength };
  }

  private async handleSaveWrite(ghostId: string, req: Record<string, unknown>, pageCurrent: () => boolean): Promise<GhostPipeFsResult> {
    const token = req.token;
    if (typeof token !== 'string' || token.length === 0) {
      return fail('root:"save" 需要 token(来自 ghost_call 顶层 save_dir 过户注入的 args.save_deposit.token)');
    }
    const reason = validateFsRelPath(req.path);
    if (reason) return fail(reason);
    const decoded = decodeContent(req.content, req.encoding);
    if ('error' in decoded) return fail(decoded.error);
    const fileName = (req.path as string).split('/').pop()!;
    if (!pageCurrent()) throw new PluginLifecycleInvalidated();
    const written = await this.deps.writeSaveDeposit(ghostId, token, fileName, decoded.bytes);
    if (!written) return fail('save 票据无效或预算已用尽(过期/次数/字节;请主 agent 重新过户 save_dir)');
    this.deps.log?.info('ghost fs write (save)', { ghostId, fileName: written.fileName, bytes: decoded.bytes.byteLength });
    return { ok: true, op: 'write', path: written.fileName, bytes: decoded.bytes.byteLength };
  }

  private async handleWorkdirWrite(
    ghostId: string,
    ghost: InstalledGhost,
    req: Record<string, unknown>,
    pageCurrent: () => boolean,
  ): Promise<GhostPipeFsResult> {
    const callId = req.callId;
    if (!pageCurrent()) throw new PluginLifecycleInvalidated();
    if (typeof callId !== 'string' || callId.length === 0) {
      return fail('root:"workdir" 需要 callId(tool-call 下发的归因号;工作目录写入必须发生在派单调用链内)');
    }
    const info = this.deps.callInfo(callId);
    if (!info || info.ghostId !== ghostId) return fail('callId 无效或不属于本意识');

    const verify = () => { if (!pageCurrent()) throw new PluginLifecycleInvalidated(); };
    let workdirSource: 'session' | 'script';
    let session: FsSessionSnapshot | null = null;
    let workingDir: string;
    let scriptWritePath: string | null = null;
    let sessionInstanceId: string | undefined;
    if (info.sessionId) {
      workdirSource = 'session';
      const inFlight = this.deps.inFlightCallInfo(callId);
      if (inFlight?.ghostId !== ghostId || inFlight.sessionId !== info.sessionId) {
        return fail('调用已交卷或已过期,工作目录写盘授权已失效');
      }
      sessionInstanceId = inFlight.sessionInstanceId;
      session = await this.sessionSnapshotResolver(info.sessionId, sessionInstanceId);
      if (!session) return fail('会话不存在,无法定位工作目录');
      if (session.remoteHostId) {
        return fail('当前会话是 SSH 远程工作区,工作目录在远端机器,意识写文件暂不支持(请改用 root:"data" 私有目录)');
      }
      if (!session.workingDir || !path.isAbsolute(session.workingDir)) {
        return fail('当前会话没有本地工作目录');
      }
      workingDir = session.workingDir;
    } else {
      const inFlight = this.deps.inFlightCallInfo(callId);
      if (!inFlight || inFlight.ghostId !== ghostId) {
        return fail('调用已交卷或已过期,工作目录写盘授权已失效');
      }
      if (inFlight.scriptWorkdir && path.isAbsolute(inFlight.scriptWorkdir)) {
        workdirSource = 'script';
        workingDir = inFlight.scriptWorkdir;
        scriptWritePath = inFlight.scriptWritePath;
      } else {
        return fail(inFlight.channel === 'script'
          ? '脚本通道未配置有效的工作目录,无法定位写入根'
          : '本次调用无会话上下文,无法定位工作目录');
      }
    }

    const reason = validateUserDirRelPath(req.path);
    if (reason) return fail(reason);
    const relPath = req.path as string;
    if (workdirSource === 'script' && scriptWritePath !== null && relPath !== scriptWritePath) {
      return fail(`本次调用仅授权写入脚本声明的 out_file(${scriptWritePath})`);
    }
    const decoded = decodeContent(req.content, req.encoding);
    if ('error' in decoded) return fail(decoded.error);

    let realWorkdir: string;
    try {
      realWorkdir = await fs.promises.realpath(workingDir);
    } catch {
      return fail(workdirSource === 'script' ? '脚本工作目录不存在' : '工作目录不存在');
    }
    const target = path.join(realWorkdir, ...relPath.split('/'));
    if (!isInsideDir(realWorkdir, target)) return fail('path 越界');
    if (!(await deepestExistingAncestorInside(realWorkdir, target))) return fail('path 越界');
    try {
      const st = await fs.promises.lstat(target);
      if (st.isSymbolicLink()) return fail('目标是符号链接,拒绝穿透写入');
      if (st.isDirectory()) return fail(`目标是目录:${relPath}`);
    } catch {
    }

    if (workdirSource === 'script') {
      verify();
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      verify();
      await fs.promises.writeFile(target, decoded.bytes);
      this.deps.log?.info('ghost fs write (workdir)', {
        ghostId,
        channel: 'script',
        relPath,
        bytes: decoded.bytes.byteLength,
      });
      return { ok: true, op: 'write', path: relPath, bytes: decoded.bytes.byteLength };
    }
    if (!session || !info.sessionId) return fail('本次调用无会话上下文,无法定位工作目录');

    const stillHasLiveAgentWorkdirAuthorization = (): boolean => {
      if (!pageCurrent() || session?.isCurrent?.() === false) return false;
      const inFlight = this.deps.inFlightCallInfo(callId);
      return inFlight?.ghostId === ghostId
        && inFlight.channel === 'session'
        && inFlight.sessionInstanceId === sessionInstanceId
        && inFlight.sessionId === info.sessionId;
    };
    if (!stillHasLiveAgentWorkdirAuthorization()) {
      return fail('调用已交卷或已过期,工作目录写盘授权已失效');
    }
    let verdict = workdirWriteVerdict(session.permissionMode, session.planModeEnabled);
    if (verdict === 'deny') {
      return fail('当前会话处于计划/只读模式,不允许写工作目录');
    }
    const automaticReview = verdict === 'review';
    if (automaticReview) {
      let decision: AutoReviewDecision;
      try {
        decision = await session.reviewAction?.({
          kind: 'file-write', path: target, resolvedPath: target, resolvedWritableRoots: [realWorkdir],
        }) ?? { verdict: 'ask', unavailable: true };
      } catch {
        decision = { verdict: 'ask', unavailable: true };
      }
      if (!stillHasLiveAgentWorkdirAuthorization()) return fail('调用已交卷或已过期,工作目录写盘授权已失效');
      if (decision.verdict === 'block') return fail(decision.reason ?? 'Automatic review denied this file write.');
      verdict = decision.verdict === 'allow' ? 'allow' : 'confirm';
    }
    let confirmedMemoryKey: string | null = null;
    if (verdict === 'confirm') {
      const parentDir = path.dirname(target);
      const memoryKey = `${info.sessionId}\u0000${ghostId}\u0000${foldCase(parentDir)}`;
      const targetToken = installedGhostMutationTargetToken(ghost, '');
      const bindingKey = memoryKey + '\u0000' + targetToken;
      if (automaticReview || targetToken === null || !this.workdirGrants.has(bindingKey)) {
        const decision = await this.deps.requestWriteConfirm(info.sessionId, {
          ghostId,
          ghostName: ghost.manifest.name || ghostId,
          lane: 'fs_write',
          items: [{ name: path.basename(target), absPath: target, size: decoded.bytes.byteLength }],
        });
        if (!decision.confirmed) {
          if (decision.reason === 'lifecycle_invalidated') throw new PluginLifecycleInvalidated();
          this.deps.log?.info('ghost fs write (workdir) denied', { ghostId, relPath, reason: decision.reason });
          if (decision.reason === 'timeout') return fail('工作目录写入确认超时,用户未响应');
          if (decision.reason === 'cancelled') return fail('用户拒绝了本次工作目录写入');
          return fail('确认通道未就绪或会话已关闭,本次工作目录写入未执行');
        }
        if (!automaticReview && targetToken !== null) confirmedMemoryKey = bindingKey;
      }
    }

    if (!stillHasLiveAgentWorkdirAuthorization()) {
      return fail('调用已交卷或已过期,工作目录写盘授权已失效');
    }
    verify();
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    if (!stillHasLiveAgentWorkdirAuthorization()) {
      return fail('调用已交卷或已过期,工作目录写盘授权已失效');
    }
    verify();
    await fs.promises.writeFile(target, decoded.bytes);
    if (confirmedMemoryKey) this.workdirGrants.add(confirmedMemoryKey);
    this.deps.log?.info('ghost fs write (workdir)', {
      ghostId,
      sessionId: info.sessionId,
      relPath,
      bytes: decoded.bytes.byteLength,
      verdict,
    });
    return { ok: true, op: 'write', path: relPath, bytes: decoded.bytes.byteLength };
  }

  cleanupForSession(sessionId: string): void {
    for (const watch of this.watches.values()) if (watch.sessionId === sessionId) watch.close();
    const prefix = `${sessionId}\u0000`;
    for (const key of Array.from(this.workdirGrants)) {
      if (key.startsWith(prefix)) this.workdirGrants.delete(key);
    }
  }

  disposeAll(): void {
    for (const watch of this.watches.values()) watch.close();
  }

  disposePlugin(ghostId: string): void {
    for (const watch of this.watches.values()) if (watch.ghostId === ghostId) watch.close();
  }
}
