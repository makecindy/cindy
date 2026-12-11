export type CodeTokenKind =
  | 'plain'
  | 'keyword'
  | 'string'
  | 'comment'
  | 'number'
  | 'function'
  | 'property';

export const syntaxColorKey = {
  keyword: 'syntaxKeyword',
  string: 'syntaxString',
  comment: 'syntaxComment',
  number: 'syntaxNumber',
  function: 'syntaxFunction',
  property: 'syntaxProperty',
} as const satisfies Record<Exclude<CodeTokenKind, 'plain'>, string>;

export interface CodeToken {
  readonly text: string;
  readonly kind: CodeTokenKind;
}

type SyntaxFamily = 'c' | 'hash' | 'sql' | 'css' | 'markup' | 'json' | 'generic';

const C_KEYWORDS = [
  'abstract', 'as', 'async', 'await', 'boolean', 'break', 'case', 'catch', 'char', 'class',
  'const', 'constructor', 'continue', 'debugger', 'declare', 'default', 'delete', 'do',
  'double', 'else', 'enum', 'export', 'extends', 'false', 'final', 'finally', 'float', 'for',
  'from', 'function', 'get', 'goto', 'if', 'implements', 'import', 'in', 'instanceof', 'int',
  'interface', 'is', 'let', 'long', 'namespace', 'new', 'null', 'of', 'override', 'package',
  'private', 'protected', 'public', 'readonly', 'return', 'satisfies', 'set', 'static',
  'struct', 'super', 'switch', 'this', 'throw', 'throws', 'true', 'try', 'type', 'typeof',
  'undefined', 'union', 'unsigned', 'var', 'void', 'while', 'with', 'yield',
];

const GO_KEYWORDS = [
  'break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else', 'fallthrough',
  'false', 'for', 'func', 'go', 'goto', 'if', 'import', 'interface', 'map', 'nil', 'package',
  'range', 'return', 'select', 'struct', 'switch', 'true', 'type', 'var',
];

const RUST_KEYWORDS = [
  'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else', 'enum',
  'extern', 'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move',
  'mut', 'pub', 'ref', 'return', 'self', 'static', 'struct', 'super', 'trait', 'true', 'type',
  'unsafe', 'use', 'where', 'while',
];

const PYTHON_KEYWORDS = [
  'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif',
  'else', 'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is',
  'lambda', 'None', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'True', 'try',
  'while', 'with', 'yield',
];

const SHELL_KEYWORDS = [
  'case', 'cd', 'do', 'done', 'echo', 'elif', 'else', 'esac', 'exit', 'export', 'fi', 'for',
  'function', 'if', 'in', 'local', 'return', 'set', 'source', 'then', 'unset', 'until',
  'while',
];

const SQL_KEYWORDS = [
  'and', 'alter', 'as', 'asc', 'by', 'case', 'create', 'delete', 'desc', 'distinct', 'drop',
  'else', 'end', 'exists', 'from', 'group', 'having', 'in', 'index', 'inner', 'insert',
  'into', 'is', 'join', 'left', 'like', 'limit', 'not', 'null', 'offset', 'on', 'or', 'order',
  'outer', 'primary', 'select', 'set', 'table', 'then', 'union', 'update', 'values', 'when',
  'where', 'with',
];

const RUBY_KEYWORDS = [
  'begin', 'break', 'case', 'class', 'def', 'do', 'else', 'elsif', 'end', 'ensure', 'false',
  'for', 'if', 'in', 'module', 'next', 'nil', 'not', 'or', 'require', 'rescue', 'return',
  'self', 'then', 'true', 'unless', 'until', 'when', 'while', 'yield',
];

const YAML_KEYWORDS = ['false', 'no', 'null', 'true', 'yes'];

interface LanguageSpec {
  readonly family: SyntaxFamily;
  readonly keywords: readonly string[];
  readonly caseSensitive?: boolean;
}

const C_LIKE: LanguageSpec = { family: 'c', keywords: C_KEYWORDS, caseSensitive: true };

const LANGUAGES: Readonly<Record<string, LanguageSpec>> = {
  bash: { family: 'hash', keywords: SHELL_KEYWORDS, caseSensitive: true },
  c: C_LIKE,
  'c++': C_LIKE,
  cjs: C_LIKE,
  cpp: C_LIKE,
  cs: C_LIKE,
  csharp: C_LIKE,
  css: { family: 'css', keywords: [], caseSensitive: false },
  dart: C_LIKE,
  go: { family: 'c', keywords: GO_KEYWORDS, caseSensitive: true },
  golang: { family: 'c', keywords: GO_KEYWORDS, caseSensitive: true },
  html: { family: 'markup', keywords: [], caseSensitive: false },
  java: C_LIKE,
  javascript: C_LIKE,
  js: C_LIKE,
  json: { family: 'json', keywords: ['false', 'null', 'true'], caseSensitive: true },
  json5: { family: 'c', keywords: ['false', 'null', 'true'], caseSensitive: true },
  jsonc: { family: 'c', keywords: ['false', 'null', 'true'], caseSensitive: true },
  jsx: C_LIKE,
  kotlin: C_LIKE,
  kt: C_LIKE,
  mjs: C_LIKE,
  mysql: { family: 'sql', keywords: SQL_KEYWORDS, caseSensitive: false },
  php: { family: 'c', keywords: C_KEYWORDS, caseSensitive: true },
  postgres: { family: 'sql', keywords: SQL_KEYWORDS, caseSensitive: false },
  psql: { family: 'sql', keywords: SQL_KEYWORDS, caseSensitive: false },
  py: { family: 'hash', keywords: PYTHON_KEYWORDS, caseSensitive: true },
  python: { family: 'hash', keywords: PYTHON_KEYWORDS, caseSensitive: true },
  rb: { family: 'hash', keywords: RUBY_KEYWORDS, caseSensitive: true },
  ruby: { family: 'hash', keywords: RUBY_KEYWORDS, caseSensitive: true },
  rs: { family: 'c', keywords: RUST_KEYWORDS, caseSensitive: true },
  rust: { family: 'c', keywords: RUST_KEYWORDS, caseSensitive: true },
  scala: C_LIKE,
  scss: { family: 'css', keywords: [], caseSensitive: false },
  sh: { family: 'hash', keywords: SHELL_KEYWORDS, caseSensitive: true },
  shell: { family: 'hash', keywords: SHELL_KEYWORDS, caseSensitive: true },
  sql: { family: 'sql', keywords: SQL_KEYWORDS, caseSensitive: false },
  sqlite: { family: 'sql', keywords: SQL_KEYWORDS, caseSensitive: false },
  svelte: { family: 'markup', keywords: [], caseSensitive: false },
  swift: C_LIKE,
  toml: { family: 'hash', keywords: YAML_KEYWORDS, caseSensitive: true },
  ts: C_LIKE,
  tsx: C_LIKE,
  typescript: C_LIKE,
  vue: { family: 'markup', keywords: [], caseSensitive: false },
  xml: { family: 'markup', keywords: [], caseSensitive: false },
  yaml: { family: 'hash', keywords: YAML_KEYWORDS, caseSensitive: true },
  yml: { family: 'hash', keywords: YAML_KEYWORDS, caseSensitive: true },
  zsh: { family: 'hash', keywords: SHELL_KEYWORDS, caseSensitive: true },
};

export function codeLanguageForFile(name: string): string | undefined {
  const extension = /\.([^.\\/]+)$/.exec(name)?.[1].toLowerCase();
  if (!extension) return undefined;
  switch (extension) {
    case 'h': return 'c';
    case 'cc': case 'cxx': case 'hh': case 'hpp': case 'hxx': return 'cpp';
    case 'cts': case 'mts': return 'ts';
    case 'kts': return 'kt';
    case 'htm': case 'xhtml': return 'html';
    case 'svg': case 'plist': return 'xml';
    case 'jsonl': case 'ndjson': case 'geojson': return 'json';
    default: return Object.prototype.hasOwnProperty.call(LANGUAGES, extension) ? extension : undefined;
  }
}

const GENERIC_SPEC: LanguageSpec = { family: 'generic', keywords: [], caseSensitive: true };

function resolveSpec(language: string | undefined): LanguageSpec {
  if (!language) return GENERIC_SPEC;
  const key = language.trim().toLowerCase();
  return LANGUAGES[key] ?? GENERIC_SPEC;
}

const keywordSets = new WeakMap<LanguageSpec, ReadonlySet<string>>();
function keywordsFor(spec: LanguageSpec): ReadonlySet<string> {
  let keywords = keywordSets.get(spec);
  if (!keywords) {
    keywords = new Set(spec.caseSensitive === false
      ? spec.keywords.map(word => word.toLowerCase()) : spec.keywords);
    keywordSets.set(spec, keywords);
  }
  return keywords;
}

function isDigit(code: number): boolean { return code >= 48 && code <= 57; }
function isIdentifierStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}
const NUMBER_BODY = /[0-9a-fA-FxXoObB_.]/;

export const CODE_HIGHLIGHT_LIMITS = {
  maxSource: 20_000,
  maxTokens: 2_000,
} as const;

function plainOnly(source: string): CodeToken[] {
  return source ? [{ text: source, kind: 'plain' }] : [];
}

export function tokenizeCode(source: string, language?: string): CodeToken[] {
  if (source.length > CODE_HIGHLIGHT_LIMITS.maxSource) return plainOnly(source);

  const spec = resolveSpec(language);
  const keywords = keywordsFor(spec);
  const out: CodeToken[] = [];
  let plain = '';

  const flush = () => {
    if (plain) {
      out.push({ text: plain, kind: 'plain' });
      plain = '';
    }
  };
  const push = (text: string, kind: CodeTokenKind) => {
    if (!text) return;
    flush();
    const last = out[out.length - 1];
    if (last && last.kind === kind) out[out.length - 1] = { text: last.text + text, kind };
    else out.push({ text, kind });
  };

  const { family } = spec;
  const lineComment = family === 'c' ? '//' : family === 'hash' ? '#' : family === 'sql' ? '--' : null;
  const blockComment = family === 'c' || family === 'css' || family === 'sql'
    ? (['/*', '*/'] as const)
    : family === 'markup'
      ? (['<!--', '-->'] as const)
      : null;

  let i = 0;
  while (i < source.length) {
    if (out.length + (plain ? 1 : 0) >= CODE_HIGHLIGHT_LIMITS.maxTokens) {
      plain += source.slice(i);
      break;
    }

    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      let end = i + 1;
      while (end < source.length) {
        const next = source[end];
        if (next !== ' ' && next !== '\t' && next !== '\n' && next !== '\r') break;
        end += 1;
      }
      plain += source.slice(i, end);
      i = end;
      continue;
    }

    if (blockComment && source.startsWith(blockComment[0], i)) {
      const end = source.indexOf(blockComment[1], i + blockComment[0].length);
      const stop = end === -1 ? source.length : end + blockComment[1].length;
      push(source.slice(i, stop), 'comment');
      i = stop;
      continue;
    }
    const hitLine = lineComment ? source.startsWith(lineComment, i)
      : family === 'generic' && (source.startsWith('//', i) || source[i] === '#');
    if (hitLine) {
      const nl = source.indexOf('\n', i);
      const stop = nl === -1 ? source.length : nl;
      push(source.slice(i, stop), 'comment');
      i = stop;
      continue;
    }
    if (ch === '"' || ch === '\'' || ch === '`') {
      let j = i + 1;
      let closed = false;
      while (j < source.length) {
        const cj = source[j];
        if (cj === '\\') { j += 2; continue; }
        if (cj === ch) { closed = true; j += 1; break; }
        if (cj === '\n' && ch !== '`') break;
        j += 1;
      }
      const stop = closed ? j : Math.min(j, source.length);
      push(source.slice(i, stop), closed && isPropertyKey(source, stop) ? 'property' : 'string');
      i = stop;
      continue;
    }
    const code = source.charCodeAt(i);
    if (isDigit(code)) {
      let j = i;
      while (j < source.length && NUMBER_BODY.test(source[j])) j += 1;
      push(source.slice(i, j), 'number');
      i = j;
      continue;
    }
    if (isIdentifierStart(code)) {
      let j = i + 1;
      while (j < source.length) {
        const next = source.charCodeAt(j);
        if (!isIdentifierStart(next) && !isDigit(next)) break;
        j += 1;
      }
      const word = source.slice(i, j);
      const probe = spec.caseSensitive === false ? word.toLowerCase() : word;
      if (keywords.has(probe)) {
        push(word, 'keyword');
      } else if (isCallSite(source, j)) {
        push(word, 'function');
      } else if (isPropertyKey(source, j)) {
        push(word, 'property');
      } else {
        plain += word;
      }
      i = j;
      continue;
    }
    plain += ch;
    i += 1;
  }
  flush();
  return out;
}

function isCallSite(source: string, from: number): boolean {
  let k = from;
  while (k < source.length && (source[k] === ' ' || source[k] === '\t')) k += 1;
  return source[k] === '(';
}

function isPropertyKey(source: string, from: number): boolean {
  let k = from;
  while (k < source.length && (source[k] === ' ' || source[k] === '\t')) k += 1;
  return source[k] === ':' && source[k + 1] !== ':';
}
