/**
 * Pure static policy validators for SQLite Drizzle migrations.
 *
 * Replaces manual review checklist rules from docs/dev-rules/database-and-migrations.md:
 *   1. Companion scripts must align 1:1 with a matching SQL migration basename.
 *   2. Persistent triggers/views/generated columns must never reference connection-level UDFs.
 *   3. Newly added (unfrozen) migration SQL and companion scripts must contain zero comments.
 */

const CONNECTION_LEVEL_UDFS = ['cjk_seg', 'cindy_compact_tool_result'];

/**
 * Strip single-quoted SQL string literals so comment/UDF scanners never false-positive
 * on literal data values.
 */
function stripSqlStringLiterals(sql) {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    if (sql[i] === "'") {
      out += ' ';
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          out += '  ';
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          out += ' ';
          i += 1;
          break;
        }
        out += sql[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      continue;
    }
    out += sql[i];
    i += 1;
  }
  return out;
}

/** Check that every companion TS script `NNNN_name.ts` pairs with `NNNN_name.sql`. */
export function findCompanionBasenameViolations(sqlTags, scriptFiles) {
  const tagSet = new Set(sqlTags);
  const violations = [];
  for (const scriptFile of scriptFiles) {
    const match = /^(\d{4}_.+)\.ts$/.exec(scriptFile);
    if (!match) continue;
    if (!tagSet.has(match[1])) {
      violations.push({
        file: `drizzle/scripts/${scriptFile}`,
        reason: `companion script has no matching drizzle/${match[1]}.sql`,
      });
    }
  }
  return violations;
}

/**
 * Reject connection-level UDF calls inside persistent SQLite DDL (triggers, views,
 * generated columns) in drizzle/*.sql.
 */
export function findPersistentUdfViolations(sqlFilesWithText) {
  const udfPattern = new RegExp(`\\b(?:${CONNECTION_LEVEL_UDFS.join('|')})\\s*\\(`, 'i');
  const violations = [];
  for (const { file, text } of sqlFilesWithText) {
    const noStrings = stripSqlStringLiterals(text)
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/--[^\n]*/g, ' ');
    const statements = noStrings.split(';');
    for (const stmt of statements) {
      if (!udfPattern.test(stmt)) continue;
      // TEMP triggers/views are connection-local; persistent DDL is forbidden.
      if (/\bCREATE\s+(?:TEMP|TEMPORARY)\b/i.test(stmt)) continue;
      const match = stmt.match(udfPattern);
      violations.push({
        file: `drizzle/${file}`,
        udf: match ? match[0].replace(/\($/, '').trim() : 'unknown',
        reason: 'persistent SQL migration must not reference connection-level SQLite UDFs',
      });
    }
  }
  return violations;
}

/** Detect SQL comments outside string literals, ignoring Drizzle's `--> statement-breakpoint`. */
export function hasSqlComment(sql) {
  const noStrings = stripSqlStringLiterals(sql);
  if (/\/\*/.test(noStrings)) return true;
  for (const line of noStrings.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '--> statement-breakpoint') continue;
    if (/--/.test(line)) return true;
  }
  return false;
}

/** Detect JS/TS comments outside single/double/template string literals. */
export function hasTsComment(source) {
  let i = 0;
  let quote = null;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '/' && (next === '/' || next === '*')) return true;
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    i += 1;
  }
  return false;
}

/**
 * Enforce zero comments in newly added (unfrozen) migration SQL and companion TS files.
 * Historical migrations already frozen on main are exempted so the append-only invariant holds.
 */
export function findNewMigrationCommentViolations(entries, frozenGitPaths) {
  const frozen = frozenGitPaths instanceof Set ? frozenGitPaths : new Set(frozenGitPaths);
  const violations = [];
  for (const { gitPath, kind, text } of entries) {
    if (frozen.has(gitPath)) continue;
    const commented = kind === 'sql' ? hasSqlComment(text) : hasTsComment(text);
    if (commented) {
      violations.push({
        file: gitPath,
        reason: 'new migration SQL and companion scripts must contain zero comments (frozen forever after merge)',
      });
    }
  }
  return violations;
}
