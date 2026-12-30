import {
  isSensitiveCredentialPath,
  reviewAction,
  type ReviewableAction,
  type ReviewVerdict,
} from '../shared/auto-review.js';
import { powerShellReviewCommand } from '../shared/powershell-review-command.js';
import { CINDY_SUBAGENT_TOOL_NAME } from './cindy-subagent-source.js';

export type PiAutoReviewVerdict = ReviewVerdict;

export interface PiAutoReviewContext {
  toolName: string;
  input: Record<string, unknown>;
  resolvedCredentialPaths?: readonly string[] | null;
  workspaceRoots: string[];
  readRoots?: string[];
  writableRoots?: string[];
}

function describeOtherTool(toolName: string, input: Record<string, unknown>): string {
  try {
    return JSON.stringify({ toolName, input });
  } catch {
    return JSON.stringify({ toolName });
  }
}

const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(['read', 'grep', 'find', 'ls']);

const FILE_WRITE_TOOLS: ReadonlySet<string> = new Set(['write', 'edit']);

const SHELL_TOOLS: ReadonlySet<string> = new Set(['bash', 'powershell']);

function stringField(input: Record<string, unknown>, key: string): string | undefined {
  const v = input[key];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function findCredentialLeaf(input: unknown, depth = 0): string | undefined {
  if (depth > 6 || input == null) return undefined;
  if (typeof input === 'string') return isSensitiveCredentialPath(input) ? input : undefined;
  if (Array.isArray(input)) {
    for (const v of input) {
      const hit = findCredentialLeaf(v, depth + 1);
      if (hit) return hit;
    }
    return undefined;
  }
  if (typeof input === 'object') {
    for (const v of Object.values(input as Record<string, unknown>)) {
      const hit = findCredentialLeaf(v, depth + 1);
      if (hit) return hit;
    }
  }
  return undefined;
}

function canonicalCredentialEvidenceAction(
  ctx: PiAutoReviewContext,
): ReviewableAction | undefined {
  const { toolName, input, resolvedCredentialPaths } = ctx;
  if (resolvedCredentialPaths !== null && !resolvedCredentialPaths?.length) return undefined;
  return {
    kind: 'other',
    description: JSON.stringify({ toolName, input, resolvedCredentialPaths,
      credentialEvidenceStatus: resolvedCredentialPaths === null ? 'unverifiable'
        : findCredentialLeaf(resolvedCredentialPaths) ? 'credential-paths' : 'host-policy-mismatch',
    }),
    requireConsent: true,
  };
}

export function normalizePiToolForAutoReview(ctx: PiAutoReviewContext): ReviewableAction {
  const { toolName, input } = ctx;

  if (toolName === CINDY_SUBAGENT_TOOL_NAME) {
    return { kind: 'session-state' };
  }
  if (READ_ONLY_TOOLS.has(toolName)) {
    const evidenceAction = canonicalCredentialEvidenceAction(ctx);
    if (evidenceAction) return evidenceAction;
    const credentialHit = findCredentialLeaf(input);
    return { kind: 'read', path: credentialHit ?? stringField(input, 'path') };
  }
  if (FILE_WRITE_TOOLS.has(toolName)) {
    return { kind: 'file-write', path: stringField(input, 'path') };
  }
  if (SHELL_TOOLS.has(toolName)) {
    const evidenceAction = canonicalCredentialEvidenceAction(ctx);
    if (evidenceAction) return evidenceAction;
    const command = stringField(input, 'command') ?? '';
    return {
      kind: 'exec',
      command: toolName === 'powershell' ? powerShellReviewCommand(command) : command,
    };
  }
  return { kind: 'other', description: describeOtherTool(toolName, input) };
}

export function classifyPiToolForAutoReview(ctx: PiAutoReviewContext): PiAutoReviewVerdict {
  return reviewAction(
    normalizePiToolForAutoReview(ctx),
    ctx.readRoots ?? ctx.workspaceRoots,
    { writableRoots: ctx.writableRoots ?? ctx.workspaceRoots },
  );
}
