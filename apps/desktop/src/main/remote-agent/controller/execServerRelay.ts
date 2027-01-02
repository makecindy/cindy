import { COMMAND_PERMISSION_CHANGED_MESSAGE, type AdmitCommand } from '../../maker-host/command-admission.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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
import {
  configuredHttpServers,
  discoveryActions,
  discoveryReply,
  discoveryRequest,
  isDiscoveryMethod,
  type ConfiguredHttpServer,
  type DiscoveryRequest,
} from './execServerDiscovery';
import { configuredHttpRequest, HTTP_REQUEST_METHOD, withForwardedHeaders, withLocalArguments } from './execServerHttpRequest';
import { httpServersRequest } from './execServerHttpServers';
import { resolveExecutorShell } from '../executor/shell';
import { resolveInstalledPowerShell } from '../windowsPowerShell.js';
import { ExecutorPathError, type ExecutorAgentProjection, type ExecutorWorkspace } from '../executor/workspace';
import type { CatastrophicDeleteShell } from '@cindy/maker-core';
import { applyMacOsPkillGuardEnv } from '@cindy/maker-core/macos-pkill-guard';
import { localStartEnvironment } from './execServerEnvironment';
import { PushTiming } from './pushTiming';
import { applyManagedSkillOverlay, managedSkillOverlayRequest, type ManagedSkillOverlay, type ManagedSkillOverlayRequest } from './managedSkillOverlay';
import { execServerInvocation } from './execServerInvocation';

export const EXEC_SERVER_WS_PATH = '/ws/exec-server';
const MAX_LINE_CHARS = 48 * 1024 * 1024;
const FRAME_CHARS = REMOTE_AGENT_MAX_INLINE_PAYLOAD_CHARS - 1024;
const SLOW_PUSH_MS = 2_000;
const SLOW_FIRST_REPLY_MS = 2_000;

export interface ExecServerRelayDeps {
  codexPath: string | (() => string | undefined);
  onLocalProcess?(child: ChildProcessWithoutNullStreams): void;
  cwd: string;
  workspace: ExecutorWorkspace;
  httpServers?: readonly ConfiguredHttpServer[];
  authorize(action: ExecutorAction): ExecutorGateDecision;
  permissionVersion?(): number;
  confirm?(action: ExecutorAction, signal: AbortSignal, onPrompt?: () => void): Promise<boolean>;
  push(frames: RemoteAgentPushFrame[], timing: PushTiming): Promise<void>;
  env?: NodeJS.ProcessEnv;
  commandLimits?(localEnv: NodeJS.ProcessEnv): Record<string, string>;
  admitCommand?: AdmitCommand;
  log?: { warn(message: string, meta?: Record<string, unknown>): void };
  now?: () => number;
  onProcessesEnded?(): void;
  managedSkillOverlays?(): readonly ManagedSkillOverlay[];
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
const MAX_TRACKED_METADATA_PER_METHOD = 8;
interface PendingRead {
  method: string;
  phase: 'awaiting-admission' | 'awaiting-child-reply' | 'preparing-reply' | 'awaiting-push';
  timer: ReturnType<typeof setTimeout>;
}

interface BatchMetadataReassembly {
  total: number;
  validIndices: number[];
  errors: Map<number, { code: number; message: string }>;
}

interface Connection {
  abort: AbortController;
  walkApproval?: RemoteAgentWalkApproval;
  reads: Map<string | number, PendingRead>;
  readsByMethod: Map<string, number>;
  lastReadStallLogAt: Map<string, number>;
  child: ChildProcessWithoutNullStreams;
  env: NodeJS.ProcessEnv;
  buffer: string;
  closed: boolean;
  queue?: Promise<void>;
  output?: Promise<void>;
  processes: Set<string>;
  starting: Map<string, string>;
  permits: Map<string, () => void>;
  overlays: Map<string, ManagedSkillOverlayRequest>;
  batchReassembly: Map<string, BatchMetadataReassembly>;
  discoveries: Map<string, DiscoveryRequest>;
  configReads: Map<string, (reply: JsonRecord | null) => void>;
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
const METADATA_METHODS = new Set(['fs/getMetadata', 'fs/getMetadataBatch', 'fs/exists', 'fs/stat', 'fs/canonicalize']);
const TRACKED_READ_METHODS = new Set([
  'fs/readFile',
  'fs/getMetadata',
  'fs/getMetadataBatch',
  'fs/canonicalize',
  'fs/walk',
  'fs/readDirectory',
  'fs/readDir',
  'fs/listDirectory',
]);

export const FORWARDED_REQUEST_METHODS: ReadonlySet<string> = new Set([
  'initialize',
  'environment/info',
  'environment/status',
  'environmentConfig/read',
  'capabilityRoots/discoverV1',
  'capabilities/discoverV2',
  'process/start',
  'process/read',
  'process/write',
  'process/signal',
  'process/terminate',
  'fs/readFile',
  'fs/open',
  'fs/readBlock',
  'fs/writeBlock',
  'fs/close',
  'fs/writeFile',
  'fs/createDirectory',
  'fs/getMetadata',
  'fs/getMetadataBatch',
  'fs/watchMissing',
  'fs/canonicalize',
  'fs/readDirectory',
  'fs/walk',
  'fs/remove',
  'fs/copy',
]);
const MAX_LOGGED_UNSUPPORTED_METHODS = 16;

export function execServerActions(method: string, params: unknown, cwd: string): ExecutorAction[] {
  const record = params && typeof params === 'object' ? params as Record<string, unknown> : {};
  if (method === 'process/start') {
    const processCwd = fromFileUrl(record.cwd, cwd) ?? cwd;
    const invocation = execServerInvocation(record, processCwd, cwd);
    if (!invocation) return [{ kind: 'exec', command: '<unknown>', cwd: processCwd }];
    const defaultShell: CatastrophicDeleteShell = resolveExecutorShell().dialect === 'cmd' ? 'cmd' : 'posix';
    return [{
      kind: 'exec',
      command: invocation.command,
      cwd: processCwd,
      ...(invocation.shell && invocation.shell !== defaultShell ? { shell: invocation.shell } : {}),
      ...(invocation.program ? { program: invocation.program } : {}),
      ...(invocation.nested ? { nested: invocation.nested } : {}),
    }];
  }
  if (!method.startsWith('fs/') || METADATA_METHODS.has(method)) return [];
  const rawPaths = [
    ...['path', 'sourcePath', 'destinationPath', 'source', 'destination', 'from', 'to', 'target'].map((key) => record[key]),
    ...(Array.isArray(record.paths) ? record.paths : []),
  ];
  const paths = rawPaths
    .map((value) => fromFileUrl(value, cwd))
    .filter((value): value is string => !!value);
  if (TREE_READ_METHODS.has(method)) return paths.map((target) => ({ kind: 'read', path: target, scope: 'tree' }));
  const readOnlyOpen = method !== 'fs/open' || record.mode === undefined || record.mode === 'read';
  const kind = READ_METHODS.has(method) && readOnlyOpen ? 'read' : 'write';
  return paths.map((target) => ({ kind, path: target }) as ExecutorAction);
}

function mapExecServerPathItem(item: string, workspace: ExecutorWorkspace): string {
  if (item.startsWith('file://')) {
    let foreign: string;
    try {
      const url = new URL(item);
      foreign = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
    } catch {
      throw new ExecutorPathError('invalid file URI');
    }
    return pathToFileURL(workspace.resolve(foreign)).href;
  }
  return workspace.resolve(item);
}

export function mapExecServerParams(value: unknown, workspace: ExecutorWorkspace, method?: string, mapFileData = true): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const result = { ...value as Record<string, unknown> };
  for (const key of ['cwd', 'path', 'sourcePath', 'destinationPath', 'source', 'destination', 'from', 'to', 'target']) {
    const item = result[key];
    if (typeof item !== 'string') continue;
    result[key] = mapExecServerPathItem(item, workspace);
  }
  if (Array.isArray(result.paths)) {
    result.paths = result.paths.map((item) => (typeof item === 'string' ? mapExecServerPathItem(item, workspace) : item));
  }
  if (Array.isArray(result.argv)) result.argv = result.argv.map((part, index) => {
    if (typeof part !== 'string') return part;
    return index === 0 ? workspace.mapAlias(part) : workspace.mapCommand(part, resolveExecutorShell().dialect);
  });
  if (typeof result.command === 'string') result.command = workspace.mapCommand(result.command, resolveExecutorShell().dialect);
  if (result.sandbox !== undefined) result.sandbox = mapExecServerSandbox(result.sandbox, workspace);
  if (method === 'capabilityRoots/discoverV1' && Array.isArray(result.roots)) {
    result.roots = result.roots.map((root) => mapExecServerParams(root, workspace));
  }
  return mapFileData ? mapExecServerFileData(result, workspace, method) : result;
}

function splitBatchMetadataParams(
  value: unknown,
  workspace: ExecutorWorkspace,
): { params: Record<string, unknown>; reassembly?: BatchMetadataReassembly; immediateResults?: Array<{ Err: { code: number; message: string } }> } | null {
  const record = asJsonRecord(value);
  if (!record || !Array.isArray(record.paths)) return null;
  const mappedPaths: unknown[] = [];
  const validIndices: number[] = [];
  const errors = new Map<number, { code: number; message: string }>();
  for (let index = 0; index < record.paths.length; index += 1) {
    const item = record.paths[index];
    if (typeof item !== 'string') {
      mappedPaths.push(item);
      validIndices.push(index);
      continue;
    }
    try {
      mappedPaths.push(mapExecServerPathItem(item, workspace));
      validIndices.push(index);
    } catch (error) {
      if (!(error instanceof ExecutorPathError)) throw error;
      errors.set(index, { code: -32602, message: workspace.mapTextForAgent(error.message) });
    }
  }
  if (errors.size === 0) return null;
  if (mappedPaths.length === 0) {
    return {
      params: record,
      immediateResults: Array.from({ length: record.paths.length }, (_, index) => ({ Err: errors.get(index)! })),
    };
  }
  const rest: Record<string, unknown> = { ...record, paths: undefined };
  const mappedRest = mapExecServerParams(rest, workspace, 'fs/getMetadataBatch', false) as Record<string, unknown>;
  mappedRest.paths = mappedPaths;
  return {
    params: mappedRest,
    reassembly: { total: record.paths.length, validIndices, errors },
  };
}

function reassembleBatchMetadataReply(reply: JsonRecord, reassembly: BatchMetadataReassembly): JsonRecord {
  if (reply.error !== undefined) return reply;
  const result = asJsonRecord(reply.result);
  if (!result || !Array.isArray(result.results) || result.results.length !== reassembly.validIndices.length) return reply;
  const merged: unknown[] = Array.from({ length: reassembly.total }, (_, index) => {
    const err = reassembly.errors.get(index);
    return err ? { Err: err } : undefined;
  });
  for (let index = 0; index < reassembly.validIndices.length; index += 1) {
    merged[reassembly.validIndices[index]] = result.results[index];
  }
  return { ...reply, result: { ...result, results: merged } };
}

type JsonRecord = Record<string, unknown>;

function asJsonRecord(value: unknown): JsonRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : null;
}

interface ForwardedMessage extends JsonRecord {
  id?: string | number;
  method?: string;
}

const FORWARDED_NOTIFICATIONS = new Set(['initialized']);

function parseForwardedMessage(data: string): ForwardedMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  const message = asJsonRecord(parsed);
  if (!message) return null;
  const { id, method } = message;
  if (method !== undefined && typeof method !== 'string') return null;
  if (id === undefined) return method !== undefined && FORWARDED_NOTIFICATIONS.has(method) ? message as ForwardedMessage : null;
  if (typeof id !== 'string' && !Number.isSafeInteger(id)) return null;
  if (method === undefined && (message.result === undefined) === (message.error === undefined)) return null;
  return message as ForwardedMessage;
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
    const executable = await resolveInstalledPowerShell();
    if (executable) value = { ...root, result: { ...result, environmentInfo: { ...info, shell: { ...shell, path: executable } } } };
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
        uri.pathname = virtual.replace(/\\/g, '/');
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
  private queuedStarts = new AbortController();
  private readonly connections = new Map<string, Connection>();
  private droppedVariablesLogged = false;
  private outbox: RemoteAgentPushFrame[] = [];
  private readonly readCompletions = new WeakMap<RemoteAgentPushFrame, () => void>();
  private flushing: Promise<void> | null = null;
  private maxPushTiming?: ReturnType<PushTiming['snapshot']>;
  private closed = false;
  private readonly unsupportedMethods = new Set<string>();
  private configReadFailure?: 'unreadable' | 'error-reply';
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
    if (stats.slowPushes > 0 || stats.rejected > 0) this.deps.log?.warn('remote agent: exec-server relay summary', {
      ...stats, ...this.maxPushTiming,
    });
  }

  private open(connId: string, wsPath: string): void {
    if (wsPath.split('?')[0] !== EXEC_SERVER_WS_PATH || this.connections.has(connId)) {
      this.send({ connId, kind: 'close' });
      return;
    }
    let codexPath: string | undefined;
    try {
      codexPath = typeof this.deps.codexPath === 'function' ? this.deps.codexPath() : this.deps.codexPath;
    } catch (error) {
      this.deps.log?.warn('remote agent: exec-server binary unavailable', { error: String(error) });
      this.send({ connId, kind: 'close' });
      return;
    }
    if (!codexPath) {
      this.deps.log?.warn('remote agent: exec-server binary unavailable');
      this.send({ connId, kind: 'close' });
      return;
    }
    const env = { ...(this.deps.env ?? process.env) };
    applyMacOsPkillGuardEnv(env, { mode: 'login-shell' });
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(codexPath, ['exec-server', '--listen', 'stdio://'], {
        cwd: this.deps.cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      this.deps.log?.warn('remote agent: exec-server failed to start', { error: String(error) });
      this.send({ connId, kind: 'close' });
      return;
    }
    this.deps.onLocalProcess?.(child);
    const connection: Connection = {
      abort: new AbortController(),
      child,
      env,
      buffer: '',
      closed: false,
      processes: new Set(),
      starting: new Map(),
      permits: new Map(),
      overlays: new Map(),
      batchReassembly: new Map(),
      reads: new Map(),
      readsByMethod: new Map(),
      lastReadStallLogAt: new Map(),
      discoveries: new Map(),
      configReads: new Map(),
    };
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
        if (line.trim() && !this.takeConfigReply(connection, line)) {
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
    child.stdin.on('error', (error) => {
      if (connection.closed) return;
      this.deps.log?.warn('remote agent: exec-server input closed', { connId, code: (error as NodeJS.ErrnoException).code ?? 'unknown' });
      child.kill();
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
    const message = parseForwardedMessage(data);
    if (!message) {
      this.deps.log?.warn('remote agent: exec-server message is not a single valid message; closing connection', { connId });
      this.dropConnection(connId, true);
      return;
    }
    let actions: ExecutorAction[] = [];
    let read: PendingRead | undefined;
    if (message.method !== undefined && message.id !== undefined) {
      this.counts.requests += 1;
      const key = JSON.stringify(message.id);
      if (message.method === HTTP_REQUEST_METHOD) {
        void this.forwardHttpRequest(connId, connection, message);
        return;
      }
      if (!FORWARDED_REQUEST_METHODS.has(message.method)) {
        this.rejectUnsupportedMethod(connId, message.id, message.method);
        return;
      }
      const overlay = managedSkillOverlayRequest(message.method, message.params, this.deps.managedSkillOverlays?.() ?? []);
      if (overlay) connection.overlays.set(key, overlay);
      try {
        const splitBatch = message.method === 'fs/getMetadataBatch'
          ? splitBatchMetadataParams(message.params, this.deps.workspace)
          : null;
        if (splitBatch?.immediateResults) {
          connection.overlays.delete(key);
          this.sendMessage(connId, JSON.stringify({ id: message.id, result: { results: splitBatch.immediateResults } }));
          return;
        }
        if (splitBatch?.reassembly) {
          connection.batchReassembly.set(key, splitBatch.reassembly);
          message.params = splitBatch.params;
        } else {
          message.params = mapExecServerParams(message.params, this.deps.workspace, message.method, false);
          if (message.method === 'process/start') message.params = this.startParams(connection, message.params);
        }
      } catch (error) {
        if (!(error instanceof ExecutorPathError)) throw error;
        this.rejectInvalidPath(connId, message.id, error.message);
        return;
      }
      if (TRACKED_READ_METHODS.has(message.method)) read = this.trackRead(connection, message.id, message.method);
      actions = execServerActions(message.method, message.params, this.deps.cwd);
      if (message.method === 'process/start') {
        const processId = (message.params as { processId?: unknown } | undefined)?.processId;
        if (typeof processId === 'string') connection.starting.set(key, processId);
      }
      if (isDiscoveryMethod(message.method)) {
        const discovery = connection.discoveries.has(key) ? null : discoveryRequest(message.method, message.params);
        if (!discovery) {
          this.rejectInvalidPath(connId, message.id, 'invalid discovery request');
          return;
        }
        connection.discoveries.set(key, discovery);
        actions = discoveryActions(discovery);
      }
    }
    const id = message.id;
    const send = () => {
      if (read) read.phase = 'awaiting-child-reply';
      const params = mapExecServerFileData(message.params, this.deps.workspace, message.method);
      connection.child.stdin.write(JSON.stringify({ ...message, params }) + '\n');
    };
    const start = message.method === 'process/start' ? actions.find((action) => action.kind === 'exec') : undefined;
    const write = start?.kind === 'exec' && this.deps.admitCommand
      ? () => { void this.startWhenAdmitted(connId, connection, id, start, send); }
      : send;
    if (connection.queue) {
      this.enqueue(connection, () => this.deliver(connId, connection, id, write, actions));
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
      this.enqueue(connection, () => this.deliver(connId, connection, id, write, rest));
      return;
    }
    write();
  }

  private async forwardHttpRequest(connId: string, connection: Connection, message: ForwardedMessage): Promise<void> {
    const current = await this.readConfiguredServers(connection);
    if (!current || connection.closed) return;
    const servers = current.filter((server) => this.deps.httpServers?.some(({ url, tokenVariable }) => (
      url === server.url && tokenVariable === server.tokenVariable
    )));
    const params = configuredHttpRequest(message.params, servers);
    if (!params) {
      this.reject(connId, message.id, {
        ok: false, reason: 'This request is not covered by the Codex MCP configuration on the computer where the task runs.',
      });
      return;
    }
    const local = withLocalArguments(params, this.deps.workspace);
    connection.child.stdin.write(JSON.stringify({ ...message, params: local }) + '\n');
  }

  private async readConfiguredServers(connection: Connection): Promise<ConfiguredHttpServer[] | null> {
    const id = `cindy-config-${randomUUID()}`;
    const reply = await new Promise<JsonRecord | null>((resolve) => {
      connection.configReads.set(id, resolve);
      connection.child.stdin.write(JSON.stringify(httpServersRequest(id, this.deps.cwd)) + '\n');
    });
    if (!reply) return null;
    try {
      const servers = configuredHttpServers(reply.result);
      this.configReadFailure = undefined;
      return servers;
    } catch {
      const code = reply.error === undefined ? 'unreadable' : 'error-reply';
      if (this.configReadFailure !== code) {
        this.configReadFailure = code;
        this.deps.log?.warn('remote agent: exec-server MCP configuration could not be read', { stage: 'read-config', code });
      }
      return [];
    }
  }

  private takeConfigReply(connection: Connection, line: string): boolean {
    for (const [id, resolve] of connection.configReads) {
      if (!line.includes(id)) continue;
      let reply: JsonRecord | null = null;
      try { reply = asJsonRecord(JSON.parse(line)); } catch { return false; }
      if (reply?.id !== id) continue;
      connection.configReads.delete(id);
      resolve(reply);
      return true;
    }
    return false;
  }

  private startParams(connection: Connection, params: unknown): Record<string, unknown> {
    const start = localStartEnvironment(params, connection.env, this.deps.commandLimits?.(connection.env));
    if (start.dropped > 0 && !this.droppedVariablesLogged) {
      this.droppedVariablesLogged = true;
      this.deps.log?.warn('remote agent: exec-server start variables not applied', { dropped: start.dropped });
    }
    return start.params;
  }

  private trackRead(connection: Connection, id: unknown, method: string): PendingRead | undefined {
    const log = this.deps.log;
    if (!log || (typeof id !== 'number' && typeof id !== 'string') || connection.reads.has(id)
      || connection.reads.size >= MAX_TRACKED_READS) return;
    if (METADATA_METHODS.has(method) && (connection.readsByMethod.get(method) ?? 0) >= MAX_TRACKED_METADATA_PER_METHOD) return;
    const now = this.deps.now ?? Date.now;
    const started = now();
    const timer = setTimeout(() => {
      const at = now();
      if (read.method === 'fs/readFile') {
        log.warn('remote agent: exec-server fs/readFile pending', { phase: read.phase, elapsedMs: at - started });
      } else {
        const lastLogged = connection.lastReadStallLogAt.get(read.method);
        if (lastLogged === undefined || at - lastLogged >= READ_STALL_MS) {
          connection.lastReadStallLogAt.set(read.method, at);
          log.warn('remote agent: exec-server fs/read pending', { method: read.method, phase: read.phase, elapsedMs: at - started });
        }
      }
      if (connection.reads.get(id) === read) {
        connection.reads.delete(id);
        this.releaseReadMethod(connection, read.method);
      }
    }, READ_STALL_MS);
    timer.unref();
    const read: PendingRead = { method, phase: 'awaiting-admission', timer };
    connection.reads.set(id, read);
    connection.readsByMethod.set(method, (connection.readsByMethod.get(method) ?? 0) + 1);
    return read;
  }

  private releaseReadMethod(connection: Connection, method: string): void {
    const remaining = (connection.readsByMethod.get(method) ?? 1) - 1;
    if (remaining <= 0) connection.readsByMethod.delete(method);
    else connection.readsByMethod.set(method, remaining);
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

  private async deliver(connId: string, connection: Connection, id: unknown, write: () => void, actions: ExecutorAction[]): Promise<void> {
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
    if (!connection.closed) write();
  }

  cancelQueuedStarts(): void {
    const previous = this.queuedStarts;
    this.queuedStarts = new AbortController();
    previous.abort();
  }

  private async startWhenAdmitted(
    connId: string,
    connection: Connection,
    id: unknown,
    action: Extract<ExecutorAction, { kind: 'exec' }>,
    send: () => void,
  ): Promise<void> {
    const key = JSON.stringify(id);
    const permissionVersion = this.deps.permissionVersion?.();
    const permit = await this.deps.admitCommand!({
      command: action.command, background: true, signal: AbortSignal.any([connection.abort.signal, this.queuedStarts.signal]),
    });
    const processId = connection.starting.get(key);
    if (connection.closed) {
      permit.release();
      return;
    }
    const cancelled = permit.status !== 'admitted';
    if (cancelled || (permissionVersion !== this.deps.permissionVersion?.() && !this.deps.authorize(action).ok)) {
      permit.release();
      const hadWork = this.hasWork();
      this.reject(connId, id, {
        ok: false, reason: cancelled ? 'This command was cancelled before it started.' : COMMAND_PERMISSION_CHANGED_MESSAGE,
      });
      this.settleWork(hadWork);
      return;
    }
    if (processId === undefined) permit.release();
    else connection.permits.set(processId, permit.release);
    send();
  }

  private releasePermit(connection: Connection, processId: string): void {
    connection.permits.get(processId)?.();
    connection.permits.delete(processId);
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
      else this.releasePermit(connection, processId);
      this.settleWork(hadWork);
      return;
    }
    if ((message.method === 'process/closed' || message.method === 'process/exited') && typeof message.params?.processId === 'string') {
      const processId = message.params.processId;
      const hadWork = this.hasWork();
      connection.processes.delete(processId);
      this.releasePermit(connection, processId);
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
    const key = JSON.stringify(id);
    connection?.starting.delete(key);
    connection?.overlays.delete(key);
    connection?.batchReassembly.delete(key);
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
      if (connection.reads.get(id) === read) {
        connection.reads.delete(id);
        this.releaseReadMethod(connection, read.method);
      }
    };
  }

  private rejectUnsupportedMethod(connId: string, id: unknown, method: string): void {
    this.counts.rejected += 1;
    const name = /^[\w/-]{1,64}$/.test(method) ? method : 'invalid';
    if (!this.unsupportedMethods.has(name) && this.unsupportedMethods.size < MAX_LOGGED_UNSUPPORTED_METHODS) {
      this.unsupportedMethods.add(name);
      this.deps.log?.warn('remote agent: exec-server request method not supported', { method: name });
    }
    this.sendMessage(connId, JSON.stringify({
      id, error: { code: -32601, message: 'This request is not supported on the executing computer.' },
    }));
  }

  private rejectInvalidPath(connId: string, id: unknown, message: string): void {
    this.counts.rejected += 1;
    const connection = this.connections.get(connId);
    const key = JSON.stringify(id);
    connection?.overlays.delete(key);
    connection?.batchReassembly.delete(key);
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
    const discovery = reply && reply.method === undefined ? connection.discoveries.get(JSON.stringify(reply.id)) : undefined;
    const result = reply?.method === undefined ? asJsonRecord(reply?.result) : undefined;
    if (discovery) value = this.limitDiscovery(discovery, reply!);
    else if (result) value = { ...reply, result: withForwardedHeaders(result) };
    const projected = await mapExecServerResult(value, this.deps.workspace);
    const key = reply && reply.method === undefined && reply.id !== undefined ? JSON.stringify(reply.id) : undefined;
    let outbound = projected;
    const reassembly = key === undefined ? undefined : connection.batchReassembly.get(key);
    if (reassembly && key) {
      connection.batchReassembly.delete(key);
      const projectedRecord = asJsonRecord(outbound);
      if (projectedRecord) outbound = reassembleBatchMetadataReply(projectedRecord, reassembly);
    }
    const overlay = key === undefined ? undefined : connection.overlays.get(key);
    if (!overlay || !key) return JSON.stringify(outbound);
    connection.overlays.delete(key);
    return JSON.stringify(await applyManagedSkillOverlay(overlay, outbound as Record<string, unknown>));
  }

  private limitDiscovery(discovery: DiscoveryRequest, reply: JsonRecord): JsonRecord {
    const limited = discoveryReply(discovery, reply, (action) => this.deps.authorize(action));
    if (limited.error !== undefined && reply.error === undefined) {
      this.deps.log?.warn('remote agent: exec-server discovery reply not recognized', { method: discovery.method });
    }
    return limited;
  }

  private dropConnection(connId: string, notifyRemote: boolean): void {
    const connection = this.connections.get(connId);
    if (!connection || connection.closed) return;
    const hadWork = this.hasWork();
    for (const read of connection.reads.values()) clearTimeout(read.timer);
    connection.reads.clear();
    connection.readsByMethod.clear();
    connection.lastReadStallLogAt.clear();
    connection.overlays.clear();
    connection.batchReassembly.clear();
    connection.discoveries.clear();
    connection.closed = true;
    for (const resolve of connection.configReads.values()) resolve(null);
    connection.configReads.clear();
    for (const processId of [...connection.permits.keys()]) this.releasePermit(connection, processId);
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
      const timing = new PushTiming();
      const startedAt = now();
      try {
        await this.deps.push(batch, timing);
        for (const frame of batch) this.readCompletions.get(frame)?.();
        const elapsed = now() - startedAt;
        this.counts.pushes += 1;
        this.counts.pushTotalMs += elapsed;
        if (elapsed > this.counts.pushMaxMs) {
          this.counts.pushMaxMs = elapsed;
          if (elapsed >= SLOW_PUSH_MS) this.maxPushTiming = timing.snapshot(this.outbox.length);
        }
        if (elapsed >= SLOW_PUSH_MS) {
          this.counts.slowPushes += 1;
          if (this.counts.slowPushes === 1) this.deps.log?.warn('remote agent: exec-server push slow', {
            pushMs: elapsed, frames: batch.length, ...this.maxPushTiming,
          });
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
