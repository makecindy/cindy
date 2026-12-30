import fs from 'node:fs/promises';
import path from 'node:path';
import { and, eq, ne } from 'drizzle-orm';
import type { DbClient } from '../localDb/client/DbClient.js';
import { sessions } from '../localDb/schema.js';
import { getBlobInfo, sessionCanRead } from './ledger.js';

export type LocalMediaPathAuthInput =
  | {
      kind: 'blob';
      url: string;
      hash: string;
      ext: string;
      mimeType: string;
      restrictedToSessionId?: string;
    }
  | {
      kind: 'session-image';
      url: string;
      urlSessionId: string;
      restrictedToSessionId?: string;
    }
  | {
      kind: 'reserved-image';
      url: string;
      currentSessionId?: string;
      restrictedToSessionId?: string;
    }
  | {
      kind: 'video';
      url: string;
      currentSessionId?: string;
      restrictedToSessionId?: string;
    };

const MEDIA_URL_TOKEN_RE = /xdt-(?:image|video):\/\/[^\s"'<>\x60\\)\]}]+/g;
const LEADING_URL_BOUNDARY_RE = /[\s"'<>\x60\\(\[{:,=]/;
const TRAILING_URL_BOUNDARY_RE = /[\s"'<>\x60\\)\]}]/;
const RESERVED_MEDIA_SESSION_SCAN_LIMIT = 2000;
const RESERVED_MEDIA_ACCOUNT_SCAN_LIMIT = 2000;
const RESERVED_MEDIA_CANDIDATE_LIMIT = 16;

interface ReservedMediaSnippetRow {
  rowid: number;
  role: string;
  agentMeta: string | null;
  pos: number;
  snippet: string;
}

function snippetHasExactUrl(snippet: string, url: string, pos: number): boolean {
  let start = 0;
  if (pos > 1) {
    const firstCodePoint = snippet.codePointAt(0);
    if (firstCodePoint === undefined) return false;
    const prefix = String.fromCodePoint(firstCodePoint);
    if (!LEADING_URL_BOUNDARY_RE.test(prefix)) return false;
    start = prefix.length;
  }
  if (snippet.slice(start, start + url.length) !== url) return false;
  const after = snippet[start + url.length];
  return after === undefined || TRAILING_URL_BOUNDARY_RE.test(after);
}

function parseToolResultMetaFlag(agentMeta: string | null): boolean | undefined {
  if (!agentMeta) return undefined;
  try {
    const parsed = JSON.parse(agentMeta) as { toolResultIsError?: unknown } | null;
    if (parsed && typeof parsed === 'object' && typeof parsed.toolResultIsError === 'boolean') {
      return parsed.toolResultIsError;
    }
  } catch {
  }
  return undefined;
}

function isPersistedToolResultFailure(agentMeta: string | null, content: string): boolean {
  const metaFlag = parseToolResultMetaFlag(agentMeta);
  if (metaFlag === true) return true;
  if (content.includes('<tool_use_error>')) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
    if (typeof parsed === 'string') parsed = JSON.parse(parsed);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const obj = parsed as Record<string, unknown>;
  if (obj.isError === true || obj.ok === false || obj.success === false) return true;
  if (typeof obj.status === 'string') {
    const normalized = obj.status.toLowerCase();
    if (normalized === 'error' || normalized === 'failed' || normalized === 'failure') {
      return true;
    }
  }
  return false;
}

async function hasReservedMediaReferenceInScope(
  db: DbClient,
  url: string,
  scope: { includeSessionId?: string; excludeSessionId?: string },
): Promise<boolean> {
  const scanLimit =
    scope.includeSessionId !== undefined
      ? RESERVED_MEDIA_SESSION_SCAN_LIMIT
      : RESERVED_MEDIA_ACCOUNT_SCAN_LIMIT;
  const innerWhere =
    scope.includeSessionId !== undefined
      ? 'WHERE session_id = ? AND rewind_at IS NULL'
      : 'WHERE rewind_at IS NULL';
  const innerParams = scope.includeSessionId !== undefined ? [scope.includeSessionId] : [];
  const excludeClause = scope.excludeSessionId !== undefined ? 'm.session_id != ? AND ' : '';
  const excludeParams = scope.excludeSessionId !== undefined ? [scope.excludeSessionId] : [];
  const rows = await db.query<ReservedMediaSnippetRow>(
    `SELECT m.rowid AS rowid, m.role AS role, m.agent_meta AS agentMeta, instr(m.content, ?) AS pos, substr(m.content, max(1, instr(m.content, ?) - 1), length(?) + 2) AS snippet FROM (SELECT rowid, session_id, role, content, agent_meta, created_at FROM messages ${innerWhere} ORDER BY created_at DESC, rowid DESC LIMIT ?) m JOIN sessions s ON s.id = m.session_id WHERE s.status != 'deleted' AND ${excludeClause}m.role IN ('assistant', 'tool_result') AND instr(m.content, ?) > 0 ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`,
    [url, url, url, ...innerParams, scanLimit, ...excludeParams, url, RESERVED_MEDIA_CANDIDATE_LIMIT],
  );
  for (const row of rows) {
    if (row.role === 'tool_result' && parseToolResultMetaFlag(row.agentMeta) === true) continue;
    const exactFromSnippet = snippetHasExactUrl(row.snippet, url, row.pos);
    if (row.role === 'assistant' && exactFromSnippet) return true;
    const fullRows = await db.query<{ content: string }>(
      'SELECT content FROM messages WHERE rowid = ? LIMIT 1',
      [row.rowid],
    );
    const fullContent = fullRows[0]?.content;
    if (!fullContent) continue;
    if (row.role === 'tool_result') {
      let compactedMarker: Record<string, unknown> | null = null;
      if (fullContent.includes('"tool_result_compacted"')) {
        try {
          const parsed = JSON.parse(fullContent) as unknown;
          if (
            parsed &&
            typeof parsed === 'object' &&
            !Array.isArray(parsed) &&
            (parsed as Record<string, unknown>).type === 'tool_result_compacted'
          ) {
            compactedMarker = parsed as Record<string, unknown>;
          }
        } catch {
        }
      }
      if (compactedMarker) {
        const diag =
          compactedMarker.diagnostics &&
          typeof compactedMarker.diagnostics === 'object' &&
          !Array.isArray(compactedMarker.diagnostics)
            ? (compactedMarker.diagnostics as Record<string, unknown>)
            : null;
        if (!diag || diag.isError === true || diag.ok === false) continue;
        if (Array.isArray(diag.reservedMediaUrls) && diag.reservedMediaUrls.includes(url)) {
          return true;
        }
        continue;
      }
      if (isPersistedToolResultFailure(row.agentMeta, fullContent)) {
        continue;
      }
    }
    if (exactFromSnippet || fullContent.match(MEDIA_URL_TOKEN_RE)?.includes(url) === true) {
      return true;
    }
  }
  return false;
}

export async function authorizeLocalMediaPath(
  input: LocalMediaPathAuthInput,
  db: DbClient,
): Promise<boolean> {
  if (input.kind === 'blob') {
    const info = await getBlobInfo(input.hash, db.drizzle);
    if (!info || info.ext !== input.ext || info.mimeType !== input.mimeType) return false;
    if (input.restrictedToSessionId) {
      return sessionCanRead(input.hash, input.restrictedToSessionId, db.drizzle);
    }
    return true;
  }
  if (input.kind === 'session-image') {
    if (input.restrictedToSessionId && input.urlSessionId !== input.restrictedToSessionId) {
      return false;
    }
    const rows = await db.drizzle
      .select({ id: sessions.id })
      .from(sessions)
      .where(and(eq(sessions.id, input.urlSessionId), ne(sessions.status, 'deleted')))
      .limit(1)
      .all();
    return rows.length > 0;
  }
  if (input.restrictedToSessionId !== undefined) {
    return hasReservedMediaReferenceInScope(db, input.url, {
      includeSessionId: input.restrictedToSessionId,
    });
  }
  if (input.currentSessionId) {
    const inCurrent = await hasReservedMediaReferenceInScope(db, input.url, {
      includeSessionId: input.currentSessionId,
    });
    if (inCurrent) return true;
    return hasReservedMediaReferenceInScope(db, input.url, {
      excludeSessionId: input.currentSessionId,
    });
  }
  return hasReservedMediaReferenceInScope(db, input.url, {});
}

export async function verifyContainedRegularFile(
  absPath: string,
  rootDir: string,
  profileDir?: string,
): Promise<boolean> {
  try {
    const resolvedRoot = path.resolve(rootDir);
    const resolvedTarget = path.resolve(absPath);
    const relativeToRoot = path.relative(resolvedRoot, resolvedTarget);
    if (
      !relativeToRoot ||
      relativeToRoot === '.' ||
      relativeToRoot.startsWith('..') ||
      path.isAbsolute(relativeToRoot)
    ) {
      return false;
    }
    let anchor: string;
    let walkRelative: string;
    let expectedRealRoot: string;
    if (profileDir) {
      const resolvedProfile = path.resolve(profileDir);
      const relativeRoot = path.relative(resolvedProfile, resolvedRoot);
      if (
        !relativeRoot ||
        relativeRoot === '.' ||
        relativeRoot.startsWith('..') ||
        path.isAbsolute(relativeRoot)
      ) {
        return false;
      }
      const realProfile = await fs.realpath(resolvedProfile);
      const profileStat = await fs.lstat(realProfile);
      if (profileStat.isSymbolicLink() || !profileStat.isDirectory()) return false;
      anchor = realProfile;
      walkRelative = path.relative(resolvedProfile, resolvedTarget);
      expectedRealRoot = path.join(realProfile, relativeRoot);
    } else {
      const directRootStat = await fs.lstat(resolvedRoot);
      if (directRootStat.isSymbolicLink() || !directRootStat.isDirectory()) return false;
      const realRoot = await fs.realpath(resolvedRoot);
      const rootStat = await fs.lstat(realRoot);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
      anchor = realRoot;
      walkRelative = relativeToRoot;
      expectedRealRoot = realRoot;
    }
    const segments = walkRelative.split(path.sep);
    let current = anchor;
    for (let i = 0; i < segments.length; i += 1) {
      const segment = segments[i]!;
      if (!segment || segment === '.' || segment === '..') return false;
      current = path.join(current, segment);
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) return false;
      if (i < segments.length - 1) {
        if (!stat.isDirectory()) return false;
      } else if (!stat.isFile()) {
        return false;
      }
    }
    const realTarget = await fs.realpath(current);
    return realTarget === current && realTarget.startsWith(expectedRealRoot + path.sep);
  } catch {
    return false;
  }
}
