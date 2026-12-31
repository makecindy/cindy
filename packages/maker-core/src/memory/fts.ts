import type Database from 'better-sqlite3';

import {
  MemoryError,
  type MemoryRecord,
  type MemoryType,
  type SearchHit,
  type SearchOptions,
} from './types.js';

const TABLE = 'memory_fts';
const SNIPPET_TOKEN_RADIUS = 8;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const MAX_QUERY_CHARS = 200;
const MAX_QUERY_TERMS = 8;
const LIKE_SCORE_BASE = 1_000_000_000;
const LIKE_CANDIDATE_LIMIT = 500;
const SNIPPET_BEFORE = 60;
const SNIPPET_AFTER = 120;
const SNIPPET_MAX_LEN = 200;
const MULTI_WINDOW_BEFORE = 24;
const MULTI_WINDOW_AFTER = 36;
const MULTI_WINDOW_MERGE_GAP = 20;
const MULTI_WINDOW_MAX_SEGMENTS = 3;
const SNIPPET_MARKED_MAX_LEN = 240;

export class MemoryFts {
  constructor(private readonly db: Database.Database) {}

  init(): void {
    this.db.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS ${TABLE} USING fts5(
         filename UNINDEXED,
         type UNINDEXED,
         title,
         description,
         body,
         tokenize='porter unicode61'
       );`,
    );
  }

  upsert(record: MemoryRecord): void {
    const tx = this.db.transaction((rec: MemoryRecord) => {
      this.db.prepare(`DELETE FROM ${TABLE} WHERE filename = ?`).run(rec.filename);
      this.db.prepare(
        `INSERT INTO ${TABLE}(filename, type, title, description, body) VALUES (?, ?, ?, ?, ?)`,
      ).run(rec.filename, rec.frontmatter.type, rec.frontmatter.title, rec.frontmatter.description, rec.body);
    });
    try {
      tx(record);
    } catch (e) {
      throw new MemoryError('io-error', `fts upsert failed: ${(e as Error).message}`);
    }
  }

  delete(filename: string): void {
    try {
      this.db.prepare(`DELETE FROM ${TABLE} WHERE filename = ?`).run(filename);
    } catch (e) {
      throw new MemoryError('io-error', `fts delete failed: ${(e as Error).message}`);
    }
  }

  search(query: string, opts: SearchOptions = {}): SearchHit[] {
    const parsed = parseQuery(query);
    if (parsed.terms.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? DEFAULT_LIMIT, MAX_LIMIT));
    const escapedQuery = escapeFtsQuery(parsed.matchQuery);
    const top = this.searchMatch(escapedQuery, opts, limit);
    const phraseHits = this.searchLike([parsed.matchQuery], opts, top.length > 0 ? escapedQuery : undefined);
    if (top.length > 0 || phraseHits.length > 0) {
      if (limit > 1 && top.length >= limit && phraseHits.length > 0) {
        return [...top.slice(0, limit - 1), phraseHits[0]];
      }
      return [...top, ...phraseHits].slice(0, limit);
    }
    if (parsed.terms.length === 1 && parsed.terms[0] === parsed.matchQuery) return [];
    return this.searchLike(parsed.terms, opts);
  }

  filterUnchanged(hits: SearchHit[], records: readonly MemoryRecord[]): SearchHit[] {
    if (!hits.length || !records.length) return [];
    const current = new Map(records.map((record) => [record.filename, record]));
    const unchanged = new Set<string>();
    try {
      const rows = this.db.prepare(
        `SELECT filename, type, title, description, body FROM ${TABLE} WHERE filename IN (${hits.map(() => '?').join(', ')})`,
      ).all(...hits.map((hit) => hit.filename)) as Array<{
        filename: string; type: string; title: string; description: string; body: string;
      }>;
      for (const row of rows) {
        const record = current.get(row.filename);
        if (record && row.type === record.frontmatter.type && row.title === record.frontmatter.title &&
            row.description === record.frontmatter.description && row.body === record.body) {
          unchanged.add(row.filename);
        }
      }
    } catch (e) {
      throw new MemoryError('io-error', `fts verification failed: ${(e as Error).message}`);
    }
    return hits.filter((hit) => unchanged.has(hit.filename));
  }

  private searchMatch(escapedQuery: string, opts: SearchOptions, limit: number): SearchHit[] {
    let sql = `SELECT filename, type, title,
                      snippet(${TABLE}, -1, '<mark>', '</mark>', '…', ${SNIPPET_TOKEN_RADIUS}) AS snippet,
                      bm25(${TABLE}) AS score
               FROM ${TABLE}
               WHERE ${TABLE} MATCH ?`;
    const params: unknown[] = [escapedQuery];
    if (opts.type) {
      sql += ` AND type = ?`;
      params.push(opts.type);
    } else if (opts.excludeTypes && opts.excludeTypes.length > 0) {
      sql += ` AND type NOT IN (${opts.excludeTypes.map(() => '?').join(', ')})`;
      params.push(...opts.excludeTypes);
    }
    sql += ` ORDER BY score LIMIT ?`;
    params.push(limit);

    try {
      const rows = this.db.prepare(sql).all(...params) as Array<{
        filename: string;
        type: string;
        title: string;
        snippet: string;
        score: number;
      }>;
      return rows.map((r) => ({
        filename: r.filename,
        type: r.type as MemoryType,
        title: r.title,
        snippet: r.snippet,
        score: r.score,
      }));
    } catch (e) {
      const msg = (e as Error).message;
      if (msg.includes('syntax error') || msg.includes('malformed MATCH expression')) return [];
      throw new MemoryError('io-error', `fts search failed: ${msg}`);
    }
  }

  private searchLike(
    terms: readonly string[],
    opts: SearchOptions,
    excludeMatch?: string,
  ): SearchHit[] {
    const clauses = terms.map(
      () => `(title LIKE ? ESCAPE '!' OR description LIKE ? ESCAPE '!' OR body LIKE ? ESCAPE '!')`,
    );
    const whereParams: unknown[] = terms.flatMap((term) => {
      const pattern = `%${escapeLikePattern(term)}%`;
      return [pattern, pattern, pattern];
    });
    const coarseParts = terms.map(
      () =>
        `(CASE WHEN title LIKE ? ESCAPE '!' THEN 12 ELSE 0 END` +
        ` + CASE WHEN description LIKE ? ESCAPE '!' THEN 6 ELSE 0 END` +
        ` + CASE WHEN body LIKE ? ESCAPE '!' THEN 6 ELSE 0 END)`,
    );
    const matchedParts = terms.map(
      () =>
        `(CASE WHEN title LIKE ? ESCAPE '!' OR description LIKE ? ESCAPE '!' OR body LIKE ? ESCAPE '!'` +
        ` THEN 1 ELSE 0 END)`,
    );
    const params: unknown[] = [...whereParams, ...whereParams, ...whereParams];
    let sql = `SELECT filename, type, title, description, body,
                      (${matchedParts.join(' + ')}) AS matchedCount,
                      (${coarseParts.join(' + ')}) AS coarse
               FROM ${TABLE}
               WHERE (${clauses.join(' OR ')})`;
    if (opts.type) {
      sql += ` AND type = ?`;
      params.push(opts.type);
    } else if (opts.excludeTypes && opts.excludeTypes.length > 0) {
      sql += ` AND type NOT IN (${opts.excludeTypes.map(() => '?').join(', ')})`;
      params.push(...opts.excludeTypes);
    }
    if (excludeMatch !== undefined) {
      const subTypeClause = opts.type
        ? 'AND type = ?'
        : opts.excludeTypes && opts.excludeTypes.length > 0
          ? `AND type NOT IN (${opts.excludeTypes.map(() => '?').join(', ')})`
          : '';
      sql += ` AND filename NOT IN (
        SELECT filename FROM ${TABLE} WHERE ${TABLE} MATCH ? AND filename IS NOT NULL
        ${subTypeClause}
      )`;
      params.push(excludeMatch);
      if (opts.type) params.push(opts.type);
      else if (opts.excludeTypes && opts.excludeTypes.length > 0) params.push(...opts.excludeTypes);
    }
    sql +=
      ` ORDER BY matchedCount DESC, coarse DESC, length(body) ASC, filename ASC` +
      ` LIMIT ${LIKE_CANDIDATE_LIMIT}`;

    try {
      const rows = this.db.prepare(sql).all(...params) as Array<{
        filename: string;
        type: string;
        title: string;
        description: string;
        body: string;
      }>;
      const lowered = terms.map(lowerAscii);
      const limit = Math.max(1, Math.min(opts.limit ?? DEFAULT_LIMIT, MAX_LIMIT));
      const required = requiredMatchCount(lowered.length);
      type Row = (typeof rows)[number];
      type ScoredRow = { row: Row; score: number; matched: number; bodyHits: BodyHit[] };
      const scored = rows
        .map((r): ScoredRow | null => {
          const hit = scoreLikeHit(r, lowered);
          if (hit.score <= 0) return null;
          return { row: r, score: hit.score, matched: hit.matched, bodyHits: hit.bodyHits };
        })
        .filter((hit): hit is ScoredRow => hit !== null);
      let qualified = scored.filter((hit) => hit.matched >= required);
      if (terms.length === 2 && qualified.length > 0) {
        const topScore = Math.max(...scored.map((hit) => hit.score));
        qualified = qualified.filter((hit) => hit.matched >= 2 || hit.score >= topScore * 0.5);
      }
      const ordered = (qualified.length > 0 ? qualified : scored).sort(
        (a, b) =>
          b.matched - a.matched ||
          b.score - a.score ||
          a.row.filename.localeCompare(b.row.filename),
      );
      const hits: SearchHit[] = [];
      for (const hit of ordered) {
        hits.push({
          filename: hit.row.filename,
          type: hit.row.type as MemoryType,
          title: hit.row.title,
          snippet: buildLikeSnippet(hit.row, terms, hit.bodyHits),
          score: LIKE_SCORE_BASE - Math.round(hit.score * 1000),
        });
        if (hits.length >= limit) break;
      }
      return hits;
    } catch (e) {
      throw new MemoryError('io-error', `fts like-fallback failed: ${(e as Error).message}`);
    }
  }

  rebuild(records: readonly MemoryRecord[]): void {
    const tx = this.db.transaction((recs: readonly MemoryRecord[]) => {
      this.db.exec(`DELETE FROM ${TABLE}`);
      const stmt = this.db.prepare(
        `INSERT INTO ${TABLE}(filename, type, title, description, body) VALUES (?, ?, ?, ?, ?)`,
      );
      for (const r of recs) {
        stmt.run(r.filename, r.frontmatter.type, r.frontmatter.title, r.frontmatter.description, r.body);
      }
    });
    try {
      tx(records);
    } catch (e) {
      throw new MemoryError('io-error', `fts rebuild failed: ${(e as Error).message}`);
    }
  }

  count(): number {
    try {
      const row = this.db.prepare(`SELECT COUNT(*) AS c FROM ${TABLE}`).get() as { c: number };
      return row.c;
    } catch {
      return -1;
    }
  }
}

function escapeFtsQuery(q: string): string {
  return `"${q.trim().replace(/"/g, '""')}"`;
}

function escapeLikePattern(q: string): string {
  return q.replace(/[!%_]/g, (c) => `!${c}`);
}

function parseQuery(query: string): { matchQuery: string; terms: string[] } {
  const matchQuery = query.trim().slice(0, MAX_QUERY_CHARS);
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of matchQuery.split(/\s+/)) {
    if (!raw) continue;
    const key = lowerAscii(raw);
    if (seen.has(key)) continue;
    seen.add(key);
    if (terms.length >= MAX_QUERY_TERMS) continue;
    terms.push(raw);
  }
  return { matchQuery, terms };
}

function lowerAscii(s: string): string {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

type BodyHit = { term: string; at: number };

function requiredMatchCount(termCount: number): number {
  if (termCount <= 1) return 1;
  return Math.ceil(termCount / 2);
}

function scoreLikeHit(
  r: { title: string; description: string; body: string },
  terms: readonly string[],
): { score: number; matched: number; bodyHits: BodyHit[] } {
  const title = lowerAscii(r.title);
  const description = lowerAscii(r.description);
  const body = lowerAscii(r.body);
  let score = 0;
  let matched = 0;
  const bodyHits: BodyHit[] = [];

  for (const term of terms) {
    let hit = false;
    if (title.includes(term)) {
      score += 12;
      hit = true;
    }
    if (description.includes(term)) {
      score += 6;
      hit = true;
    }
    const pos = body.indexOf(term);
    if (pos >= 0) {
      hit = true;
      const count = countOccurrences(body, term, 6);
      const density = 1 + Math.min(count - 1, 4) * 0.5;
      score += (density * 6) / Math.sqrt(Math.max(1, body.length / 1000));
      bodyHits.push({ term, at: pos });
    }
    if (hit) matched += 1;
  }
  if (matched === 0) return { score: 0, matched: 0, bodyHits: [] };

  return { score, matched, bodyHits };
}

function buildLikeSnippet(
  r: { title: string; description: string; body: string },
  terms: readonly string[],
  bodyHits: readonly BodyHit[],
): string {
  if (bodyHits.length > 0) {
    if (terms.length <= 1) return buildSingleWindowSnippet(r.body, bodyHits[0]!.at, terms);
    return buildMultiWindowSnippet(r.body, bodyHits, terms);
  }
  const source = [r.description, r.title].find((f) => f && containsAnyTerm(f, terms)) ?? r.title;
  return markTerms(truncate(source, SNIPPET_MAX_LEN), terms);
}

function buildSingleWindowSnippet(body: string, hitAt: number, terms: readonly string[]): string {
  const start = Math.max(0, hitAt - SNIPPET_BEFORE);
  const end = Math.min(body.length, hitAt + SNIPPET_AFTER);
  const head = start > 0 ? '…' : '';
  const tail = end < body.length ? '…' : '';
  const text = `${head}${body.slice(start, end).replace(/\s+/g, ' ').trim()}${tail}`;
  return markTerms(truncate(text, SNIPPET_MAX_LEN), terms);
}

function buildMultiWindowSnippet(body: string, bodyHits: readonly BodyHit[], terms: readonly string[]): string {
  type Window = { start: number; end: number; hits: BodyHit[] };
  const windows: Window[] = bodyHits
    .map((hit) => ({
      start: Math.max(0, hit.at - MULTI_WINDOW_BEFORE),
      end: Math.min(body.length, hit.at + hit.term.length + MULTI_WINDOW_AFTER),
      hits: [hit],
    }))
    .sort((a, b) => a.start - b.start || a.hits[0]!.at - b.hits[0]!.at);

  const merged: Window[] = [];
  for (const w of windows) {
    const last = merged[merged.length - 1];
    if (last && w.start - last.end < MULTI_WINDOW_MERGE_GAP) {
      last.end = Math.max(last.end, w.end);
      last.hits = [...last.hits, ...w.hits];
    } else {
      merged.push({ ...w });
    }
  }
  const segments = merged.slice(0, MULTI_WINDOW_MAX_SEGMENTS);
  const initialBudget = Math.max(
    16,
    Math.floor((SNIPPET_MAX_LEN - (segments.length - 1)) / segments.length),
  );

  let budget = initialBudget;
  for (;;) {
    const parts = segments.map((seg) => sliceWindow(body, seg, budget));
    const head = parts[0]!.start > 0 ? '…' : '';
    const tail = parts[parts.length - 1]!.end < body.length ? '…' : '';
    const snippet = markTerms(
      `${head}${parts.map((part) => part.text).join('…')}${tail}`,
      terms,
    );
    if (snippet.length <= SNIPPET_MARKED_MAX_LEN || budget <= 12) return snippet;
    budget = Math.max(12, Math.floor(budget * 0.75));
  }
}

function sliceWindow(
  body: string,
  seg: { start: number; end: number; hits: readonly BodyHit[] },
  budget: number,
): { text: string; start: number; end: number } {
  let start = seg.start;
  let end = seg.end;
  if (end - start > budget) {
    const hitStart = Math.min(...seg.hits.map((hit) => hit.at));
    const hitEnd = Math.max(...seg.hits.map((hit) => hit.at + hit.term.length));
    if (hitEnd - hitStart >= budget) {
      start = hitStart;
      end = Math.min(seg.end, hitStart + budget);
    } else {
      const spare = budget - (hitEnd - hitStart);
      const lower = Math.max(seg.start, hitEnd - budget);
      const upper = Math.min(hitStart, seg.end - budget);
      start = Math.max(lower, Math.min(upper, hitStart - Math.floor(spare / 2)));
      end = start + budget;
    }
  }
  return { text: body.slice(start, end).replace(/\s+/g, ' ').trim(), start, end };
}

function markTerms(text: string, terms: readonly string[]): string {
  const ordered = [...terms].sort((a, b) => b.length - a.length);
  const re = new RegExp(ordered.map(escapeRegExp).join('|'), 'gi');
  return text.replace(re, (m) => `<mark>${m}</mark>`);
}

function countOccurrences(haystack: string, needle: string, cap: number): number {
  let count = 0;
  let from = 0;
  while (count < cap) {
    const i = haystack.indexOf(needle, from);
    if (i < 0) break;
    count += 1;
    from = i + needle.length;
  }
  return count;
}

function containsAnyTerm(text: string, terms: readonly string[]): boolean {
  const lower = lowerAscii(text);
  return terms.some((term) => lower.includes(lowerAscii(term)));
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function truncate(s: string, maxLen: number): string {
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen)}…`;
}
