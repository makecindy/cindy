import type { TrackedExecutionProcess } from '../../process-monitor/codex-process-registry.js';
import {
  COMMAND_NOT_STARTED_MESSAGE, COMMAND_PERMISSION_CHANGED_MESSAGE, type AdmitCommand, type CommandPermit,
} from '../../maker-host/command-admission.js';
import type { ChildProcess } from 'node:child_process';
import path from 'node:path';

import {
  ccEdit,
  ccNotebookEdit,
  ccRead,
  ccWrite,
  createRipgrepRunner,
  detectImageMime,
  rawAccess,
  rawGlob,
  rawMkdir,
  rawReadFile,
  rawReaddir,
  rawStat,
  rawWriteFile,
  readExistingText,
  ReadStateTracker,
  textResult,
  type FileWriteHooks,
  type PdfTextExtractor,
  type RipgrepRunner,
  type ToolResult,
} from './files';
import type { ExecutorAction, ExecutorGate, ExecutorGateDecision, ExecutorGateMode } from './gate';
import type { GitCredentialHistory } from './gitCredentials';
import type { BackgroundTaskSnapshot, CatastrophicDeleteMatch } from '@cindy/maker-core';
import { applyMacOsPkillGuardEnv } from '@cindy/maker-core/macos-pkill-guard';
import { piGrep, type PiGrepInput } from './search';
import {
  resolveExecutorShell,
  ShellSession,
  type LocalBackgroundJobReconnectSummary,
  type LocalBackgroundTaskLifecycleUpdate,
} from './shell';
import type { BackgroundJobExitEvent } from '../controller/backgroundJobWakeup';
import { fetchWebPage, WEB_FETCH_PAGE_CHARS, type GuardedFetch } from './webFetch';
import { ExecutorPathError, type ExecutorWorkspace } from './workspace';

const PI_BASH_MAX_TIMEOUT_SECONDS = 1800;

export interface ExecutorCaptureHooks {
  beforeWrite(absPath: string): Promise<void>;
  noteOpaqueWrite(): void;
}

export type ExecutorConfirmation = boolean | 'session' | 'trust';

export interface ExecutorTaskMedia {
  bytes: Buffer;
  mimeType: string;
}

export type ExecutorTaskMediaReader = (url: string, signal?: AbortSignal) => Promise<ExecutorTaskMedia>;

export const FORWARDED_COMMAND_QUEUE_MAX_MS = 120_000;

export interface RemoteExecutorOptions {
  workspace: ExecutorWorkspace;
  onLocalProcess?(child: TrackedExecutionProcess): void;
  gate: ExecutorGate;
  rgPath: string;
  compactToolCatalog?: boolean;
  allowVideoRead?: boolean;
  videoMaxBytes?: number;
  capture?: ExecutorCaptureHooks;
  tempDir?: string;
  commandLimits?(localEnv: NodeJS.ProcessEnv): Record<string, string>;
  admitCommand?: AdmitCommand;
  backgroundWorkTimeoutMs?: number;
  extractPdfText?: PdfTextExtractor;
  webFetch?: GuardedFetch;
  readTaskMedia?: ExecutorTaskMediaReader;
  confirm?(
    action: ExecutorAction,
    signal: AbortSignal,
    credential: boolean,
    catastrophic?: CatastrophicDeleteMatch | null,
  ): Promise<ExecutorConfirmation>;
  gitCredentials?: GitCredentialHistory;
  imProjectQuery?: { requested: boolean; allowGroupHistory?: boolean; imLazyWorktree?: boolean };
  credentialGrant?: { remember(): void; forget(): void; watch?(revoke: () => void): () => void };
  beforeWorktreeAccess?(signal?: AbortSignal): Promise<void>;
  backgroundNotificationEpoch?: () => number;
  onBackgroundJobExit?: (event: BackgroundJobExitEvent, startedEpoch: number) => void;
  onBackgroundJobObserved?: (id: string) => void;
  onBackgroundWorkChanged?: (workingCount: number) => void;
  onBackgroundTaskUpdate?: (update: LocalBackgroundTaskLifecycleUpdate) => void;
}

export class ExecutorRequestError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'ExecutorRequestError';
  }
}

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,31}$/.test(code) ? code : 'EXECUTOR_ERROR';
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ExecutorRequestError('INVALID', 'request body must be an object');
  return value as Record<string, unknown>;
}

function str(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== 'string' || value.length === 0) throw new ExecutorRequestError('INVALID', `${key} must be a non-empty string`);
  return value;
}

function optionalNumber(body: Record<string, unknown>, key: string): number | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new ExecutorRequestError('INVALID', `${key} must be a number`);
  return value;
}

function optionalString(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new ExecutorRequestError('INVALID', `${key} must be a string`);
  return value;
}

export const EXECUTOR_CC_TOOL_NAMES = ['Bash', 'BashOutput', 'KillShell', 'Read', 'Write', 'Edit', 'NotebookEdit', 'WebFetch'] as const;
export type ExecutorCcToolName = (typeof EXECUTOR_CC_TOOL_NAMES)[number];
export const EXECUTOR_READONLY_TOOL_NAMES = ['Glob', 'Grep', 'ReadDir', 'cindy_request_worktree'] as const;
export type ExecutorReadonlyToolName = (typeof EXECUTOR_READONLY_TOOL_NAMES)[number];
export interface ExecutorToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown> & { properties: Record<string, Record<string, unknown>> };
}
const WORKTREE_ACCESS_CC_TOOLS = new Set<ExecutorCcToolName>(['Bash', 'Read', 'Write', 'Edit', 'NotebookEdit']);
const READONLY_DENIED_CC_TOOLS = new Set<string>(['Bash', 'BashOutput', 'KillShell', 'Write', 'Edit', 'NotebookEdit']);
const READONLY_DENIED_REASON = 'This is a read-only project query on this computer: this tool is not available. '
  + 'Use Read, Glob, Grep or ReadDir for project questions, or call cindy_request_worktree if the task needs an isolated checkout for edits, builds, local tests, local commands/scripts, local plugins, or local MCP servers.';

export class RemoteExecutor {
  readonly workspace: ExecutorWorkspace;
  private readonly gate: ExecutorGate;
  private readonly rg: RipgrepRunner;
  private readonly readState = new ReadStateTracker();
  private readonly shell: ShellSession;
  private readonly writeHooks: FileWriteHooks;
  private closed = false;
  private permissionGeneration = 0;
  private confirmationAbort = new AbortController();
  private confirmationTail?: Promise<void>;
  private admissionAbort = new AbortController();
  private readonly unwatchCredentialGrant?: () => void;

  constructor(private readonly opts: RemoteExecutorOptions) {
    this.unwatchCredentialGrant = opts.credentialGrant?.watch?.(() => this.revokeCredentialGrant());
    this.workspace = opts.workspace;
    this.gate = opts.gate;
    this.rg = createRipgrepRunner(opts.rgPath, opts.onLocalProcess);
    this.shell = new ShellSession({
      onLocalProcess: opts.onLocalProcess,
      env: () => this.forwardedBashEnv(),
      workingDir: opts.workspace.workingDir,
      isAllowedCwd: (cwd) => opts.workspace.contains(cwd),
      tempDir: opts.tempDir,
      ...(opts.backgroundWorkTimeoutMs !== undefined ? { backgroundWorkTimeoutMs: opts.backgroundWorkTimeoutMs } : {}),
      ...(opts.backgroundNotificationEpoch ? { backgroundNotificationEpoch: opts.backgroundNotificationEpoch } : {}),
      ...(opts.onBackgroundJobExit ? { onBackgroundJobExit: opts.onBackgroundJobExit } : {}),
      ...(opts.onBackgroundJobObserved ? { onBackgroundJobObserved: opts.onBackgroundJobObserved } : {}),
      ...(opts.onBackgroundWorkChanged ? { onBackgroundWorkChanged: opts.onBackgroundWorkChanged } : {}),
      ...(opts.onBackgroundTaskUpdate ? { onBackgroundTaskUpdate: opts.onBackgroundTaskUpdate } : {}),
    });
    this.writeHooks = {
      beforeWrite: async (absPath) => {
        await opts.capture?.beforeWrite(absPath);
      },
    };
  }

  setGateMode(mode: ExecutorGateMode): void {
    this.gate.setMode(mode);
    this.cancelPendingConfirmations();
    this.opts.credentialGrant?.forget();
  }

  isHardReadOnly(): boolean {
    return this.gate.getMode() === 'readonly';
  }

  projectQueryPolicy(): { allowGroupHistory: boolean; imLazyWorktree: boolean } | undefined {
    if (!this.isHardReadOnly()) return undefined;
    return {
      allowGroupHistory: this.opts.imProjectQuery?.allowGroupHistory ?? false,
      imLazyWorktree: this.opts.imProjectQuery?.imLazyWorktree ?? false,
    };
  }

  private revokeCredentialGrant(): void {
    this.gate.setMode(this.gate.getMode());
    this.cancelPendingConfirmations();
  }

  cancelQueuedCommands(): void {
    const previous = this.admissionAbort;
    this.admissionAbort = new AbortController();
    previous.abort();
  }

  cancelPendingConfirmations(): void {
    this.permissionGeneration += 1;
    const previous = this.confirmationAbort;
    this.confirmationAbort = new AbortController();
    previous.abort();
  }

  permissionVersion(): number {
    return this.permissionGeneration;
  }

  recordApproval(action: ExecutorAction): void {
    this.gate.recordApproval(action);
  }

  getCwd(): string {
    return this.shell.getCwd();
  }

  syncBackgroundWork(): void {
    this.shell.syncBackgroundWork();
  }

  transferBackgroundJobsTo(target: RemoteExecutor): void {
    this.shell.transferBackgroundJobsTo(target.shell);
  }

  listActiveBackgroundTasks(): BackgroundTaskSnapshot[] {
    return this.shell.listActiveBackgroundTasks();
  }

  stopBackgroundTask(taskId: string): boolean {
    return this.shell.stopBackgroundTask(taskId);
  }

  findBackgroundTaskOutputFile(taskId: string): string | undefined {
    return this.shell.findBackgroundTaskOutputFile(taskId);
  }

  listLocalBackgroundJobsForReconnectNotice(): LocalBackgroundJobReconnectSummary[] {
    return this.shell.listLocalBackgroundJobsForReconnectNotice();
  }

  check(action: ExecutorAction): ExecutorGateDecision {
    if (this.closed) return { ok: false, reason: 'The task has ended on the computer where it runs.' };
    return this.gate.authorize(action);
  }

  async confirm(action: ExecutorAction, signal?: AbortSignal, onPrompt?: () => void): Promise<boolean> {
    const confirm = this.opts.confirm;
    if (this.closed || signal?.aborted || !confirm || this.gate.getMode() === 'readonly') return false;
    const credential = this.gate.needsCredentialConsent(action);
    if (!credential && this.gate.wouldAllow(action)) return false;
    const confirmationSignal = signal
      ? AbortSignal.any([signal, this.confirmationAbort.signal])
      : this.confirmationAbort.signal;
    const permissionGeneration = this.permissionGeneration;
    const isCurrent = () => !this.closed && !confirmationSignal.aborted
      && permissionGeneration === this.permissionGeneration;
    const gitCheck = credential ? this.gitReadsCheck(action, confirmationSignal) : null;
    const gitVerified = gitCheck ? await gitCheck : false;
    if (!isCurrent()) return false;
    if (gitVerified && this.gate.wouldAllow(action, true)) {
      this.gate.recordCredentialExemption(action);
      return true;
    }
    const previous = this.confirmationTail;
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    const slot = previous ? previous.then(() => settled) : settled;
    this.confirmationTail = slot;
    let onAbort!: () => void;
    const aborted = new Promise<false>((resolve) => {
      onAbort = () => { settle(); resolve(false); };
      confirmationSignal.addEventListener('abort', onAbort, { once: true });
    });
    const catastrophic = this.gate.catastrophicDeleteTarget(action);
    const ask = (credential: boolean, catastrophicMatch?: CatastrophicDeleteMatch) => {
      onPrompt?.();
      const call = catastrophicMatch
        ? confirm(action, confirmationSignal, credential, catastrophicMatch)
        : confirm(action, confirmationSignal, credential);
      return Promise.race([call.catch(() => false), aborted]);
    };
    const isApproved = (answer: ExecutorConfirmation) =>
      isCurrent() && (answer === true || answer === 'session' || answer === 'trust');
    try {
      if (previous) await Promise.race([previous, aborted]);
      if (!isCurrent()) return false;
      if (this.gate.wouldAllow(action)) return true;
      let credentialConfirmation = !gitVerified && this.gate.needsCredentialConsent(action);
      let credentialAllowed: ExecutorConfirmation = false;
      if (credentialConfirmation || !catastrophic) {
        credentialAllowed = await ask(credentialConfirmation);
        if (!isApproved(credentialAllowed)) return false;
      }

      if (!credentialConfirmation && this.gate.needsCredentialConsent(action)) {
        const freshCheck = this.gitReadsCheck(action, confirmationSignal);
        const stillSafe = freshCheck ? await freshCheck : false;
        if (!isCurrent()) return false;
        if (stillSafe) {
          this.gate.recordCredentialExemption(action);
        } else if (this.gate.needsCredentialConsent(action)) {
          credentialConfirmation = true;
          credentialAllowed = await ask(true);
          if (!isApproved(credentialAllowed)) return false;
        }
      }
      if (credentialAllowed === 'session' && credentialConfirmation && this.gate.needsCredentialConsent(action)) {
        this.gate.allowCredentialsForSession();
        this.opts.credentialGrant?.remember();
        if (!catastrophic && this.gate.wouldAllow(action)) return true;
      }

      let catastrophicApproved = false;
      if (catastrophic) {
        const deleteAllowed = await ask(false, catastrophic);
        if (!isApproved(deleteAllowed)) return false;
        catastrophicApproved = true;
        if (!credentialConfirmation && this.gate.needsCredentialConsent(action)) {
          const freshCheck = this.gitReadsCheck(action, confirmationSignal);
          const stillSafe = freshCheck ? await freshCheck : false;
          if (!isCurrent()) return false;
          if (stillSafe) {
            this.gate.recordCredentialExemption(action);
          } else if (this.gate.needsCredentialConsent(action)) {
            credentialConfirmation = true;
            credentialAllowed = await ask(true);
            if (!isApproved(credentialAllowed)) return false;
            if (credentialAllowed === 'session') {
              this.gate.allowCredentialsForSession();
              this.opts.credentialGrant?.remember();
            }
          }
        }
      }
      this.gate.recordLocalConfirmation(action, credentialConfirmation, catastrophicApproved);
      return true;
    } finally {
      confirmationSignal.removeEventListener('abort', onAbort);
      settle();
      void slot.then(() => {
        if (this.confirmationTail === slot) this.confirmationTail = undefined;
      });
    }
  }

  private gitReadsCheck(action: ExecutorAction, signal?: AbortSignal): Promise<boolean> | null {
    const history = this.opts.gitCredentials;
    if (!history || action.kind !== 'exec') return null;
    const reads = this.gate.credentialGitReads(action);
    return reads ? history.provesSafe(action.command, reads, signal)
      .then((safe) => safe && this.gate.credentialGitReads(action) !== null)
      .catch(() => false) : null;
  }

  private async decide(action: ExecutorAction, signal?: AbortSignal): Promise<ExecutorGateDecision> {
    const decision = this.gate.authorize(action);
    if (decision.ok || !(await this.confirm(action, signal))) return decision;
    return this.gate.authorize(action);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.cancelPendingConfirmations();
    this.cancelQueuedCommands();
    this.unwatchCredentialGrant?.();
    await this.shell.close();
  }

  toolDefinitions(): ExecutorToolDefinition[] {
    const mediaWrite = this.opts.readTaskMedia !== undefined;
    const all = executorCcToolDefinitions(process.platform, {
      webFetch: this.opts.webFetch !== undefined,
      backgroundExitNotification: this.opts.onBackgroundJobExit !== undefined,
      mediaWrite,
    });
    const tools: ExecutorToolDefinition[] = this.isHardReadOnly()
      ? [
          ...all.filter((tool) => tool.name === 'Read' || tool.name === 'WebFetch'),
          ...executorReadOnlyToolDefinitions(this.opts.imProjectQuery !== undefined),
        ]
      : all;
    if (!this.opts.compactToolCatalog) return tools;
    return tools.map(tool => {
      if (tool.name === 'WebFetch') return tool;
      const properties = Object.fromEntries(Object.entries(tool.inputSchema.properties)
        .map(([key, { description: _help, ...constraints }]) => [key, constraints]));
      const description = tool.name === 'Bash' && this.opts.onBackgroundJobExit !== undefined
        ? `${ANTIGRAVITY_HELP.Bash} Finite background commands auto-notify once no other background command is running.`
        : tool.name === 'Write' && mediaWrite
          ? ANTIGRAVITY_MEDIA_WRITE_HELP
          : (ANTIGRAVITY_HELP as Record<string, string>)[tool.name] ?? tool.description;
      return { ...tool, description, inputSchema: { ...tool.inputSchema, properties } };
    });
  }

  private ensureOpen(): void {
    if (this.closed) throw new ExecutorRequestError('CLOSED', 'The task has ended on the computer where it runs.');
  }

  private resolvePath(input: string, baseDir?: string): string {
    try {
      return this.workspace.resolve(input, baseDir ? this.workspace.resolve(baseDir) : undefined);
    } catch (error) {
      if (error instanceof ExecutorPathError) throw new ExecutorRequestError('INVALID', error.message);
      throw error;
    }
  }

  private async writeTaskMedia(target: string, mediaUrl: unknown, content: unknown, signal?: AbortSignal): Promise<ToolResult> {
    if (content !== undefined) return textResult('Pass either content or media_url, not both.', true);
    if (typeof mediaUrl !== 'string' || !mediaUrl.startsWith(TASK_MEDIA_URL_PREFIX)) {
      return textResult(`media_url must be a ${TASK_MEDIA_URL_PREFIX} address of media in this task.`, true);
    }
    let media: ExecutorTaskMedia;
    try {
      media = await this.opts.readTaskMedia!(mediaUrl, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      return textResult((error as Error)?.message || `${mediaUrl} could not be read.`, true);
    }
    signal?.throwIfAborted();
    await this.authorizeTool({ kind: 'write', path: target }, signal);
    signal?.throwIfAborted();
    return await this.mapToolResult(await ccWrite(target, media.bytes, this.readState, this.writeHooks, this.workspace.toAgentPath(target)));
  }

  private async authorize(action: ExecutorAction, signal?: AbortSignal): Promise<void> {
    const decision = await this.decide(action, signal);
    if (!decision.ok) throw new ExecutorRequestError('EACCES', decision.reason ?? 'Not allowed.');
  }

  async handle(op: string, rawBody: unknown, signal?: AbortSignal): Promise<unknown> {
    this.ensureOpen();
    const body = record(rawBody);
    try {
      await this.opts.beforeWorktreeAccess?.(signal);
      switch (op) {
        case 'fs.read': {
          const target = this.resolvePath(str(body, 'path'));
          await this.authorize({ kind: 'read', path: target }, signal);
          return { data: (await this.mapOutput(await rawReadFile(target))).toString('base64') };
        }
        case 'fs.access': {
          const target = this.resolvePath(str(body, 'path'));
          const mode = body.mode === 'write' ? 'write' : 'read';
          await this.authorize({ kind: mode, path: target }, signal);
          await rawAccess(target, mode);
          return {};
        }
        case 'fs.write': {
          const target = this.resolvePath(str(body, 'path'));
          await this.authorize({ kind: 'write', path: target }, signal);
          if (typeof body.data !== 'string') throw new ExecutorRequestError('INVALID', 'data must be a base64 string');
          const data = this.workspace.mapInputFromAgent(Buffer.from(body.data, 'base64'), await readExistingText(target));
          await this.writeHooks.beforeWrite(target);
          await rawWriteFile(target, data);
          return {};
        }
        case 'fs.mkdir': {
          const target = this.resolvePath(str(body, 'path'));
          await this.authorize({ kind: 'write', path: target }, signal);
          await rawMkdir(target);
          return {};
        }
        case 'fs.stat': {
          const target = this.resolvePath(str(body, 'path'));
          await this.authorize({ kind: 'read', path: target }, signal);
          return await rawStat(target);
        }
        case 'fs.readdir': {
          const target = this.resolvePath(str(body, 'path'));
          await this.authorize({ kind: 'read', path: target, scope: 'tree' }, signal);
          const entries = await rawReaddir(target);
          return {
            entries: this.isHardReadOnly()
              ? entries.filter((entry) => !this.workspace.isSensitive(path.join(target, entry)))
              : entries,
          };
        }
        case 'fs.glob': {
          const cwd = this.resolvePath(str(body, 'cwd'));
          await this.authorize({ kind: 'read', path: cwd, scope: 'tree' }, signal);
          const limit = Math.max(1, Math.floor(optionalNumber(body, 'limit') ?? 1000));
          const paths = await rawGlob(this.rg, str(body, 'pattern'), cwd, limit, signal);
          return {
            paths: (this.isHardReadOnly()
              ? paths.filter((item) => !this.workspace.isSensitive(item))
              : paths).map((item) => this.workspace.toAgentPath(item)),
          };
        }
        case 'fs.mime': {
          const target = this.resolvePath(str(body, 'path'));
          await this.authorize({ kind: 'read', path: target }, signal);
          return { mime: await detectImageMime(target) };
        }
        case 'pi.grep': {
          const params = record(body.params) as unknown as PiGrepInput;
          if (typeof params.pattern !== 'string' || !params.pattern) throw new ExecutorRequestError('INVALID', 'pattern is required');
          const root = this.resolvePath(typeof params.path === 'string' && params.path ? params.path : '.');
          await this.authorize({ kind: 'read', path: root, scope: 'tree' }, signal);
          const skipFile = this.isHardReadOnly()
            ? (file: string) => this.workspace.isSensitive(file)
              || this.gate.needsCredentialConsent({ kind: 'read', path: file })
            : this.opts.confirm && !this.gate.needsCredentialConsent({ kind: 'read', path: root })
              ? (file: string) => this.gate.needsCredentialConsent({ kind: 'read', path: file })
              : undefined;
          const result = await piGrep(this.opts.rgPath, root, params, signal, skipFile, this.opts.onLocalProcess);
          return { ...result, text: await this.mapText(result.text) };
        }
        case 'exec.run': {
          this.workspace.virtualizeDirs([this.shell.getTempDir()]);
          const command = this.workspace.mapCommand(str(body, 'command'), resolveExecutorShell().dialect);
          const cwd = this.resolvePath(optionalString(body, 'cwd') ?? this.workspace.workingDir);
          const action: ExecutorAction = { kind: 'exec', command, cwd };
          const permissionVersion = this.permissionVersion();
          await this.authorize(action, signal);
          const timeoutSeconds = optionalNumber(body, 'timeout');
          const timeoutMs = timeoutSeconds && timeoutSeconds > 0
            ? Math.min(timeoutSeconds, PI_BASH_MAX_TIMEOUT_SECONDS) * 1000
            : undefined;
          const permit = await this.admitCommand(command, false, signal);
          if (permit.status === 'refused') throw new ExecutorRequestError('BUSY', COMMAND_NOT_STARTED_MESSAGE);
          if (permit.status === 'aborted') return { output: '', exitCode: null, aborted: true };
          if (!this.stillAllowed(action, permissionVersion)) {
            permit.release();
            throw new ExecutorRequestError('EACCES', COMMAND_PERMISSION_CHANGED_MESSAGE);
          }
          let result: Awaited<ReturnType<ShellSession['runForeground']>>;
          try {
            result = await this.shell.runForeground(command, { cwd, timeoutMs, signal, env: this.guardedCommandEnv() });
          } finally {
            permit.release();
            this.opts.capture?.noteOpaqueWrite();
          }
          const diagnostic = [
            result.signal ? `Terminated by signal ${result.signal}` : '',
            result.observationUnconfirmed ? 'Could not confirm that the command and its descendants stopped and closed their output' : '',
          ].filter(Boolean).join('; ');
          const output = diagnostic ? Buffer.concat([result.output, Buffer.from(`\n[${diagnostic}]`)]) : result.output;
          return {
            output: (await this.mapOutput(output)).toString('base64'),
            exitCode: result.exitCode,
            ...(result.timedOut ? { timedOut: true } : {}),
            ...(result.aborted ? { aborted: true } : {}),
          };
        }
        default:
          throw new ExecutorRequestError('UNSUPPORTED', `unknown operation ${op}`);
      }
    } catch (error) {
      if (error instanceof ExecutorRequestError) throw error;
      throw new ExecutorRequestError(errorCode(error), await this.mapText((error as Error)?.message ?? String(error)));
    }
  }

  async callTool(name: string, rawArgs: unknown, signal?: AbortSignal): Promise<ToolResult> {
    this.workspace.virtualizeDirs([this.shell.getTempDir()]);
    if (this.closed) return textResult('The task has ended on the computer where it runs.', true);
    let args: Record<string, unknown>;
    try {
      args = record(rawArgs ?? {});
    } catch {
      return textResult('Tool arguments must be an object.', true);
    }
    if (this.isHardReadOnly() && READONLY_DENIED_CC_TOOLS.has(name)) {
      return textResult(READONLY_DENIED_REASON, true);
    }
    const bashStartedEpoch = name === 'Bash'
      ? (this.opts.backgroundNotificationEpoch?.() ?? 0)
      : undefined;
    try {
      if (this.isHardReadOnly()
        && (EXECUTOR_READONLY_TOOL_NAMES as readonly string[]).includes(name)) {
        return await this.readOnlyToolCall(name, args, signal);
      }
      if (WORKTREE_ACCESS_CC_TOOLS.has(name as ExecutorCcToolName)) {
        await this.opts.beforeWorktreeAccess?.(signal);
      }
      switch (name as ExecutorCcToolName) {
        case 'Bash':
          return await this.bash(args, signal, bashStartedEpoch);
        case 'BashOutput': {
          const id = optionalString(args, 'bash_id') ?? optionalString(args, 'task_id') ?? optionalString(args, 'shell_id');
          if (!id) return textResult('bash_id is required.', true);
          const result = await this.shell.readBackground(id, optionalString(args, 'filter'));
          return textResult(await this.mapText(result.text), result.isError);
        }
        case 'KillShell': {
          const id = optionalString(args, 'shell_id') ?? optionalString(args, 'task_id') ?? optionalString(args, 'bash_id');
          if (!id) return textResult('shell_id is required.', true);
          const result = this.shell.killBackground(id);
          return textResult(await this.mapText(result.text), result.isError);
        }
        case 'Read': {
          const target = this.resolvePath(str(args, 'file_path'), this.shell.getCwd());
          await this.authorizeTool({ kind: 'read', path: target }, signal);
          return await this.mapToolResult(await ccRead(target, {
            file_path: target,
            offset: optionalNumber(args, 'offset'),
            limit: optionalNumber(args, 'limit'),
            pages: optionalString(args, 'pages'),
          }, this.readState, this.workspace.toAgentPath(this.workspace.workingDir), this.opts.extractPdfText, this.workspace.toAgentPath(target), {
            allowVideo: this.opts.allowVideoRead === true,
            ...(this.opts.videoMaxBytes !== undefined ? { videoMaxBytes: this.opts.videoMaxBytes } : {}),
          }));
        }
        case 'Write': {
          const target = this.resolvePath(str(args, 'file_path'), this.shell.getCwd());
          const content = args.content;
          if (args.media_url !== undefined && this.opts.readTaskMedia) {
            return await this.writeTaskMedia(target, args.media_url, content, signal);
          }
          if (typeof content !== 'string') return textResult('content must be a string.', true);
          await this.authorizeTool({ kind: 'write', path: target }, signal);
          const local = this.workspace.mapContentFromAgent(content, await readExistingText(target));
          return await this.mapToolResult(await ccWrite(target, local, this.readState, this.writeHooks, this.workspace.toAgentPath(target)));
        }
        case 'Edit': {
          const target = this.resolvePath(str(args, 'file_path'), this.shell.getCwd());
          if (typeof args.old_string !== 'string' || typeof args.new_string !== 'string') {
            return textResult('old_string and new_string must be strings.', true);
          }
          await this.authorizeTool({ kind: 'write', path: target }, signal);
          return await this.mapToolResult(await ccEdit(target, {
            old_string: args.old_string,
            new_string: args.new_string,
            replace_all: args.replace_all === true,
          }, this.readState, this.writeHooks, this.workspace.toAgentPath(target),
          (oldString, newString, original) => this.workspace.mapEditFromAgent(oldString, newString, original)));
        }
        case 'NotebookEdit': {
          const target = this.resolvePath(str(args, 'notebook_path'), this.shell.getCwd());
          if (typeof args.new_source !== 'string') return textResult('new_source must be a string.', true);
          const cellType = args.cell_type === 'markdown' || args.cell_type === 'code' ? args.cell_type : undefined;
          const editMode = args.edit_mode === 'insert' || args.edit_mode === 'delete' || args.edit_mode === 'replace'
            ? args.edit_mode : undefined;
          await this.authorizeTool({ kind: 'write', path: target }, signal);
          return await this.mapToolResult(await ccNotebookEdit(target, {
            cell_id: optionalString(args, 'cell_id'),
            new_source: args.new_source,
            cell_type: cellType,
            edit_mode: editMode,
          }, this.readState, this.writeHooks, (source, original) => this.workspace.mapContentFromAgent(source, original), this.workspace.toAgentPath(target)));
        }
        case 'WebFetch':
          if (!this.opts.webFetch) return textResult(`Unknown tool: ${name}`, true);
          return await this.mapToolResult(await this.webFetch(this.opts.webFetch, args, signal));
        default:
          return textResult(`Unknown tool: ${name}`, true);
      }
    } catch (error) {
      if (error instanceof ExecutorDenied) return textResult(await this.mapText(error.message), true);
      if (error instanceof ExecutorRequestError) return textResult(await this.mapText(error.message), true);
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'EACCES' || code === 'EPERM') return textResult(await this.mapText(`Permission denied: ${(error as Error).message}`), true);
      return textResult(await this.mapText((error as Error)?.message ?? String(error)), true);
    }
  }

  private async readOnlyToolCall(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    if (name === 'cindy_request_worktree') {
      if (!this.opts.imProjectQuery) return textResult(`Unknown tool: ${name}`, true);
      this.opts.imProjectQuery.requested = true;
      return textResult('End this turn immediately without writing a reply. Cindy will continue the original request in the isolated checkout.');
    }
    if (name === 'Glob') {
      const pattern = optionalString(args, 'pattern');
      if (!pattern) return textResult('pattern is required.', true);
      const root = this.resolvePath(optionalString(args, 'path') ?? '.', this.shell.getCwd());
      await this.authorizeTool({ kind: 'read', path: root, scope: 'tree' }, signal);
      const limit = Math.max(1, Math.floor(optionalNumber(args, 'limit') ?? 1000));
      const paths = (await rawGlob(this.rg, pattern, root, limit, signal))
        .filter((item) => !this.workspace.isSensitive(item))
        .map((item) => this.workspace.toAgentPath(item));
      return textResult(paths.join('\n'));
    }
    if (name === 'Grep') {
      const pattern = optionalString(args, 'pattern');
      if (!pattern) return textResult('pattern is required.', true);
      const root = this.resolvePath(optionalString(args, 'path') ?? '.', this.shell.getCwd());
      await this.authorizeTool({ kind: 'read', path: root, scope: 'tree' }, signal);
      const skipFile = (file: string) => this.workspace.isSensitive(file)
        || this.gate.needsCredentialConsent({ kind: 'read', path: file });
      const result = await piGrep(this.opts.rgPath, root, {
        pattern,
        ...(optionalString(args, 'glob') ? { glob: optionalString(args, 'glob') } : {}),
        ignoreCase: args.ignoreCase === true,
        literal: args.literal === true,
        ...(optionalNumber(args, 'context') !== undefined ? { context: optionalNumber(args, 'context') } : {}),
        ...(optionalNumber(args, 'limit') !== undefined ? { limit: optionalNumber(args, 'limit') } : {}),
      }, signal, skipFile, this.opts.onLocalProcess);
      return textResult(await this.mapText(result.text));
    }
    if (name === 'ReadDir') {
      const target = this.resolvePath(optionalString(args, 'path') ?? '.', this.shell.getCwd());
      await this.authorizeTool({ kind: 'read', path: target, scope: 'tree' }, signal);
      const entries = (await rawReaddir(target))
        .filter((entry) => !this.workspace.isSensitive(path.join(target, entry)));
      return textResult(entries.join('\n'));
    }
    return textResult(`Unknown tool: ${name}`, true);
  }

  private async authorizeTool(action: ExecutorAction, signal?: AbortSignal): Promise<void> {
    const decision = await this.decide(action, signal);
    if (!decision.ok) throw new ExecutorDenied(decision.reason ?? 'Not allowed.');
  }

  private async mapText(text: string): Promise<string> {
    return (await this.workspace.prepareAgentProjection()).mapTextForAgent(text);
  }

  private async mapOutput(data: Buffer): Promise<Buffer> {
    return (await this.workspace.prepareAgentProjection()).mapOutputForAgent(data);
  }

  private async mapToolResult(result: ToolResult): Promise<ToolResult> {
    const projection = await this.workspace.prepareAgentProjection();
    return {
      ...result,
      content: result.content.map((item) => item.type === 'text'
        ? { ...item, text: projection.mapTextForAgent(item.text) }
        : item),
    };
  }

  private async webFetch(fetchImpl: GuardedFetch, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    const raw = str(args, 'url').trim();
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return textResult(`Not a valid URL: ${raw}`, true);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return textResult('Only http and https URLs can be fetched.', true);
    if (url.username || url.password) return textResult('URLs with a user name or password cannot be fetched.', true);
    const startIndex = Math.max(0, Math.floor(optionalNumber(args, 'start_index') ?? 0));
    const decision = await this.decide({ kind: 'fetch', url: raw }, signal);
    if (!decision.ok) throw new ExecutorDenied(decision.reason ?? 'Not allowed.');
    return fetchWebPage(fetchImpl, { url, startIndex, allowPrivateNetwork: decision.elevated === true, signal });
  }

  private guardedCommandEnv(): NodeJS.ProcessEnv {
    const env = { ...process.env };
    applyMacOsPkillGuardEnv(env, { mode: 'path-only' });
    return { ...env, ...this.opts.commandLimits?.(env) };
  }

  private forwardedBashEnv(): NodeJS.ProcessEnv {
    const env = this.guardedCommandEnv();
    const dir = path.dirname(this.opts.rgPath);
    if (!path.isAbsolute(dir) || dir.includes(path.delimiter)) return env;
    const key = process.platform === 'win32'
      ? Object.keys(env).find(name => name.toLowerCase() === 'path') ?? 'Path'
      : 'PATH';
    const inherited = env[key];
    if (inherited === undefined || inherited.split(path.delimiter).includes(dir)) return env;
    if (this.workspace.toAgentPath(dir) === dir) this.workspace.virtualizeDirs([dir]);
    env[key] = inherited ? inherited + path.delimiter + dir : dir;
    return env;
  }

  private stillAllowed(action: ExecutorAction, permissionVersion: number): boolean {
    return permissionVersion === this.permissionVersion() || this.check(action).ok;
  }

  private async admitCommand(command: string, background: boolean, signal?: AbortSignal): Promise<CommandPermit> {
    if (!this.opts.admitCommand) return { status: 'admitted', release: () => {} };
    return this.opts.admitCommand({
      command,
      background,
      giveUpAfterMs: FORWARDED_COMMAND_QUEUE_MAX_MS,
      signal: signal ? AbortSignal.any([signal, this.admissionAbort.signal]) : this.admissionAbort.signal,
    });
  }

  private async bash(args: Record<string, unknown>, signal?: AbortSignal, startedEpoch?: number): Promise<ToolResult> {
    const rawCommand = args.command;
    if (typeof rawCommand !== 'string' || !rawCommand.trim()) return textResult('command is required.', true);
    const command = this.workspace.mapCommand(rawCommand, resolveExecutorShell().dialect);
    const cwd = await this.shell.resolveCwd();
    const action: ExecutorAction = { kind: 'exec', command, cwd };
    const permissionVersion = this.permissionVersion();
    await this.authorizeTool(action, signal);
    const timeout = optionalNumber(args, 'timeout');
    const label = typeof args.description === 'string' && args.description.trim()
      ? args.description.trim()
      : undefined;
    const background = args.run_in_background === true;
    const permit = await this.admitCommand(command, background, signal);
    if (permit.status === 'refused') return textResult(COMMAND_NOT_STARTED_MESSAGE, true);
    if (permit.status === 'aborted') return textResult('[Command was interrupted]', true);
    if (!this.stillAllowed(action, permissionVersion)) {
      permit.release();
      return textResult(COMMAND_PERMISSION_CHANGED_MESSAGE, true);
    }
    let result: Awaited<ReturnType<ShellSession['run']>>;
    let keepsRunning = false;
    try {
      result = background
        ? await this.shell.startBackground(command, cwd, startedEpoch, timeout, label, permit.release)
        : await this.shell.run(command, cwd, timeout, signal);
      keepsRunning = background && !result.isError;
    } finally {
      if (!keepsRunning) permit.release();
      this.opts.capture?.noteOpaqueWrite();
    }
    return textResult(await this.mapText(result.text), result.isError);
  }
}

class ExecutorDenied extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExecutorDenied';
  }
}

const TASK_MEDIA_URL_PREFIX = 'cindy-media://blobs/';
const ANTIGRAVITY_MEDIA_WRITE_HELP = 'Write complete file contents, or a task image by media_url instead of content. Read first if it exists.';

const ANTIGRAVITY_HELP = {
  Bash: 'Run a workspace command. Timeout in ms (fg max 600000; bg work 60m, max 2h; services never time out).',
  BashOutput: 'Read new background output; filter is a regex.',
  KillShell: 'Stop a background command.',
  Read: 'Read absolute paths: text, images, PDFs, short videos. Lines or PDF pages.',
  Write: 'Write complete file contents. Read first if it exists.',
  Edit: 'Read first. Replace unique exact text; omit Read line numbers.',
  NotebookEdit: 'Read notebook for cell IDs. Insert needs cell_type.',
} satisfies Record<Exclude<ExecutorCcToolName, 'WebFetch'>, string>;

export function executorReadOnlyToolDefinitions(withWorktreeRequest: boolean): ExecutorToolDefinition[] {
  return [
    {
      name: 'Glob',
      description: 'Find files by glob pattern in the authorized project. pattern is a glob such as "**/*.ts"; path optionally selects the directory to search from (default current workspace). Returns matching file paths.',
      inputSchema: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern to match file paths against' },
          path: { type: 'string', description: 'Directory to search from; defaults to the current workspace' },
          limit: { type: 'integer', minimum: 1, description: 'Maximum number of paths to return (default 1000)' },
        },
        required: ['pattern'],
        additionalProperties: false,
      },
    },
    {
      name: 'Grep',
      description: 'Search file contents by pattern in the authorized project. pattern is a regular expression (or literal text when literal is true); path optionally selects a file or directory; glob optionally filters file names such as "*.ts". Returns matching lines with file and line number.',
      inputSchema: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regular expression to search for' },
          path: { type: 'string', description: 'File or directory to search; defaults to the current workspace' },
          glob: { type: 'string', description: 'Optional glob filter for file names, such as "*.ts"' },
          ignoreCase: { type: 'boolean', description: 'Match case-insensitively' },
          literal: { type: 'boolean', description: 'Treat pattern as literal text instead of a regular expression' },
          context: { type: 'integer', minimum: 0, description: 'Lines of context to include around each match' },
          limit: { type: 'integer', minimum: 1, description: 'Maximum number of matches to return' },
        },
        required: ['pattern'],
        additionalProperties: false,
      },
    },
    {
      name: 'ReadDir',
      description: 'List the entries of a directory in the authorized project. path defaults to the current workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory to list; defaults to the current workspace' },
        },
        required: [],
        additionalProperties: false,
      },
    },
    ...(withWorktreeRequest ? [{
      name: 'cindy_request_worktree',
      description: 'Request an isolated Git checkout when the user task requires code edits, builds, local tests, local commands/scripts, local plugins, or local MCP servers in the current repository (never to bypass a user denial or retry an empty remote lookup), then end this turn immediately without writing a reply.',
      inputSchema: {
        type: 'object',
        properties: {},
        required: [],
        additionalProperties: false,
      },
    }] : []),
  ];
}

export function executorCcToolDefinitions(
  platform: NodeJS.Platform = process.platform,
  options: { webFetch?: boolean; backgroundExitNotification?: boolean; mediaWrite?: boolean } = {},
): Array<{
  name: ExecutorCcToolName;
  description: string;
  inputSchema: Record<string, unknown> & { properties: Record<string, Record<string, unknown>> };
}> {
  const where = 'in the current workspace';
  const shellNote = platform === 'win32'
    ? 'Commands run in Git Bash when available, otherwise cmd.exe.'
    : `Commands run with ${path.basename(process.env.SHELL || 'bash')}.`;
  const webFetch = options.webFetch ? [{
    name: 'WebFetch' as const,
    description: [
      "Fetch a web page using the network of the user's computer and return its text.",
      'HTML is converted to plain text with headings, links, lists and code blocks kept; other text types are returned as they are. Images, PDFs and other files are not returned.',
      'HTTP URLs are upgraded to HTTPS. A redirect to another host is not followed: the result gives the new URL, so call WebFetch again with it.',
      `Long pages come in parts of ${WEB_FETCH_PAGE_CHARS} characters; pass start_index to read further.`,
      "Addresses on the user's computer or a private network need the user's confirmation.",
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The URL to fetch' },
        prompt: { type: 'string', description: 'What you are looking for on the page, shown to the user. The page text is returned for you to read.' },
        start_index: { type: 'integer', minimum: 0, description: 'Character position to start from when reading a long page (default 0)' },
      },
      required: ['url'],
      additionalProperties: false,
    },
  }] : [];
  return [
    {
      name: 'Bash',
      description: [
        `Run a shell command ${where}. ${shellNote}`,
        'The working directory persists between calls; environment variables do not. Prefer absolute paths.',
        'Default foreground timeout is 120000 ms (max 600000). Finite background work commands default to 60 minutes (pass a higher timeout up to 7200000 ms to extend; long-running services do not time out). Output longer than 30000 characters is shortened in the middle.',
        options.backgroundExitNotification
          ? 'Set run_in_background to true for long-running commands (such as builds, tests, or dev servers), then read their output with BashOutput and stop them with KillShell. Finite background commands notify you automatically when they finish, so you do not need to poll or set timers; while any other background command (such as a dev server) is still running, that notification waits, so run a command in the foreground if you need its result.'
          : 'Set run_in_background to true for long-running processes such as dev servers, then read their output with BashOutput and stop them with KillShell.',
        'Use the dedicated Read, Edit and Write tools for file contents instead of cat, sed or echo redirection.',
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'The command to execute' },
          timeout: { type: 'number', description: 'Optional timeout in milliseconds (foreground max 600000; finite background work defaults to 3600000, extendable up to 7200000)' },
          description: { type: 'string', description: 'A short description of what the command does, in plain words' },
          run_in_background: { type: 'boolean', description: 'Run the command in the background' },
        },
        required: ['command'],
        additionalProperties: false,
      },
    },
    {
      name: 'BashOutput',
      description: 'Read new output from a background command started with Bash run_in_background, plus whether it is still running. Each call returns only output produced since the previous call.',
      inputSchema: {
        type: 'object',
        properties: {
          bash_id: { type: 'string', description: 'The ID returned when the background command started' },
          filter: { type: 'string', description: 'Optional regular expression; only matching lines are returned' },
        },
        required: ['bash_id'],
        additionalProperties: false,
      },
    },
    {
      name: 'KillShell',
      description: 'Stop a background command started with Bash run_in_background.',
      inputSchema: {
        type: 'object',
        properties: {
          shell_id: { type: 'string', description: 'The ID of the background command to stop' },
        },
        required: ['shell_id'],
        additionalProperties: false,
      },
    },
    {
      name: 'Read',
      description: [
        `Read a file ${where}. file_path should be absolute.`,
        'Returns up to 2000 lines starting at offset, each prefixed with its line number and a tab; lines longer than 2000 characters are cut.',
        'Images (PNG, JPEG, GIF, WebP and other common formats) are returned as images; PDFs as the text of each page (at most 20 pages per call, use pages); Jupyter notebooks with their cells and outputs.',
        'Read a file before editing or overwriting it. Reading a directory fails; use Bash with ls instead.',
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'The absolute path to the file to read' },
          offset: { type: 'integer', minimum: 0, description: 'The line number to start reading from. Only provide if the file is too large to read at once' },
          limit: { type: 'integer', exclusiveMinimum: 0, description: 'The number of lines to read. Only provide if the file is too large to read at once' },
          pages: { type: 'string', description: 'Page range for PDF files (e.g. "1-5"). Defaults to the first 20 pages' },
        },
        required: ['file_path'],
        additionalProperties: false,
      },
    },
    {
      name: 'Write',
      description: [
        `Write a file ${where}, creating parent directories as needed and replacing any existing content. An existing file must have been read first in this task. Prefer Edit for changes to existing files.`,
        ...(options.mediaWrite
          ? ['To save an image or other media of this task (such as a generated image) into the file, pass its cindy-media:// address as media_url instead of content.']
          : []),
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'The absolute path to the file to write (must be absolute, not relative)' },
          content: { type: 'string', description: 'The content to write to the file' },
          ...(options.mediaWrite
            ? { media_url: { type: 'string', description: 'The cindy-media:// address of media in this task to write instead of content' } }
            : {}),
        },
        required: options.mediaWrite ? ['file_path'] : ['file_path', 'content'],
        additionalProperties: false,
      },
    },
    {
      name: 'Edit',
      description: [
        `Replace exact text in a file ${where}. The file must have been read first in this task.`,
        'old_string must match the file exactly (do not include the line-number prefix from Read) and be unique unless replace_all is true; add surrounding context to make it unique.',
        'An empty old_string creates a new file with new_string as its content.',
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'The absolute path to the file to modify' },
          old_string: { type: 'string', description: 'The text to replace' },
          new_string: { type: 'string', description: 'The text to replace it with (must be different from old_string)' },
          replace_all: { type: 'boolean', default: false, description: 'Replace all occurrences of old_string (default false)' },
        },
        required: ['file_path', 'old_string', 'new_string'],
        additionalProperties: false,
      },
    },
    {
      name: 'NotebookEdit',
      description: `Replace, insert or delete one cell of a Jupyter notebook ${where}. Read the notebook first to get cell IDs.`,
      inputSchema: {
        type: 'object',
        properties: {
          notebook_path: { type: 'string', description: 'The absolute path to the Jupyter notebook file to edit' },
          cell_id: { type: 'string', description: 'The ID of the cell to edit. When inserting, the new cell goes after this cell, or at the beginning if omitted' },
          new_source: { type: 'string', description: 'The new source for the cell' },
          cell_type: { type: 'string', enum: ['code', 'markdown'], description: 'The cell type. Required for insert' },
          edit_mode: { type: 'string', enum: ['replace', 'insert', 'delete'], description: 'The type of edit (default replace)' },
        },
        required: ['notebook_path', 'new_source'],
        additionalProperties: false,
      },
    },
    ...webFetch,
  ];
}
