import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  parseDiffGit,
  readQuotedGitPathToken,
  unquoteGitPathToken,
} from '../git-review/diffParser.js';
import { createLogger, maskPath } from '../logger.js';

interface HeaderLine {
  line: string;
  eol: string;
}

export interface GitRootProbeResult {
  relative: string | null;
  failed: boolean;
}

export interface CodexTurnDiffPathFs {
  realpathSyncNative?: (targetPath: string) => string;
  statSync?: (targetPath: string) => { isDirectory(): boolean; isFile(): boolean };
}

const log = createLogger('turn-change-set');
const DIAGNOSTIC_THROTTLE_MS = 60_000;
const MAX_THROTTLED_DIAGNOSTIC_KEYS = 128;
const REALPATH_EXEMPT_CODES = new Set(['ENOENT']);
const STAT_GIT_MARKER_EXEMPT_CODES = new Set(['ENOENT', 'ENOTDIR']);
const lastDiagnosticAtByKey = new Map<string, number>();

export function resetCodexTurnDiffRebaseDiagnosticsForTest(): void {
  lastDiagnosticAtByKey.clear();
}

function controlledDiagnosticCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'UNKNOWN';
}

function recordUnexpectedPathDiagnostic(
  operation: 'codex_turn_diff.realpath' | 'codex_turn_diff.stat_git_marker',
  targetPath: string,
  error: unknown,
  exemptCodes: ReadonlySet<string>,
): boolean {
  const code = controlledDiagnosticCode(error);
  if (exemptCodes.has(code)) return false;
  const masked = maskPath(targetPath);
  const key = `${operation}:${masked}:${code}`;
  const now = Date.now();
  const last = lastDiagnosticAtByKey.get(key);
  if (last === undefined || now - last >= DIAGNOSTIC_THROTTLE_MS) {
    if (lastDiagnosticAtByKey.size >= MAX_THROTTLED_DIAGNOSTIC_KEYS) {
      const oldest = lastDiagnosticAtByKey.keys().next().value;
      if (oldest !== undefined) lastDiagnosticAtByKey.delete(oldest);
    }
    lastDiagnosticAtByKey.set(key, now);
    log.warn('turn change-set path resolution degraded', {
      operation,
      code,
      path: masked,
    });
  }
  return true;
}

function resolveRealPathBestEffort(
  targetPath: string,
  fsOps?: CodexTurnDiffPathFs,
): { path: string; errorCode: string | null } {
  const lexical = path.resolve(targetPath);
  const resolveRealpath = fsOps?.realpathSyncNative ?? realpathSync.native;
  try {
    return { path: resolveRealpath(lexical), errorCode: null };
  } catch (error) {
    const failed = recordUnexpectedPathDiagnostic(
      'codex_turn_diff.realpath',
      lexical,
      error,
      REALPATH_EXEMPT_CODES,
    );
    return { path: lexical, errorCode: failed ? controlledDiagnosticCode(error) : null };
  }
}

export function probeCwdRelativeToGitRoot(
  cwd: string,
  fsOps?: CodexTurnDiffPathFs,
): GitRootProbeResult {
  if (!cwd) return { relative: null, failed: false };
  const resolved = resolveRealPathBestEffort(cwd, fsOps);
  const readStat = fsOps?.statSync ?? statSync;
  let current = resolved.path;
  let failed = resolved.errorCode !== null;
  for (;;) {
    const dotGit = path.join(current, '.git');
    try {
      const stat = readStat(dotGit);
      if (stat.isDirectory() || stat.isFile()) {
        const relative = path.relative(current, resolved.path);
        if (!relative) return { relative: null, failed };
        if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
          return { relative: null, failed };
        }
        return { relative: relative.split(path.sep).join('/'), failed };
      }
    } catch (error) {
      const sameRootFailure = current === resolved.path
        && resolved.errorCode !== null
        && controlledDiagnosticCode(error) === resolved.errorCode;
      if (!sameRootFailure && recordUnexpectedPathDiagnostic(
        'codex_turn_diff.stat_git_marker',
        dotGit,
        error,
        STAT_GIT_MARKER_EXEMPT_CODES,
      )) {
        failed = true;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return { relative: null, failed };
    current = parent;
  }
}

export function findCwdRelativeToGitRoot(
  cwd: string,
  fsOps?: CodexTurnDiffPathFs,
): string | null {
  return probeCwdRelativeToGitRoot(cwd, fsOps).relative;
}

export type GitApplyCeilingResult =
  | { ok: true; value: string | undefined }
  | { ok: false; reason: 'invalid-cwd' | 'realpath-failed' | 'delimiter-in-parent' };

export function resolveGitApplyCeilingDirectories(
  cwd: string,
  fsOps?: CodexTurnDiffPathFs,
): GitApplyCeilingResult {
  if (!cwd) return { ok: false, reason: 'invalid-cwd' };
  const lexical = path.resolve(cwd);
  const resolved = resolveRealPathBestEffort(cwd, fsOps);
  if (resolved.errorCode !== null) {
    return { ok: false, reason: 'realpath-failed' };
  }
  const ceilings: string[] = [];
  for (const dir of [resolved.path, lexical]) {
    const parent = path.dirname(dir);
    if (parent === dir) continue;
    if (parent.includes(path.delimiter)) {
      return { ok: false, reason: 'delimiter-in-parent' };
    }
    if (!ceilings.includes(parent)) ceilings.push(parent);
  }
  return { ok: true, value: ceilings.length > 0 ? ceilings.join(path.delimiter) : undefined };
}

function stripSubdirectoryPrefix(gitPath: string, cwdRelativeToGitRoot: string): string | null {
  if (!gitPath) return null;
  const normalized = process.platform === 'win32' ? gitPath.replace(/\\/g, '/') : gitPath;
  if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) return null;
  const segments = normalized.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return null;
  }
  const prefix = `${cwdRelativeToGitRoot}/`;
  const matches = process.platform === 'win32'
    ? normalized.toLocaleLowerCase('en-US').startsWith(prefix.toLocaleLowerCase('en-US'))
    : normalized.startsWith(prefix);
  if (!matches) return null;
  const stripped = normalized.slice(prefix.length);
  return stripped.length > 0 ? stripped : null;
}

function quoteGitPath(value: string): string {
  let out = '"';
  for (const ch of value) {
    switch (ch) {
      case '"': out += '\\"'; break;
      case '\\': out += '\\\\'; break;
      case '\x07': out += '\\a'; break;
      case '\b': out += '\\b'; break;
      case '\f': out += '\\f'; break;
      case '\n': out += '\\n'; break;
      case '\r': out += '\\r'; break;
      case '\t': out += '\\t'; break;
      case '\v': out += '\\v'; break;
      default: {
        const code = ch.charCodeAt(0);
        if (code < 0x20 || code === 0x7f) {
          out += `\\${code.toString(8).padStart(3, '0')}`;
        } else {
          out += ch;
        }
      }
    }
  }
  return `${out}"`;
}

function formatGitPathToken(pathValue: string, prefix?: 'a' | 'b'): string {
  const full = prefix ? `${prefix}/${pathValue}` : pathValue;
  return /["\\\x00-\x1f\x7f]/.test(full) ? quoteGitPath(full) : full;
}

function decodeGitPathToken(rawToken: string): string | null {
  if (!rawToken) return null;
  if (rawToken.startsWith('"')) {
    const quoted = readQuotedGitPathToken(rawToken, 0);
    if (!quoted || quoted.end !== rawToken.length) return null;
    return unquoteGitPathToken(quoted.token);
  }
  return rawToken;
}

function parsePrefixedPathToken(
  rawToken: string,
  expectedPrefix: 'a' | 'b',
  allowDevNull: boolean,
): string | null {
  const trimmed = !rawToken.startsWith('"') && rawToken.endsWith('\t')
    ? rawToken.slice(0, -1)
    : rawToken;
  if (allowDevNull && trimmed === '/dev/null') return '/dev/null';
  const unquoted = decodeGitPathToken(trimmed);
  if (!unquoted) return null;
  const marker = `${expectedPrefix}/`;
  if (!unquoted.startsWith(marker)) return null;
  const value = unquoted.slice(marker.length);
  return value.length > 0 ? value : null;
}

function parseBinaryFilesLine(line: string): { oldPath: string; newPath: string } | null {
  if (!line.startsWith('Binary files ') || !line.endsWith(' differ')) return null;
  const body = line.slice('Binary files '.length, -' differ'.length);
  let oldRaw: string;
  let newRaw: string;
  if (body.startsWith('"')) {
    const first = readQuotedGitPathToken(body, 0);
    if (!first || !body.startsWith(' and ', first.end)) return null;
    oldRaw = first.token;
    newRaw = body.slice(first.end + ' and '.length);
  } else if (body.startsWith('/dev/null and ')) {
    oldRaw = '/dev/null';
    newRaw = body.slice('/dev/null and '.length);
  } else if (body.endsWith(' and /dev/null')) {
    oldRaw = body.slice(0, -' and /dev/null'.length);
    newRaw = '/dev/null';
  } else {
    const symmetricMid = (body.length - ' and '.length) / 2;
    if (
      Number.isInteger(symmetricMid)
      && symmetricMid > 2
      && body.startsWith('a/')
      && body.startsWith(' and b/', symmetricMid)
      && body.slice(2, symmetricMid) === body.slice(symmetricMid + ' and b/'.length)
    ) {
      oldRaw = body.slice(0, symmetricMid);
      newRaw = body.slice(symmetricMid + ' and '.length);
    } else {
      const quotedIdx = body.indexOf(' and "b/');
      const idx = quotedIdx >= 0 ? quotedIdx : body.indexOf(' and b/');
      if (idx < 0) return null;
      oldRaw = body.slice(0, idx);
      newRaw = body.slice(idx + ' and '.length);
    }
  }
  const oldPath = parsePrefixedPathToken(oldRaw, 'a', true);
  const newPath = parsePrefixedPathToken(newRaw, 'b', true);
  if (!oldPath || !newPath) return null;
  return { oldPath, newPath };
}

function parseDiffGitPair(
  line: string,
  knownFrom: string | null,
  knownTo: string | null,
): { oldPath: string; newPath: string } | null {
  if (!line.startsWith('diff --git ')) return null;
  const body = line.slice('diff --git '.length);
  if (body.startsWith('"')) {
    const oldToken = readQuotedGitPathToken(body, 0);
    if (!oldToken) return null;
    const rest = body.slice(oldToken.end);
    const spaceMatch = /^ +/.exec(rest);
    if (!spaceMatch) return null;
    const newRaw = rest.slice(spaceMatch[0].length);
    const oldPath = parsePrefixedPathToken(oldToken.token, 'a', false);
    const newPath = parsePrefixedPathToken(newRaw, 'b', false);
    if (!oldPath || !newPath) return null;
    return { oldPath, newPath };
  }
  if (knownFrom !== null && knownTo !== null) {
    const expectedOldPrefix = `a/${knownFrom} `;
    if (body.startsWith(expectedOldPrefix)) {
      const newRaw = body.slice(expectedOldPrefix.length);
      const newPath = parsePrefixedPathToken(newRaw, 'b', false);
      if (newPath === knownTo) {
        return { oldPath: knownFrom, newPath: knownTo };
      }
    }
  }
  const middle = (body.length - 1) / 2;
  if (
    Number.isInteger(middle)
    && middle > 2
    && body[middle] === ' '
    && body.startsWith('a/')
    && body.startsWith('b/', middle + 1)
    && body.slice(2, middle) === body.slice(middle + 3)
  ) {
    const samePath = body.slice(2, middle);
    return { oldPath: samePath, newPath: samePath };
  }
  const parsed = parseDiffGit(line);
  if (!parsed.oldPath || !parsed.path) return null;
  const expectedPrefix = `a/${parsed.oldPath} `;
  if (!body.startsWith(expectedPrefix)) return null;
  const newRaw = body.slice(expectedPrefix.length);
  const newPath = parsePrefixedPathToken(newRaw, 'b', false);
  if (newPath !== parsed.path) return null;
  return { oldPath: parsed.oldPath, newPath: parsed.path };
}

function splitBlockHeaderAndBody(block: string): { headerLines: HeaderLine[]; body: string } {
  const headerLines: HeaderLine[] = [];
  let pos = 0;
  let bodyStart = block.length;
  while (pos < block.length) {
    const nl = block.indexOf('\n', pos);
    const lineEnd = nl === -1 ? block.length : nl;
    const rawLine = block.slice(pos, lineEnd);
    const hasCr = rawLine.endsWith('\r');
    const line = hasCr ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith('@@ ') || line === 'GIT binary patch') {
      bodyStart = pos;
      break;
    }
    headerLines.push({
      line,
      eol: nl === -1 ? '' : (hasCr ? '\r\n' : '\n'),
    });
    pos = nl === -1 ? block.length : nl + 1;
  }
  return { headerLines, body: block.slice(bodyStart) };
}

const PATH_DIRECTIVE_PREFIXES = ['rename from ', 'rename to ', 'copy from ', 'copy to '] as const;

export function rebaseGitDiffBlockToSubdirectory(
  block: string,
  cwdRelativeToGitRoot: string,
): string | null {
  const { headerLines, body } = splitBlockHeaderAndBody(block);
  if (headerLines.length === 0 || !headerLines[0]!.line.startsWith('diff --git ')) {
    return null;
  }

  let knownFrom: string | null = null;
  let knownTo: string | null = null;
  for (let i = 1; i < headerLines.length; i += 1) {
    const line = headerLines[i]!.line;
    if (line.startsWith('rename from ') || line.startsWith('copy from ')) {
      const prefixLength = line.startsWith('rename from ') ? 'rename from '.length : 'copy from '.length;
      const decoded = decodeGitPathToken(line.slice(prefixLength));
      if (!decoded) return null;
      knownFrom = decoded;
    } else if (line.startsWith('rename to ') || line.startsWith('copy to ')) {
      const prefixLength = line.startsWith('rename to ') ? 'rename to '.length : 'copy to '.length;
      const decoded = decodeGitPathToken(line.slice(prefixLength));
      if (!decoded) return null;
      knownTo = decoded;
    }
  }

  const rewritten: string[] = [];
  for (let i = 0; i < headerLines.length; i += 1) {
    const { line, eol } = headerLines[i]!;
    if (i === 0) {
      const pair = parseDiffGitPair(line, knownFrom, knownTo);
      if (!pair) return null;
      if (knownFrom !== null && pair.oldPath !== knownFrom) return null;
      if (knownTo !== null && pair.newPath !== knownTo) return null;
      const rebasedOld = stripSubdirectoryPrefix(pair.oldPath, cwdRelativeToGitRoot);
      const rebasedNew = stripSubdirectoryPrefix(pair.newPath, cwdRelativeToGitRoot);
      if (!rebasedOld || !rebasedNew) return null;
      rewritten.push(
        `diff --git ${formatGitPathToken(rebasedOld, 'a')} ${formatGitPathToken(rebasedNew, 'b')}${eol}`,
      );
      continue;
    }

    const directive = PATH_DIRECTIVE_PREFIXES.find((prefix) => line.startsWith(prefix));
    if (directive) {
      const decoded = decodeGitPathToken(line.slice(directive.length));
      if (!decoded) return null;
      const rebased = stripSubdirectoryPrefix(decoded, cwdRelativeToGitRoot);
      if (!rebased) return null;
      rewritten.push(`${directive}${formatGitPathToken(rebased)}${eol}`);
      continue;
    }

    if (line.startsWith('--- ')) {
      const oldPath = parsePrefixedPathToken(line.slice(4), 'a', true);
      if (!oldPath) return null;
      if (oldPath === '/dev/null') {
        rewritten.push(`--- /dev/null${eol}`);
        continue;
      }
      const rebased = stripSubdirectoryPrefix(oldPath, cwdRelativeToGitRoot);
      if (!rebased) return null;
      rewritten.push(`--- ${formatGitPathToken(rebased, 'a')}${eol}`);
      continue;
    }

    if (line.startsWith('+++ ')) {
      const newPath = parsePrefixedPathToken(line.slice(4), 'b', true);
      if (!newPath) return null;
      if (newPath === '/dev/null') {
        rewritten.push(`+++ /dev/null${eol}`);
        continue;
      }
      const rebased = stripSubdirectoryPrefix(newPath, cwdRelativeToGitRoot);
      if (!rebased) return null;
      rewritten.push(`+++ ${formatGitPathToken(rebased, 'b')}${eol}`);
      continue;
    }

    if (line.startsWith('Binary files ') && line.endsWith(' differ')) {
      const pair = parseBinaryFilesLine(line);
      if (!pair) return null;
      let oldToken: string;
      if (pair.oldPath === '/dev/null') {
        oldToken = '/dev/null';
      } else {
        const rebasedOld = stripSubdirectoryPrefix(pair.oldPath, cwdRelativeToGitRoot);
        if (!rebasedOld) return null;
        oldToken = formatGitPathToken(rebasedOld, 'a');
      }
      let newToken: string;
      if (pair.newPath === '/dev/null') {
        newToken = '/dev/null';
      } else {
        const rebasedNew = stripSubdirectoryPrefix(pair.newPath, cwdRelativeToGitRoot);
        if (!rebasedNew) return null;
        newToken = formatGitPathToken(rebasedNew, 'b');
      }
      rewritten.push(`Binary files ${oldToken} and ${newToken} differ${eol}`);
      continue;
    }

    rewritten.push(`${line}${eol}`);
  }

  return `${rewritten.join('')}${body}`;
}
