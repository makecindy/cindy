import fs from 'node:fs';
import path from 'node:path';

import { classifyShellCommand, reviewAction, type GitRead } from '@cindy/maker-core';

import { isShareCredentialCommand, isShareCredentialPath, shareCredentialGitReads } from '../credentials';
import { realPathOrAncestor, type ExecutorWorkspace } from './workspace';

export type ExecutorGateMode = 'full' | 'plan' | 'normal';

export type ExecutorAction =
  | { kind: 'read'; path: string; scope?: 'tree'; exactFileApproval?: true }
  | { kind: 'write'; path: string }
  | { kind: 'exec'; command: string; cwd: string }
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
    this.credentialsAllowedForSession = false;
    this.credentialExemptions = [];
    this.approvals = this.approvals.filter((approval) => !approval.credential && !approval.oneShotAction);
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

  recordLocalConfirmation(action: ExecutorAction, credential: boolean): void {
    this.addApproval(action, credential, { pathAccess: pathAccess(action), oneShotAction: action });
  }

  private addApproval(
    action: ExecutorAction,
    credential: boolean,
    scope: Pick<Approval, 'pathAccess' | 'oneShotAction'>,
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
      return isShareCredentialCommand(action.command, this.workspace.allRoots(), {
        cwd: action.cwd,
        platform: process.platform,
        resolveFilePath: (operand, cwd) => fs.realpathSync.native(this.workspace.resolve(operand, cwd)),
      });
    }
    return isShareCredentialPath(path.resolve(action.path)) || isShareCredentialPath(realPathOrAncestor(action.path));
  }

  credentialGitReads(action: ExecutorAction): GitRead[] | null {
    if (!this.confirmsCredentials() || action.kind !== 'exec') return null;
    return shareCredentialGitReads(action.command, this.workspace.allRoots(), {
      cwd: action.cwd,
      platform: process.platform,
      resolveFilePath: (operand, cwd) => fs.realpathSync.native(this.workspace.resolve(operand, cwd)),
    });
  }

  authorize(action: ExecutorAction): ExecutorGateDecision {
    return this.evaluate(action, true);
  }

  wouldAllow(action: ExecutorAction, gitVerified = false): boolean {
    return this.evaluate(action, false, gitVerified).ok;
  }

  private evaluate(action: ExecutorAction, take: boolean, gitVerified = false): ExecutorGateDecision {
    const credential = !gitVerified && this.needsCredentialConsent(action)
      && !(this.consumeCredentialExemption(action, take) && this.credentialGitReads(action) !== null);
    if (this.mode === 'full' && !credential) return { ok: true, elevated: true };
    if (action.kind === 'fetch' && this.consume(action, false, take)) return { ok: true, elevated: true };
    if (!credential && !this.requiresApproval(action)) return { ok: true };
    if (this.consume(action, credential, take)) return { ok: true, elevated: true };
    return { ok: false, reason: this.deniedReason(action) };
  }

  private deniedReason(action: ExecutorAction): string {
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
      if (verdict === 'prompt-each-time') return true;
      return this.mode === 'plan' && verdict !== 'auto-approve';
    }
    if (this.workspace.isSensitive(action.path)) return true;
    if (action.kind === 'write') {
      return this.mode === 'plan' || !this.workspace.contains(action.path);
    }
    return action.scope === 'tree' && !this.workspace.contains(action.path);
  }

  private consume(action: ExecutorAction, credential = false, take = true): boolean {
    this.prune();
    const { kind, key } = approvalOf(action);
    const index = this.approvals.findIndex((approval) => approval.kind === kind && approval.key === key
      && (!approval.oneShotAction || approval.oneShotAction === action)
      && (!approval.pathAccess || approval.pathAccess === pathAccess(action))
      && (!credential || approval.credential));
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
