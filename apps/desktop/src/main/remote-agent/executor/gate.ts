import fs from 'node:fs';
import path from 'node:path';

import {
  classifyShellCommand,
  findCatastrophicDeleteTarget,
  reviewAction,
  type CatastrophicDeleteMatch,
  type CatastrophicDeleteShell,
  type GitRead,
} from '@cindy/maker-core';

import { isShareCredentialCommand, isShareCredentialPath, shareCredentialGitReads } from '../credentials';
import { resolveExecutorShell } from './shell';
import { realPathOrAncestor, type ExecutorWorkspace } from './workspace';

export type ExecutorGateMode = 'full' | 'plan' | 'normal' | 'readonly';

export type ExecutorAction =
  | { kind: 'read'; path: string; scope?: 'tree'; exactFileApproval?: true }
  | { kind: 'write'; path: string }
  | {
    kind: 'exec';
    command: string;
    cwd: string;
    shell?: CatastrophicDeleteShell;
    program?: 'unfamiliar' | 'unverified';
    nested?: { commands: readonly string[]; shell: CatastrophicDeleteShell };
  }
  | { kind: 'fetch'; url: string };

export interface ExecutorGateDecision {
  ok: boolean;
  reason?: string;
  elevated?: boolean;
}

export const EXECUTOR_APPROVAL_TTL_MS = 2 * 60_000;
const MAX_APPROVALS = 256;

type PathAccess = 'read' | 'tree' | 'write';

function pathAccess(action: ExecutorAction): PathAccess | undefined {
  if (action.kind === 'read') return action.scope === 'tree' ? 'tree' : 'read';
  if (action.kind === 'write') return 'write';
  return undefined;
}

interface Approval {
  kind: 'path' | 'exec' | 'fetch';
  key: string;
  expiresAt: number;
  credential: boolean;
  catastrophic?: boolean;
  pathAccess?: PathAccess;
  oneShotAction?: ExecutorAction;
}

export function executorGateModeFor(
  permissionMode: string | null | undefined,
  planMode = false,
): ExecutorGateMode {
  if (planMode || permissionMode === 'plan') return 'plan';
  return permissionMode === 'bypassPermissions' ? 'full' : 'normal';
}

function pathKey(target: string): string {
  return path.resolve(target);
}

function execKey(command: string, cwd: string): string {
  return `${path.resolve(cwd)}\\0${command}`;
}

function fetchKey(url: string): string {
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
}

function approvalOf(action: ExecutorAction): { kind: Approval['kind']; key: string } {
  switch (action.kind) {
    case 'exec':
      return { kind: 'exec', key: execKey(action.command, action.cwd) };
    case 'fetch':
      return { kind: 'fetch', key: fetchKey(action.url) };
    default:
      return { kind: 'path', key: pathKey(action.path) };
  }
}

export interface ExecutorGateOptions {
  confirmCredentials?: boolean | (() => boolean);
  homeDir?: string;
  shell?: CatastrophicDeleteShell | (() => CatastrophicDeleteShell);
}

export class ExecutorGate {
  private mode: ExecutorGateMode;
  private approvals: Approval[] = [];
  private credentialExemptions: Approval[] = [];
  private credentialsAllowedForSession = false;

  constructor(
    private readonly workspace: ExecutorWorkspace,
    mode: ExecutorGateMode = 'normal',
    private readonly now: () => number = Date.now,
    private readonly options: ExecutorGateOptions = {},
  ) {
    this.mode = mode;
  }

  setMode(mode: ExecutorGateMode): void {
    if (this.mode === 'readonly' && mode !== 'readonly') return;
    this.credentialsAllowedForSession = false;
    this.credentialExemptions = [];
    this.approvals = this.approvals.filter((approval) => !approval.credential && !approval.catastrophic && !approval.oneShotAction);
    this.mode = mode;
  }

  allowCredentialsForSession(): void {
    if (this.confirmsCredentials()) this.credentialsAllowedForSession = true;
  }

  restoreCredentialsForSession(): void {
    this.credentialsAllowedForSession = true;
  }

  private confirmsCredentials(): boolean {
    const option = this.options.confirmCredentials;
    return typeof option === 'function' ? option() : option === true;
  }

  getMode(): ExecutorGateMode {
    return this.mode;
  }

  recordApproval(action: ExecutorAction): void {
    this.addApproval(action, this.isCredentialAction(action), {
      pathAccess: action.kind === 'read' && action.exactFileApproval ? 'read' : undefined,
    });
  }

  recordLocalConfirmation(action: ExecutorAction, credential: boolean, catastrophic = false): void {
    this.addApproval(action, credential, {
      ...(catastrophic ? { catastrophic: true } : {}),
      pathAccess: pathAccess(action),
      oneShotAction: action,
    });
  }

  private addApproval(
    action: ExecutorAction,
    credential: boolean,
    scope: Pick<Approval, 'catastrophic' | 'pathAccess' | 'oneShotAction'>,
  ): void {
    this.prune();
    this.approvals.push({
      ...approvalOf(action),
      expiresAt: this.now() + EXECUTOR_APPROVAL_TTL_MS,
      credential,
      ...scope,
    });
    if (this.approvals.length > MAX_APPROVALS) this.approvals.splice(0, this.approvals.length - MAX_APPROVALS);
  }

  recordCredentialExemption(action: ExecutorAction): void {
    if (!this.isCredentialAction(action)) return;
    this.prune();
    this.credentialExemptions.push({
      ...approvalOf(action),
      expiresAt: this.now() + EXECUTOR_APPROVAL_TTL_MS,
      credential: true,
      oneShotAction: action,
    });
    if (this.credentialExemptions.length > MAX_APPROVALS) {
      this.credentialExemptions.splice(0, this.credentialExemptions.length - MAX_APPROVALS);
    }
  }

  needsCredentialConsent(action: ExecutorAction): boolean {
    return !this.credentialsAllowedForSession && this.isCredentialAction(action);
  }

  private isCredentialAction(action: ExecutorAction): boolean {
    if (!this.confirmsCredentials()) return false;
    if (action.kind === 'fetch') return false;
    if (action.kind === 'exec') {
      return [action.command, ...(action.nested?.commands ?? [])].some((command) => isShareCredentialCommand(command, this.workspace.allRoots(), {
        cwd: action.cwd,
        platform: process.platform,
        resolveFilePath: (operand, cwd) => fs.realpathSync.native(this.workspace.resolve(operand, cwd)),
      }));
    }
    return isShareCredentialPath(path.resolve(action.path)) || isShareCredentialPath(realPathOrAncestor(action.path));
  }

  credentialGitReads(action: ExecutorAction): GitRead[] | null {
    if (!this.confirmsCredentials() || action.kind !== 'exec' || action.nested) return null;
    return shareCredentialGitReads(action.command, this.workspace.allRoots(), {
      cwd: action.cwd,
      platform: process.platform,
      resolveFilePath: (operand, cwd) => fs.realpathSync.native(this.workspace.resolve(operand, cwd)),
    });
  }

  private execShell(action: Extract<ExecutorAction, { kind: 'exec' }>): CatastrophicDeleteShell {
    if (action.shell) return action.shell;
    const option = this.options.shell;
    if (typeof option === 'function') return option();
    if (option) return option;
    return resolveExecutorShell().dialect === 'cmd' ? 'cmd' : 'posix';
  }

  catastrophicDeleteTarget(action: ExecutorAction): CatastrophicDeleteMatch | null {
    if (action.kind !== 'exec') return null;
    const find = (command: string, shell: CatastrophicDeleteShell) =>
      findCatastrophicDeleteTarget(command, this.workspace.allRoots(), {
        cwd: action.cwd,
        platform: process.platform,
        shell,
        ...(this.options.homeDir !== undefined ? { homeDir: this.options.homeDir } : {}),
      });
    const match = find(action.command, this.execShell(action));
    if (match || !action.nested) return match;
    for (const command of action.nested.commands) {
      const nestedMatch = find(command, action.nested.shell);
      if (nestedMatch) return nestedMatch;
    }
    return null;
  }

  authorize(action: ExecutorAction): ExecutorGateDecision {
    return this.evaluate(action, true);
  }

  wouldAllow(action: ExecutorAction, gitVerified = false): boolean {
    return this.evaluate(action, false, gitVerified).ok;
  }

  private evaluateReadOnly(action: ExecutorAction): ExecutorGateDecision {
    if (action.kind === 'fetch') {
      return this.requiresApproval(action)
        ? { ok: false, reason: this.deniedReason(action) }
        : { ok: true };
    }
    if (action.kind !== 'read') {
      return {
        ok: false,
        reason: 'This is a read-only project query on this computer: writes and commands are not allowed. '
          + 'Call cindy_request_worktree if the task needs an isolated checkout for edits, builds, local tests, local commands/scripts, local plugins, or local MCP servers.',
      };
    }
    if (this.workspace.isSensitive(action.path) || this.needsCredentialConsent(action)
      || !this.workspace.contains(action.path)) {
      return {
        ok: false,
        reason: 'This is a read-only project query on this computer: only authorized project files can be read, '
          + 'and sensitive files are not available in this mode.',
      };
    }
    return { ok: true };
  }

  private evaluate(action: ExecutorAction, take: boolean, gitVerified = false): ExecutorGateDecision {
    if (this.mode === 'readonly') return this.evaluateReadOnly(action);
    const catastrophicMatch = this.catastrophicDeleteTarget(action);
    const catastrophic = catastrophicMatch !== null;
    const credential = !gitVerified && this.needsCredentialConsent(action)
      && !(this.consumeCredentialExemption(action, take) && this.credentialGitReads(action) !== null);
    if (this.mode === 'full' && !credential && !catastrophic) return { ok: true, elevated: true };
    if (action.kind === 'fetch' && this.consume(action, false, take)) return { ok: true, elevated: true };
    if (!credential && !catastrophic && !this.requiresApproval(action)) return { ok: true };
    if (this.consume(action, credential, take, catastrophic)) return { ok: true, elevated: true };
    return { ok: false, reason: this.deniedReason(action, catastrophicMatch) };
  }

  private deniedReason(action: ExecutorAction, catastrophic: CatastrophicDeleteMatch | null = null): string {
    if (catastrophic) {
      return `Blocked recursive delete targeting protected path "${catastrophic.resolvedPath}" on the computer where the task runs. The user did not allow this command.`;
    }
    return action.kind === 'exec'
      ? 'The user did not allow this command on the computer where the task runs. No confirmation is waiting there now.'
      : action.kind === 'fetch'
        ? `The user did not allow fetching ${action.url} on the computer where the task runs. No confirmation is waiting there now.`
        : `The user did not allow access to ${action.path} on the computer where the task runs. No confirmation is waiting there now.`;
  }

  private requiresApproval(action: ExecutorAction): boolean {
    if (action.kind === 'fetch') {
      return reviewAction({ kind: 'network', target: action.url }, this.workspace.allRoots()) === 'prompt-each-time';
    }
    if (action.kind === 'exec') {
      const verdict = classifyShellCommand(action.command, this.workspace.allRoots(), {
        cwd: action.cwd,
        platform: process.platform,
      });
      if (verdict === 'prompt-each-time' || action.program === 'unverified') return true;
      return this.mode === 'plan' && (verdict !== 'auto-approve' || action.program === 'unfamiliar');
    }
    if (this.workspace.isSensitive(action.path)) return true;
    if (action.kind === 'write') {
      return this.mode === 'plan' || !this.workspace.contains(action.path);
    }
    return action.scope === 'tree' && !this.workspace.contains(action.path);
  }

  private consume(action: ExecutorAction, credential = false, take = true, catastrophic = false): boolean {
    this.prune();
    const { kind, key } = approvalOf(action);
    const index = this.approvals.findIndex((approval) => approval.kind === kind && approval.key === key
      && (!approval.oneShotAction || approval.oneShotAction === action)
      && (!approval.pathAccess || approval.pathAccess === pathAccess(action))
      && (!credential || approval.credential)
      && (!catastrophic || approval.catastrophic === true));
    if (index < 0) return false;
    if (take && (kind !== 'path' || this.approvals[index].oneShotAction)) this.approvals.splice(index, 1);
    return true;
  }

  private consumeCredentialExemption(action: ExecutorAction, take = true): boolean {
    this.prune();
    const { kind, key } = approvalOf(action);
    const index = this.credentialExemptions.findIndex((approval) => approval.oneShotAction === action
      && approval.kind === kind && approval.key === key);
    if (index < 0) return false;
    if (take) this.credentialExemptions.splice(index, 1);
    return true;
  }

  private prune(): void {
    const t = this.now();
    this.approvals = this.approvals.filter((approval) => approval.expiresAt > t);
    this.credentialExemptions = this.credentialExemptions.filter((approval) => approval.expiresAt > t);
  }
}
