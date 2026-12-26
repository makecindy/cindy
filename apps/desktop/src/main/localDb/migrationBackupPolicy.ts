import fs from 'node:fs';
import path from 'node:path';

import { hashMigrationContent, type MigrationFile } from './migrationRunner';

export type MigrationBackupDecisionReason =
  | 'additive-only'
  | 'legacy-version-preset'
  | 'beta-pin-pending'
  | 'non-additive-sql'
  | 'non-additive-script'
  | 'unreadable-migration';

export interface ClassifiedMigrationHashes {
  fileName: string;
  sqlHash: string;
  scriptHash: string | null;
}

export interface MigrationBackupDecision {
  requiresBackup: boolean;
  reason: MigrationBackupDecisionReason;
  triggerFileName?: string;
  readErrorCode?: string;
  classifiedHashes?: ClassifiedMigrationHashes[];
  sqlByFileName?: ReadonlyMap<string, string>;
  scriptHashByPath?: ReadonlyMap<string, string>;
}

interface SqlToken {
  type: 'ident' | 'number' | 'string' | 'punct' | 'comment';
  text: string;
  quoted?: boolean;
}

interface ScriptToken {
  type:
    | 'ident'
    | 'number'
    | 'string'
    | 'template'
    | 'template_head'
    | 'template_middle'
    | 'template_tail'
    | 'punct';
  text: string;
}

interface LocalFunctionDecl {
  name: string;
  params: string[];
  paramStart: number;
  paramEnd: number;
  bodyStart: number;
  bodyEnd: number;
}

const LEGACY_PRESET_SCHEMA_VERSION = 110;

const READ_ONLY_PRAGMAS = new Set(['TABLE_INFO', 'TABLE_XINFO', 'INDEX_LIST', 'INDEX_INFO']);

const READ_ONLY_SCHEMA_SOURCES = new Set([
  'SQLITE_MASTER',
  'SQLITE_SCHEMA',
  'PRAGMA_TABLE_INFO',
  'PRAGMA_TABLE_XINFO',
  'PRAGMA_INDEX_LIST',
  'PRAGMA_INDEX_INFO',
]);

const FORBIDDEN_SELECT_KEYWORDS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'REPLACE',
  'DROP',
  'ALTER',
  'CREATE',
  'ATTACH',
  'DETACH',
  'VACUUM',
  'REINDEX',
  'PRAGMA',
  'RETURNING',
  'WITH',
]);

const FORBIDDEN_WHERE_KEYWORDS = new Set([
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'REPLACE',
  'DROP',
  'ALTER',
  'CREATE',
  'ATTACH',
  'DETACH',
  'VACUUM',
  'REINDEX',
  'PRAGMA',
  'WITH',
]);

const FORBIDDEN_ALTER_ADD_KEYWORDS = new Set([
  'SELECT',
  'INSERT',
  'REPLACE',
  'DROP',
  'RENAME',
  'ALTER',
  'CREATE',
  'ATTACH',
  'DETACH',
  'VACUUM',
  'REINDEX',
  'PRAGMA',
  'WITH',
]);

const FORBIDDEN_DB_MEMBERS = new Set([
  'run',
  'database',
  'pragma',
  'transaction',
  'function',
  'aggregate',
  'table',
  'loadExtension',
  'unsafeMode',
  'backup',
  'close',
  'serialize',
  'iterate',
]);

const FORBIDDEN_SCRIPT_IDENTIFIERS = new Set([
  'require',
  'eval',
  'Function',
  'globalThis',
  'global',
  'process',
  'Reflect',
  'Proxy',
  'with',
  'arguments',
  'this',
  'Object',
  'Symbol',
  'constructor',
  '__proto__',
  'prototype',
  'apply',
  'call',
  'bind',
  'fs',
  'child_process',
]);

const REGEX_PREV_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'in',
  'instanceof',
  'typeof',
  'void',
  'delete',
  'new',
  'yield',
  'await',
  'of',
  'else',
  'do',
]);

const REGEX_PREV_NON_EXPRESSION_PUNCTS = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '?',
  '=',
  '!',
  '&',
  '|',
  '^',
  '~',
  '+',
  '-',
  '*',
  '/',
  '%',
  '<',
  '>',
]);

function tokenizeSql(sql: string): SqlToken[] | null {
  const tokens: SqlToken[] = [];
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f') {
      i += 1;
      continue;
    }

    if (ch === '-' && next === '-') {
      const start = i;
      while (i < len && sql[i] !== '\n' && sql[i] !== '\r') i += 1;
      tokens.push({ type: 'comment', text: sql.slice(start, i) });
      continue;
    }

    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      let closed = false;
      while (i < len) {
        if (sql[i] === '*' && sql[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) return null;
      tokens.push({ type: 'comment', text: sql.slice(start, i) });
      continue;
    }

    if (ch === "'") {
      const start = i;
      i += 1;
      let closed = false;
      while (i < len) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) return null;
      tokens.push({ type: 'string', text: sql.slice(start, i) });
      continue;
    }

    if ((ch === 'x' || ch === 'X') && next === "'") {
      const start = i;
      i += 2;
      let closed = false;
      while (i < len) {
        if (sql[i] === "'") {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) return null;
      tokens.push({ type: 'string', text: sql.slice(start, i) });
      continue;
    }

    if (ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      let name = '';
      let closed = false;
      while (i < len) {
        if (sql[i] === quote && sql[i + 1] === quote) {
          name += quote;
          i += 2;
          continue;
        }
        if (sql[i] === quote) {
          i += 1;
          closed = true;
          break;
        }
        name += sql[i];
        i += 1;
      }
      if (!closed) return null;
      tokens.push({ type: 'ident', text: name, quoted: true });
      continue;
    }

    if (ch === '[') {
      i += 1;
      let name = '';
      let closed = false;
      while (i < len) {
        if (sql[i] === ']') {
          i += 1;
          closed = true;
          break;
        }
        name += sql[i];
        i += 1;
      }
      if (!closed) return null;
      tokens.push({ type: 'ident', text: name, quoted: true });
      continue;
    }

    if (/[A-Za-z_\u0080-\uffff]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$\u0080-\uffff]/.test(sql[i])) i += 1;
      tokens.push({ type: 'ident', text: sql.slice(start, i), quoted: false });
      continue;
    }

    if (ch >= '0' && ch <= '9') {
      const start = i;
      i += 1;
      while (i < len && /[0-9A-Za-z._]/.test(sql[i])) i += 1;
      tokens.push({ type: 'number', text: sql.slice(start, i) });
      continue;
    }

    tokens.push({ type: 'punct', text: ch });
    i += 1;
  }

  return tokens;
}

function sqlKeyword(token: SqlToken | undefined): string | null {
  if (!token || token.type !== 'ident' || token.quoted) return null;
  return token.text.toUpperCase();
}

function isSqlPunct(token: SqlToken | undefined, text: string): boolean {
  return token?.type === 'punct' && token.text === text;
}

function splitSqlStatements(tokens: readonly SqlToken[]): SqlToken[][] {
  const statements: SqlToken[][] = [];
  let current: SqlToken[] = [];
  for (const token of tokens) {
    if (token.type === 'comment') continue;
    if (isSqlPunct(token, ';')) {
      if (current.length > 0) {
        statements.push(current);
        current = [];
      }
      continue;
    }
    current.push(token);
  }
  if (current.length > 0) statements.push(current);
  return statements;
}

function skipOptionalIfNotExists(tokens: readonly SqlToken[], start: number): number {
  if (
    sqlKeyword(tokens[start]) === 'IF' &&
    sqlKeyword(tokens[start + 1]) === 'NOT' &&
    sqlKeyword(tokens[start + 2]) === 'EXISTS'
  ) {
    return start + 3;
  }
  return start;
}

function consumeMainQualifiedName(tokens: readonly SqlToken[], start: number): number {
  const first = tokens[start];
  if (!first || first.type !== 'ident') return -1;
  if (isSqlPunct(tokens[start + 1], '.')) {
    if (first.text.toLowerCase() !== 'main') return -1;
    const second = tokens[start + 2];
    if (!second || second.type !== 'ident') return -1;
    return start + 3;
  }
  return start + 1;
}

function findMatchingParen(tokens: readonly SqlToken[], openIndex: number): number {
  if (!isSqlPunct(tokens[openIndex], '(')) return -1;
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    if (isSqlPunct(tokens[i], '(')) depth += 1;
    else if (isSqlPunct(tokens[i], ')')) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function hasBalancedParens(tokens: readonly SqlToken[], start: number, end: number): boolean {
  let depth = 0;
  for (let i = start; i < end; i += 1) {
    if (isSqlPunct(tokens[i], '(')) depth += 1;
    else if (isSqlPunct(tokens[i], ')')) {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function isAdditiveCreateTableStatement(tokens: readonly SqlToken[]): boolean {
  if (sqlKeyword(tokens[0]) !== 'CREATE' || sqlKeyword(tokens[1]) !== 'TABLE') return false;
  let idx = skipOptionalIfNotExists(tokens, 2);
  idx = consumeMainQualifiedName(tokens, idx);
  if (idx < 0) return false;
  const closeParen = findMatchingParen(tokens, idx);
  if (closeParen < 0 || closeParen <= idx + 1) return false;
  let tail = closeParen + 1;
  let expectOption = false;
  while (tail < tokens.length) {
    if (isSqlPunct(tokens[tail], ',')) {
      if (expectOption || tail === closeParen + 1) return false;
      expectOption = true;
      tail += 1;
      continue;
    }
    if (sqlKeyword(tokens[tail]) === 'WITHOUT' && sqlKeyword(tokens[tail + 1]) === 'ROWID') {
      expectOption = false;
      tail += 2;
      continue;
    }
    if (sqlKeyword(tokens[tail]) === 'STRICT') {
      expectOption = false;
      tail += 1;
      continue;
    }
    return false;
  }
  return !expectOption;
}

function isAdditiveCreateIndexStatement(tokens: readonly SqlToken[]): boolean {
  if (sqlKeyword(tokens[0]) !== 'CREATE') return false;
  let idx = 1;
  if (sqlKeyword(tokens[idx]) === 'UNIQUE') idx += 1;
  if (sqlKeyword(tokens[idx]) !== 'INDEX') return false;
  idx = skipOptionalIfNotExists(tokens, idx + 1);
  idx = consumeMainQualifiedName(tokens, idx);
  if (idx < 0 || sqlKeyword(tokens[idx]) !== 'ON') return false;
  idx += 1;
  if (tokens[idx]?.type !== 'ident') return false;
  idx += 1;
  const closeParen = findMatchingParen(tokens, idx);
  if (closeParen < 0 || closeParen <= idx + 1) return false;
  const tail = closeParen + 1;
  if (tail === tokens.length) return true;
  if (sqlKeyword(tokens[tail]) !== 'WHERE' || tail + 1 >= tokens.length) return false;
  if (!hasBalancedParens(tokens, tail + 1, tokens.length)) return false;
  for (let i = tail + 1; i < tokens.length; i += 1) {
    const kw = sqlKeyword(tokens[i]);
    if (kw && FORBIDDEN_WHERE_KEYWORDS.has(kw)) return false;
  }
  return true;
}

function isAdditiveAlterTableAddColumnStatement(tokens: readonly SqlToken[]): boolean {
  if (sqlKeyword(tokens[0]) !== 'ALTER' || sqlKeyword(tokens[1]) !== 'TABLE') return false;
  let idx = consumeMainQualifiedName(tokens, 2);
  if (idx < 0 || sqlKeyword(tokens[idx]) !== 'ADD') return false;
  idx += 1;
  if (sqlKeyword(tokens[idx]) === 'COLUMN') idx += 1;
  if (tokens[idx]?.type !== 'ident') return false;
  if (!hasBalancedParens(tokens, idx + 1, tokens.length)) return false;
  for (let i = idx + 1; i < tokens.length; i += 1) {
    const kw = sqlKeyword(tokens[i]);
    if (!kw) continue;
    if (FORBIDDEN_ALTER_ADD_KEYWORDS.has(kw)) return false;
    if ((kw === 'DELETE' || kw === 'UPDATE') && sqlKeyword(tokens[i - 1]) !== 'ON') return false;
  }
  return true;
}

function isLiteralNoopSelectStatement(tokens: readonly SqlToken[]): boolean {
  return tokens.length === 2 && sqlKeyword(tokens[0]) === 'SELECT' && tokens[1].type === 'number';
}

export function isAdditiveOnlyMigrationSql(
  sql: string,
  options: { allowNoopSelect?: boolean } = {},
): boolean {
  const allowNoopSelect = options.allowNoopSelect ?? true;
  const tokens = tokenizeSql(sql);
  if (!tokens) return false;
  const statements = splitSqlStatements(tokens);
  if (statements.length === 0) return false;
  for (const stmt of statements) {
    if (allowNoopSelect && isLiteralNoopSelectStatement(stmt)) continue;
    if (isAdditiveCreateTableStatement(stmt)) continue;
    if (isAdditiveCreateIndexStatement(stmt)) continue;
    if (isAdditiveAlterTableAddColumnStatement(stmt)) continue;
    return false;
  }
  return true;
}

function isReadOnlySchemaQuerySql(sql: string): boolean {
  const tokens = tokenizeSql(sql);
  if (!tokens) return false;
  const statements = splitSqlStatements(tokens);
  if (statements.length !== 1) return false;
  const stmt = statements[0];
  const k0 = sqlKeyword(stmt[0]);

  if (k0 === 'PRAGMA') {
    const pragmaName = sqlKeyword(stmt[1]);
    if (!pragmaName || !READ_ONLY_PRAGMAS.has(pragmaName)) return false;
    const closeParen = findMatchingParen(stmt, 2);
    if (closeParen < 0 || closeParen !== stmt.length - 1) return false;
    if (closeParen !== 4) return false;
    const arg = stmt[3];
    return arg.type === 'ident' || arg.type === 'string' || isSqlPunct(arg, '?');
  }

  if (k0 === 'SELECT') {
    if (!hasBalancedParens(stmt, 0, stmt.length)) return false;
    let fromIndex = -1;
    for (let i = 1; i < stmt.length; i += 1) {
      const kw = sqlKeyword(stmt[i]);
      if (kw && FORBIDDEN_SELECT_KEYWORDS.has(kw)) return false;
      if (kw === 'FROM') {
        if (fromIndex !== -1) return false;
        fromIndex = i;
      }
    }
    if (fromIndex < 0) return false;
    for (let i = 1; i < fromIndex; i += 1) {
      if (isSqlPunct(stmt[i], '(')) return false;
    }
    const source = stmt[fromIndex + 1];
    if (!source || source.type !== 'ident') return false;
    const sourceUpper = source.text.toUpperCase();
    if (!READ_ONLY_SCHEMA_SOURCES.has(sourceUpper)) return false;
    let parenDepth = 0;
    for (let i = fromIndex + 2; i < stmt.length; i += 1) {
      if (isSqlPunct(stmt[i], '(')) {
        parenDepth += 1;
        continue;
      }
      if (isSqlPunct(stmt[i], ')')) {
        parenDepth -= 1;
        continue;
      }
      if (parenDepth === 0 && isSqlPunct(stmt[i], ',')) return false;
      const kw = sqlKeyword(stmt[i]);
      if (kw === 'JOIN' || kw === 'UNION' || kw === 'SELECT') return false;
    }
    return true;
  }

  return false;
}

function readJsEscape(source: string, index: number): { value: string; next: number } | null {
  if (index >= source.length) return null;
  const ch = source[index];
  switch (ch) {
    case 'n':
      return { value: '\n', next: index + 1 };
    case 'r':
      return { value: '\r', next: index + 1 };
    case 't':
      return { value: '\t', next: index + 1 };
    case '\\':
      return { value: '\\', next: index + 1 };
    case "'":
      return { value: "'", next: index + 1 };
    case '"':
      return { value: '"', next: index + 1 };
    case '`':
      return { value: '`', next: index + 1 };
    case '$':
      return { value: '$', next: index + 1 };
    case '\n':
      return { value: '', next: index + 1 };
    case '\r':
      return { value: '', next: source[index + 1] === '\n' ? index + 2 : index + 1 };
    default:
      return null;
  }
}

function canStartRegex(prev: ScriptToken | undefined): boolean {
  if (!prev) return true;
  if (prev.type === 'ident') return REGEX_PREV_KEYWORDS.has(prev.text);
  if (prev.type === 'punct') return REGEX_PREV_NON_EXPRESSION_PUNCTS.has(prev.text);
  return false;
}

function tokenizeScript(source: string): ScriptToken[] | null {
  if (source.includes('\u2028') || source.includes('\u2029')) return null;
  const tokens: ScriptToken[] = [];
  const templateBraceDepths: number[] = [];
  let braceDepth = 0;
  let i = 0;
  const len = source.length;

  const scanTemplateChunk = (isHead: boolean): boolean => {
    let text = '';
    while (i < len) {
      const ch = source[i];
      if (ch === '\\') {
        const escaped = readJsEscape(source, i + 1);
        if (!escaped) return false;
        text += escaped.value;
        i = escaped.next;
        continue;
      }
      if (ch === '`') {
        i += 1;
        tokens.push({ type: isHead ? 'template' : 'template_tail', text });
        return true;
      }
      if (ch === '$' && source[i + 1] === '{') {
        i += 2;
        tokens.push({ type: isHead ? 'template_head' : 'template_middle', text });
        templateBraceDepths.push(braceDepth);
        braceDepth += 1;
        return true;
      }
      text += ch;
      i += 1;
    }
    return false;
  };

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f') {
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && source[i] !== '\n' && source[i] !== '\r') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      let closed = false;
      while (i < len) {
        if (source[i] === '*' && source[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) return null;
      continue;
    }

    if (ch === '/' && canStartRegex(tokens[tokens.length - 1])) {
      return null;
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      let text = '';
      let closed = false;
      while (i < len) {
        const c = source[i];
        if (c === '\n' || c === '\r') return null;
        if (c === '\\') {
          const escaped = readJsEscape(source, i + 1);
          if (!escaped) return null;
          text += escaped.value;
          i = escaped.next;
          continue;
        }
        if (c === quote) {
          i += 1;
          closed = true;
          break;
        }
        text += c;
        i += 1;
      }
      if (!closed) return null;
      tokens.push({ type: 'string', text });
      continue;
    }

    if (ch === '`') {
      i += 1;
      if (!scanTemplateChunk(true)) return null;
      continue;
    }

    if (ch === '}') {
      braceDepth -= 1;
      if (braceDepth < 0) return null;
      i += 1;
      if (
        templateBraceDepths.length > 0 &&
        templateBraceDepths[templateBraceDepths.length - 1] === braceDepth
      ) {
        templateBraceDepths.pop();
        if (!scanTemplateChunk(false)) return null;
      } else {
        tokens.push({ type: 'punct', text: '}' });
      }
      continue;
    }

    if (ch === '{') {
      braceDepth += 1;
      tokens.push({ type: 'punct', text: '{' });
      i += 1;
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/.test(source[i])) i += 1;
      tokens.push({ type: 'ident', text: source.slice(start, i) });
      continue;
    }

    if (ch >= '0' && ch <= '9') {
      const start = i;
      i += 1;
      while (i < len && /[0-9A-Za-z._]/.test(source[i])) i += 1;
      tokens.push({ type: 'number', text: source.slice(start, i) });
      continue;
    }

    if ('()[],.;:?=!&|^~+-*/%<>'.includes(ch)) {
      tokens.push({ type: 'punct', text: ch });
      i += 1;
      continue;
    }

    return null;
  }

  if (braceDepth !== 0 || templateBraceDepths.length !== 0) return null;
  return tokens;
}

function isScriptPunct(token: ScriptToken | undefined, text: string): boolean {
  return token?.type === 'punct' && token.text === text;
}

function isScriptIdent(token: ScriptToken | undefined, text?: string): boolean {
  if (!token || token.type !== 'ident') return false;
  return text === undefined || token.text === text;
}

function findMatchingScriptDelimiter(
  tokens: readonly ScriptToken[],
  openIndex: number,
  open: string,
  close: string,
): number {
  if (!isScriptPunct(tokens[openIndex], open)) return -1;
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    if (isScriptPunct(tokens[i], open)) depth += 1;
    else if (isScriptPunct(tokens[i], close)) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseSimpleFunctionParams(
  tokens: readonly ScriptToken[],
  openParen: number,
  closeParen: number,
): string[] | null {
  const params: string[] = [];
  let i = openParen + 1;
  while (i < closeParen) {
    if (!isScriptIdent(tokens[i])) return null;
    params.push(tokens[i].text);
    i += 1;
    if (isScriptPunct(tokens[i], '?')) i += 1;
    if (isScriptPunct(tokens[i], ':')) {
      i += 1;
      let nested = 0;
      let angle = 0;
      while (i < closeParen) {
        if (nested === 0 && angle === 0 && isScriptPunct(tokens[i], ',')) break;
        if (isScriptPunct(tokens[i], '=') && nested === 0 && angle === 0) return null;
        if (
          isScriptPunct(tokens[i], '(') ||
          isScriptPunct(tokens[i], '[') ||
          isScriptPunct(tokens[i], '{')
        ) {
          nested += 1;
        } else if (
          isScriptPunct(tokens[i], ')') ||
          isScriptPunct(tokens[i], ']') ||
          isScriptPunct(tokens[i], '}')
        ) {
          nested -= 1;
          if (nested < 0) return null;
        } else if (isScriptPunct(tokens[i], '<')) {
          angle += 1;
        } else if (isScriptPunct(tokens[i], '>') && angle > 0) {
          angle -= 1;
        }
        i += 1;
      }
      if (nested !== 0 || angle !== 0) return null;
    }
    if (i < closeParen) {
      if (!isScriptPunct(tokens[i], ',')) return null;
      i += 1;
    }
  }
  return params;
}

function skipFunctionReturnType(tokens: readonly ScriptToken[], start: number): number {
  let i = start;
  if (!isScriptPunct(tokens[i], ':')) return i;
  i += 1;
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  while (i < tokens.length) {
    if (angle === 0 && paren === 0 && bracket === 0 && isScriptPunct(tokens[i], '{')) {
      return i;
    }
    if (isScriptPunct(tokens[i], '<')) angle += 1;
    else if (isScriptPunct(tokens[i], '>')) {
      if (angle <= 0) return -1;
      angle -= 1;
    } else if (isScriptPunct(tokens[i], '(')) paren += 1;
    else if (isScriptPunct(tokens[i], ')')) {
      if (paren <= 0) return -1;
      paren -= 1;
    } else if (isScriptPunct(tokens[i], '[')) bracket += 1;
    else if (isScriptPunct(tokens[i], ']')) {
      if (bracket <= 0) return -1;
      bracket -= 1;
    } else if (isScriptPunct(tokens[i], '{')) {
      const closeBrace = findMatchingScriptDelimiter(tokens, i, '{', '}');
      if (closeBrace < 0) return -1;
      i = closeBrace;
    } else if (isScriptPunct(tokens[i], ';')) {
      return -1;
    }
    i += 1;
  }
  return -1;
}

function parseTopLevelScript(tokens: readonly ScriptToken[]): {
  functions: Map<string, LocalFunctionDecl>;
  runDecl: LocalFunctionDecl;
  exportStart: number;
  exportEnd: number;
} | null {
  const functions = new Map<string, LocalFunctionDecl>();
  let exportStart = -1;
  let exportEnd = -1;
  let i = 0;

  while (i < tokens.length) {
    if (isScriptPunct(tokens[i], ';')) {
      i += 1;
      continue;
    }

    if (isScriptIdent(tokens[i], 'import')) {
      if (!isScriptIdent(tokens[i + 1], 'type')) return null;
      let j = i + 2;
      while (j < tokens.length && !isScriptIdent(tokens[j], 'from')) {
        if (isScriptPunct(tokens[j], ';')) return null;
        j += 1;
      }
      if (!isScriptIdent(tokens[j], 'from') || tokens[j + 1]?.type !== 'string') return null;
      i = j + 2;
      if (isScriptPunct(tokens[i], ';')) i += 1;
      continue;
    }

    if (isScriptIdent(tokens[i], 'function')) {
      const nameTok = tokens[i + 1];
      if (!isScriptIdent(nameTok)) return null;
      if (functions.has(nameTok.text)) return null;
      const openParen = i + 2;
      const closeParen = findMatchingScriptDelimiter(tokens, openParen, '(', ')');
      if (closeParen < 0) return null;
      const params = parseSimpleFunctionParams(tokens, openParen, closeParen);
      if (!params) return null;
      const bodyStart = skipFunctionReturnType(tokens, closeParen + 1);
      if (bodyStart < 0 || !isScriptPunct(tokens[bodyStart], '{')) return null;
      const bodyEnd = findMatchingScriptDelimiter(tokens, bodyStart, '{', '}');
      if (bodyEnd < 0) return null;
      functions.set(nameTok.text, {
        name: nameTok.text,
        params,
        paramStart: openParen,
        paramEnd: closeParen,
        bodyStart,
        bodyEnd,
      });
      i = bodyEnd + 1;
      continue;
    }

    if (
      exportStart < 0 &&
      isScriptIdent(tokens[i], 'module') &&
      isScriptPunct(tokens[i + 1], '.') &&
      isScriptIdent(tokens[i + 2], 'exports') &&
      isScriptPunct(tokens[i + 3], '=') &&
      isScriptPunct(tokens[i + 4], '{')
    ) {
      const closeBrace = findMatchingScriptDelimiter(tokens, i + 4, '{', '}');
      if (closeBrace < 0) return null;
      const inner = tokens.slice(i + 5, closeBrace);
      const trimmed =
        inner.length > 0 && isScriptPunct(inner[inner.length - 1], ',')
          ? inner.slice(0, -1)
          : inner;
      const shorthand = trimmed.length === 1 && isScriptIdent(trimmed[0], 'run');
      const explicit =
        trimmed.length === 3 &&
        isScriptIdent(trimmed[0], 'run') &&
        isScriptPunct(trimmed[1], ':') &&
        isScriptIdent(trimmed[2], 'run');
      if (!shorthand && !explicit) return null;
      exportStart = i;
      exportEnd = closeBrace;
      i = closeBrace + 1;
      if (isScriptPunct(tokens[i], ';')) i += 1;
      continue;
    }

    if (
      exportStart < 0 &&
      isScriptIdent(tokens[i], 'exports') &&
      isScriptPunct(tokens[i + 1], '.') &&
      isScriptIdent(tokens[i + 2], 'run') &&
      isScriptPunct(tokens[i + 3], '=') &&
      isScriptIdent(tokens[i + 4], 'run')
    ) {
      exportStart = i;
      exportEnd = i + 4;
      i += 5;
      if (isScriptPunct(tokens[i], ';')) i += 1;
      continue;
    }

    return null;
  }

  const runDecl = functions.get('run');
  if (!runDecl || exportStart < 0 || runDecl.params.length !== 1) return null;
  return { functions, runDecl, exportStart, exportEnd };
}

function isInterpolatedReadOnlyPragmaTemplate(
  tokens: readonly ScriptToken[],
  argStart: number,
  argEnd: number,
): boolean {
  if (argEnd - argStart !== 3) return false;
  const head = tokens[argStart];
  const expr = tokens[argStart + 1];
  const tail = tokens[argStart + 2];
  if (head?.type !== 'template_head' || expr?.type !== 'ident' || tail?.type !== 'template_tail') {
    return false;
  }
  const match = /^\s*PRAGMA\s+(table_info|table_xinfo|index_list|index_info)\s*\(\s*(['"])$/i.exec(
    head.text,
  );
  if (!match) return false;
  const quote = match[2];
  return tail.text.trim() === `${quote})`;
}

function isAllowedExecArg(
  tokens: readonly ScriptToken[],
  openParen: number,
  closeParen: number,
): boolean {
  let argEnd = closeParen;
  if (argEnd > openParen + 1 && isScriptPunct(tokens[argEnd - 1], ',')) {
    argEnd -= 1;
  }
  if (argEnd - (openParen + 1) !== 1) return false;
  const arg = tokens[openParen + 1];
  if (arg.type !== 'string' && arg.type !== 'template') return false;
  return isAdditiveOnlyMigrationSql(arg.text, { allowNoopSelect: false });
}

function isAllowedPrepareArg(
  tokens: readonly ScriptToken[],
  openParen: number,
  closeParen: number,
): boolean {
  let argEnd = closeParen;
  if (argEnd > openParen + 1 && isScriptPunct(tokens[argEnd - 1], ',')) {
    argEnd -= 1;
  }
  const argStart = openParen + 1;
  if (argEnd - argStart === 1) {
    const arg = tokens[argStart];
    if (arg.type !== 'string' && arg.type !== 'template') return false;
    return isReadOnlySchemaQuerySql(arg.text);
  }
  return isInterpolatedReadOnlyPragmaTemplate(tokens, argStart, argEnd);
}

function hasImmediateReadOnlyStatementChain(
  tokens: readonly ScriptToken[],
  prepareCloseParen: number,
): boolean {
  let cursor = prepareCloseParen + 1;
  while (
    isScriptPunct(tokens[cursor], '.') &&
    (isScriptIdent(tokens[cursor + 1], 'pluck') || isScriptIdent(tokens[cursor + 1], 'raw')) &&
    isScriptPunct(tokens[cursor + 2], '(')
  ) {
    const closeMod = findMatchingScriptDelimiter(tokens, cursor + 2, '(', ')');
    if (closeMod < 0) return false;
    cursor = closeMod + 1;
  }
  if (
    !isScriptPunct(tokens[cursor], '.') ||
    (!isScriptIdent(tokens[cursor + 1], 'all') && !isScriptIdent(tokens[cursor + 1], 'get')) ||
    !isScriptPunct(tokens[cursor + 2], '(')
  ) {
    return false;
  }
  return findMatchingScriptDelimiter(tokens, cursor + 2, '(', ')') >= 0;
}

function findEnclosingCallArgumentPosition(
  tokens: readonly ScriptToken[],
  index: number,
  bodyStart: number,
): { callee: string; argIndex: number } | null {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let argIndex = 0;
  for (let i = index - 1; i > bodyStart; i -= 1) {
    const tok = tokens[i];
    if (isScriptPunct(tok, ')')) parenDepth += 1;
    else if (isScriptPunct(tok, ']')) bracketDepth += 1;
    else if (isScriptPunct(tok, '}')) braceDepth += 1;
    else if (isScriptPunct(tok, '(')) {
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        const callee = tokens[i - 1];
        if (
          !isScriptIdent(callee) ||
          isScriptPunct(tokens[i - 2], '.') ||
          isScriptIdent(tokens[i - 2], 'new')
        ) {
          return null;
        }
        return { callee: callee.text, argIndex };
      }
      parenDepth -= 1;
    } else if (isScriptPunct(tok, '[')) {
      if (bracketDepth === 0) return null;
      bracketDepth -= 1;
    } else if (isScriptPunct(tok, '{')) {
      if (braceDepth === 0) return null;
      braceDepth -= 1;
    } else if (
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      isScriptPunct(tok, ',')
    ) {
      argIndex += 1;
    }
  }
  return null;
}

export function isAdditiveOnlyCompanionScript(source: string): boolean {
  const tokens = tokenizeScript(source);
  if (!tokens) return false;
  const parsed = parseTopLevelScript(tokens);
  if (!parsed) return false;

  const { functions, runDecl } = parsed;

  for (const fn of functions.values()) {
    if (fn.params.some((param) => functions.has(param))) return false;
    for (let i = fn.bodyStart + 1; i < fn.bodyEnd; i += 1) {
      const tok = tokens[i];
      if (!isScriptIdent(tok)) continue;
      const prev = tokens[i - 1];
      const next = tokens[i + 1];
      const afterDot = isScriptPunct(prev, '.');
      if (afterDot && FORBIDDEN_DB_MEMBERS.has(tok.text)) return false;
      if (afterDot && (tok.text === 'exec' || tok.text === 'prepare')) {
        if (!isScriptPunct(next, '(')) return false;
        const closeParen = findMatchingScriptDelimiter(tokens, i + 1, '(', ')');
        if (closeParen < 0) return false;
        if (tok.text === 'exec') {
          if (!isAllowedExecArg(tokens, i + 1, closeParen)) return false;
          const afterCall = tokens[closeParen + 1];
          if (!isScriptPunct(afterCall, ';') && !isScriptPunct(afterCall, '}')) return false;
        } else if (
          !isAllowedPrepareArg(tokens, i + 1, closeParen) ||
          !hasImmediateReadOnlyStatementChain(tokens, closeParen)
        ) {
          return false;
        }
      }
      if (FORBIDDEN_SCRIPT_IDENTIFIERS.has(tok.text)) return false;
      if (tok.text === 'import' || tok.text === 'module' || tok.text === 'exports') return false;
      if (tok.text === 'function' || tok.text === 'class') return false;
      if (functions.has(tok.text)) {
        if (afterDot || !isScriptPunct(next, '(')) return false;
        if (
          isScriptIdent(prev, 'const') ||
          isScriptIdent(prev, 'let') ||
          isScriptIdent(prev, 'var') ||
          isScriptIdent(prev, 'new')
        ) {
          return false;
        }
      }
    }
  }

  const dbParamByFunction = new Map<string, Set<string>>();
  dbParamByFunction.set('run', new Set([runDecl.params[0]]));

  let changed = true;
  let execCount = 0;

  while (changed) {
    changed = false;
    execCount = 0;

    for (const [fnName, dbParams] of dbParamByFunction.entries()) {
      const fn = functions.get(fnName);
      if (!fn) return false;

      for (let i = fn.bodyStart + 1; i < fn.bodyEnd; i += 1) {
        const tok = tokens[i];
        if (!isScriptIdent(tok) || !dbParams.has(tok.text)) continue;

        const prev = tokens[i - 1];
        const next = tokens[i + 1];

        if (isScriptPunct(prev, '.')) continue;
        if (isScriptPunct(next, ':') && (isScriptPunct(prev, '{') || isScriptPunct(prev, ','))) {
          continue;
        }
        if (
          isScriptIdent(prev, 'const') ||
          isScriptIdent(prev, 'let') ||
          isScriptIdent(prev, 'var')
        ) {
          return false;
        }

        if (isScriptPunct(next, '.')) {
          const method = tokens[i + 2];
          const openParen = i + 3;
          if (!isScriptIdent(method) || !isScriptPunct(tokens[openParen], '(')) return false;
          const closeParen = findMatchingScriptDelimiter(tokens, openParen, '(', ')');
          if (closeParen < 0) return false;

          if (method.text === 'exec') {
            if (
              !isScriptPunct(prev, '{') &&
              !isScriptPunct(prev, '}') &&
              !isScriptPunct(prev, ';') &&
              !isScriptPunct(prev, ')') &&
              !isScriptIdent(prev, 'else')
            ) {
              return false;
            }
            const afterCall = tokens[closeParen + 1];
            if (!isScriptPunct(afterCall, ';') && !isScriptPunct(afterCall, '}')) return false;
            if (!isAllowedExecArg(tokens, openParen, closeParen)) return false;
            execCount += 1;
            continue;
          }
          if (method.text === 'prepare') {
            if (
              !isAllowedPrepareArg(tokens, openParen, closeParen) ||
              !hasImmediateReadOnlyStatementChain(tokens, closeParen)
            ) {
              return false;
            }
            continue;
          }
          return false;
        }

        if (
          (isScriptPunct(prev, '(') || isScriptPunct(prev, ',')) &&
          (isScriptPunct(next, ')') || isScriptPunct(next, ','))
        ) {
          const call = findEnclosingCallArgumentPosition(tokens, i, fn.bodyStart);
          if (!call) return false;
          const targetFn = functions.get(call.callee);
          if (!targetFn || call.argIndex >= targetFn.params.length) return false;
          const targetParam = targetFn.params[call.argIndex];
          let targetSet = dbParamByFunction.get(call.callee);
          if (!targetSet) {
            targetSet = new Set();
            dbParamByFunction.set(call.callee, targetSet);
          }
          if (!targetSet.has(targetParam)) {
            targetSet.add(targetParam);
            changed = true;
          }
          continue;
        }

        return false;
      }
    }
  }

  return execCount > 0;
}

export function decideMigrationBackupRequirement(options: {
  currentVersion: number;
  pending: readonly MigrationFile[];
  betaPinRequired: boolean;
}): MigrationBackupDecision {
  if (options.currentVersion < LEGACY_PRESET_SCHEMA_VERSION) {
    return { requiresBackup: true, reason: 'legacy-version-preset' };
  }
  if (options.betaPinRequired) {
    return { requiresBackup: true, reason: 'beta-pin-pending' };
  }

  const classifiedHashes: ClassifiedMigrationHashes[] = [];
  const sqlByFileName = new Map<string, string>();
  const scriptHashByPath = new Map<string, string>();

  for (const migration of options.pending) {
    let sql: string;
    try {
      sql = fs.readFileSync(migration.sqlPath, 'utf-8');
    } catch (err) {
      return {
        requiresBackup: true,
        reason: 'unreadable-migration',
        triggerFileName: migration.fileName,
        readErrorCode: err instanceof Error && 'code' in err ? String(err.code) : 'UNKNOWN',
      };
    }

    if (!isAdditiveOnlyMigrationSql(sql, { allowNoopSelect: true })) {
      return {
        requiresBackup: true,
        reason: 'non-additive-sql',
        triggerFileName: migration.fileName,
      };
    }

    let scriptHash: string | null = null;
    if (migration.tsScriptPath) {
      let scriptSource: string;
      try {
        scriptSource = fs.readFileSync(migration.tsScriptPath, 'utf-8');
      } catch (err) {
        return {
          requiresBackup: true,
          reason: 'unreadable-migration',
          triggerFileName: path.basename(migration.tsScriptPath),
          readErrorCode: err instanceof Error && 'code' in err ? String(err.code) : 'UNKNOWN',
        };
      }
      if (!isAdditiveOnlyCompanionScript(scriptSource)) {
        return {
          requiresBackup: true,
          reason: 'non-additive-script',
          triggerFileName: path.basename(migration.tsScriptPath),
        };
      }
      scriptHash = hashMigrationContent(scriptSource);
      scriptHashByPath.set(migration.tsScriptPath, scriptHash);
    }

    sqlByFileName.set(migration.fileName, sql);
    classifiedHashes.push({
      fileName: migration.fileName,
      sqlHash: hashMigrationContent(sql),
      scriptHash,
    });
  }

  return {
    requiresBackup: false,
    reason: 'additive-only',
    classifiedHashes,
    sqlByFileName,
    scriptHashByPath,
  };
}
