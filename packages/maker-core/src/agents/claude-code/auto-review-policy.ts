import { createHash, randomBytes } from 'node:crypto';

import {
  reviewAction,
  isSensitiveCredentialPath,
  type ReviewableAction,
  type ReviewVerdict,
} from '../shared/auto-review.js';

export type BuiltinAutoReviewVerdict = ReviewVerdict;

export interface BuiltinAutoReviewContext {
  toolName: string;
  input: unknown;
  workspaceRoots: string[];
  writableRoots?: string[];
  platform?: NodeJS.Platform;
}

const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'Read', 'Glob', 'Grep', 'LS', 'NotebookRead',
]);

const SAFE_STATEFUL_TOOLS: ReadonlySet<string> = new Set([
  'TodoWrite', 'BashOutput', 'KillShell', 'KillBash', 'Task',
]);

const FILE_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'Write', 'Edit', 'MultiEdit', 'NotebookEdit',
]);

function powerShellExecCommand(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) return '';
  return looksLikePowerShellInvocation(trimmed)
    ? trimmed
    : `pwsh -Command ${quoteAsSingleShellToken(trimmed)}`;
}

function quoteAsSingleShellToken(text: string): string {
  return `'${text.replaceAll("'", `'"'"'`)}'`;
}

function looksLikePowerShellInvocation(command: string): boolean {
  const withoutOperator = command.replace(/^(?:&{1,2}|\.(?=[\s'"]))\s*/, '');
  const target = leadingShellToken(withoutOperator);
  return target !== null && isPowerShellExecutable(target.value);
}

function leadingShellToken(text: string): { value: string; length: number } | null {
  const quote = text[0];
  if (quote === '"' || quote === "'") {
    for (let i = 1; i < text.length; i++) {
      if (text[i] !== quote) continue;
      if (text[i + 1] === quote) { i++; continue; }
      return { value: text.slice(1, i).replaceAll(quote + quote, quote), length: i + 1 };
    }
    return null;
  }
  const match = /^\S+/.exec(text);
  return match ? { value: match[0], length: match[0].length } : null;
}

function isPowerShellExecutable(token: string): boolean {
  const base = token.split(/[\\/]/).pop() ?? '';
  const stem = base.replace(/\.exe$/i, '').toLowerCase();
  return stem === 'pwsh' || stem === 'powershell';
}

function extractFilePath(toolName: string, input: unknown): string | undefined {
  const obj = input as Record<string, unknown> | null;
  if (!obj) return undefined;
  const key = toolName === 'NotebookEdit' ? 'notebook_path' : 'file_path';
  const v = obj[key];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function extractCommand(input: unknown): string {
  const c = (input as { command?: unknown } | null)?.command;
  return typeof c === 'string' ? c : '';
}

function extractReadPath(toolName: string, input: unknown): string | undefined {
  const obj = input as Record<string, unknown> | null;
  if (!obj) return undefined;
  const primaryKey = toolName === 'Read' ? 'file_path' : toolName === 'NotebookRead' ? 'notebook_path' : 'path';
  const candidates: string[] = [];
  const push = (v: unknown): void => {
    if (typeof v === 'string' && v.length > 0) candidates.push(v);
  };
  push(obj[primaryKey]);
  if (toolName === 'Grep') push(obj.glob);
  if (toolName === 'Glob') push(obj.pattern);
  return candidates.find((c) => isSensitiveCredentialPath(c)) ?? candidates[0];
}

function extractNetworkTarget(toolName: string, input: unknown): string | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const obj = input as Record<string, unknown>;
  const key = toolName === 'WebFetch' ? 'url' : 'query';
  const value = obj[key];
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function classifyBuiltinToolForAutoReview(
  ctx: BuiltinAutoReviewContext,
): BuiltinAutoReviewVerdict {
  const action = normalizeBuiltinToolForAutoReview(ctx.toolName, ctx.input);
  const opts = ctx.platform || ctx.writableRoots
    ? { platform: ctx.platform, writableRoots: ctx.writableRoots }
    : undefined;
  return reviewAction(action, ctx.workspaceRoots, opts);
}

export function normalizeBuiltinToolForAutoReview(
  toolName: string,
  input: unknown,
): ReviewableAction {
  if (READ_ONLY_TOOLS.has(toolName)) {
    const scope: 'file' | 'tree' = toolName === 'Read' || toolName === 'NotebookRead' ? 'file' : 'tree';
    return {
      kind: 'read',
      path: extractReadPath(toolName, input),
      scope,
      requireWorkspaceBoundary: true,
    };
  }
  if (SAFE_STATEFUL_TOOLS.has(toolName)) return { kind: 'session-state' };
  if (FILE_WRITE_TOOLS.has(toolName)) {
    return { kind: 'file-write', path: extractFilePath(toolName, input) };
  }
  if (toolName === 'Bash') {
    return { kind: 'exec', command: extractCommand(input) };
  }
  if (toolName === 'PowerShell') {
    return { kind: 'exec', command: powerShellExecCommand(extractCommand(input)) };
  }
  if (toolName === 'WebFetch' || toolName === 'WebSearch') {
    return {
      kind: 'network',
      operation: toolName,
      target: extractNetworkTarget(toolName, input),
    };
  }
  return {
    kind: 'other',
    description: describeUnknownTool(toolName, input),
    requireConsent: true,
  };
}

function describeUnknownTool(toolName: string, input: unknown): string {
  const shape = describeInputShape(input);
  return `Claude Code built-in tool "${toolName}" (not individually classified by Cindy). `
    + `Arguments withheld; structure only: ${shape}`;
}

function describeInputShape(input: unknown): string {
  if (input === null || input === undefined) return 'none';
  if (typeof input !== 'object' || Array.isArray(input)) {
    return `${Array.isArray(input) ? 'array' : typeof input}#${contentFingerprint(input)}`;
  }
  const entries = Object.entries(input as Record<string, unknown>)
    .map(([key, value]) => `${key}:${valueShape(value)}`)
    .sort();
  const shape = entries.length > 0 ? `{${entries.join(', ')}}` : '{}';
  return `${shape}#${contentFingerprint(input)}`;
}

function valueShape(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `array(${value.length})`;
  switch (typeof value) {
    case 'string': return `string(${value.length})`;
    case 'object': return `object(${Object.keys(value as object).length})`;
    default: return typeof value;
  }
}

function contentFingerprint(value: unknown): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(canonicalize(value, new Set())) ?? String(value);
  } catch {
    return 'unserializable';
  }
  return createHash('sha256')
    .update(FINGERPRINT_SALT)
    .update(serialized, 'utf8')
    .digest('hex')
    .slice(0, 32);
}

const FINGERPRINT_SALT = randomBytes(16);

function canonicalize(value: unknown, seen: Set<object>): unknown {
  if (value === null || typeof value !== 'object') return value;
  const obj = value as object;
  if (seen.has(obj)) return '[circular]';
  seen.add(obj);
  try {
    if (Array.isArray(value)) return value.map((item) => canonicalize(item, seen));
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalize((value as Record<string, unknown>)[key], seen);
    }
    return out;
  } finally {
    seen.delete(obj);
  }
}
