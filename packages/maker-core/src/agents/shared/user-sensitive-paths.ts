import * as nodePath from 'node:path';

export const USER_SENSITIVE_PATH_LIMITS = {
  maxPatterns: 100,
  maxPatternLength: 512,
} as const;

const MAX_COMMAND_CHARS = 128 * 1024;
const MAX_COMMAND_WORDS = 512;
const MAX_BRACE_EXPANSION = 64;
const MAX_WALK_ENTRIES = 4096;
const MAX_WALK_DEPTH = 32;
const MAX_NESTED_COMMAND_DEPTH = 6;
const MAX_TRACKED_CWDS = 8;
const MAX_FS_COST = 30_000;
const MAX_PATH_CHARS = 4096;
const MAX_PARENT_ANCHORS = 256;
const STATE_STRIDE = 4096;
const PWD_TOKEN = '\u0000';
const GLOB_CHARS = /[*?[\]{}]/;
const WILDCARD_CHARS = /[*?[\]]/;
const UNRESOLVABLE_DIR_CHARS = /[$`*?[\]{}%\0]/;
const NESTED_SYNTAX = /[\s'"`;|&<>(){}$]/;
const PARENT_SEGMENT = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const SHORT_NAME_SEGMENT = /(?:^|[\\/])[^\\/]*~\d+(?:\.[^\\/]*)?(?:[\\/]|$)/;
const QUOTED_LITERAL = /(['"`])((?:(?!\1)[^])*)\1/g;
const SHELL_DIALECT_BY_BIN: ReadonlyMap<string, SensitivePathShellDialect> = new Map([
  ['sh', 'bash'], ['bash', 'bash'], ['zsh', 'bash'], ['dash', 'bash'], ['ksh', 'bash'], ['ash', 'bash'],
  ['cmd', 'cmd'], ['pwsh', 'pwsh'], ['powershell', 'pwsh'],
]);
const IMPLICIT_CWD_BINS = new Set([
  'rg', 'ag', 'ack', 'ugrep', 'grep', 'egrep', 'fgrep', 'git', 'find', 'fd', 'findstr', 'select-string', 'sls',
  'pt', 'ucg', 'rga', 'semgrep', 'gitleaks', 'sg', 'ast-grep', 'ctags',
]);
const HEREDOC_DATA_BINS = new Set([
  'cat', 'tee', 'head', 'tail', 'wc', 'sort', 'uniq', 'tr', 'cut', 'column', 'base64', 'jq',
]);
const STDIN_COMMAND_RUNNERS = new Set(['xargs', 'parallel']);
const PWSH_VALUE_COMMON_PARAMETER =
  /^-(?:erroraction|ea|warningaction|wa|informationaction|infa|errorvariable|ev|warningvariable|wv|informationvariable|iv|outvariable|ov|outbuffer|ob|pipelinevariable|pv)(:.*)?$/i;
const UNMODELED_TEXT =
  /^(?:--work-tree|--git-dir|--config-env)(?:=|$)|core\.worktree|^include(?:if\.[^=]*)?\.path=|\bGIT_(?:DIR|WORK_TREE|COMMON_DIR|CONFIG(?:_[A-Z_]+)?)\b|currentdirectory|^cdpath(?:\+?=|$)/i;
const GIT_DIRECTORY_SEGMENT = /^(.*?)[\\/]\.git(?:[\\/]|$)/i;
const ADMIN_SHARE = /^[\\/]{2}[^\\/]+[\\/][A-Za-z]\$(?:[\\/]|$)/;
const UNMODELED_COMMANDS = new Set([
  'setopt', 'unsetopt', 'emulate', 'shopt', 'enable', 'alias', 'set-alias', 'new-alias', 'sal', 'nal', 'doskey',
]);
const SAFE_SHELL_FLAG_LETTERS = new Set(['a', 'c', 'e', 'f', 'h', 'i', 'l', 'n', 's', 'u', 'v', 'x']);
const SAFE_SHELL_OPTIONS = new Set([
  'errexit', 'nounset', 'pipefail', 'xtrace', 'verbose', 'noglob', 'noclobber', 'allexport', 'noexec', 'errtrace',
  'functrace', 'monitor', 'notify', 'ignoreeof', 'hashall', 'posix', 'login', 'interactive', 'norc', 'norcs', 'noprofile',
]);
const LINK_COMMANDS = new Set(['link', 'mklink']);
const COPY_MOVE_COMMANDS = new Set([
  'mv', 'cp', 'rsync', 'rename', 'install', 'ditto', 'move', 'copy', 'xcopy', 'robocopy', 'ren', 'rename-item', 'rni',
  'move-item', 'mi', 'copy-item', 'cpi', 'cpio', 'pax', 'tar', 'scp',
]);
const DIRECTORY_CHANGE_WORD = /^(?:cd|chdir|pushd|popd|set-location|sl|push-location|pop-location)(?:$|[^A-Za-z0-9_\s-])/i;

export type SensitivePathShellDialect = 'bash' | 'cmd' | 'pwsh';

export interface SensitivePathDirEntry {
  name: string;
  isDirectory: boolean;
  isSymbolicLink: boolean;
}

export type SensitivePathDirListing = readonly SensitivePathDirEntry[] | 'file' | 'missing' | 'unreadable';

export interface SensitivePathFileSystem {
  gitTopLevel?(absoluteDir: string): string | null;
  pathExists?(absolutePath: string): boolean;
  isUnresolvedSymlink?(absolutePath: string): boolean;
  realPath?(absolutePath: string): string | null;
  readDir?(absoluteDir: string): SensitivePathDirListing;
}

export interface SensitivePathMatcherOptions {
  homeDir: string;
  protectedPatterns?: readonly string[];
  knownVariables?: Readonly<Record<string, string>>;
  realPath?: (absolutePath: string) => string | null;
  platform?: NodeJS.Platform;
}

export interface SensitivePathCommandOptions {
  dialect?: SensitivePathShellDialect;
}

export interface SensitivePathMatcher {
  readonly userPatterns: readonly string[];
  matchesUserPath(absolutePath: string, fileSystem?: SensitivePathFileSystem): boolean;
  commandTouchesUserPath(
    command: string,
    cwd: string,
    fileSystem?: SensitivePathFileSystem,
    commandOpts?: SensitivePathCommandOptions,
  ): boolean;
}

type CharToken =
  | { kind: 'star' }
  | { kind: 'one' }
  | { kind: 'char'; char: string }
  | { kind: 'class'; negated: boolean; ranges: Array<readonly [string, string]> };

type SegmentPattern = { kind: 'globstar' } | { kind: 'segment'; tokens: CharToken[] };
type SeparatorKind = 'and' | 'or' | 'pipe' | 'background' | 'sequence' | 'end';

interface Heredoc {
  body: string;
  expands: boolean;
  ownerEndsLine: boolean;
}

interface CommandSegment {
  text: string;
  fromPipe: boolean;
  separatorAfter: SeparatorKind;
  heredocs?: Heredoc[];
}

interface PendingHeredoc {
  delimiter: string;
  stripTabs: boolean;
  quoted: boolean;
  owner: number;
}

interface ParsedWord {
  text: string;
  hasPwd: boolean;
  rawBackslash?: string;
  unresolved: boolean;
  hasGlob: boolean;
  quoted: boolean;
  redirect?: boolean;
}

interface EvalContext {
  homeDir: string;
  knownVariables: ReadonlyMap<string, string>;
  platform?: NodeJS.Platform;
  fileSystem?: SensitivePathFileSystem;
  realPath?: (absolutePath: string) => string | null;
  compiled: readonly SegmentPattern[][];
  initialStates: ReadonlySet<number>;
  words: number;
  walkedEntries: number;
  fsCost: number;
  exhausted: boolean;
  rootCommand: string;
  anchors: Map<string, string[] | null>;
  sawLink: boolean;
  sawCopyMove: boolean;
  realPaths: Map<string, string | null>;
  subtrees: Map<string, boolean>;
}

interface CwdState {
  currentCwds: string[];
  priorBranchCwds: string[];
  cwdUnknown: boolean;
  cwdStack: Array<{ cwds: string[]; uncertain: boolean }>;
}

function toForwardSlashes(value: string): string {
  return value.replace(/\\/g, '/');
}

function normalizeTargetPath(absolutePath: string): string {
  const forward = toForwardSlashes(absolutePath).replace(/(?!^)\/{2,}/g, '/');
  return forward.length > 1 ? forward.replace(/\/+$/, '') : forward;
}

function isAbsolutePattern(pattern: string): boolean {
  return pattern.startsWith('/') || /^[A-Za-z]:\//.test(pattern);
}

function isWindowsStylePath(value: string): boolean {
  return /^[A-Za-z]:(?:[\\/]|$)|^\\\\|^\/\/[^/]/.test(value);
}

function isWindowsHost(cwd: string, homeDir: string, platform?: NodeJS.Platform): boolean {
  if (platform !== undefined) return platform === 'win32';
  return isWindowsStylePath(cwd) || isWindowsStylePath(homeDir);
}

function selectPathImpl(
  cwd: string,
  homeDir: string,
  platform?: NodeJS.Platform,
  target?: string,
): typeof nodePath.posix | typeof nodePath.win32 {
  if (platform !== undefined && platform !== 'win32') return nodePath.posix;
  if (
    (target && (platform === 'win32' ? isWindowsStylePath(target) : /^[A-Za-z]:(?:[\\/]|$)/.test(target)))
    || isWindowsStylePath(cwd)
    || isWindowsStylePath(homeDir)
    || (platform === 'win32' && !cwd.startsWith('/'))
  ) {
    return nodePath.win32;
  }
  return nodePath.posix;
}

function splitRootAndSegments(
  target: string,
  pathImpl: typeof nodePath.posix | typeof nodePath.win32,
): { isAbsolute: boolean; rootPrefix: string; segments: string[] } {
  const forward = toForwardSlashes(target);
  const unc = /^\/\/[^/]+\/[^/]+/.exec(forward);
  if (unc) {
    const rootPrefix = pathImpl === nodePath.win32 ? unc[0].replace(/\//g, '\\') : unc[0];
    return { isAbsolute: true, rootPrefix, segments: forward.slice(unc[0].length).split('/').filter(Boolean) };
  }
  const drive = /^[A-Za-z]:/.exec(forward);
  if (drive) {
    const rootPrefix = pathImpl === nodePath.win32 ? `${drive[0]}\\` : `${drive[0]}/`;
    const rest = forward.slice(drive[0].length);
    return { isAbsolute: rest.startsWith('/'), rootPrefix, segments: rest.split('/').filter(Boolean) };
  }
  if (forward.startsWith('/')) {
    return { isAbsolute: true, rootPrefix: '/', segments: forward.slice(1).split('/').filter(Boolean) };
  }
  return { isAbsolute: false, rootPrefix: '', segments: forward.split('/').filter(Boolean) };
}

function closingBrace(glob: string, open: number): number {
  let depth = 0;
  for (let index = open; index < glob.length; index += 1) {
    if (glob[index] === '{') depth += 1;
    else if (glob[index] === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function splitBraceAlternatives(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < body.length; index += 1) {
    if (body[index] === '{') depth += 1;
    else if (body[index] === '}') depth -= 1;
    else if (body[index] === ',' && depth === 0) {
      parts.push(body.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

function expandSequenceRange(body: string): string[] | null {
  const numeric = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/.exec(body);
  if (numeric) {
    const start = Number(numeric[1]);
    const end = Number(numeric[2]);
    const rawStep = numeric[3] ? Number(numeric[3]) : start <= end ? 1 : -1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(rawStep) || rawStep === 0) return null;
    const step = start <= end ? Math.abs(rawStep) : -Math.abs(rawStep);
    const pad = /^-?0\d/.test(numeric[1]) || /^-?0\d/.test(numeric[2])
      ? Math.max(numeric[1].replace('-', '').length, numeric[2].replace('-', '').length)
      : 0;
    const out: string[] = [];
    for (let value = start; step > 0 ? value <= end : value >= end; value += step) {
      out.push(pad > 0 ? (value < 0 ? `-${String(-value).padStart(pad, '0')}` : String(value).padStart(pad, '0')) : String(value));
      if (out.length > MAX_BRACE_EXPANSION) throw new Error('too many brace alternatives');
    }
    return out;
  }
  const alpha = /^([A-Za-z])\.\.([A-Za-z])(?:\.\.(-?\d+))?$/.exec(body);
  if (!alpha) return null;
  const start = alpha[1].charCodeAt(0);
  const end = alpha[2].charCodeAt(0);
  const rawStep = alpha[3] ? Number(alpha[3]) : start <= end ? 1 : -1;
  if (!Number.isSafeInteger(rawStep) || rawStep === 0) return null;
  const step = start <= end ? Math.abs(rawStep) : -Math.abs(rawStep);
  const out: string[] = [];
  for (let code = start; step > 0 ? code <= end : code >= end; code += step) {
    out.push(String.fromCharCode(code));
    if (out.length > MAX_BRACE_EXPANSION) throw new Error('too many brace alternatives');
  }
  return out;
}

function expandBraces(glob: string): string[] {
  const open = glob.indexOf('{');
  const close = open < 0 ? -1 : closingBrace(glob, open);
  if (close < 0) return [glob];
  const prefix = glob.slice(0, open);
  const body = glob.slice(open + 1, close);
  const suffix = glob.slice(close + 1);
  const parts = splitBraceAlternatives(body);
  const alternatives = parts.length === 1 ? (expandSequenceRange(parts[0]) ?? [glob.slice(open, close + 1)]) : parts;
  const out: string[] = [];
  for (const alternative of alternatives) {
    for (const expanded of expandBraces(`${prefix}${alternative}${suffix}`)) {
      out.push(expanded);
      if (out.length > MAX_BRACE_EXPANSION) throw new Error('too many brace alternatives');
    }
  }
  return out;
}

function parseClass(segment: string, open: number): { token: CharToken; next: number } | null {
  const close = segment.indexOf(']', open + 2);
  if (close < 0) return null;
  let body = segment.slice(open + 1, close);
  const negated = body.startsWith('!') || body.startsWith('^');
  if (negated) body = body.slice(1);
  if (!body) return null;
  const ranges: Array<readonly [string, string]> = [];
  for (let index = 0; index < body.length; index += 1) {
    if (index + 2 < body.length && body[index + 1] === '-') {
      if (body[index] > body[index + 2]) throw new Error('invalid character range');
      ranges.push([body[index], body[index + 2]]);
      index += 2;
    } else {
      ranges.push([body[index], body[index]]);
    }
  }
  return { token: { kind: 'class', negated, ranges }, next: close };
}

function parseSegment(segment: string): SegmentPattern {
  if (segment === '**') return { kind: 'globstar' };
  const tokens: CharToken[] = [];
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index];
    if (char === '*') {
      if (tokens.at(-1)?.kind !== 'star') tokens.push({ kind: 'star' });
      continue;
    }
    if (char === '?') {
      tokens.push({ kind: 'one' });
      continue;
    }
    if (char === '[') {
      const parsed = parseClass(segment, index);
      if (!parsed) throw new Error('unterminated character class');
      tokens.push(parsed.token);
      index = parsed.next;
      continue;
    }
    tokens.push({ kind: 'char', char });
  }
  return { kind: 'segment', tokens };
}

function tokenMatches(token: CharToken, char: string): boolean {
  if (token.kind === 'one') return true;
  if (token.kind === 'char') return token.char === char;
  if (token.kind !== 'class') return false;
  const inRange = token.ranges.some(([low, high]) => char >= low && char <= high);
  return token.negated ? !inRange : inRange;
}

function matchSegment(tokens: readonly CharToken[], text: string): boolean {
  let token = 0;
  let index = 0;
  let starToken = -1;
  let starIndex = 0;
  while (index < text.length) {
    const current = tokens[token];
    if (current && current.kind !== 'star' && tokenMatches(current, text[index])) {
      token += 1;
      index += 1;
    } else if (current?.kind === 'star') {
      starToken = token;
      starIndex = index;
      token += 1;
    } else if (starToken >= 0) {
      token = starToken + 1;
      starIndex += 1;
      index = starIndex;
    } else {
      return false;
    }
  }
  while (tokens[token]?.kind === 'star') token += 1;
  return token === tokens.length;
}

function matchSegments(patterns: readonly SegmentPattern[], segments: readonly string[]): boolean {
  let pattern = 0;
  let index = 0;
  let starPattern = -1;
  let starIndex = 0;
  while (index < segments.length) {
    const current = patterns[pattern];
    if (current?.kind === 'segment' && matchSegment(current.tokens, segments[index])) {
      pattern += 1;
      index += 1;
    } else if (current?.kind === 'globstar') {
      starPattern = pattern;
      starIndex = index;
      pattern += 1;
    } else if (starPattern >= 0) {
      pattern = starPattern + 1;
      starIndex += 1;
      index = starIndex;
    } else {
      return false;
    }
  }
  while (patterns[pattern]?.kind === 'globstar') pattern += 1;
  return pattern === patterns.length;
}

function pathRootPrefix(normalized: string): string {
  return /^(?:[A-Za-z]:|\/\/[^/]+\/[^/]+)/.exec(normalized)?.[0] ?? '';
}

function msysDrivePath(value: string, allowBareDrive: boolean): string | null {
  const match = allowBareDrive ? /^\/([A-Za-z])(\/.*)?$/.exec(value) : /^\/([A-Za-z])(\/.*)$/.exec(value);
  return match ? `${match[1].toUpperCase()}:${match[2] ?? '/'}` : null;
}

function resolvePrefixRealPath(
  literalPrefix: string,
  realPath: (absolutePath: string) => string | null,
): string | null {
  const normalized = normalizeTargetPath(literalPrefix);
  const drive = pathRootPrefix(normalized);
  const root = drive ? `${drive}/` : '/';
  const parts = normalized.slice(drive.length).split('/').filter(Boolean);
  for (let count = parts.length; count >= 1; count -= 1) {
    const probe = `${root}${parts.slice(0, count).join('/')}`;
    const resolved = realPath(probe);
    if (!resolved) continue;
    const resolvedNormalized = normalizeTargetPath(resolved);
    if (resolvedNormalized === '/' && probe !== '/') continue;
    const tail = parts.slice(count);
    const joined = tail.length > 0
      ? `${resolvedNormalized === '/' ? '' : resolvedNormalized}/${tail.join('/')}`
      : resolvedNormalized;
    return joined.toLowerCase() !== normalized.toLowerCase() ? joined : null;
  }
  return null;
}

function resolveAlternativeWithRealPath(
  alternative: string,
  realPath: (absolutePath: string) => string | null,
): string | null {
  if (!isAbsolutePattern(alternative)) return null;
  const normalized = normalizeTargetPath(alternative);
  const drive = pathRootPrefix(normalized);
  const parts = normalized.slice(drive.length).split('/').filter(Boolean);
  const firstGlob = parts.findIndex((part) => GLOB_CHARS.test(part));
  const literalCount = firstGlob < 0 ? parts.length : firstGlob;
  if (literalCount === 0) return null;
  const resolved = resolvePrefixRealPath(`${drive ? `${drive}/` : '/'}${parts.slice(0, literalCount).join('/')}`, realPath);
  if (!resolved) return null;
  const resolvedPrefix = resolved.replace(/[[\]*?{}]/g, (char) => `[${char}]`);
  const suffix = parts.slice(literalCount);
  return suffix.length > 0
    ? `${resolvedPrefix === '/' ? '' : resolvedPrefix}/${suffix.join('/')}`
    : resolvedPrefix;
}

function compileSingleExpandedPattern(expanded: string): SegmentPattern[] {
  const segments = expanded.toLowerCase().split('/').map(parseSegment);
  if (segments.at(-1)?.kind !== 'globstar') segments.push({ kind: 'globstar' });
  return segments;
}

function compilePattern(
  pattern: string,
  homeDir: string,
  realPath?: (absolutePath: string) => string | null,
): SegmentPattern[][] {
  const home = normalizeTargetPath(homeDir);
  const homeExpanded = pattern === '~' ? home : pattern.startsWith('~/') ? `${home}${pattern.slice(1)}` : pattern;
  const cleaned = homeExpanded.replace(/^(?:\.\/)+/, '');
  const anchored = isAbsolutePattern(cleaned) || cleaned === '**' || cleaned.startsWith('**/') ? cleaned : `**/${cleaned}`;
  const out: SegmentPattern[][] = [];
  for (const alternative of expandBraces(anchored)) {
    out.push(compileSingleExpandedPattern(alternative));
    if (realPath) {
      const resolved = resolveAlternativeWithRealPath(alternative, realPath);
      if (resolved) out.push(compileSingleExpandedPattern(resolved));
    }
  }
  return out;
}

export function normalizeUserSensitivePathPattern(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > USER_SENSITIVE_PATH_LIMITS.maxPatternLength || /[\0\r\n]/.test(trimmed)) return null;
  const normalized = normalizeTargetPath(trimmed);
  if (!normalized || normalized === '.' || normalized === './') return null;
  try {
    compilePattern(normalized, '/');
  } catch {
    return null;
  }
  return normalized;
}

export function normalizeUserSensitivePathPatterns(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of input) {
    const pattern = normalizeUserSensitivePathPattern(value);
    if (!pattern || seen.has(pattern.toLowerCase())) continue;
    seen.add(pattern.toLowerCase());
    out.push(pattern);
    if (out.length >= USER_SENSITIVE_PATH_LIMITS.maxPatterns) break;
  }
  return out;
}

function executableName(token: string): string {
  const base = token.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
  return base.toLowerCase().replace(/\.exe$/, '');
}

function fromFileUrl(value: string): string {
  const match = /^file:(?:\/\/([^/\\]*))?([/\\].*)$/i.exec(value);
  if (!match) return value;
  let decoded: string;
  try {
    decoded = decodeURIComponent(match[2]);
  } catch {
    decoded = match[2];
  }
  if (/^[A-Za-z]:$/.test(match[1] ?? '')) return `${match[1]}${decoded}`;
  return /^[/\\][A-Za-z]:/.test(decoded) ? decoded.slice(1) : decoded;
}

function stripNtfsStream(value: string): string {
  const root = /^(?:[A-Za-z]:|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.exec(value)?.[0] ?? '';
  return root + value.slice(root.length).split(/([\\/])/)
    .map((part) => (part === '.' || part === '..' ? part : part.replace(/:.*$/, '')))
    .join('');
}

function normalizeCandidate(value: string): string {
  return fromFileUrl(value)
    .replace(/^\/System\/Volumes\/Data(?=\/)/i, '')
    .replace(/^(?:Microsoft\.PowerShell\.Core\\)?FileSystem::/i, '')
    .replace(/^[\\/]{2}[?.][\\/](UNC[\\/])?/i, (_match, unc?: string) => (unc ? '\\\\' : ''))
    .replace(/^[\\/]{2}(?:localhost|127\.0\.0\.1|\[::1\])[\\/]([A-Za-z])\$(?=[\\/]|$)/i, '$1:');
}

function wordForCwd(word: ParsedWord, cwd: string): string {
  return word.hasPwd ? word.text.replaceAll(PWD_TOKEN, cwd) : word.text;
}

function wordDisplayText(word: ParsedWord): string {
  return word.hasPwd ? word.text.replaceAll(PWD_TOKEN, '$PWD') : word.text;
}

function sliceWord(word: ParsedWord, start: number): ParsedWord {
  const text = word.text.slice(start);
  return { text, hasPwd: word.hasPwd && text.includes(PWD_TOKEN), unresolved: word.unresolved, hasGlob: false, quoted: word.quoted };
}

function chargeFileSystem(ctx: EvalContext, cost: number): boolean {
  ctx.fsCost += cost;
  if (ctx.fsCost > MAX_FS_COST) ctx.exhausted = true;
  return !ctx.exhausted;
}

function realPathOf(absolutePath: string, ctx: EvalContext): string | null {
  if (!ctx.realPath) return null;
  const cached = ctx.realPaths.get(absolutePath);
  if (cached !== undefined) return cached;
  if (absolutePath.length > MAX_PATH_CHARS) ctx.exhausted = true;
  if (!chargeFileSystem(ctx, 1 + (absolutePath.match(/[\\/]/g)?.length ?? 0))) return null;
  const resolved = ctx.realPath(absolutePath);
  ctx.realPaths.set(absolutePath, resolved);
  return resolved;
}

function addClosure(states: Set<number>, compiled: readonly SegmentPattern[][], patternIndex: number, start: number): void {
  let position = start;
  states.add(patternIndex * STATE_STRIDE + position);
  while (compiled[patternIndex][position]?.kind === 'globstar') {
    position += 1;
    states.add(patternIndex * STATE_STRIDE + position);
  }
}

function initialStatesOf(compiled: readonly SegmentPattern[][]): Set<number> {
  const states = new Set<number>();
  compiled.forEach((_pattern, index) => addClosure(states, compiled, index, 0));
  return states;
}

function advanceStates(states: ReadonlySet<number>, name: string, compiled: readonly SegmentPattern[][]): Set<number> {
  const next = new Set<number>();
  for (const code of states) {
    const patternIndex = Math.floor(code / STATE_STRIDE);
    const position = code % STATE_STRIDE;
    const segment = compiled[patternIndex][position];
    if (!segment) continue;
    if (segment.kind === 'globstar') addClosure(next, compiled, patternIndex, position);
    else if (matchSegment(segment.tokens, name)) addClosure(next, compiled, patternIndex, position + 1);
  }
  return next;
}

function statesAccept(states: ReadonlySet<number>, compiled: readonly SegmentPattern[][]): boolean {
  for (const code of states) {
    if (code % STATE_STRIDE === compiled[Math.floor(code / STATE_STRIDE)].length) return true;
  }
  return false;
}

function statesForPath(
  absolutePath: string,
  compiled: readonly SegmentPattern[][],
  initial: ReadonlySet<number>,
): Set<number> {
  let states = new Set(initial);
  for (const segment of normalizeTargetPath(absolutePath).toLowerCase().split('/')) {
    states = advanceStates(states, segment, compiled);
    if (states.size === 0) break;
  }
  return states;
}

function matchesWithCompiled(absolutePath: string, compiled: readonly SegmentPattern[][]): boolean {
  if (compiled.length === 0 || !absolutePath) return false;
  const segments = normalizeTargetPath(absolutePath).toLowerCase().split('/');
  return compiled.some((pattern) => matchSegments(pattern, segments));
}

function resolveSingleCandidate(expanded: string, cwd: string, ctx: EvalContext): { paths: string[]; unresolvable: boolean } {
  const pathImpl = selectPathImpl(cwd, ctx.homeDir, ctx.platform, expanded);
  const lexical = pathImpl.resolve(cwd, expanded);
  if (!ctx.realPath || !PARENT_SEGMENT.test(expanded)) return { paths: [lexical], unresolvable: false };
  const { isAbsolute, rootPrefix, segments } = splitRootAndSegments(expanded, pathImpl);
  let current = isAbsolute ? rootPrefix : (realPathOf(cwd, ctx) ?? cwd);
  const pathExists = ctx.fileSystem?.pathExists;
  for (const [index, segment] of segments.entries()) {
    if (!chargeFileSystem(ctx, 1)) return { paths: [lexical], unresolvable: true };
    if (!segment || segment === '.') continue;
    if (pathExists && !pathExists(current)) {
      const rest = pathImpl.resolve(current, ...segments.slice(index));
      return { paths: rest === lexical ? [lexical] : [lexical, rest], unresolvable: false };
    }
    if (segment === '..') {
      if (ctx.fileSystem?.isUnresolvedSymlink?.(current)) return { paths: [lexical], unresolvable: true };
      current = pathImpl.dirname(realPathOf(current, ctx) ?? current);
      continue;
    }
    const next = pathImpl.join(current, segment);
    current = realPathOf(next, ctx) ?? next;
  }
  return { paths: current === lexical ? [lexical] : [lexical, current], unresolvable: false };
}

function resolveCandidatePaths(
  token: string,
  cwd: string,
  ctx: EvalContext,
  allowBareMsys = false,
): { paths: string[]; unresolvable: boolean } {
  const homeExpanded = token === '~' || token.startsWith('~/') || token.startsWith('~\\') ? `${ctx.homeDir}${token.slice(1)}` : token;
  const windowsHost = isWindowsHost(cwd, ctx.homeDir, ctx.platform);
  const expanded = windowsHost ? homeExpanded : homeExpanded.replace(/^\/{2,}/, '/');
  const msysTarget = windowsHost ? msysDrivePath(expanded, allowBareMsys) : null;
  if (msysTarget) {
    const primary = resolveSingleCandidate(expanded, cwd, ctx);
    const drive = resolveSingleCandidate(msysTarget, cwd, ctx);
    return { paths: [...new Set([...primary.paths, ...drive.paths])], unresolvable: primary.unresolvable || drive.unresolvable };
  }
  return resolveSingleCandidate(expanded, cwd, ctx);
}

function trimWindowsSegmentEnds(value: string): string {
  return value.split(/([\\/])/).map((part) => (part === '.' || part === '..' ? part : part.replace(/[. ]+$/, ''))).join('');
}

function matchesAny(absolutePath: string, ctx: EvalContext): boolean {
  const normalized = normalizeCandidate(absolutePath);
  const variants = new Set<string>([normalized]);
  if (!isWindowsHost('', ctx.homeDir, ctx.platform) && /^\/{2,}/.test(normalized)) variants.add(normalized.replace(/^\/{2,}/, '/'));
  const windowsVariant = isWindowsStylePath(normalized)
    ? normalized
    : ctx.platform === 'win32' || isWindowsStylePath(ctx.homeDir) ? msysDrivePath(normalized, false) : null;
  if (windowsVariant) {
    variants.add(trimWindowsSegmentEnds(windowsVariant));
    variants.add(trimWindowsSegmentEnds(stripNtfsStream(windowsVariant)));
  }
  for (const target of variants) {
    if (matchesWithCompiled(target, ctx.compiled)) return true;
    const real = realPathOf(target, ctx);
    if (real && real !== target && matchesWithCompiled(real, ctx.compiled)) return true;
    const settled = real ?? target;
    if (isWindowsStylePath(settled) && SHORT_NAME_SEGMENT.test(settled)) return true;
    if (ctx.realPath && PARENT_SEGMENT.test(target)) {
      const resolved = resolveCandidatePaths(target, '/', ctx);
      if (resolved.unresolvable || resolved.paths.some((item) => matchesWithCompiled(item, ctx.compiled))) return true;
    }
  }
  return false;
}

function walkTree(
  root: string,
  start: ReadonlySet<number>,
  compiled: readonly SegmentPattern[][],
  ctx: EvalContext,
  onMatch: (path: string) => boolean,
  followLinkTargets: boolean,
): boolean {
  const readDir = ctx.fileSystem?.readDir;
  if (!readDir) return true;
  const visited = new Set<string>([root]);
  const queue: Array<{ dir: string; states: ReadonlySet<number>; depth: number }> = [{ dir: root, states: start, depth: 0 }];
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const { dir, states, depth } = queue[cursor];
    const listing = readDir(dir);
    if (listing === 'unreadable') return true;
    if (typeof listing === 'string') continue;
    if (listing.length > 0 && depth >= MAX_WALK_DEPTH) return true;
    const join = isWindowsStylePath(dir) ? nodePath.win32.join : nodePath.posix.join;
    for (const entry of listing) {
      ctx.walkedEntries += 1;
      if (ctx.walkedEntries > MAX_WALK_ENTRIES) return true;
      const child = join(dir, entry.name);
      let next = advanceStates(states, entry.name.toLowerCase(), compiled);
      if (statesAccept(next, compiled) && onMatch(child)) return true;
      if (entry.isSymbolicLink && followLinkTargets) {
        const target = realPathOf(child, ctx);
        if (target && target !== child) {
          if (matchesWithCompiled(target, compiled)) return true;
          if (visited.has(target)) continue;
          visited.add(target);
          next = new Set([...next, ...statesForPath(target, compiled, ctx.initialStates)]);
        }
      }
      if ((entry.isDirectory || entry.isSymbolicLink) && next.size > 0) {
        queue.push({ dir: child, states: next, depth: depth + 1 });
      }
    }
  }
  return false;
}

function pathHits(absolutePath: string, ctx: EvalContext): boolean {
  if (isWindowsStylePath(absolutePath)) {
    const trimmed = trimWindowsSegmentEnds(absolutePath);
    if (trimmed !== absolutePath && pathHits(trimmed, ctx)) return true;
  }
  if (matchesAny(absolutePath, ctx)) return true;
  const gitDirectory = GIT_DIRECTORY_SEGMENT.exec(absolutePath);
  if (gitDirectory?.[1] && pathHits(gitDirectory[1], ctx)) return true;
  const cached = ctx.subtrees.get(absolutePath);
  if (cached !== undefined) return cached;
  const start = statesForPath(absolutePath, ctx.compiled, ctx.initialStates);
  const real = realPathOf(absolutePath, ctx);
  if (real && real !== absolutePath) {
    for (const code of statesForPath(real, ctx.compiled, ctx.initialStates)) start.add(code);
  }
  const hits = start.size > 0 && walkTree(absolutePath, start, ctx.compiled, ctx, () => true, true);
  ctx.subtrees.set(absolutePath, hits);
  return hits;
}

function anchorsFor(cwd: string, ctx: EvalContext): string[] | null {
  const cached = ctx.anchors.get(cwd);
  if (cached !== undefined) return cached;
  const pathImpl = selectPathImpl(cwd, ctx.homeDir, ctx.platform);
  const out = new Set<string>();
  const addWithAncestors = (start: string): boolean => {
    for (let current = start; !out.has(current); current = pathImpl.dirname(current)) {
      out.add(current);
      if (out.size > MAX_PARENT_ANCHORS) return false;
      if (pathImpl.dirname(current) === current) break;
    }
    return true;
  };
  let complete = addWithAncestors(cwd);
  for (const token of complete ? lenientTokens(ctx.rootCommand) : []) {
    for (const piece of candidateStrings(token)) {
      if (!piece || piece.startsWith('-') || UNRESOLVABLE_DIR_CHARS.test(piece)) continue;
      complete = addWithAncestors(pathImpl.resolve(cwd, piece));
      if (!complete) break;
    }
    if (!complete) break;
  }
  const anchors = complete ? [...out] : null;
  ctx.anchors.set(cwd, anchors);
  return anchors;
}

function parentEscapeRemainder(candidate: string): string | null {
  const forward = toForwardSlashes(candidate);
  if (!/^\.\.(?:\/|$)/.test(forward)) return null;
  const remainder = nodePath.posix.normalize(forward).replace(/^(?:\.\.\/)+/, '');
  return remainder && remainder !== '.' && remainder !== '..' ? remainder : null;
}

function parentEscapeHits(candidate: string, cwd: string, ctx: EvalContext, onPath: (target: string) => boolean): boolean {
  const remainder = parentEscapeRemainder(candidate);
  if (!remainder) return false;
  const anchors = anchorsFor(cwd, ctx);
  if (!anchors) return true;
  const pathImpl = selectPathImpl(cwd, ctx.homeDir, ctx.platform);
  return anchors.some((anchor) => onPath(pathImpl.join(anchor, remainder)));
}

function candidateHits(candidate: string, cwd: string, ctx: EvalContext, allowBareMsys = false): boolean {
  const resolved = resolveCandidatePaths(candidate, cwd, ctx, allowBareMsys);
  if (resolved.unresolvable || resolved.paths.some((item) => pathHits(item, ctx))) return true;
  return parentEscapeHits(candidate, cwd, ctx, (target) => pathHits(target, ctx));
}

function wildcardFollowedByParent(candidate: string): boolean {
  const segments = toForwardSlashes(candidate).split('/');
  const firstWild = segments.findIndex((segment) => WILDCARD_CHARS.test(segment));
  return firstWild >= 0 && segments.slice(firstWild + 1).includes('..');
}

function globHits(candidate: string, cwd: string, ctx: EvalContext, allowBareMsys = false): boolean {
  let alternatives: string[];
  try {
    alternatives = expandBraces(candidate);
  } catch {
    return true;
  }
  for (const alternative of alternatives) {
    if (!WILDCARD_CHARS.test(alternative)) {
      if (candidateHits(alternative, cwd, ctx, allowBareMsys)) return true;
      continue;
    }
    if (wildcardFollowedByParent(alternative)) {
      return true;
    }
    if (parentEscapeHits(alternative, cwd, ctx, (target) => globHits(target, cwd, ctx, allowBareMsys))) return true;
    const resolved = resolveCandidatePaths(alternative, cwd, ctx, allowBareMsys);
    if (resolved.unresolvable) {
      return true;
    }
    for (const absolute of resolved.paths) {
      if (matchesAny(absolute, ctx)) return true;
      const pathImpl = isWindowsStylePath(absolute) ? nodePath.win32 : nodePath.posix;
      const { rootPrefix, segments } = splitRootAndSegments(absolute, pathImpl);
      const firstWildcard = segments.findIndex((segment) => WILDCARD_CHARS.test(segment));
      let globPattern: SegmentPattern[];
      try {
        globPattern = segments.slice(firstWildcard).map((segment) => parseSegment(segment.toLowerCase()));
      } catch {
        return true;
      }
      const compiled = [globPattern];
      const start = new Set<number>();
      addClosure(start, compiled, 0, 0);
      const base = pathImpl.join(rootPrefix, ...segments.slice(0, firstWildcard));
      if (walkTree(base, start, compiled, ctx, (match) => pathHits(match, ctx), false)) return true;
    }
  }
  return false;
}

function candidateStrings(text: string): string[] {
  const out = new Set<string>([text, normalizeCandidate(text)]);
  if (/^-[^-]./.test(text)) out.add(text.slice(2));
  for (const separator of ['=', ':']) {
    const index = text.indexOf(separator);
    if (index >= 0 && index + 1 < text.length) out.add(normalizeCandidate(text.slice(index + 1)));
  }
  for (const piece of text.split(/[=,;:]/)) {
    if (piece) out.add(normalizeCandidate(piece));
  }
  const at = text.indexOf('@');
  if (at >= 0 && at + 1 < text.length) out.add(normalizeCandidate(text.slice(at + 1)));
  for (const value of [...out]) {
    if (/^[@<]./.test(value)) out.add(normalizeCandidate(value.slice(1)));
  }
  if (/^[A-Za-z]:|\\/.test(text)) {
    for (const value of [...out]) out.add(trimWindowsSegmentEnds(value));
  }
  out.delete('');
  return [...out];
}

function textHits(text: string, globbable: boolean, cwd: string, ctx: EvalContext, allowBareMsys = false): boolean {
  if (UNMODELED_TEXT.test(text)) return true;
  for (const candidate of candidateStrings(text)) {
    if (ADMIN_SHARE.test(candidate) && isWindowsHost(cwd, ctx.homeDir, ctx.platform)) return true;
    const hit = globbable && GLOB_CHARS.test(candidate)
      ? globHits(candidate, cwd, ctx, allowBareMsys)
      : candidateHits(candidate, cwd, ctx, allowBareMsys);
    if (hit) return true;
  }
  return false;
}

function lenientTokens(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(QUOTED_LITERAL)) {
    if (match[2]) out.push(match[2]);
  }
  for (const part of text.replace(QUOTED_LITERAL, ' ').split(/[\s(){}[\];,=+*<>|&'"`]+/)) {
    if (part) out.push(part);
  }
  return out;
}

function isEncodedCommandFlag(text: string): boolean {
  const prefixed = /^(?:--|[-/\u2010-\u2015\u2212])([^:]*)/.exec(text);
  if (!prefixed) return false;
  const flag = prefixed[1].toLowerCase();
  return flag === 'e' || flag === 'ec' || flag === 'ea'
    || (flag.length >= 2 && ('encodedcommand'.startsWith(flag) || 'encodedarguments'.startsWith(flag)));
}

function tryConsumeVariable(
  source: string,
  index: number,
  dialect: SensitivePathShellDialect,
  allowWinPsEnv: boolean,
  inQuote: boolean,
  known: ReadonlyMap<string, string>,
): { kind: 'home' | 'pwd' | 'unresolved' | 'empty'; end: number } | { kind: 'value'; value: string; end: number } | null {
  const char = source[index];
  if (char !== '$' && char !== '%' && char !== '!' && char !== '`') return null;
  const tail = source.slice(index, index + 4096);
  const winEnv = (): { kind: 'home' | 'pwd'; end: number } | { kind: 'value'; value: string; end: number } | null => {
    const env = /^\$env:([A-Za-z_][A-Za-z0-9_]*)(?![A-Za-z0-9_])/i.exec(tail);
    if (!env) return null;
    const upper = env[1].toUpperCase();
    const end = index + env[0].length;
    if (upper === 'PWD') return { kind: 'pwd', end };
    if (upper === 'USERPROFILE' || upper === 'HOME') return { kind: 'home', end };
    const value = known.get(upper);
    return value === undefined ? null : { kind: 'value', value, end };
  };
  if (dialect === 'cmd') {
    if (char === '%') {
      const named = /^%([A-Za-z_][A-Za-z0-9_]*)%/.exec(tail);
      if (named) {
        const upper = named[1].toUpperCase();
        const end = index + named[0].length;
        const value = known.get(upper);
        if (value !== undefined) return { kind: 'value', value, end };
        return { kind: upper === 'USERPROFILE' ? 'home' : upper === 'CD' ? 'pwd' : 'unresolved', end };
      }
      const operation = (inQuote ? /^%[^%"]+%/ : /^%[^%\s"]+%/).exec(tail);
      if (operation) return { kind: 'unresolved', end: index + operation[0].length };
      return /^%%?~?[A-Za-z0-9*]/.test(tail) ? { kind: 'unresolved', end: index + 1 } : null;
    }
    const delayed = char === '!' ? /^![A-Za-z_][A-Za-z0-9_]*!/.exec(tail) : null;
    if (delayed) return { kind: 'unresolved', end: index + delayed[0].length };
    return allowWinPsEnv && char === '$' ? winEnv() : null;
  }
  if (char === '`') return dialect === 'bash' ? { kind: 'unresolved', end: index + 1 } : null;
  if (char !== '$') return null;
  if (dialect === 'pwsh' || allowWinPsEnv) {
    const env = winEnv();
    if (env) return env;
  }
  if (dialect === 'bash' && /^\$[=~^[]/.test(tail)) return { kind: 'unresolved', end: index + 2 };
  const literal = dialect === 'pwsh' ? /^\$(?:true|false|null)(?![A-Za-z0-9_])/i.exec(tail) : null;
  if (literal) return { kind: 'empty', end: index + literal[0].length };
  const named = /^\$\{(HOME|PWD)\}|^\$(HOME|PWD)(?![A-Za-z0-9_])/.exec(tail);
  if (named) return { kind: (named[1] ?? named[2]) === 'PWD' ? 'pwd' : 'home', end: index + named[0].length };
  const knownName = dialect === 'bash' ? /^\$\{([A-Z_][A-Z0-9_]*)\}|^\$([A-Z_][A-Z0-9_]*)(?![A-Za-z0-9_])/.exec(tail) : null;
  const knownValue = knownName ? known.get(knownName[1] ?? knownName[2]) : undefined;
  if (knownName && knownValue !== undefined) return { kind: 'value', value: knownValue, end: index + knownName[0].length };
  return /^\$(?:[A-Za-z_{(*?@#!$-]|`|\d)/.test(tail) ? { kind: 'unresolved', end: index + 1 } : null;
}

function readWordFrom(
  source: string,
  start: number,
  dialect: SensitivePathShellDialect,
  ctx: EvalContext,
): { word: ParsedWord; end: number; closed: boolean } {
  const trackRaw = dialect === 'bash'
    && (ctx.platform === 'win32' || isWindowsStylePath(ctx.homeDir) || isWindowsStylePath(source));
  const allowWinPsEnv = dialect === 'pwsh' || ctx.platform === 'win32' || isWindowsStylePath(ctx.homeDir);
  const escape = dialect === 'bash' ? '\\' : dialect === 'pwsh' ? '`' : '^';
  let text = '';
  let raw = '';
  let hasPwd = false;
  let unresolved = false;
  let hasGlob = false;
  let quoted = false;
  let started = false;
  let quote: "'" | '"' | null = null;
  let ansiSingle = false;
  let index = start;

  const append = (value: string, rawValue = value): void => {
    text += value;
    if (trackRaw) raw += rawValue;
  };
  const consumeVariable = (): boolean => {
    const hit = tryConsumeVariable(source, index, dialect, allowWinPsEnv, quote === '"', ctx.knownVariables);
    if (!hit) return false;
    started = true;
    if (hit.kind === 'unresolved') {
      unresolved = true;
      append(source.slice(index, hit.end));
    } else if (hit.kind === 'pwd') {
      hasPwd = true;
      text += PWD_TOKEN;
      if (trackRaw) raw += '$PWD';
    } else if (hit.kind === 'home') {
      append(ctx.homeDir);
    } else if (hit.kind === 'value') {
      append(hit.value);
    }
    index = hit.end;
    return true;
  };

  while (index < source.length) {
    const char = source[index];
    if (quote === "'") {
      if (char === "'") {
        quote = null;
        ansiSingle = false;
      } else {
        if (ansiSingle && char === '\\') unresolved = true;
        if (dialect === 'pwsh' && (char === '*' || char === '?')) hasGlob = true;
        append(char);
      }
      index += 1;
      continue;
    }
    if (quote === '"') {
      if (char === '"') {
        quote = null;
        index += 1;
        continue;
      }
      if (dialect === 'bash' && char === '\\' && index + 1 < source.length) {
        const next = source[index + 1];
        if (next !== '\n') append(next === '$' || next === '`' || next === '"' || next === '\\' ? next : `\\${next}`);
        index += 2;
        continue;
      }
      if (dialect === 'pwsh' && char === '`' && index + 1 < source.length) {
        append(source[index + 1]);
        index += 2;
        continue;
      }
      if (consumeVariable()) continue;
      if ((dialect === 'cmd' || dialect === 'pwsh') && (char === '*' || char === '?')) hasGlob = true;
      append(char);
      index += 1;
      continue;
    }

    if (/\s/.test(char)) break;
    const zshRange = dialect === 'bash' && char === '<' ? /^<\d*-\d*>/.exec(source.slice(index, index + 64)) : null;
    if (zshRange) {
      append(zshRange[0]);
      unresolved = true;
      started = true;
      index += zshRange[0].length;
      continue;
    }
    if (dialect === 'bash' && char === '(' && started && !text.endsWith('=') && source[index + 1] !== ')') {
      const close = matchingParen(source, index);
      append(source.slice(index, close + 1));
      unresolved = true;
      index = close + 1;
      continue;
    }
    if (dialect === 'cmd' ? /[|&<>(),;]/.test(char) : /[;|&<>()]/.test(char)) break;
    if (dialect === 'cmd' && char === '"' && !quoted && /^cd$/i.test(text)) break;
    if (!started && char === '~' && dialect !== 'cmd' && /^[A-Za-z0-9_.+-]/.test(source[index + 1] ?? '')) unresolved = true;
    if (char === '"' || (char === "'" && dialect !== 'cmd')) {
      if (dialect === 'bash' && text.endsWith('$')) {
        text = text.slice(0, -1);
        if (trackRaw) raw = raw.slice(0, -1);
        if (char === "'") ansiSingle = true;
      }
      quote = char;
      quoted = true;
      started = true;
      index += 1;
      continue;
    }
    if (char === escape && index + 1 < source.length) {
      const next = source[index + 1];
      if (!(dialect === 'bash' && next === '\n')) append(next, `${char}${next}`);
      quoted = true;
      started = true;
      index += 2;
      continue;
    }
    if (consumeVariable()) continue;
    started = true;
    if (GLOB_CHARS.test(char)) hasGlob = true;
    append(char);
    index += 1;
  }

  return {
    word: { text, hasPwd, ...(trackRaw && raw !== text ? { rawBackslash: raw } : {}), unresolved, hasGlob, quoted },
    end: index,
    closed: quote === null,
  };
}

function matchingParen(source: string, open: number): number {
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '\\') { index += 1; continue; }
    if (source[index] === '(') depth += 1;
    else if (source[index] === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return source.length - 1;
}

function tokenizeCommandWords(
  command: string,
  dialect: SensitivePathShellDialect,
  ctx: EvalContext,
): { words: ParsedWord[]; unbalanced: boolean } {
  const words: ParsedWord[] = [];
  const operator = dialect === 'cmd' ? /[|&<>(),;]/ : /[;|&<>()]/;
  let redirectNext = false;
  let previousEnd = -1;
  for (let cursor = 0; cursor < command.length;) {
    while (cursor < command.length && /\s/.test(command[cursor])) cursor += 1;
    if (cursor >= command.length) break;
    const char = command[cursor];
    if (operator.test(char) && !(dialect === 'bash' && /^<\d*-\d*>/.test(command.slice(cursor, cursor + 64)))) {
      if (char === '<' || char === '>') {
        redirectNext = true;
        const previous = words[words.length - 1];
        if (previous && previousEnd === cursor && /^\d+$/.test(previous.text)) previous.redirect = true;
      } else if (char !== '&') {
        redirectNext = false;
      }
      cursor += 1;
      continue;
    }
    const parsed = readWordFrom(command, cursor, dialect, ctx);
    if (!parsed.closed) return { words, unbalanced: true };
    words.push(redirectNext ? { ...parsed.word, redirect: true } : parsed.word);
    redirectNext = false;
    cursor = parsed.end;
    previousEnd = cursor;
  }
  return { words, unbalanced: false };
}

function readHeredocDelimiter(command: string, start: number): { delimiter: string; quoted: boolean; end: number } | null {
  let index = start;
  while (command[index] === ' ' || command[index] === '\t') index += 1;
  let delimiter = '';
  let quoted = false;
  let quote: "'" | '"' | null = null;
  for (; index < command.length; index += 1) {
    const char = command[index];
    if (quote) {
      if (char === quote) quote = null;
      else delimiter += char;
      continue;
    }
    if (char === "'" || char === '"') { quote = char; quoted = true; continue; }
    if (char === '\\' && index + 1 < command.length) { delimiter += command[index + 1]; quoted = true; index += 1; continue; }
    if (/[\s;|&<>()]/.test(char)) break;
    delimiter += char;
  }
  return quote || !delimiter ? null : { delimiter, quoted, end: index };
}

function readHeredocBody(
  command: string,
  start: number,
  pending: PendingHeredoc,
): { body: string; next: number } {
  const lines: string[] = [];
  let cursor = start;
  while (cursor < command.length) {
    const newline = command.indexOf('\n', cursor);
    const lineEnd = newline < 0 ? command.length : newline;
    const line = command.slice(cursor, lineEnd);
    cursor = newline < 0 ? command.length : newline + 1;
    if ((pending.stripTabs ? line.replace(/^\t+/, '') : line) === pending.delimiter) break;
    lines.push(line);
  }
  return { body: lines.join('\n'), next: cursor };
}

function splitCommandSegments(
  command: string,
  dialect: SensitivePathShellDialect,
): { segments: CommandSegment[]; unbalanced: boolean; comments: string[] } {
  const segments: CommandSegment[] = [];
  const comments: string[] = [];
  let pendingHeredocs: PendingHeredoc[] = [];
  const escape = dialect === 'bash' ? '\\' : dialect === 'pwsh' ? '`' : '^';
  let start = 0;
  let fromPipe = false;
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let parenDepth = 0;
  let braceDepth = 0;
  let backtick = false;
  let lastEscaped = -1;

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (escaped) {
      escaped = false;
      lastEscaped = index;
      continue;
    }
    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === escape && dialect !== 'cmd') escaped = true;
      continue;
    }
    if (char === escape) {
      escaped = true;
      continue;
    }
    if (dialect === 'bash' && backtick) {
      if (char === '`') backtick = false;
      continue;
    }
    if (char === '"' || (char === "'" && dialect !== 'cmd')) {
      quote = char;
      continue;
    }
    if (dialect === 'bash' && char === '`') {
      backtick = true;
      continue;
    }
    if (dialect !== 'cmd' && char === '#' && (index === 0 || (lastEscaped !== index - 1 && /[ \t\n;|&(]/.test(command[index - 1])))) {
      const newline = command.indexOf('\n', index);
      comments.push(command.slice(index + 1, newline < 0 ? command.length : newline));
      if (newline < 0) {
        const tail = command.slice(start, index).trim();
        if (tail) segments.push({ text: tail, fromPipe, separatorAfter: 'end' });
        return { segments, unbalanced: false, comments };
      }
      index = newline - 1;
      continue;
    }
    if (dialect !== 'cmd') {
      if (char === '(') { parenDepth += 1; continue; }
      if (char === ')') { if (parenDepth > 0) parenDepth -= 1; continue; }
      if (char === '{' && (index === 0 || /[\s;|&(]/.test(command[index - 1] ?? '')) && /\s/.test(command[index + 1] ?? '')) {
        braceDepth += 1;
        continue;
      }
      if (char === '}' && braceDepth > 0 && /[\s;|&)]/.test(command[index - 1] ?? '')) {
        braceDepth -= 1;
        continue;
      }
      if (parenDepth > 0 || braceDepth > 0) continue;
    }
    if (dialect === 'bash' && char === '<' && command[index + 1] === '<' && command[index + 2] !== '<' && command[index - 1] !== '<') {
      const stripTabs = command[index + 2] === '-';
      const parsed = readHeredocDelimiter(command, index + (stripTabs ? 3 : 2));
      if (parsed) {
        pendingHeredocs.push({ delimiter: parsed.delimiter, stripTabs, quoted: parsed.quoted, owner: segments.length });
        index = parsed.end - 1;
        continue;
      }
    }

    let separatorLength = 0;
    let nextFromPipe = false;
    let separatorAfter: SeparatorKind = 'sequence';
    if (char === '|') {
      const isOr = command[index + 1] === '|';
      separatorLength = isOr || command[index + 1] === '&' ? 2 : 1;
      nextFromPipe = !isOr;
      separatorAfter = isOr ? 'or' : 'pipe';
    } else if (char === '&' && command[index - 1] !== '>' && command[index + 1] !== '>') {
      separatorLength = command[index + 1] === '&' ? 2 : 1;
      separatorAfter = separatorLength === 2 ? 'and' : dialect === 'cmd' ? 'sequence' : 'background';
    } else if (char === '\n' || (char === ';' && dialect !== 'cmd')) {
      separatorLength = 1;
    }
    if (separatorLength === 0) continue;
    const text = command.slice(start, index).trim();
    if (text) segments.push({ text, fromPipe, separatorAfter });
    fromPipe = nextFromPipe;
    index += separatorLength - 1;
    start = index + 1;
    if (char === '\n' && pendingHeredocs.length > 0) {
      for (const pending of pendingHeredocs) {
        const { body, next } = readHeredocBody(command, start, pending);
        const owner = segments[pending.owner];
        if (owner) {
          const expands = !pending.quoted && /`|\$[([]/.test(body);
          (owner.heredocs ??= []).push({ body, expands, ownerEndsLine: pending.owner === segments.length - 1 });
        }
        start = next;
      }
      pendingHeredocs = [];
      index = start - 1;
    }
  }

  const tail = command.slice(start).trim();
  if (tail) segments.push({ text: tail, fromPipe, separatorAfter: 'end' });
  return { segments, unbalanced: quote !== null || backtick || parenDepth > 0 || braceDepth > 0, comments };
}

function extractCompoundSegment(
  text: string,
  dialect: SensitivePathShellDialect,
): { kind: 'subshell' | 'group'; inner: string; trailing: string } | null {
  if (dialect === 'cmd') return null;
  const kind = text.startsWith('(') ? 'subshell' : text.startsWith('{') && /\s/.test(text[1] ?? '') ? 'group' : null;
  if (!kind) return null;
  const escape = dialect === 'bash' ? '\\' : '`';
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let backtick = false;
  let parenDepth = 0;
  let braceDepth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (escaped) { escaped = false; continue; }
    if (quote === "'") { if (char === "'") quote = null; continue; }
    if (quote === '"') { if (char === '"') quote = null; else if (char === escape) escaped = true; continue; }
    if (char === escape) { escaped = true; continue; }
    if (dialect === 'bash' && backtick) { if (char === '`') backtick = false; continue; }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (dialect === 'bash' && char === '`') { backtick = true; continue; }
    if (char === '(') parenDepth += 1;
    else if (char === ')' && parenDepth > 0) parenDepth -= 1;
    else if (char === '{' && (index === 0 || /[\s;|&(]/.test(text[index - 1] ?? '')) && /\s/.test(text[index + 1] ?? '')) braceDepth += 1;
    else if (char === '}' && braceDepth > 0 && /[\s;|&)]/.test(text[index - 1] ?? '')) braceDepth -= 1;
    if (parenDepth === 0 && braceDepth === 0) {
      return { kind, inner: text.slice(1, index), trailing: text.slice(index + 1).trim() };
    }
  }
  return null;
}

function resolveDirectoryTargets(
  target: string | undefined,
  cwds: readonly string[],
  ctx: EvalContext,
  usePhysical: boolean,
  dialect: SensitivePathShellDialect,
): { cwds: string[]; unknown: boolean } {
  if (target !== undefined && (!target || target === '-' || UNRESOLVABLE_DIR_CHARS.test(target) || /^~[^\\/]/.test(target))) {
    return { cwds: [], unknown: true };
  }
  const windowsHost = ctx.platform === 'win32' || cwds.some(isWindowsStylePath) || isWindowsStylePath(ctx.homeDir);
  const rawTarget = target ?? '~';
  const mappedTarget = windowsHost && dialect === 'bash' ? (msysDrivePath(rawTarget, true) ?? rawTarget) : rawTarget;
  const out = new Set<string>();
  for (const cwd of cwds) {
    const resolved = resolveCandidatePaths(normalizeCandidate(mappedTarget), cwd, ctx, dialect === 'bash');
    if (resolved.unresolvable) return { cwds: [], unknown: true };
    for (const item of resolved.paths) {
      out.add((usePhysical ? realPathOf(item, ctx) : null) ?? item);
      if (out.size > MAX_TRACKED_CWDS) return { cwds: [], unknown: true };
    }
  }
  return { cwds: [...out], unknown: out.size === 0 };
}

function withoutRedirections(words: readonly ParsedWord[], dialect: SensitivePathShellDialect): ParsedWord[] {
  const out: ParsedWord[] = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (word.redirect) continue;
    if (!word.quoted) {
      const common = dialect === 'pwsh' ? PWSH_VALUE_COMMON_PARAMETER.exec(word.text) : null;
      if (common) {
        if (common[1] === undefined) index += 1;
        continue;
      }
    }
    out.push(word);
  }
  return out;
}

function parseDirectoryChangeWords(
  allWords: readonly ParsedWord[],
  dialect: SensitivePathShellDialect,
): { changesDirectory: boolean; push?: boolean; pop?: boolean; source?: boolean; physical?: boolean; targetWord?: ParsedWord } {
  const words = withoutRedirections(allWords, dialect);
  let start = 0;
  while (start < words.length && dialect !== 'cmd') {
    const candidate = words[start];
    if (!candidate.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(candidate.text)) { start += 1; continue; }
    if (candidate.text === 'builtin') { start += 1; continue; }
    if (candidate.text === 'command' && !(words[start + 1]?.text.startsWith('-'))) { start += 1; continue; }
    break;
  }
  const head = words[start];
  const headText = head?.text ?? '';
  const bin = executableName(headText);
  if (bin === 'source' || bin === '.') return { changesDirectory: true, source: true };
  if (bin === 'popd' || bin === 'pop-location') return { changesDirectory: true, pop: true };
  if (dialect === 'cmd' && /^cd\/d$/i.test(headText)) {
    const rest = words.slice(start + 1);
    return rest.length === 1 ? { changesDirectory: true, targetWord: rest[0] } : { changesDirectory: true, source: true };
  }
  if (dialect === 'cmd' && /^cd\//i.test(headText)) return { changesDirectory: true, source: true };
  if (dialect === 'cmd' && /^cd(?:\.\.|\\)/i.test(headText)) {
    return { changesDirectory: true, targetWord: sliceWord(head, 2) };
  }
  const push = bin === 'pushd' || bin === 'push-location';
  if (bin !== 'cd' && bin !== 'chdir' && !push && bin !== 'set-location' && bin !== 'sl') {
    return { changesDirectory: false };
  }
  if (bin === 'pushd' && words.slice(start + 1).some((word) => word.text === '-n')) return { changesDirectory: false };
  let optionsEnded = false;
  let physical = false;
  for (let index = start + 1; index < words.length; index += 1) {
    const word = words[index];
    const token = word.text;
    if (!optionsEnded && token === '--') { optionsEnded = true; continue; }
    if (!optionsEnded && dialect === 'cmd' && /^\/d$/i.test(token)) continue;
    if (!optionsEnded && token.startsWith('-') && token !== '-') {
      if (token.includes('P')) physical = true;
      const lower = token.toLowerCase();
      if (lower.startsWith('-path:') || lower.startsWith('-literalpath:')) {
        return { changesDirectory: true, push, physical, targetWord: sliceWord(word, token.indexOf(':') + 1) };
      }
      if (lower === '-path' || lower === '-literalpath') {
        return { changesDirectory: true, push, physical, targetWord: words[index + 1] };
      }
      continue;
    }
    if (bin === 'pushd' && /^[+-]\d+$/.test(token)) return { changesDirectory: true, push, source: true };
    if (words.slice(index + 1).some((rest) => rest.text !== '' && !rest.text.startsWith('-'))) {
      return { changesDirectory: true, source: true };
    }
    return { changesDirectory: true, push, physical, targetWord: word };
  }
  return { changesDirectory: true, push, physical };
}

function segmentChangesUnknownCwd(
  words: readonly ParsedWord[],
  segmentText: string,
  dialect: SensitivePathShellDialect,
): boolean {
  const bin = executableName(words[0]?.text ?? '');
  if (dialect !== 'cmd' && bin === 'eval') return true;
  const hasControlOrFunc = /^(?:if|then|elif|else|for|while|until|case|do)$/.test(bin)
    || words.some((word) => !word.quoted && word.text === '{')
    || (dialect !== 'cmd' && /(?:^|\s)[A-Za-z_][A-Za-z0-9_-]*\s*\(\s*\)/.test(segmentText));
  return hasControlOrFunc
    && words.some((word) => !word.quoted && /^(?:cd|pushd|popd|chdir|set-location|sl)$/i.test(word.text));
}

function groupChangesDirectory(inner: string, dialect: SensitivePathShellDialect, ctx: EvalContext): boolean {
  return splitCommandSegments(inner, dialect).segments.some((segment) => {
    const nested = extractCompoundSegment(segment.text, dialect);
    if (nested) return groupChangesDirectory(nested.inner, dialect, ctx);
    const { words } = tokenizeCommandWords(segment.text, dialect, ctx);
    return parseDirectoryChangeWords(words, dialect).changesDirectory
      || segmentChangesUnknownCwd(words, segment.text, dialect)
      || words.some((word) => DIRECTORY_CHANGE_WORD.test(word.text));
  });
}

function updateDirectoryState(
  words: readonly ParsedWord[],
  segmentText: string,
  fromPipe: boolean,
  separatorAfter: SeparatorKind,
  dialect: SensitivePathShellDialect,
  ctx: EvalContext,
  state: CwdState,
): void {
  const dirChange = parseDirectoryChangeWords(words, dialect);
  if (!dirChange.changesDirectory) {
    if (segmentChangesUnknownCwd(words, segmentText, dialect)
      || words.some((word) => DIRECTORY_CHANGE_WORD.test(word.text))) state.cwdUnknown = true;
    return;
  }
  if (dirChange.source || fromPipe || separatorAfter === 'pipe' || separatorAfter === 'background') {
    state.cwdUnknown = true;
    return;
  }

  const commitCwds = (nextCwds: readonly string[]): void => {
    if (separatorAfter === 'and') {
      state.currentCwds = [...nextCwds];
      return;
    }
    const merged = new Set([...state.currentCwds, ...nextCwds]);
    if (merged.size > MAX_TRACKED_CWDS) state.cwdUnknown = true;
    else state.currentCwds = [...merged];
  };

  if (dirChange.pop) {
    const popped = state.cwdStack.pop();
    if (!popped || popped.uncertain) state.cwdUnknown = true;
    else commitCwds(popped.cwds);
    return;
  }
  if (dirChange.push && !dirChange.targetWord) {
    const top = state.cwdStack.pop();
    if (!top || top.uncertain) state.cwdUnknown = true;
    else {
      state.cwdStack.push({ cwds: [...state.currentCwds], uncertain: separatorAfter !== 'and' });
      commitCwds(top.cwds);
    }
    return;
  }
  if (dirChange.targetWord?.unresolved) {
    state.cwdUnknown = true;
    return;
  }
  const targets = dirChange.targetWord
    ? [...new Set(state.currentCwds.map((cwd) => wordForCwd(dirChange.targetWord!, cwd)))]
    : [undefined];
  const nextSet = new Set<string>();
  for (const target of targets) {
    const resolved = resolveDirectoryTargets(target, state.currentCwds, ctx, dirChange.physical === true, dialect);
    if (resolved.unknown) {
      state.cwdUnknown = true;
      return;
    }
    for (const item of resolved.cwds) nextSet.add(item);
  }
  if (nextSet.size === 0 || nextSet.size > MAX_TRACKED_CWDS) {
    state.cwdUnknown = true;
    return;
  }
  if (dirChange.push) state.cwdStack.push({ cwds: [...state.currentCwds], uncertain: separatorAfter !== 'and' });
  commitCwds([...nextSet]);
}

function nestedHits(
  text: string,
  cwd: string,
  shellHint: SensitivePathShellDialect | null,
  dialect: SensitivePathShellDialect,
  depth: number,
  ctx: EvalContext,
): boolean {
  if (shellHint) return evaluateCommand(text, [cwd], shellHint, depth + 1, ctx);
  const tokens = new Set(lenientTokens(text));
  const outer = tokenizeCommandWords(text, dialect, ctx);
  if (!outer.unbalanced) {
    for (const word of outer.words) tokens.add(wordForCwd(word, cwd));
  }
  for (const token of tokens) {
    ctx.words += 1;
    if (ctx.words > MAX_COMMAND_WORDS) return true;
    if (textHits(token, false, cwd, ctx)) return true;
  }
  return false;
}

function gitRepositoryRoot(
  words: readonly ParsedWord[],
  at: number,
  cwd: string,
  ctx: EvalContext,
): { root: string | null; base: string; subcommandAt: number } {
  const pathImpl = selectPathImpl(cwd, ctx.homeDir, ctx.platform);
  let base = cwd;
  let index = at + 1;
  for (; index < words.length; index += 1) {
    const text = words[index].text;
    if (text === '-C') {
      const next = words[index + 1];
      index += 1;
      if (!next || next.unresolved) return { root: null, base, subcommandAt: words.length };
      base = pathImpl.resolve(base, wordForCwd(next, cwd));
      continue;
    }
    if (text === '-c') { index += 1; continue; }
    if (text.startsWith('-')) continue;
    break;
  }
  return { root: ctx.fileSystem?.gitTopLevel?.(base) ?? null, base, subcommandAt: index };
}

function gitRevisionPathHits(
  words: readonly ParsedWord[],
  names: readonly string[],
  cwd: string,
  ctx: EvalContext,
): boolean {
  const at = names.indexOf('git');
  if (at < 0) return false;
  const { root, base, subcommandAt } = gitRepositoryRoot(words, at, cwd, ctx);
  const repositoryPaths: string[] = [];
  for (const word of words.slice(subcommandAt + 1)) {
    const text = wordForCwd(word, cwd);
    if (text.startsWith('-')) continue;
    const revision = /^(?::[0-3]:|[^:]*:)(.*)$/.exec(text);
    if (!revision || !revision[1]) continue;
    const repositoryPath = revision[1];
    if (/^\.\.?(?:[\\/]|$)/.test(repositoryPath)) {
      if (candidateHits(repositoryPath, base, ctx)) return true;
      continue;
    }
    repositoryPaths.push(repositoryPath.replace(/^[\\/]+/, ''));
  }
  if (!root) return repositoryPaths.length > 0;
  if (repositoryPaths.some((item) => candidateHits(item, root, ctx))) return true;
  return root !== cwd && pathHits(root, ctx);
}

function linkPlan(
  words: readonly ParsedWord[],
  names: readonly string[],
): { targets: ParsedWord[]; bases: ParsedWord[]; baseIsDirectory: boolean } | 'unknown' | null {
  const at = names.findIndex((name) => name === 'ln' || name === 'mklink' || name === 'new-item' || name === 'ni');
  if (at < 0) return null;
  const rest = words.slice(at + 1);
  if (names[at] === 'ln') {
    const positionals: ParsedWord[] = [];
    let directory: ParsedWord | undefined;
    let optionsEnded = false;
    for (let index = 0; index < rest.length; index += 1) {
      const text = rest[index].text;
      if (!optionsEnded && text === '--') { optionsEnded = true; continue; }
      if (!optionsEnded && (text === '-t' || text === '--target-directory')) { directory = rest[index + 1]; index += 1; continue; }
      if (!optionsEnded && text.startsWith('--target-directory=')) { directory = sliceWord(rest[index], text.indexOf('=') + 1); continue; }
      if (!optionsEnded && text.startsWith('-') && text !== '-') continue;
      positionals.push(rest[index]);
    }
    if (directory) return { targets: positionals, bases: [directory], baseIsDirectory: true };
    if (positionals.length < 2) return null;
    return { targets: positionals.slice(0, -1), bases: [positionals.at(-1)!], baseIsDirectory: false };
  }
  if (names[at] === 'mklink') {
    const positionals = rest.filter((word) => !/^\/[a-z]$/i.test(word.text));
    return positionals.length === 2 ? { targets: [positionals[1]], bases: [positionals[0]], baseIsDirectory: false } : 'unknown';
  }
  const named = new Map<string, ParsedWord>();
  const positionals: ParsedWord[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const text = rest[index].text;
    const option = /^-([A-Za-z]+)(?::(.*))?$/.exec(text);
    if (!option) { positionals.push(rest[index]); continue; }
    const key = option[1].toLowerCase();
    const value = option[2] !== undefined ? sliceWord(rest[index], text.indexOf(':') + 1) : rest[index + 1];
    if (option[2] === undefined) index += 1;
    if (value) named.set(key, value);
  }
  const lookup = (...keys: string[]): ParsedWord | undefined =>
    [...named].find(([key]) => keys.some((full) => full.startsWith(key) && key.length >= 2))?.[1];
  const itemType = lookup('itemtype', 'type')?.text.toLowerCase() ?? '';
  if (!/symbolic|junction|hard/.test(itemType)) return null;
  const target = lookup('target', 'value');
  const linkPath = lookup('path') ?? positionals[0];
  if (!target || !linkPath) return 'unknown';
  return { targets: [target], bases: [linkPath], baseIsDirectory: false };
}

function linkTargetHits(
  words: readonly ParsedWord[],
  names: readonly string[],
  cwd: string,
  ctx: EvalContext,
): boolean {
  const plan = linkPlan(words, names);
  if (plan === 'unknown') return true;
  if (!plan) return false;
  for (const base of plan.bases) {
    if (base.unresolved) return true;
    const pathImpl = selectPathImpl(cwd, ctx.homeDir, ctx.platform, base.text);
    const location = pathImpl.resolve(cwd, wordForCwd(base, cwd));
    const directories = plan.baseIsDirectory ? [location] : [pathImpl.dirname(location), location];
    for (const directory of directories) {
      for (const target of plan.targets) {
        if (target.unresolved) return true;
        if (candidateHits(wordForCwd(target, cwd), directory, ctx)) return true;
      }
    }
  }
  return false;
}

function shellDialectOf(name: string): SensitivePathShellDialect | undefined {
  if (name.startsWith('pwsh') || name.startsWith('powershell')) return 'pwsh';
  return SHELL_DIALECT_BY_BIN.get(name);
}

function shellOptionsHit(words: readonly ParsedWord[], names: readonly string[]): boolean {
  const safeOption = (name: string | undefined): boolean =>
    name !== undefined && SAFE_SHELL_OPTIONS.has(name.toLowerCase().replace(/[-_]/g, ''));
  for (let index = 0; index < names.length; index += 1) {
    if (names[index] !== 'set' && SHELL_DIALECT_BY_BIN.get(names[index]) !== 'bash') continue;
    for (let next = index + 1; next < words.length; next += 1) {
      const text = words[next].text;
      if (text === '--' || text === '-' || !/^[-+]/.test(text)) break;
      if (text.startsWith('--')) {
        if (!safeOption(text.slice(2))) return true;
        continue;
      }
      for (const letter of text.slice(1)) {
        if (letter === 'o' || letter === 'O') {
          next += 1;
          if (!safeOption(words[next]?.text)) return true;
        } else if (!SAFE_SHELL_FLAG_LETTERS.has(letter)) {
          return true;
        }
      }
    }
  }
  return false;
}

function curlGlobHits(
  words: readonly ParsedWord[],
  names: readonly string[],
  cwds: readonly string[],
  ctx: EvalContext,
): boolean {
  const at = names.indexOf('curl');
  if (at < 0) return false;
  const rest = words.slice(at + 1);
  if (rest.some((word) => word.text === '--globoff' || /^-[A-Za-z]*g[A-Za-z]*$/.test(word.text))) return false;
  for (let index = 0; index < rest.length; index += 1) {
    const text = rest[index].text;
    const previous = rest[index - 1]?.text ?? '';
    const upload = previous === '-T' || previous === '--upload-file'
      ? text
      : /^-T./.test(text) ? text.slice(2) : text.startsWith('--upload-file=') ? text.slice('--upload-file='.length) : null;
    const target = upload ?? (/^file:/i.test(text) ? text : null);
    if (target === null || !/[[{]/.test(target)) continue;
    if (/\[[^\]]*\d{2,}[^\]]*\]|\[\d+-\d+:\d+\]/.test(target)) return true;
    if (cwds.some((cwd) => textHits(target, true, cwd, ctx))) return true;
  }
  return false;
}

function segmentWordsHit(
  words: readonly ParsedWord[],
  names: readonly string[],
  fromPipe: boolean,
  cwds: readonly string[],
  dialect: SensitivePathShellDialect,
  depth: number,
  ctx: EvalContext,
): boolean {
  if (fromPipe && names.some((name) => STDIN_COMMAND_RUNNERS.has(name))) return true;
  if (names.some((name) => UNMODELED_COMMANDS.has(name))) return true;
  if (shellOptionsHit(words, names)) return true;
  if (names.includes('hash') && words.some((word) => /^-[A-Za-z]*d/.test(word.text))) return true;
  if (names.some((name) => LINK_COMMANDS.has(name)) || linkPlan(words, names) !== null) ctx.sawLink = true;
  if (names.some((name) => COPY_MOVE_COMMANDS.has(name))) ctx.sawCopyMove = true;
  if (ctx.sawLink && ctx.sawCopyMove) return true;
  if (curlGlobHits(words, names, cwds, ctx)) return true;
  let shellHint: SensitivePathShellDialect | null = null;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    ctx.words += 1;
    if (ctx.words > MAX_COMMAND_WORDS) return true;
    if (word.unresolved) return true;
    if (shellHint === 'pwsh' && word.text.split(/[\s,]+/).some(isEncodedCommandFlag)) return true;
    for (const cwd of word.unresolved ? [] : cwds) {
      const text = wordForCwd(word, cwd);
      const bareMsys = dialect === 'bash';
      if (textHits(text, word.hasGlob, cwd, ctx, bareMsys)) return true;
      if (index === 0 && dialect === 'cmd' && /^cd(?:\.\.|[\\/])/i.test(word.text)) {
        if (textHits(wordForCwd(sliceWord(word, 2), cwd), word.hasGlob, cwd, ctx)) return true;
      }
      if (NESTED_SYNTAX.test(text) && nestedHits(text, cwd, shellHint, dialect, depth, ctx)) return true;
      if (word.rawBackslash && textHits(word.rawBackslash, false, cwd, ctx, bareMsys)) return true;
    }
    shellHint = shellDialectOf(names[index])
      ?? (names[index] === 'eval' && dialect !== 'cmd' ? dialect : shellHint);
  }
  if (cwds.some((cwd) => linkTargetHits(words, names, cwd, ctx) || gitRevisionPathHits(words, names, cwd, ctx))) return true;
  return names.some((name) => IMPLICIT_CWD_BINS.has(name)) && cwds.some((cwd) => pathHits(cwd, ctx));
}

function heredocsHit(
  segment: CommandSegment,
  dataOwner: boolean,
  finalSegment: boolean,
  cwds: readonly string[],
  depth: number,
  ctx: EvalContext,
): boolean {
  return (segment.heredocs ?? []).some((heredoc) => {
    if (!(dataOwner && heredoc.ownerEndsLine && !heredoc.expands)) return evaluateCommand(heredoc.body, cwds, 'bash', depth + 1, ctx);
    if (finalSegment) return false;
    const tokens = new Set(lenientTokens(heredoc.body).flatMap((token) => [token, ...token.split(/\s+/)]));
    return [...tokens].some((token) => token !== '' && cwds.some((cwd) => textHits(token, false, cwd, ctx)));
  });
}

function commentsHit(comments: readonly string[], cwds: readonly string[], ctx: EvalContext): boolean {
  for (const comment of comments) {
    for (const piece of comment.split(/[\s;|&()<>]+/)) {
      const token = piece.replace(/['"`]/g, '');
      if (!token) continue;
      ctx.words += 1;
      if (ctx.words > MAX_COMMAND_WORDS) return true;
      if (cwds.some((cwd) => textHits(token, true, cwd, ctx))) return true;
    }
  }
  return false;
}

function evaluateCommand(
  command: string,
  initialCwds: readonly string[],
  dialect: SensitivePathShellDialect,
  depth: number,
  ctx: EvalContext,
): boolean {
  if (depth > MAX_NESTED_COMMAND_DEPTH || command.length > MAX_COMMAND_CHARS) return true;
  const { segments, unbalanced, comments } = splitCommandSegments(command, dialect);
  if (unbalanced) return true;
  if (commentsHit(comments, initialCwds, ctx)) return true;
  const state: CwdState = {
    currentCwds: [...initialCwds],
    priorBranchCwds: [...initialCwds],
    cwdUnknown: initialCwds.length === 0,
    cwdStack: [],
  };

  for (const [segmentIndex, segment] of segments.entries()) {
    if (state.cwdUnknown) return true;
    const text = segment.text;
    const compound = extractCompoundSegment(text, dialect);
    if (compound) {
      if (evaluateCommand(compound.inner, state.currentCwds, dialect, depth + 1, ctx)) return true;
      if (compound.trailing) {
        const trailing = tokenizeCommandWords(compound.trailing, dialect, ctx);
        if (trailing.unbalanced) return true;
        const trailingNames = trailing.words.map((word) => executableName(wordDisplayText(word)));
        if (segmentWordsHit(trailing.words, trailingNames, segment.fromPipe, state.currentCwds, dialect, depth, ctx)) return true;
      }
      if (heredocsHit(segment, false, false, state.currentCwds, depth, ctx)) return true;
      if (compound.kind === 'group' && groupChangesDirectory(compound.inner, dialect, ctx)) state.cwdUnknown = true;
      continue;
    }
    const tokenized = tokenizeCommandWords(text, dialect, ctx);
    if (tokenized.unbalanced) return true;
    const names = tokenized.words.map((word) => executableName(wordDisplayText(word)));
    if (segmentWordsHit(tokenized.words, names, segment.fromPipe, state.currentCwds, dialect, depth, ctx)) return true;
    const finalSegment = depth === 0 && segmentIndex === segments.length - 1;
    if (heredocsHit(segment, HEREDOC_DATA_BINS.has(names[0] ?? ''), finalSegment, state.currentCwds, depth, ctx)) return true;
    updateDirectoryState(tokenized.words, text, segment.fromPipe, segment.separatorAfter, dialect, ctx, state);
    if (segment.separatorAfter === 'sequence' || segment.separatorAfter === 'end') {
      state.priorBranchCwds = [...state.currentCwds];
    } else if (segment.separatorAfter === 'or') {
      const merged = new Set([...state.currentCwds, ...state.priorBranchCwds]);
      if (merged.size > MAX_TRACKED_CWDS) state.cwdUnknown = true;
      else state.currentCwds = [...merged];
    }
  }
  return false;
}

function normalizeProtectedPatterns(input: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const value of input ?? []) {
    if (typeof value !== 'string' || !value.trim() || /[\0\r\n]/.test(value)) continue;
    const normalized = normalizeTargetPath(value.trim());
    try {
      compilePattern(normalized, '/');
    } catch {
      continue;
    }
    out.push(normalized);
  }
  return out;
}

export function createSensitivePathMatcher(
  patterns: readonly string[],
  opts: SensitivePathMatcherOptions,
): SensitivePathMatcher {
  const userPatterns = normalizeUserSensitivePathPatterns(patterns);
  const allPatterns = [...normalizeProtectedPatterns(opts.protectedPatterns), ...userPatterns];
  const compileAll = (realPath?: (absolutePath: string) => string | null): SegmentPattern[][] => {
    try {
      return allPatterns.flatMap((pattern) => compilePattern(pattern, opts.homeDir, realPath));
    } catch {
      return allPatterns.length > 0 ? [[{ kind: 'globstar' }]] : [];
    }
  };
  const baseCompiled = compileAll(opts.realPath);
  const knownVariables = new Map(
    Object.entries(opts.knownVariables ?? {}).filter(([, value]) => value).map(([name, value]) => [name.toUpperCase(), value]),
  );
  const contextFor = (fileSystem?: SensitivePathFileSystem): EvalContext => {
    const compiled = fileSystem?.realPath ? compileAll(fileSystem.realPath) : baseCompiled;
    return {
      homeDir: opts.homeDir,
      knownVariables,
      platform: opts.platform,
      fileSystem,
      realPath: fileSystem?.realPath ?? opts.realPath,
      compiled,
      initialStates: initialStatesOf(compiled),
      words: 0,
      walkedEntries: 0,
      fsCost: 0,
      exhausted: false,
      rootCommand: '',
      anchors: new Map(),
      sawLink: false,
      sawCopyMove: false,
      realPaths: new Map(),
      subtrees: new Map(),
    };
  };

  return {
    userPatterns,
    matchesUserPath(absolutePath, fileSystem) {
      if (allPatterns.length === 0 || typeof absolutePath !== 'string') return false;
      const ctx = contextFor(fileSystem);
      return matchesAny(absolutePath, ctx) || ctx.exhausted;
    },
    commandTouchesUserPath(command, cwd, fileSystem, commandOpts) {
      if (allPatterns.length === 0 || typeof command !== 'string' || !command.trim()) return false;
      const dialect = commandOpts?.dialect ?? (opts.platform === 'win32' && !cwd.startsWith('/') ? 'cmd' : 'bash');
      const ctx = contextFor(fileSystem);
      ctx.rootCommand = command;
      return evaluateCommand(command, cwd ? [cwd] : [], dialect, 0, ctx) || ctx.exhausted;
    },
  };
}
