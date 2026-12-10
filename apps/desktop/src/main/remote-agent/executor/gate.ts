import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  classifyShellCommand,
  createSensitivePathMatcher,
  normalizeUserSensitivePathPatterns,
  reviewAction,
  type GitRead,
  type SensitivePathDirEntry,
  type SensitivePathDirListing,
  type SensitivePathFileSystem,
  type SensitivePathMatcher,
} from '@cindy/maker-core';

import { isShareCredentialCommand, isShareCredentialPath, shareCredentialGitReads } from '../credentials';
import { resolveExecutorShell, type ExecutorShellDialect } from './shell';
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

export type UserSensitivePathSourceResult =
  | readonly string[]
  | { patterns: readonly string[]; unreadable?: boolean; protectedPatterns?: readonly string[] };

interface UserSensitivePathState {
  patterns: readonly string[];
  unreadable: boolean;
  protectedPatterns: readonly string[];
}

export interface ExecutorGateOptions {
  confirmCredentials?: boolean | (() => boolean);
  userSensitivePaths?: () => UserSensitivePathSourceResult;
  shellDialect?: () => ExecutorShellDialect;
}

const MAX_READ_DIR_ENTRIES = 4097;

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException)?.code;
}

const MAX_GIT_TOP_LEVEL_HOPS = 128;

const LOCAL_FILE_SYSTEM: SensitivePathFileSystem = {
  gitTopLevel: (dir) => {
    let current = path.resolve(dir);
    for (let hop = 0; hop < MAX_GIT_TOP_LEVEL_HOPS; hop += 1) {
      if (fs.existsSync(path.join(current, '.git'))) return current;
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
    return null;
  },
  pathExists: (target) => fs.existsSync(target),
  isUnresolvedSymlink: (target) => {
    try {
      if (!fs.lstatSync(target).isSymbolicLink()) return false;
    } catch (error) {
      const code = errorCode(error);
      return code !== 'ENOENT' && code !== 'ENOTDIR';
    }
    try {
      fs.realpathSync.native(target);
      return false;
    } catch {
      return true;
    }
  },
  realPath: (target) => realPathOrAncestor(target),
  readDir: (dir): SensitivePathDirListing => {
    let handle: fs.Dir;
    try {
      handle = fs.opendirSync(dir);
    } catch (error) {
      const code = errorCode(error);
      return code === 'ENOTDIR' ? 'file' : code === 'ENOENT' ? 'missing' : 'unreadable';
    }
    try {
      const entries: SensitivePathDirEntry[] = [];
      while (entries.length < MAX_READ_DIR_ENTRIES) {
        const entry = handle.readSync();
        if (!entry) break;
        entries.push({ name: entry.name, isDirectory: entry.isDirectory(), isSymbolicLink: entry.isSymbolicLink() });
      }
      return entries;
    } catch {
      return 'unreadable';
    } finally {
      try {
        handle.closeSync();
      } catch (closeError) {
        void closeError;
      }
    }
  },
};

function windowsFolderVariables(): Record<string, string> {
  if (process.platform !== 'win32') return {};
  const out: Record<string, string> = {};
  for (const name of ['APPDATA', 'LOCALAPPDATA']) {
    const value = process.env[name];
    if (value && path.win32.isAbsolute(value)) out[name] = value;
  }
  return out;
}

export class ExecutorGate {
  private mode: ExecutorGateMode;
  private approvals: Approval[] = [];
  private credentialExemptions: Approval[] = [];
  private credentialsAllowedForSession = false;
  private userPathMatcher: { key: string; matcher: SensitivePathMatcher } | null = null;
  private commandTouchMemo = new WeakMap<ExecutorAction, { key: string; touches: boolean }>();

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

  private userSensitivePathState(): UserSensitivePathState {
    const raw = this.options.userSensitivePaths?.();
    if (!raw) return { patterns: [], unreadable: false, protectedPatterns: [] };
    if (Array.isArray(raw)) return { patterns: raw, unreadable: false, protectedPatterns: [] };
    const state = raw as { patterns: readonly string[]; unreadable?: boolean; protectedPatterns?: readonly string[] };
    return { patterns: state.patterns, unreadable: state.unreadable === true, protectedPatterns: state.protectedPatterns ?? [] };
  }

  private activeSensitivePathMatcher(state: UserSensitivePathState): { key: string; matcher: SensitivePathMatcher } | null {
    if (normalizeUserSensitivePathPatterns(state.patterns).length === 0) return null;
    const key = `${state.protectedPatterns.join('\0')}\0\0${state.patterns.join('\0')}`;
    if (this.userPathMatcher?.key === key) return this.userPathMatcher;
    this.userPathMatcher = {
      key,
      matcher: createSensitivePathMatcher(state.patterns, {
        homeDir: os.homedir(),
        realPath: realPathOrAncestor,
        platform: process.platform,
        protectedPatterns: state.protectedPatterns,
        knownVariables: windowsFolderVariables(),
      }),
    };
    return this.userPathMatcher;
  }

  private touchesUserSensitivePath(action: ExecutorAction): boolean {
    if (action.kind === 'fetch') return false;
    const state = this.userSensitivePathState();
    if (state.unreadable) return true;
    const active = this.activeSensitivePathMatcher(state);
    if (!active) return false;
    const { matcher, key: matcherKey } = active;
    if (action.kind !== 'exec') {
      return matcher.matchesUserPath(path.resolve(action.path), LOCAL_FILE_SYSTEM)
        || matcher.matchesUserPath(realPathOrAncestor(action.path), LOCAL_FILE_SYSTEM);
    }
    const dialect = this.options.shellDialect?.() ?? resolveExecutorShell().dialect;
    const key = `${dialect}\0${matcherKey}`;
    const memo = this.commandTouchMemo.get(action);
    if (memo?.key === key) return memo.touches;
    const touches = matcher.commandTouchesUserPath(action.command, action.cwd, LOCAL_FILE_SYSTEM, { dialect });
    this.commandTouchMemo.set(action, { key, touches });
    return touches;
  }

  treeSearchSkipper(root: string, confirm: boolean): ((file: string) => boolean) | undefined {
    const rootAction: ExecutorAction = { kind: 'read', path: root };
    const credentialSkip = confirm && !this.needsCredentialConsent(rootAction)
      ? (file: string) => this.needsCredentialConsent({ kind: 'read', path: file })
      : undefined;
    const state = this.userSensitivePathState();
    const hasRules = state.unreadable || normalizeUserSensitivePathPatterns(state.patterns).length > 0;
    if (!hasRules || this.mode === 'full' || this.touchesUserSensitivePath(rootAction)) return credentialSkip;
    return (file) => credentialSkip?.(file) === true
      || (this.touchesUserSensitivePath({ kind: 'read', path: file }) && !this.wouldAllow({ kind: 'read', path: file }));
  }

  needsCredentialConsent(action: ExecutorAction): boolean {
    return !this.credentialsAllowedForSession && this.isCredentialAction(action);
  }

  private isCredentialAction(action: ExecutorAction): boolean {
    if (!this.confirmsCredentials()) return false;
    if (action.kind === 'fetch') return false;
    if (this.touchesUserSensitivePath(action)) return true;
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
    if (!this.confirmsCredentials() || action.kind !== 'exec' || this.touchesUserSensitivePath(action)) return null;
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
    if (this.touchesUserSensitivePath(action)) return true;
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
