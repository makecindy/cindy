/**
 * Filesystem boundary verification for ACP tool permission requests.
 *
 * Keeps external ACP harnesses aligned with Cindy's built-in engine boundaries:
 * - Outside `bypassPermissions` (Full access), routine auto-approval of
 *   write/delete/move requests outside the task working directory and current
 *   `writableDirs` (or targeting sensitive credential paths / read-only library
 *   roots / dangling symlinks) is never granted automatically.
 * - Read-only `/review` mode permits only `read` / `search` tool calls whose
 *   targets resolve inside the granted review read scope and do not touch
 *   sensitive credential paths or escape via globs/symlinks/hard links.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolveReviewReadPath,
  type ReviewReadGrant,
} from '../shared/review-read-scope.js';
import {
  isReviewSensitiveCredentialSelector,
  isSensitiveCredentialPath,
} from '../shared/sensitive-credential-paths.js';
import type { AcpToolCallFields } from './protocol.js';

const WRITE_TOOL_KINDS: ReadonlySet<string> = new Set(['edit', 'delete', 'move']);
const REVIEW_READ_TOOL_KINDS: ReadonlySet<string> = new Set(['read', 'search']);

const SINGLE_PATH_KEYS: ReadonlySet<string> = new Set([
  'path',
  'file_path',
  'filepath',
  'target_path',
  'targetpath',
  'target_file',
  'targetfile',
  'destination',
  'destination_path',
  'destinationpath',
  'dest',
  'dst',
  'new_path',
  'newpath',
  'old_path',
  'oldpath',
  'source',
  'source_path',
  'sourcepath',
  'src',
  'notebook_path',
  'notebookpath',
  'directory',
  'dir',
  'filename',
  'file',
  'cwd',
  'workdir',
  'root',
  'folder',
]);

const ARRAY_PATH_KEYS: ReadonlySet<string> = new Set([
  'paths',
  'files',
  'targets',
  'file_paths',
  'filepaths',
  'directories',
  'dirs',
]);

const MOVE_EXTRA_PATH_KEYS: ReadonlySet<string> = new Set(['from', 'to']);
const NESTED_EDIT_LIST_KEYS: ReadonlySet<string> = new Set(['edits', 'changes', 'operations']);
const SEARCH_SELECTOR_KEYS: ReadonlySet<string> = new Set([
  'glob',
  'include',
  'file_pattern',
  'filepattern',
  'file_glob',
  'fileglob',
  'filter',
]);
const SEARCH_SELECTOR_ARRAY_KEYS: ReadonlySet<string> = new Set(['globs', 'includes']);

const MAX_ANCESTOR_STEPS = 64;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isAcpWriteToolKind(kind: string | undefined): boolean {
  return typeof kind === 'string' && WRITE_TOOL_KINDS.has(kind);
}

export function isAcpPathInsideRoot(candidate: string, root: string): boolean {
  const compareRoot = process.platform === 'win32' ? root.toLowerCase() : root;
  const compareCandidate = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  const relative = path.relative(compareRoot, compareCandidate);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== '..' &&
      !path.isAbsolute(relative))
  );
}

export function normalizeAcpLocalPath(rawPath: string, cwd: string): string | null {
  const value = rawPath.trim();
  if (!value || value.includes('\0')) return null;
  if (path.isAbsolute(value)) return path.normalize(value);
  if (/^file:/i.test(value)) {
    try {
      return path.normalize(fileURLToPath(value));
    } catch {
      return null;
    }
  }
  // Refuse URL-like schemes instead of letting path.resolve turn them into misleading local paths.
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
  return path.resolve(cwd, value);
}

/**
 * Resolves the canonical filesystem target a write/delete/move would touch.
 * Existing paths resolve through `realpath`; missing paths walk up to the
 * nearest existing ancestor and fail closed on dangling/circular symlinks.
 */
export async function resolveAcpWriteTargetPath(candidate: string): Promise<string | null> {
  if (!candidate || candidate.includes('\0')) return null;
  try {
    return await fs.realpath(candidate);
  } catch {
    try {
      // Target exists lexically (for example a dangling symlink) yet failed realpath: fail closed.
      await fs.lstat(candidate);
      return null;
    } catch (lstatError) {
      const code = (lstatError as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
    }
    let dir = path.dirname(candidate);
    for (let i = 0; i < MAX_ANCESTOR_STEPS; i += 1) {
      try {
        const realDir = await fs.realpath(dir);
        return path.join(realDir, path.relative(dir, candidate));
      } catch {
        try {
          await fs.lstat(dir);
          return null;
        } catch (lstatError) {
          const code = (lstatError as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
        }
        const parent = path.dirname(dir);
        if (parent === dir) return null;
        dir = parent;
      }
    }
    return null;
  }
}

function collectPathsFromRecord(
  record: Record<string, unknown>,
  includeMoveKeys: boolean,
  paths: string[],
): boolean {
  let unverifiable = false;
  for (const [rawKey, value] of Object.entries(record)) {
    const key = rawKey.toLowerCase();
    const isMoveExtraKey = includeMoveKeys && MOVE_EXTRA_PATH_KEYS.has(key);
    if (SINGLE_PATH_KEYS.has(key) || isMoveExtraKey) {
      if (value === undefined || value === null) continue;
      if (typeof value === 'string') {
        const trimmed = value.trim();
        if (trimmed) paths.push(trimmed);
        else unverifiable = true;
      } else if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item === 'string' && item.trim()) paths.push(item.trim());
          else unverifiable = true;
        }
      } else if (!isMoveExtraKey) {
        unverifiable = true;
      }
      continue;
    }
    if (ARRAY_PATH_KEYS.has(key)) {
      if (value === undefined || value === null) continue;
      if (!Array.isArray(value)) {
        unverifiable = true;
        continue;
      }
      for (const item of value) {
        if (typeof item === 'string' && item.trim()) paths.push(item.trim());
        else unverifiable = true;
      }
      continue;
    }
    if (NESTED_EDIT_LIST_KEYS.has(key)) {
      if (!Array.isArray(value)) continue;
      for (const entry of value) {
        if (isPlainObject(entry)) {
          if (collectPathsFromRecord(entry, includeMoveKeys, paths)) unverifiable = true;
        }
      }
    }
  }
  return unverifiable;
}

export function extractAcpToolCallPaths(
  toolCall: Pick<AcpToolCallFields, 'kind' | 'locations' | 'rawInput'>,
): { paths: string[]; unverifiable: boolean } {
  const paths: string[] = [];
  let unverifiable = false;
  if (toolCall.locations) {
    for (const loc of toolCall.locations) {
      if (typeof loc.path === 'string' && loc.path.trim()) {
        paths.push(loc.path.trim());
      }
    }
  }
  if (toolCall.rawInput !== undefined) {
    if (!isPlainObject(toolCall.rawInput)) {
      unverifiable = true;
    } else if (collectPathsFromRecord(toolCall.rawInput, toolCall.kind === 'move', paths)) {
      unverifiable = true;
    }
  }
  return { paths: [...new Set(paths)], unverifiable };
}

/**
 * Verifies every target path of a write/delete/move tool call resolves inside
 * `cwd` or one of the currently granted `writableDirs`, excluding sensitive
 * credential paths and any read-only plugin library root.
 */
export async function isAcpWriteWithinAllowedDirs(
  toolCall: Pick<AcpToolCallFields, 'kind' | 'locations' | 'rawInput'>,
  cwd: string,
  writableDirs: readonly string[],
  libraryRoot?: string | null,
): Promise<boolean> {
  const { paths, unverifiable } = extractAcpToolCallPaths(toolCall);
  if (unverifiable || paths.length === 0) return false;

  const normalizedCwd = normalizeAcpLocalPath(cwd, cwd);
  if (!normalizedCwd) return false;
  const realCwd = await resolveAcpWriteTargetPath(normalizedCwd);
  if (!realCwd) return false;

  const allowedRoots: string[] = [realCwd];
  for (const dir of writableDirs) {
    const normalizedDir = normalizeAcpLocalPath(dir, cwd);
    if (!normalizedDir) continue;
    const realDir = await resolveAcpWriteTargetPath(normalizedDir);
    if (realDir) allowedRoots.push(realDir);
  }

  let realLibraryRoot: string | null = null;
  if (typeof libraryRoot === 'string' && libraryRoot.trim()) {
    const normalizedLib = normalizeAcpLocalPath(libraryRoot, cwd);
    if (normalizedLib) {
      realLibraryRoot = (await resolveAcpWriteTargetPath(normalizedLib)) ?? normalizedLib;
    }
  }

  for (const raw of paths) {
    if (isSensitiveCredentialPath(raw)) return false;
    const candidate = normalizeAcpLocalPath(raw, cwd);
    if (!candidate || isSensitiveCredentialPath(candidate)) return false;
    const resolved = await resolveAcpWriteTargetPath(candidate);
    if (!resolved || isSensitiveCredentialPath(resolved)) return false;
    if (realLibraryRoot && isAcpPathInsideRoot(resolved, realLibraryRoot)) return false;
    if (!allowedRoots.some((root) => isAcpPathInsideRoot(resolved, root))) return false;
  }
  return true;
}

function reviewGlobPatternEscapesScope(pattern: string): boolean {
  const value = pattern.trim();
  if (!value) return false;
  if (path.isAbsolute(value) || path.win32.isAbsolute(value)) return true;
  if (/[\\[\]]/.test(value) || value.includes('..')) return true;
  return /(^|[{(,|])(?:\/|[a-zA-Z]:\/)/.test(value);
}

function reviewFileSelectorIsAllowed(selector: unknown): selector is string {
  return (
    typeof selector === 'string' &&
    !reviewGlobPatternEscapesScope(selector) &&
    !isReviewSensitiveCredentialSelector(selector)
  );
}

function isFileFinderSearchTool(toolCall: Pick<AcpToolCallFields, 'name' | 'title'>): boolean {
  const label = `${toolCall.name ?? ''} ${toolCall.title ?? ''}`;
  if (/\b(grep|ripgrep|rg|grep_search|search_content)\b/i.test(label)) return false;
  return /\b(glob|find_by_name|find_files|find|ls|list_dir|list_files)\b/i.test(label);
}

/**
 * Mandatory read-only `/review` permission check for ACP tool calls.
 *
 * External ACP `permissionGate` runs only before tool execution and cannot inject
 * negative exclude globs or post-filter search hits returned by an external harness.
 * Therefore `/review` permits `read` / `search` only when every target resolves to a
 * concrete regular file inside `ReviewReadGrant[]` (never a directory-wide search or
 * implicit `cwd` scan that could leak credential files such as `private.key` / `.env`
 * or traverse escaping symlinks/hard links).
 */
export async function isAcpReviewToolCallAllowed(
  toolCall: Pick<AcpToolCallFields, 'kind' | 'name' | 'title' | 'locations' | 'rawInput'>,
  cwd: string,
  grants: readonly ReviewReadGrant[],
): Promise<boolean> {
  if (!toolCall.kind || !REVIEW_READ_TOOL_KINDS.has(toolCall.kind)) return false;
  const { paths, unverifiable } = extractAcpToolCallPaths(toolCall);
  if (unverifiable || paths.length === 0) return false;

  if (toolCall.kind === 'search' && isPlainObject(toolCall.rawInput)) {
    const fileFinder = isFileFinderSearchTool(toolCall);
    for (const [rawKey, value] of Object.entries(toolCall.rawInput)) {
      if (value === undefined || value === null) continue;
      const key = rawKey.toLowerCase();
      if (SEARCH_SELECTOR_KEYS.has(key)) {
        if (!reviewFileSelectorIsAllowed(value)) return false;
      } else if (SEARCH_SELECTOR_ARRAY_KEYS.has(key)) {
        if (!Array.isArray(value) || !value.every((entry) => reviewFileSelectorIsAllowed(entry))) {
          return false;
        }
      } else if (fileFinder && key === 'pattern') {
        if (!reviewFileSelectorIsAllowed(value)) return false;
      }
    }
  }

  for (const raw of paths) {
    const resolved = await resolveReviewReadPath(raw, cwd, grants);
    if (!resolved) return false;
    const stat = await fs.stat(resolved).catch(() => null);
    if (!stat || !stat.isFile()) return false;
  }
  return true;
}
