/**
 * Pure static policy validators for SQLite Drizzle migrations.
 *
 * Replaces manual review checklist rules from docs/dev-rules/database-and-migrations.md:
 *   1. Companion scripts must align 1:1 with a matching SQL migration basename.
 *   2. Persistent triggers/views/generated columns/indexes must never reference connection-level UDFs.
 *   3. Newly added (unfrozen) migration SQL and companion scripts must contain zero comments.
 */

import { createRequire } from 'node:module';

const CONNECTION_LEVEL_UDFS = ['cjk_seg', 'cindy_compact_tool_result'];
const CONNECTION_LEVEL_UDF_SET = new Set(CONNECTION_LEVEL_UDFS.map((name) => name.toLowerCase()));
const DRIZZLE_BREAKPOINT = '--> statement-breakpoint';

const requireDesktop = createRequire(new URL('../../package.json', import.meta.url));
let cachedTs;
function loadTs() {
  if (!cachedTs) cachedTs = requireDesktop('typescript');
  return cachedTs;
}

/**
 * Single-pass SQLite lexer distinguishing comments, single-quoted strings,
 * quoted/unquoted identifiers, and punctuation.
 */
function tokenizeSql(sql) {
  const tokens = [];
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f') {
      i += 1;
      continue;
    }

    // Line comment: -- ...
    if (ch === '-' && next === '-') {
      const start = i;
      while (i < len && sql[i] !== '\n' && sql[i] !== '\r') i += 1;
      tokens.push({ type: 'line_comment', text: sql.slice(start, i), start });
      continue;
    }

    // Block comment: /* ... */
    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      while (i < len && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      if (i < len) i += 2;
      tokens.push({ type: 'block_comment', text: sql.slice(start, i), start });
      continue;
    }

    // Single-quoted SQL string literal ('' escapes ')
    if (ch === "'") {
      const start = i;
      i += 1;
      while (i < len) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      tokens.push({ type: 'string', text: sql.slice(start, i), start });
      continue;
    }

    // Double-quoted or backtick-quoted SQLite identifier (doubled quote escapes)
    if (ch === '"' || ch === '`') {
      const quote = ch;
      const start = i;
      i += 1;
      let name = '';
      while (i < len) {
        if (sql[i] === quote && sql[i + 1] === quote) {
          name += quote;
          i += 2;
          continue;
        }
        if (sql[i] === quote) {
          i += 1;
          break;
        }
        name += sql[i];
        i += 1;
      }
      tokens.push({ type: 'ident', name, quoted: true, start });
      continue;
    }

    // Bracket-quoted SQLite identifier: [name]
    if (ch === '[') {
      const start = i;
      i += 1;
      let name = '';
      while (i < len && sql[i] !== ']') {
        name += sql[i];
        i += 1;
      }
      if (i < len) i += 1;
      tokens.push({ type: 'ident', name, quoted: true, start });
      continue;
    }

    // Blob literal prefix x'...' / X'...'
    if ((ch === 'x' || ch === 'X') && next === "'") {
      const start = i;
      i += 2;
      while (i < len) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      tokens.push({ type: 'string', text: sql.slice(start, i), start });
      continue;
    }

    // Unquoted identifier or keyword
    if (/[A-Za-z_\u0080-\uffff]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$\u0080-\uffff]/.test(sql[i])) i += 1;
      tokens.push({ type: 'ident', name: sql.slice(start, i), quoted: false, start });
      continue;
    }

    // Numeric literal
    if (ch >= '0' && ch <= '9') {
      const start = i;
      i += 1;
      while (i < len && /[0-9A-Za-z._]/.test(sql[i])) i += 1;
      tokens.push({ type: 'number', text: sql.slice(start, i), start });
      continue;
    }

    tokens.push({ type: 'punct', text: ch, start: i });
    i += 1;
  }

  return tokens;
}

function unquotedKeyword(token) {
  if (!token || token.type !== 'ident' || token.quoted) return null;
  return token.name.toUpperCase();
}

function isCreateTriggerHeader(stmtTokens) {
  if (unquotedKeyword(stmtTokens[0]) !== 'CREATE') return false;
  const k1 = unquotedKeyword(stmtTokens[1]);
  if (k1 === 'TRIGGER') return true;
  if ((k1 === 'TEMP' || k1 === 'TEMPORARY') && unquotedKeyword(stmtTokens[2]) === 'TRIGGER') {
    return true;
  }
  return false;
}

/**
 * Split non-comment SQL tokens into statements, keeping multi-statement
 * CREATE [TEMP|TEMPORARY] TRIGGER ... BEGIN ... END bodies intact.
 */
function splitSqlStatements(tokens, drizzleBreakpoints) {
  const statements = [];
  let current = [];
  let triggerBodyDepth = 0;
  let caseDepth = 0;

  for (const tok of tokens) {
    if (drizzleBreakpoints && isDrizzleBreakpoint(tok)) {
      if (current.length > 0) statements.push(current);
      current = [];
      triggerBodyDepth = 0;
      caseDepth = 0;
      continue;
    }
    if (tok.type === 'line_comment' || tok.type === 'block_comment') continue;

    if (tok.type === 'punct' && tok.text === ';' && triggerBodyDepth === 0) {
      if (current.length > 0) {
        statements.push(current);
        current = [];
        caseDepth = 0;
      }
      continue;
    }

    const kw = unquotedKeyword(tok);
    if (triggerBodyDepth === 0) {
      if (kw === 'BEGIN' && isCreateTriggerHeader(current)) {
        triggerBodyDepth = 1;
        caseDepth = 0;
      }
    } else if (kw === 'CASE') {
      caseDepth += 1;
    } else if (kw === 'END') {
      if (caseDepth > 0) {
        caseDepth -= 1;
      } else {
        triggerBodyDepth -= 1;
      }
    }

    current.push(tok);
  }

  if (current.length > 0) {
    statements.push(current);
  }
  return statements;
}

function skipIfNotExists(stmtTokens, index) {
  if (
    unquotedKeyword(stmtTokens[index]) === 'IF' &&
    unquotedKeyword(stmtTokens[index + 1]) === 'NOT' &&
    unquotedKeyword(stmtTokens[index + 2]) === 'EXISTS'
  ) {
    return index + 3;
  }
  return index;
}

function isSqlPunctuation(token, text) {
  return token?.type === 'punct' && token.text === text;
}

function isSqlObjectName(tokens, index) {
  const start = isSqlPunctuation(tokens[index - 1], '.') ? index - 2 : index;
  const preceding = unquotedKeyword(tokens[start - 1]);
  if (preceding === 'INTO' || preceding === 'REFERENCES') return true;
  if (unquotedKeyword(tokens[0]) !== 'CREATE') return false;

  const kind = unquotedKeyword(tokens[1]);
  if (kind === 'TABLE' || kind === 'VIEW') return start === skipIfNotExists(tokens, 2);
  if (kind === 'VIRTUAL' && unquotedKeyword(tokens[2]) === 'TABLE') {
    const name = skipIfNotExists(tokens, 3);
    const afterName = name + (isSqlPunctuation(tokens[name + 1], '.') ? 3 : 1);
    return index === afterName + 1 && unquotedKeyword(tokens[afterName]) === 'USING';
  }

  const indexKind = kind === 'UNIQUE' ? 2 : 1;
  if (unquotedKeyword(tokens[indexKind]) !== 'INDEX') return false;
  const name = skipIfNotExists(tokens, indexKind + 1);
  const on = name + (isSqlPunctuation(tokens[name + 1], '.') ? 3 : 1);
  return index === on + 1 && unquotedKeyword(tokens[on]) === 'ON';
}

function isTempQualifiedName(stmtTokens, index) {
  const tok = stmtTokens[index];
  const dot = stmtTokens[index + 1];
  if (!tok || tok.type !== 'ident' || !dot || dot.type !== 'punct' || dot.text !== '.') {
    return false;
  }
  const schema = tok.name.toLowerCase();
  return schema === 'temp' || schema === 'temporary';
}

/**
 * Return true iff a SQLite statement persists schema DDL (trigger, view, table
 * column/constraint/generated-column definition, index, or ALTER TABLE) into sqlite_schema.
 * One-shot DML backfills, CTAS (`CREATE TABLE ... AS SELECT`), and TEMP objects return false.
 */
function isPersistentDdlStatement(stmtTokens) {
  const k0 = unquotedKeyword(stmtTokens[0]);
  const k1 = unquotedKeyword(stmtTokens[1]);

  if (k0 === 'CREATE') {
    if (k1 === 'TEMP' || k1 === 'TEMPORARY') return false;

    if (k1 === 'TRIGGER' || k1 === 'VIEW') {
      const nameIdx = skipIfNotExists(stmtTokens, 2);
      return !isTempQualifiedName(stmtTokens, nameIdx);
    }

    if (k1 === 'INDEX' || (k1 === 'UNIQUE' && unquotedKeyword(stmtTokens[2]) === 'INDEX')) {
      const nameIdx = skipIfNotExists(stmtTokens, k1 === 'UNIQUE' ? 3 : 2);
      return !isTempQualifiedName(stmtTokens, nameIdx);
    }

    if (k1 === 'TABLE' || (k1 === 'VIRTUAL' && unquotedKeyword(stmtTokens[2]) === 'TABLE')) {
      let idx = skipIfNotExists(stmtTokens, k1 === 'VIRTUAL' ? 3 : 2);
      if (isTempQualifiedName(stmtTokens, idx)) return false;
      if (
        stmtTokens[idx]?.type === 'ident' &&
        stmtTokens[idx + 1]?.type === 'punct' &&
        stmtTokens[idx + 1].text === '.'
      ) {
        idx += 2;
      }
      if (stmtTokens[idx]?.type === 'ident') idx += 1;
      // `CREATE TABLE foo AS SELECT ...` evaluates SELECT once and does not persist expressions.
      if (unquotedKeyword(stmtTokens[idx]) === 'AS') return false;
      return true;
    }

    return false;
  }

  if (k0 === 'ALTER' && k1 === 'TABLE') {
    return !isTempQualifiedName(stmtTokens, 2);
  }

  return false;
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
 * generated columns, check/default constraints, expression/partial indexes) in SQL files
 * and direct exec/prepare string or template arguments in companion scripts.
 * One-shot DML backfills and TEMP objects are allowed.
 */
export function findPersistentUdfViolations(migrationFiles) {
  const violations = [];
  for (const { file, kind, text } of migrationFiles) {
    const isCompanion = kind === 'ts';
    const sqlSources = isCompanion ? getCompanionSql(file, text) : [text];
    for (const stmtTokens of sqlSources.flatMap((sql) => splitSqlStatements(tokenizeSql(sql), !isCompanion))) {
      if (!isPersistentDdlStatement(stmtTokens)) continue;
      for (let i = 0; i < stmtTokens.length - 1; i += 1) {
        const tok = stmtTokens[i];
        const next = stmtTokens[i + 1];
        if (tok.type !== 'ident' || !isSqlPunctuation(next, '(')) continue;
        const lower = tok.name.toLowerCase();
        if (!CONNECTION_LEVEL_UDF_SET.has(lower) || isSqlObjectName(stmtTokens, i)) continue;
        violations.push({
          file: `drizzle/${file}`,
          udf: lower,
          reason: 'persistent SQL migration must not reference connection-level SQLite UDFs',
        });
        break;
      }
    }
  }
  return violations;
}

function getCompanionSql(file, source) {
  const ts = loadTs();
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const sql = [];

  function visit(node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const argument = node.arguments[0];
      if ((method === 'exec' || method === 'prepare') && argument) {
        if (ts.isStringLiteralLike(argument)) {
          sql.push(argument.text);
        } else if (ts.isTemplateExpression(argument)) {
          let text = argument.head.text;
          for (const { expression, literal } of argument.templateSpans) {
            text += (ts.isStringLiteralLike(expression) ? expression.text : '?') + literal.text;
          }
          sql.push(text);
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(ast);
  return sql;
}

function isDrizzleBreakpoint(token) {
  return token.type === 'line_comment' && token.text.trimEnd() === DRIZZLE_BREAKPOINT;
}

/** Detect SQL comments outside string/identifier literals, ignoring Drizzle's `--> statement-breakpoint`. */
export function hasSqlComment(sql) {
  for (const tok of tokenizeSql(sql)) {
    if (tok.type === 'block_comment') return true;
    if (tok.type === 'line_comment' && !isDrizzleBreakpoint(tok)) return true;
  }
  return false;
}

/** Detect JS/TS comments using TypeScript's parser so regexes and template interpolations are handled accurately. */
export function hasTsComment(source) {
  const ts = loadTs();
  const sf = ts.createSourceFile('migration.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const checkedPos = new Set();

  function visit(node) {
    if (!checkedPos.has(node.pos)) {
      checkedPos.add(node.pos);
      if (
        ts.getLeadingCommentRanges(source, node.pos)?.length ||
        ts.getTrailingCommentRanges(source, node.pos)?.length
      ) {
        return true;
      }
    }
    for (const child of node.getChildren(sf)) {
      if (visit(child)) return true;
    }
    return false;
  }

  return visit(sf);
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
