import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  REMOTE_AGENT_MAX_INLINE_PAYLOAD_CHARS,
  REMOTE_AGENT_MAX_PUSH_CHARS,
  REMOTE_AGENT_MAX_PUSH_FRAMES,
  type RemoteAgentWalkApproval,
  type RemoteAgentPushFrame,
  type RemoteAgentStreamItem,
} from '@cindy/device-link';

import { readExistingTextSync } from '../executor/files';
import type { ExecutorAction, ExecutorGateDecision } from '../executor/gate';
import { resolveExecutorShell } from '../executor/shell';
import { ExecutorPathError, type ExecutorAgentProjection, type ExecutorWorkspace } from '../executor/workspace';
import {
  applyManagedSkillOverlay,
  findPersonalOverlayTransitions,
  managedSkillOverlayRequest,
  mapArgvForAbsentPersonalOverlays,
  mapShellCommandForAbsentPersonalOverlays,
  type ManagedSkillOverlay,
  type ManagedSkillOverlayRequest,
  type ShadowedPersonalOverlay,
} from './managedSkillOverlay';

export const EXEC_SERVER_WS_PATH = '/ws/exec-server';
const MAX_LINE_CHARS = 48 * 1024 * 1024;
const FRAME_CHARS = REMOTE_AGENT_MAX_INLINE_PAYLOAD_CHARS - 1024;
const SLOW_PUSH_MS = 2_000;
const SLOW_FIRST_REPLY_MS = 2_000;

export interface ExecServerRelayDeps {
  codexPath: string;
  cwd: string;
  workspace: ExecutorWorkspace;
  authorize(action: ExecutorAction): ExecutorGateDecision;
  confirm?(action: ExecutorAction, signal: AbortSignal, onPrompt?: () => void): Promise<boolean>;
  push(frames: RemoteAgentPushFrame[]): Promise<void>;
  env?: NodeJS.ProcessEnv;
  log?: { warn(message: string, meta?: Record<string, unknown>): void };
  now?: () => number;
  onProcessesEnded?(): void;
  managedSkillOverlays?(): readonly ManagedSkillOverlay[];
  onPersonalOverlayShadowed?(shadowed: readonly ShadowedPersonalOverlay[]): void;
  onPersonalOverlayRestored?(agentDirs: readonly string[], options?: { clearRedirectOnly?: boolean }): void;
}

export interface ExecServerRelayStats {
  requests: number;
  rejected: number;
  pushes: number;
  pushMaxMs: number;
  pushAvgMs: number;
  slowPushes: number;
}

const READ_STALL_MS = 15_000;
const MAX_TRACKED_READS = 128;
interface PendingRead {
  phase: 'awaiting-admission' | 'awaiting-child-reply' | 'preparing-reply' | 'awaiting-push';
  timer: ReturnType<typeof setTimeout>;
}

interface Connection {
  abort: AbortController;
  walkApproval?: RemoteAgentWalkApproval;
  reads: Map<string | number, PendingRead>;
  child: ChildProcessWithoutNullStreams;
  buffer: string;
  closed: boolean;
  queue?: Promise<void>;
  output?: Promise<void>;
  processes: Set<string>;
  starting: Map<string, string>;
  overlays: Map<string, ManagedSkillOverlayRequest>;
}

export function execServerCommand(argv: unknown): string | null {
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((part) => typeof part === 'string')) return null;
  const parts = argv as string[];
  if (parts.length >= 3 && /^-l?c$/.test(parts[parts.length - 2]) && /(^|\/)(ba|z|da|k)?sh$/.test(parts[0])) {
    return parts[parts.length - 1];
  }
  return parts.join(' ');
}

function fromFileUrl(value: unknown, base: string): string | null {
  if (typeof value !== 'string' || !value) return null;
  if (value.startsWith('file://')) {
    try {
      return fileURLToPath(value);
    } catch {
      return null;
    }
  }
  return path.isAbsolute(value) ? value : path.resolve(base, value);
}

const READ_METHODS = new Set(['fs/readFile', 'fs/open', 'fs/readDirectory', 'fs/readDir', 'fs/listDirectory']);
const TREE_READ_METHODS = new Set(['fs/walk']);
const METADATA_METHODS = new Set(['fs/getMetadata', 'fs/exists', 'fs/stat', 'fs/canonicalize']);

function isContentReadFsMethod(method: string, params: unknown): boolean {
  if (!READ_METHODS.has(method)) return false;
  if (method !== 'fs/open') return true;
  const record = params && typeof params === 'object' ? params as Record<string, unknown> : {};
  return record.mode === undefined || record.mode === 'read';
}

function fsWriteTargetParams(method: string, params: unknown): Record<string, unknown> | null {
  if (!method.startsWith('fs/') || METADATA_METHODS.has(method) || TREE_READ_METHODS.has(method) || isContentReadFsMethod(method, params)) {
    return null;
  }
  const record = params && typeof params === 'object' ? params as Record<string, unknown> : null;
  if (!record) return null;
  const keys = method === 'fs/rename' || method === 'fs/move'
    ? ['path', 'sourcePath', 'destinationPath', 'source', 'destination', 'from', 'to', 'target']
    : ['path', 'destinationPath', 'destination', 'to', 'target'];
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (typeof record[key] === 'string') out[key] = record[key];
  }
  return Object.keys(out).length ? out : null;
}

export function execServerActions(method: string, params: unknown, cwd: string): ExecutorAction[] {
  const record = params && typeof params === 'object' ? params as Record<string, unknown> : {};
  if (method === 'process/start') {
    const command = execServerCommand(record.argv);
    const processCwd = fromFileUrl(record.cwd, cwd) ?? cwd;
    return command ? [{ kind: 'exec', command, cwd: processCwd }] : [{ kind: 'exec', command: '<unknown>', cwd: processCwd }];
  }
  if (!method.startsWith('fs/') || METADATA_METHODS.has(method)) return [];
  const paths = ['path', 'sourcePath', 'destinationPath', 'source', 'destination', 'from', 'to', 'target']
    .map((key) => fromFileUrl(record[key], cwd))
    .filter((value): value is string => !!value);
  if (TREE_READ_METHODS.has(method)) return paths.map((target) => ({ kind: 'read', path: target, scope: 'tree' }));
  const readOnlyOpen = method !== 'fs/open' || record.mode === undefined || record.mode === 'read';
  const kind = READ_METHODS.has(method) && readOnlyOpen ? 'read' : 'write';
  return paths.map((target) => ({ kind, path: target }) as ExecutorAction);
}

export function mapExecServerParams(
  value: unknown,
  workspace: ExecutorWorkspace,
  method?: string,
  mapFileData = true,
  projectWriteOptions?: {
    writeTargetWorkspace?: ExecutorWorkspace;
    absentPersonalOverlays?: readonly ManagedSkillOverlay[];
  },
): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const result = { ...value as Record<string, unknown> };
  const writeTargetKeys = method === 'fs/copy'
    ? new Set(['path', 'destinationPath', 'destination', 'to', 'target'])
    : new Set(['cwd', 'path', 'sourcePath', 'destinationPath', 'source', 'destination', 'from', 'to', 'target']);
  const writeWorkspace = projectWriteOptions?.writeTargetWorkspace;
  for (const key of ['cwd', 'path', 'sourcePath', 'destinationPath', 'source', 'destination', 'from', 'to', 'target']) {
    const item = result[key];
    if (typeof item !== 'string') continue;
    const targetWs = writeWorkspace && writeTargetKeys.has(key) ? writeWorkspace : workspace;
    if (item.startsWith('file://')) {
      const url = new URL(item);
      const foreign = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
      result[key] = pathToFileURL(targetWs.resolve(foreign)).href;
    } else result[key] = targetWs.resolve(item);
  }
  const dialect = resolveExecutorShell().dialect;
  const absentOverlays = projectWriteOptions?.absentPersonalOverlays;
  if (Array.isArray(result.argv)) {
    result.argv = mapArgvForAbsentPersonalOverlays(
      result.argv,
      absentOverlays ?? [],
      (part) => workspace.mapAlias(part),
      (part, excludeFrom) => workspace.withoutAliases(excludeFrom).mapAlias(part),
      (text) => workspace.mapCommand(text, dialect),
      (text, excludeFrom) => workspace.withoutAliases(excludeFrom).mapCommand(text, dialect),
    );
  }
  if (typeof result.command === 'string') {
    result.command = absentOverlays?.length
      ? mapShellCommandForAbsentPersonalOverlays(
          result.command,
          absentOverlays,
          (text) => workspace.mapCommand(text, dialect),
          (text, excludeFrom) => workspace.withoutAliases(excludeFrom).mapCommand(text, dialect),
        )
      : workspace.mapCommand(result.command, dialect);
  }
  if (result.sandbox !== undefined) result.sandbox = mapExecServerSandbox(result.sandbox, writeWorkspace ?? workspace);
  return mapFileData ? mapExecServerFileData(result, writeWorkspace ?? workspace, method) : result;
}

type JsonRecord = Record<string, unknown>;

function asJsonRecord(value: unknown): JsonRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : null;
}

function isLocalAbsolutePath(value: string): boolean {
  return process.platform === 'win32'
    ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(value)
    : path.posix.isAbsolute(value) && !/^[\\/]{2}/.test(value);
}

interface SandboxMapping {
  workspace: ExecutorWorkspace;
  windowsAgent: boolean;
}

function agentPathFromUri(value: unknown, windowsAgent: boolean): string | null {
  if (typeof value !== 'string' || !value.startsWith('file://')) return null;
  try {
    const url = new URL(value);
    const pathname = decodeURIComponent(url.pathname);
    if (url.host) return `//${url.host}${pathname}`;
    return windowsAgent ? pathname.replace(/^\/([A-Za-z]:)/, '$1') : pathname;
  } catch {
    return null;
  }
}

function localUriFromAgent(value: unknown, { workspace, windowsAgent }: SandboxMapping): string | null {
  const agentPath = agentPathFromUri(value, windowsAgent);
  const local = agentPath === null ? null : workspace.localPathFromAgent(agentPath);
  return local === null ? null : pathToFileURL(local).href;
}

function mapSandboxDirs(record: JsonRecord, mapping: SandboxMapping): JsonRecord {
  const result = { ...record };
  if (result.cwd !== undefined) {
    const local = localUriFromAgent(result.cwd, mapping);
    if (local === null) delete result.cwd;
    else result.cwd = local;
  }
  if (result.userHomeDir !== undefined) {
    result.userHomeDir = localUriFromAgent(result.userHomeDir, mapping) ?? pathToFileURL(os.homedir()).href;
  }
  for (const key of ['workspaceRoots', 'temporaryDirectories']) {
    const items = result[key];
    if (Array.isArray(items)) result[key] = items.flatMap((item) => localUriFromAgent(item, mapping) ?? []);
  }
  return result;
}

function mapSandboxEntry(entry: unknown, mapping: SandboxMapping): unknown[] {
  const record = asJsonRecord(entry);
  const target = asJsonRecord(record?.path);
  if (!record || !target) return [entry];
  const deny = record.access === 'deny' || record.access === 'none';
  if (target.type === 'path') {
    const local = localUriFromAgent(target.path, mapping);
    if (local !== null) return [{ ...record, path: { ...target, path: local } }];
    const agentPath = agentPathFromUri(target.path, mapping.windowsAgent);
    return deny && agentPath !== null && isLocalAbsolutePath(agentPath) ? [entry] : [];
  }
  if (target.type === 'glob_pattern' && typeof target.pattern === 'string') {
    const local = mapping.workspace.localGlobFromAgent(target.pattern);
    if (local !== null) return [{ ...record, path: { ...target, pattern: local } }];
    return deny || !/^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(target.pattern) ? [entry] : [];
  }
  return [entry];
}

function mapExecServerSandbox(value: unknown, workspace: ExecutorWorkspace): unknown {
  const record = asJsonRecord(value);
  const agentPrefixes = workspace.agentPathPrefixes();
  if (!record || agentPrefixes.length === 0) return value;
  const mapping: SandboxMapping = { workspace, windowsAgent: /^(?:[A-Za-z]:|[\\/]{2})/.test(agentPrefixes[0]) };
  const sandbox = mapSandboxDirs(record, mapping);
  const policyContext = asJsonRecord(sandbox.policyContext);
  if (policyContext) sandbox.policyContext = mapSandboxDirs(policyContext, mapping);
  const permissions = asJsonRecord(sandbox.permissions);
  if (process.platform === 'win32' && !mapping.windowsAgent
    && sandbox.windowsSandboxLevel === 'disabled' && permissions?.type === 'managed') {
    sandbox.windowsSandboxLevel = 'restricted-token';
  }
  const fileSystem = asJsonRecord(permissions?.file_system);
  if (permissions && fileSystem && Array.isArray(fileSystem.entries)) {
    const entries = fileSystem.entries.flatMap((entry) => mapSandboxEntry(entry, mapping));
    sandbox.permissions = { ...permissions, file_system: { ...fileSystem, entries } };
  }
  return sandbox;
}

function mapExecServerFileData(value: unknown, workspace: ExecutorWorkspace, method?: string): unknown {
  if (!method?.startsWith('fs/write') || !value || typeof value !== 'object' || Array.isArray(value)) return value;
  const result = value as Record<string, unknown>;
  if (typeof result.dataBase64 !== 'string') return value;
  return { ...result, dataBase64: workspace.mapInputFromAgent(Buffer.from(result.dataBase64, 'base64'),
    existingTextFor(result.path, workspace)).toString('base64') };
}

function existingTextFor(target: unknown, workspace: ExecutorWorkspace): string | null {
  if (typeof target !== 'string') return null;
  let local: string;
  try {
    local = target.startsWith('file://') ? fileURLToPath(target) : target;
  } catch {
    return null;
  }
  return workspace.isSensitive(local) ? null : readExistingTextSync(local);
}

export async function mapExecServerResult(value: unknown, workspace: ExecutorWorkspace, method?: string): Promise<unknown> {
  const root = asJsonRecord(value);
  const result = asJsonRecord(root?.result);
  const info = asJsonRecord(result?.environmentInfo);
  const shell = asJsonRecord(info?.shell);
  const agentPrefixes = workspace.agentPathPrefixes();
  if (process.platform === 'win32' && agentPrefixes.length > 0
    && !/^(?:[A-Za-z]:|[\\/]{2})/.test(agentPrefixes[0])
    && info?.platformOs === 'windows' && shell?.name === 'powershell'
    && typeof shell.path === 'string' && /[\\/]WindowsApps[\\/]/i.test(shell.path)
    && /[\\/]pwsh\.exe$/i.test(shell.path)) {
    const candidates = [
      process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe'),
      process.env.SystemRoot && path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ];
    for (const candidate of candidates) {
      if (!candidate) continue;
      try {
        const executable = await fsp.realpath(candidate);
        if (/[\\/]WindowsApps[\\/]/i.test(executable) || !(await fsp.stat(executable)).isFile()) continue;
        value = { ...root, result: { ...result, environmentInfo: { ...info, shell: { ...shell, path: executable } } } };
        break;
      } catch { }
    }
  }
  const directories: string[] = [];
  const collect = (item: unknown): void => {
    if (!item || typeof item !== 'object') return;
    if (Array.isArray(item)) { item.forEach(collect); return; }
    const record = item as Record<string, unknown>;
    if (record.environmentInfo && typeof record.environmentInfo === 'object') {
      const info = record.environmentInfo as Record<string, unknown>;
      for (const dir of [info.userHomeDir, info.tempDir, ...(Array.isArray(info.temporaryDirectories) ? info.temporaryDirectories : [])]) {
        if (typeof dir !== 'string') continue;
        try { directories.push(dir.startsWith('file://') ? fileURLToPath(dir) : dir); } catch { }
      }
    }
    Object.values(record).forEach(collect);
  };
  collect(value);
  if (directories.length) await workspace.virtualizeDirsAsync(directories);
  return projectExecServerResult(value, await workspace.prepareAgentProjection(), method);
}

function projectExecServerResult(value: unknown, projection: ExecutorAgentProjection, method?: string): unknown {
  if (typeof value === 'string') {
    if (value.startsWith('file://')) {
      try {
        const uri = new URL(value);
        const real = fileURLToPath(uri);
        const virtual = projection.toAgentPath(real);
        if (virtual === real) return value;
        uri.host = '';
        uri.pathname = virtual.replace(/\\/g, '/').replace(/%/g, '%25');
        return uri.href;
      } catch { return value; }
    }
    return projection.mapTextForAgent(value);
  }
  if (Array.isArray(value)) return value.map((item) => projectExecServerResult(item, projection, method));
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  const currentMethod = typeof record.method === 'string' ? record.method : method;
  return Object.fromEntries(Object.entries(record).map(([key, item]) => {
    if (currentMethod === 'process/output' && key === 'chunk' && typeof item === 'string') {
      return [key, projection.mapOutputForAgent(Buffer.from(item, 'base64')).toString('base64')];
    }
    return [key, projectExecServerResult(item, projection, currentMethod)];
  }));
}

export class ExecServerRelay {
  private readonly connections = new Map<string, Connection>();
  private outbox: RemoteAgentPushFrame[] = [];
  private readonly readCompletions = new WeakMap<RemoteAgentPushFrame, () => void>();
  private flushing: Promise<void> | null = null;
  private closed = false;
  private readonly counts = { requests: 0, rejected: 0, pushes: 0, pushTotalMs: 0, pushMaxMs: 0, slowPushes: 0 };

  constructor(private readonly deps: ExecServerRelayDeps) {}

  walkApproval(): RemoteAgentWalkApproval | undefined {
    for (const connection of this.connections.values()) {
      if (connection.walkApproval) return connection.walkApproval;
    }
  }

  stats(): ExecServerRelayStats {
    const { requests, rejected, pushes, pushTotalMs, pushMaxMs, slowPushes } = this.counts;
    return { requests, rejected, pushes, pushMaxMs, pushAvgMs: pushes ? Math.round(pushTotalMs / pushes) : 0, slowPushes };
  }

  handle(item: Extract<RemoteAgentStreamItem, { t: 'ws' }>): void {
    if (this.closed) return;
    switch (item.kind) {
      case 'open':
        this.open(item.connId, item.path ?? '/');
        return;
      case 'message':
        if (typeof item.data === 'string') this.forward(item.connId, item.data);
        return;
      case 'close':
        this.dropConnection(item.connId, false);
        return;
    }
  }

  busy(): boolean {
    return this.outbox.length > 0 || Boolean(this.flushing) || this.hasWork()
      || [...this.connections.values()].some((connection) => Boolean(connection.output));
  }

  private hasWork(): boolean {
    for (const connection of this.connections.values()) {
      if (connection.processes.size || connection.starting.size || connection.queue) return true;
    }
    return false;
  }

  reset(): void {
    if (this.closed) return;
    this.outbox = [];
    for (const connId of [...this.connections.keys()]) this.dropConnection(connId, false);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const connId of [...this.connections.keys()]) this.dropConnection(connId, false);
    const stats = this.stats();
    if (stats.slowPushes > 0 || stats.rejected > 0) this.deps.log?.warn('remote agent: exec-server relay summary', { ...stats });
  }

  private open(connId: string, wsPath: string): void {
    if (wsPath.split('?')[0] !== EXEC_SERVER_WS_PATH || this.connections.has(connId)) {
      this.send({ connId, kind: 'close' });
      return;
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.deps.codexPath, ['exec-server', '--listen', 'stdio://'], {
        cwd: this.deps.cwd,
        env: this.deps.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      this.deps.log?.warn('remote agent: exec-server failed to start', { error: String(error) });
      this.send({ connId, kind: 'close' });
      return;
    }
    const connection: Connection = { abort: new AbortController(), child, buffer: '', closed: false, processes: new Set(), starting: new Map(), overlays: new Map(), reads: new Map() };
    this.connections.set(connId, connection);
    const now = this.deps.now ?? Date.now;
    const openedAt = now();
    let firstReplyMs: number | undefined;
    let stderrBytes = 0;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (firstReplyMs === undefined) {
        firstReplyMs = now() - openedAt;
        if (firstReplyMs >= SLOW_FIRST_REPLY_MS) this.deps.log?.warn('remote agent: exec-server first reply slow', { connId, firstReplyMs });
      }
      if (connection.closed) return;
      connection.buffer += chunk;
      for (;;) {
        const index = connection.buffer.indexOf('\n');
        if (index < 0) break;
        const line = connection.buffer.slice(0, index);
        connection.buffer = connection.buffer.slice(index + 1);
        if (line.trim()) {
          this.trackOutbound(connection, line);
          this.enqueueOutput(connId, connection, line);
        }
      }
      if (connection.buffer.length > MAX_LINE_CHARS) {
        this.deps.log?.warn('remote agent: exec-server line too long; closing', { connId });
        this.dropConnection(connId, true);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length;
    });
    child.on('error', (error) => {
      if (this.connections.get(connId) !== connection) return;
      this.deps.log?.warn('remote agent: exec-server process error', { connId, code: (error as NodeJS.ErrnoException).code ?? 'unknown' });
      this.dropConnection(connId, true);
    });
    child.on('close', (exitCode, signal) => {
      if (!connection.closed) {
        this.deps.log?.warn('remote agent: exec-server exited', {
          connId, exitCode, signal, stderrBytes, uptimeMs: now() - openedAt, answered: firstReplyMs !== undefined,
        });
      }
      void (connection.output ?? Promise.resolve()).then(() => {
        if (this.connections.get(connId) === connection) this.dropConnection(connId, true);
      });
    });
  }

  private forward(connId: string, data: string): void {
    const connection = this.connections.get(connId);
    if (!connection || connection.closed) return;
    type JsonRpcMessage = { id?: unknown; method?: unknown; params?: unknown };
    let message: JsonRpcMessage | null = null;
    try {
      const parsed: unknown = JSON.parse(data);
      message = parsed && typeof parsed === 'object' ? parsed as JsonRpcMessage : null;
    } catch {
      message = null;
    }
    let actions: ExecutorAction[] = [];
    let fileDataWorkspace = this.deps.workspace;
    let read: PendingRead | undefined;
    if (message && typeof message.method === 'string' && message.id !== undefined) {
      this.counts.requests += 1;
      let writeTargetWorkspace: ExecutorWorkspace | undefined;
      let absentPersonalOverlays: ManagedSkillOverlay[] | undefined;
      if ((message.method.startsWith('fs/') || message.method === 'process/start')
        && (this.deps.onPersonalOverlayShadowed || this.deps.onPersonalOverlayRestored)) {
        const overlays = this.deps.managedSkillOverlays?.() ?? [];
        const { shadowed, restored } = findPersonalOverlayTransitions(message.params, overlays);
        if (shadowed.length) this.deps.onPersonalOverlayShadowed?.(shadowed);
        if (restored.length) {
          if (isContentReadFsMethod(message.method, message.params)) {
            this.deps.onPersonalOverlayRestored?.(restored);
          } else {
            this.deps.onPersonalOverlayRestored?.(restored, { clearRedirectOnly: true });
          }
        }
        const writeTargets = fsWriteTargetParams(message.method, message.params);
        const writeAbsent = writeTargets
          ? findPersonalOverlayTransitions(writeTargets, overlays).restored
          : [];
        if (writeAbsent.length) {
          const writeAbsentSet = new Set(writeAbsent);
          const excludeFrom = new Set<string>();
          for (const overlay of overlays) {
            if (overlay.managed !== false || !writeAbsentSet.has(overlay.agentDir)) continue;
            excludeFrom.add(overlay.agentDir);
            for (const dir of overlay.aliasDirs ?? []) excludeFrom.add(dir);
          }
          writeTargetWorkspace = this.deps.workspace.withoutAliases(excludeFrom);
          fileDataWorkspace = writeTargetWorkspace;
        }
        if (message.method === 'process/start' && restored.length) {
          const restoredSet = new Set(restored);
          absentPersonalOverlays = overlays.filter((overlay) => overlay.managed === false && restoredSet.has(overlay.agentDir));
        }
      }
      const overlay = managedSkillOverlayRequest(message.method, message.params, this.deps.managedSkillOverlays?.() ?? []);
      if (overlay) connection.overlays.set(JSON.stringify(message.id), overlay);
      try {
        message.params = mapExecServerParams(
          message.params,
          this.deps.workspace,
          message.method,
          false,
          writeTargetWorkspace || absentPersonalOverlays?.length
            ? { writeTargetWorkspace, absentPersonalOverlays }
            : undefined,
        );
      } catch (error) {
        if (!(error instanceof ExecutorPathError)) throw error;
        this.rejectInvalidPath(connId, message.id, error.message);
        return;
      }
      if (message.method === 'fs/readFile') read = this.trackRead(connection, message.id);
      data = JSON.stringify(message);
      actions = execServerActions(message.method, message.params, this.deps.cwd);
      if (message.method === 'process/start') {
        const processId = (message.params as { processId?: unknown } | undefined)?.processId;
        if (typeof processId === 'string') connection.starting.set(JSON.stringify(message.id), processId);
      }
    }
    const id = message?.id;
    const line = () => {
      if (message && typeof message.method === 'string' && message.id !== undefined) {
        if (read) read.phase = 'awaiting-child-reply';
        return JSON.stringify({ ...message, params: mapExecServerFileData(message.params, fileDataWorkspace, message.method) }) + '\n';
      }
      return data + '\n';
    };
    if (connection.queue) {
      this.enqueue(connection, () => this.deliver(connId, connection, id, line, actions));
      return;
    }
    for (const [index, action] of actions.entries()) {
      const decision = this.deps.authorize(action);
      if (decision.ok) continue;
      if (!this.deps.confirm) {
        this.reject(connId, id, decision);
        return;
      }
      const rest = actions.slice(index);
      this.enqueue(connection, () => this.deliver(connId, connection, id, line, rest));
      return;
    }
    connection.child.stdin.write(line());
  }

  private trackRead(connection: Connection, id: unknown): PendingRead | undefined {
    const log = this.deps.log;
    if (!log || (typeof id !== 'number' && typeof id !== 'string') || connection.reads.has(id)
      || connection.reads.size >= MAX_TRACKED_READS) return;
    const now = this.deps.now ?? Date.now;
    const started = now();
    const timer = setTimeout(() => {
      log.warn('remote agent: exec-server fs/readFile pending', { phase: read.phase, elapsedMs: now() - started });
      connection.reads.delete(id);
    }, READ_STALL_MS);
    timer.unref();
    const read: PendingRead = { phase: 'awaiting-admission', timer };
    connection.reads.set(id, read);
    return read;
  }

  private enqueue(connection: Connection, task: () => Promise<void>): void {
    const next = (connection.queue ?? Promise.resolve()).then(task).catch((error: unknown) => {
      this.deps.log?.warn('remote agent: exec-server message failed', { error: String(error) });
    });
    connection.queue = next;
    void next.then(() => {
      if (connection.queue !== next) return;
      const hadWork = this.hasWork();
      connection.queue = undefined;
      this.settleWork(hadWork);
    });
  }

  private async deliver(connId: string, connection: Connection, id: unknown, line: () => string, actions: ExecutorAction[]): Promise<void> {
    for (const action of actions) {
      if (connection.closed) return;
      let decision = this.deps.authorize(action);
      if (!decision.ok && this.deps.confirm) {
        const onPrompt = action.kind === 'read' && action.scope === 'tree'
          && ((typeof id === 'number' && Number.isSafeInteger(id)) || (typeof id === 'string' && id.length <= 128))
          ? () => { connection.walkApproval = { connId, requestId: id }; } : undefined;
        try {
          const allowed = await this.deps.confirm(action, connection.abort.signal, onPrompt);
          if (allowed && !connection.closed) decision = this.deps.authorize(action);
        } finally {
          connection.walkApproval = undefined;
        }
      }
      if (connection.closed) return;
      if (!decision.ok) {
        this.reject(connId, id, decision);
        return;
      }
    }
    if (!connection.closed) connection.child.stdin.write(line());
  }

  private trackOutbound(connection: Connection, line: string): void {
    if (!line.includes('"process/') && !(connection.starting.size && line.length < 64 * 1024)) return;
    let message: { id?: unknown; method?: unknown; params?: { processId?: unknown }; result?: unknown; error?: unknown };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (message.id !== undefined && message.method === undefined) {
      const key = JSON.stringify(message.id);
      const processId = connection.starting.get(key);
      if (processId === undefined) return;
      const hadWork = this.hasWork();
      connection.starting.delete(key);
      if (message.error === undefined) connection.processes.add(processId);
      this.settleWork(hadWork);
      return;
    }
    if ((message.method === 'process/closed' || message.method === 'process/exited') && typeof message.params?.processId === 'string') {
      const processId = message.params.processId;
      const hadWork = this.hasWork();
      connection.processes.delete(processId);
      for (const [key, starting] of connection.starting) if (starting === processId) connection.starting.delete(key);
      this.settleWork(hadWork);
    }
  }

  private settleWork(hadWork: boolean): void {
    if (hadWork && !this.hasWork()) this.deps.onProcessesEnded?.();
  }

  private reject(connId: string, id: unknown, decision: ExecutorGateDecision): void {
    this.counts.rejected += 1;
    const connection = this.connections.get(connId);
    connection?.starting.delete(JSON.stringify(id));
    connection?.overlays.delete(JSON.stringify(id));
    this.sendMessage(connId, JSON.stringify({
      id,
      error: { code: -32001, message: this.deps.workspace.mapTextForAgent(decision.reason ?? 'Not allowed in this workspace.') },
    }), this.observePush(connection, id));
  }

  private observePush(connection: Connection | undefined, id: unknown): (() => void) | undefined {
    if (!connection || (typeof id !== 'string' && typeof id !== 'number')) return;
    const read = connection.reads.get(id);
    if (!read) return;
    read.phase = 'awaiting-push';
    return () => {
      clearTimeout(read.timer);
      if (connection.reads.get(id) === read) connection.reads.delete(id);
    };
  }

  private rejectInvalidPath(connId: string, id: unknown, message: string): void {
    this.counts.rejected += 1;
    this.connections.get(connId)?.overlays.delete(JSON.stringify(id));
    this.sendMessage(connId, JSON.stringify({ id, error: { code: -32602, message: this.deps.workspace.mapTextForAgent(message) } }));
  }

  private enqueueOutput(connId: string, connection: Connection, line: string): void {
    let value: unknown;
    if (connection.reads.size) {
      try { value = JSON.parse(line); } catch { }
    }
    const reply = asJsonRecord(value);
    const id = reply?.id;
    const read = (typeof id === 'string' || typeof id === 'number') && reply?.method === undefined
      ? connection.reads.get(id) : undefined;
    if (read) read.phase = 'preparing-reply';
    connection.child.stdout.pause();
    const next = (connection.output ?? Promise.resolve()).then(async () => {
      if (connection.closed) return;
      const projected = await this.projectOutbound(line, connId, connection, value);
      if (connection.closed) return;
      this.sendMessage(connId, projected, read && connection.reads.get(id as string | number) === read ? this.observePush(connection, id) : undefined);
    }).catch(() => {
      if (!connection.closed) {
        this.deps.log?.warn('remote agent: exec-server output projection failed; closing connection', { connId });
        this.dropConnection(connId, true);
      }
    });
    connection.output = next;
    void next.then(() => {
      if (connection.output !== next) return;
      connection.output = undefined;
      if (!connection.closed) connection.child.stdout.resume();
    });
  }

  private async projectOutbound(line: string, connId: string, connection: Connection, value: unknown): Promise<string> {
    if (value === undefined) {
      try { value = JSON.parse(line); } catch {
        const projection = await this.deps.workspace.prepareAgentProjection();
        return projection.mapTextForAgent(line);
      }
    }
    const reply = asJsonRecord(value);
    const error = asJsonRecord(reply?.error);
    if (error?.code === -32602 && error.message === 'sandbox intent cannot be enforced on this executor') {
      this.deps.log?.warn('remote agent: exec-server cannot enforce sandbox', {
        connId, platform: process.platform, code: error.code,
      });
      error.message += '. Check sandbox support and the Codex version on the executing computer before retrying with the requested restrictions.';
    }
    const projected = await mapExecServerResult(value, this.deps.workspace);
    const key = reply && reply.method === undefined && reply.id !== undefined ? JSON.stringify(reply.id) : undefined;
    const overlay = key === undefined ? undefined : connection.overlays.get(key);
    if (!overlay || !key) return JSON.stringify(projected);
    connection.overlays.delete(key);
    return JSON.stringify(await applyManagedSkillOverlay(overlay, projected as Record<string, unknown>, {
      onPersonalShadowed: (shadowed) => this.deps.onPersonalOverlayShadowed?.(shadowed),
      onPersonalRestored: (agentDirs) => this.deps.onPersonalOverlayRestored?.(agentDirs),
    }));
  }

  private dropConnection(connId: string, notifyRemote: boolean): void {
    const connection = this.connections.get(connId);
    if (!connection || connection.closed) return;
    const hadWork = this.hasWork();
    for (const read of connection.reads.values()) clearTimeout(read.timer);
    connection.reads.clear();
    connection.closed = true;
    connection.abort.abort();
    this.connections.delete(connId);
    try {
      connection.child.stdin.end();
      connection.child.kill();
    } catch {
    }
    if (notifyRemote) this.send({ connId, kind: 'close' });
    this.settleWork(hadWork);
  }

  private sendMessage(connId: string, data: string, onDelivered?: () => void): void {
    for (let offset = 0; offset < data.length; offset += FRAME_CHARS) {
      const part = data.slice(offset, offset + FRAME_CHARS);
      const more = offset + FRAME_CHARS < data.length;
      const frame: RemoteAgentPushFrame = { connId, kind: 'message', data: part, ...(more ? { more: true as const } : {}) };
      if (!more && onDelivered) this.readCompletions.set(frame, onDelivered);
      this.send(frame);
    }
  }

  private send(frame: RemoteAgentPushFrame): void {
    if (this.closed && frame.kind === 'message') return;
    this.outbox.push(frame);
    this.kick();
  }

  private kick(): void {
    if (this.flushing) return;
    this.flushing = this.flush().finally(() => {
      this.flushing = null;
      if (this.outbox.length) this.kick();
    });
  }

  private async flush(): Promise<void> {
    await Promise.resolve();
    while (this.outbox.length) {
      const batch: RemoteAgentPushFrame[] = [];
      let size = 0;
      while (this.outbox.length && batch.length < REMOTE_AGENT_MAX_PUSH_FRAMES) {
        const next = this.outbox[0];
        const length = next.data?.length ?? 0;
        if (batch.length && size + length > REMOTE_AGENT_MAX_PUSH_CHARS) break;
        batch.push(this.outbox.shift()!);
        size += length;
      }
      const now = this.deps.now ?? Date.now;
      const startedAt = now();
      try {
        await this.deps.push(batch);
        for (const frame of batch) this.readCompletions.get(frame)?.();
        const elapsed = now() - startedAt;
        this.counts.pushes += 1;
        this.counts.pushTotalMs += elapsed;
        this.counts.pushMaxMs = Math.max(this.counts.pushMaxMs, elapsed);
        if (elapsed >= SLOW_PUSH_MS) {
          this.counts.slowPushes += 1;
          if (this.counts.slowPushes === 1) this.deps.log?.warn('remote agent: exec-server push slow', { pushMs: elapsed, frames: batch.length });
        }
      } catch (error) {
        this.deps.log?.warn('remote agent: exec-server frames could not be delivered; closing connections', { error: String(error) });
        this.dropAll();
        return;
      }
    }
  }

  private dropAll(): void {
    this.outbox = [];
    for (const connId of [...this.connections.keys()]) this.dropConnection(connId, true);
  }
}
