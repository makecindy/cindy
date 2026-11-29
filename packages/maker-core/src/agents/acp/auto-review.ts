/**
 * ACP tool-call classification and normalization for Cindy Auto-Review and MCP approval policy.
 *
 * Keeps external ACP harnesses aligned with Claude Code, Codex, and Pi:
 * - Mounted Cindy MCP tools are matched strictly by delimited server prefix (longest match wins),
 *   never by ambiguous single-underscore prefixes that an unmounted server could spoof.
 * - Native ACP tool calls (`execute`, `edit`, `delete`, `move`, `read`, `search`, `fetch`, `other`)
 *   translate into normalized `ReviewableAction` values with realpath verification for local writes
 *   and credential-path detection for reads/searches.
 */

import { isSensitiveCredentialPath, type ReviewableAction } from '../shared/auto-review.js';
import { toolAutoReviewAction } from '../shared/auto-review-decision.js';
import { asNonEmptyString, asRecord, type AcpToolCallFields } from './protocol.js';
import {
  extractAcpToolCallPaths,
  isAcpPathInsideRoot,
  normalizeAcpLocalPath,
  resolveAcpWriteTargetPath,
} from './sandbox.js';
import { acpToolDisplayName } from './translator.js';

export interface ResolvedAcpMcpApprovalTarget {
  serverName: string;
  toolName: string;
}

const MAX_CREDENTIAL_SCAN_DEPTH = 8;
const FETCH_TARGET_KEYS = [
  'url',
  'uri',
  'href',
  'target',
  'query',
  'q',
  'search_query',
  'searchQuery',
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Resolves an ACP tool call to a mounted Cindy MCP server for approval policy lookup.
 *
 * Strictly checks `toolCall.name` when present (falling back to `toolCall.title` only when
 * `name` is absent), and matches only unambiguously delimited formats (`mcp__<server>__<tool>`,
 * `mcp:<server>:<tool>`, and `<server>___<tool>`) against `acceptedMcpServers` (longest first).
 * Single-underscore `mcp_<server>_<tool>` is intentionally excluded here because an unmounted
 * server named `cindy_browser_evil` would collide with trusted `cindy_browser`.
 */
export function resolveAcpMcpApprovalTarget(
  toolCall: Pick<AcpToolCallFields, 'name' | 'title'>,
  acceptedMcpServers: readonly string[],
): ResolvedAcpMcpApprovalTarget | null {
  if (acceptedMcpServers.length === 0) return null;
  const candidate = asNonEmptyString(toolCall.name) ?? asNonEmptyString(toolCall.title);
  if (!candidate) return null;

  const sortedServers = [...new Set(acceptedMcpServers.filter((s) => typeof s === 'string' && s.length > 0))]
    .sort((a, b) => b.length - a.length);

  if (candidate.startsWith('mcp__')) {
    const rest = candidate.slice(5);
    for (const server of sortedServers) {
      const prefix = `${server}__`;
      if (rest.startsWith(prefix) && rest.length > prefix.length) {
        return { serverName: server, toolName: rest.slice(prefix.length) };
      }
    }
    return null;
  }

  if (candidate.startsWith('mcp:')) {
    const rest = candidate.slice(4);
    for (const server of sortedServers) {
      const prefix = `${server}:`;
      if (rest.startsWith(prefix) && rest.length > prefix.length) {
        return { serverName: server, toolName: rest.slice(prefix.length) };
      }
    }
    return null;
  }

  for (const server of sortedServers) {
    const prefix = `${server}___`;
    if (candidate.startsWith(prefix) && candidate.length > prefix.length) {
      return { serverName: server, toolName: candidate.slice(prefix.length) };
    }
  }

  return null;
}

function findCredentialLeaf(value: unknown, depth = 0): string | undefined {
  if (depth > MAX_CREDENTIAL_SCAN_DEPTH || value === null || value === undefined) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed && isSensitiveCredentialPath(trimmed) ? trimmed : undefined;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const hit = findCredentialLeaf(entry, depth + 1);
      if (hit) return hit;
    }
    return undefined;
  }
  if (isPlainObject(value)) {
    for (const entry of Object.values(value)) {
      const hit = findCredentialLeaf(entry, depth + 1);
      if (hit) return hit;
    }
  }
  return undefined;
}

export interface NormalizeAcpToolCallContext {
  toolCall: AcpToolCallFields;
  mcpTarget: ResolvedAcpMcpApprovalTarget | null;
  reviewInput: unknown;
  cwd: string;
  workspaceRoots: readonly string[];
  writableRoots: readonly string[];
  libraryRoot?: string | null;
  deviceHosted: boolean;
}

/**
 * Translates an ACP `session/request_permission` tool call into a Cindy `ReviewableAction`.
 */
export async function normalizeAcpToolCallForAutoReview(
  ctx: NormalizeAcpToolCallContext,
): Promise<ReviewableAction> {
  const { toolCall, mcpTarget, reviewInput, cwd, workspaceRoots, writableRoots, libraryRoot, deviceHosted } = ctx;

  if (mcpTarget) {
    return toolAutoReviewAction(`mcp__${mcpTarget.serverName}__${mcpTarget.toolName}`, reviewInput);
  }

  const rawInput = toolCall.rawInput;
  const inputRecord = isPlainObject(rawInput) ? rawInput : null;
  const displayName = toolCall.name ?? acpToolDisplayName(toolCall);

  if (toolCall.kind === 'execute') {
    const commandValue = inputRecord
      ? (typeof inputRecord.command === 'string'
          ? inputRecord.command
          : typeof inputRecord.cmd === 'string'
            ? inputRecord.cmd
            : undefined)
      : undefined;
    if (commandValue !== undefined) {
      const hasCwdField = inputRecord !== null && ('cwd' in inputRecord || 'workdir' in inputRecord);
      const rawCwd = inputRecord?.cwd ?? inputRecord?.workdir;
      let execCwd: string | undefined;
      let cwdUnknown = false;
      if (hasCwdField && rawCwd !== undefined && rawCwd !== null) {
        if (typeof rawCwd === 'string' && rawCwd.trim().length > 0) {
          execCwd = rawCwd.trim();
        } else {
          cwdUnknown = true;
        }
      }
      return {
        kind: 'exec',
        command: commandValue,
        ...(execCwd ? { cwd: execCwd } : {}),
        ...(cwdUnknown ? { cwdUnknown: true } : {}),
        destructivePathResolution: deviceHosted ? 'unavailable' : 'host',
      };
    }
    if (inputRecord && Object.keys(inputRecord).length > 0) {
      return toolAutoReviewAction(
        displayName,
        rawInput,
        toolCall.title && toolCall.title !== displayName ? toolCall.title : undefined,
      );
    }
    return {
      kind: 'exec',
      command: '',
      destructivePathResolution: deviceHosted ? 'unavailable' : 'host',
    };
  }

  if (toolCall.kind === 'edit' || toolCall.kind === 'delete' || toolCall.kind === 'move') {
    const { paths, unverifiable } = extractAcpToolCallPaths(toolCall);
    if (unverifiable || paths.length === 0) {
      return { kind: 'file-write', path: undefined };
    }
    if (toolCall.kind === 'edit' && paths.length === 1) {
      const targetPath = paths[0]!;
      if (deviceHosted) {
        return { kind: 'file-write', path: targetPath };
      }
      const normalizedTarget = normalizeAcpLocalPath(targetPath, cwd);
      let resolvedPath = normalizedTarget ? await resolveAcpWriteTargetPath(normalizedTarget) : null;
      const resolvedRoots: string[] = [];
      let primaryResolved = false;
      for (let i = 0; i < writableRoots.length; i += 1) {
        const normalizedRoot = normalizeAcpLocalPath(writableRoots[i]!, cwd);
        const resolvedRoot = normalizedRoot ? await resolveAcpWriteTargetPath(normalizedRoot) : null;
        if (i === 0) {
          if (!resolvedRoot) break;
          primaryResolved = true;
        }
        if (resolvedRoot) resolvedRoots.push(resolvedRoot);
      }
      if (resolvedPath && typeof libraryRoot === 'string' && libraryRoot.trim()) {
        const normalizedLib = normalizeAcpLocalPath(libraryRoot, cwd);
        const realLib = normalizedLib ? ((await resolveAcpWriteTargetPath(normalizedLib)) ?? normalizedLib) : null;
        if (realLib && isAcpPathInsideRoot(resolvedPath, realLib)) {
          // Never statically auto-approve writes inside the read-only plugin library root.
          resolvedPath = null;
        }
      }
      return {
        kind: 'file-write',
        path: targetPath,
        resolvedPath,
        resolvedWritableRoots: primaryResolved ? resolvedRoots : null,
      };
    }
    if (toolCall.kind === 'edit') {
      // Multi-file edit: expose all concrete paths without bloating review payloads with file bodies.
      return {
        kind: 'other',
        description: JSON.stringify({ toolName: displayName, kind: 'edit', paths }),
      };
    }
    return toolAutoReviewAction(displayName, rawInput, undefined, { kind: toolCall.kind, paths });
  }

  if (toolCall.kind === 'read' || toolCall.kind === 'search') {
    const scope = toolCall.kind === 'search' ? 'tree' : 'file';
    const credentialLeaf = findCredentialLeaf(rawInput);
    if (credentialLeaf) {
      return { kind: 'read', path: credentialLeaf, scope };
    }
    const { paths } = extractAcpToolCallPaths(toolCall);
    const normalizedRoots = workspaceRoots
      .map((root) => normalizeAcpLocalPath(root, cwd))
      .filter((root): root is string => root !== null);
    let outsidePath: string | undefined;
    for (const rawPath of paths) {
      if (isSensitiveCredentialPath(rawPath)) {
        return { kind: 'read', path: rawPath, scope };
      }
      const normalized = normalizeAcpLocalPath(rawPath, cwd);
      if (normalized && isSensitiveCredentialPath(normalized)) {
        return { kind: 'read', path: normalized, scope };
      }
      if (!deviceHosted && normalized) {
        const resolved = await resolveAcpWriteTargetPath(normalized);
        if (resolved && isSensitiveCredentialPath(resolved)) {
          return { kind: 'read', path: resolved, scope };
        }
      }
      if (
        outsidePath === undefined
        && normalized
        && normalizedRoots.length > 0
        && !normalizedRoots.some((root) => isAcpPathInsideRoot(normalized, root))
      ) {
        outsidePath = rawPath;
      }
    }
    return {
      kind: 'read',
      ...(outsidePath !== undefined ? { path: outsidePath } : paths[0] ? { path: paths[0] } : {}),
      scope,
    };
  }

  if (toolCall.kind === 'fetch') {
    const record = asRecord(rawInput);
    let target: string | undefined;
    for (const key of FETCH_TARGET_KEYS) {
      const value = asNonEmptyString(record[key]);
      if (value) {
        target = value;
        break;
      }
    }
    const operation = asNonEmptyString(toolCall.name) ?? asNonEmptyString(toolCall.title);
    if (target) {
      return {
        kind: 'network',
        target,
        ...(operation ? { operation } : {}),
        // Keep the destination separate for deterministic SSRF checks while giving
        // the reviewer the method, headers, and body of the actual ACP request.
        ...(rawInput !== undefined ? { request: JSON.stringify(rawInput) } : {}),
      };
    }
    if (inputRecord && Object.keys(inputRecord).length > 0) {
      return toolAutoReviewAction(
        displayName,
        rawInput,
        toolCall.title && toolCall.title !== displayName ? toolCall.title : undefined,
      );
    }
    return {
      kind: 'network',
      target: undefined,
      ...(operation ? { operation } : {}),
    };
  }

  if (!asNonEmptyString(toolCall.name) && !asNonEmptyString(toolCall.title) && (rawInput === undefined || rawInput === null)) {
    return { kind: 'other', description: undefined };
  }

  return toolAutoReviewAction(
    displayName,
    rawInput,
    toolCall.title && toolCall.name && toolCall.title !== toolCall.name ? toolCall.title : undefined,
  );
}
