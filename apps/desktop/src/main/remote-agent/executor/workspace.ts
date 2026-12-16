import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isSensitiveCredentialPath } from '@cindy/maker-core';
import { diffLines, diffWordsWithSpace } from 'diff';

export interface ExecutorPathAlias {
  from: string;
  to: string;
}

export interface ExecutorWorkspaceRoots {
  workingDir: string;
  extraDirs?: readonly string[];
  aliases?: readonly ExecutorPathAlias[];
}

export interface ExecutorAgentProjection {
  toAgentPath(input: string): string;
  mapTextForAgent(text: string, context?: PathTextContext): string;
  mapOutputForAgent(data: Buffer): Buffer;
}

export class ExecutorPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExecutorPathError';
  }
}

function realPathOrAncestorWith(target: string, resolveRealpath: (path: string) => string): string {
  let current = path.resolve(target);
  const rest: string[] = [];
  for (;;) {
    try {
      const real = resolveRealpath(current);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

export function realPathOrAncestor(target: string): string {
  return realPathOrAncestorWith(target, fs.realpathSync.native);
}

function realPathOrAncestorPortable(target: string): string {
  return realPathOrAncestorWith(target, fs.realpathSync);
}

async function realPathOrAncestorAsync(
  target: string, resolveRealpath: (target: string) => Promise<string> = fs.promises.realpath,
): Promise<string> {
  let current = path.resolve(target);
  const rest: string[] = [];
  for (;;) {
    try {
      const real = await resolveRealpath(current);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

function portableRealpathAsync(target: string): Promise<string> {
  return new Promise((resolve, reject) => fs.realpath(target, (error, real) => error ? reject(error) : resolve(real)));
}

function projectUtf8Output(data: Buffer, project: (text: string) => string): Buffer {
  const text = data.toString('utf8');
  if (data.includes(0) || !Buffer.from(text, 'utf8').equals(data)) return data;
  const projected = project(text);
  return projected === text ? data : Buffer.from(projected, 'utf8');
}

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function stripAliasPrefix(input: string, from: string): string | null {
  const normalizedInput = input.replace(/\\/g, '/');
  const normalizedFrom = from.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalizedFrom) return null;
  const windows = /^[A-Za-z]:|^\/\//.test(normalizedFrom);
  const comparedInput = windows ? normalizedInput.toLowerCase() : normalizedInput;
  const comparedFrom = windows ? normalizedFrom.toLowerCase() : normalizedFrom;
  if (comparedInput === comparedFrom) return '';
  if (comparedInput.startsWith(`${comparedFrom}/`)) return normalizedInput.slice(normalizedFrom.length + 1);
  return null;
}

const WINDOWS_PATH = /^[A-Za-z]:|^[\\/]{2}/;
const UNMAPPED_WINDOWS_PATH = /^[A-Za-z]:|^\\\\/;
const UNMAPPED_POSIX_PATH = /^\/(?!\/)/;

function isFilesystemRootPath(target: string): boolean {
  const trimmed = target.replace(/[\\/]+$/, '');
  if (trimmed.length === 0) return true;
  if (/^[A-Za-z]:$/.test(trimmed)) return true;
  return /^\/\/[^/]+\/[^/]+$/.test(trimmed.replace(/\\/g, '/'));
}

function decodePercentSequences(value: string): string {
  return value.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
    try {
      return decodeURIComponent(seq);
    } catch {
      return seq;
    }
  });
}

function normalizeAgentInputPath(value: string): string {
  if (/^[A-Za-z]:/.test(value) || /^\\\\[^\\/]/.test(value)) {
    return path.win32.normalize(value);
  }
  if (/^[\\/]{2}[^\\/]/.test(value)) {
    return process.platform === 'win32'
      ? path.win32.normalize(value)
      : path.posix.normalize(value.replace(/\\/g, '/'));
  }
  if (value.startsWith('/') || value.startsWith('\\')) {
    return path.posix.normalize(value.replace(/\\/g, '/'));
  }
  return value;
}

const NAME_END = /[\s"'\x60<>()[\]{}|&;:,*?$%，。、；：！？（）【】《》「」『』“”‘’]/;

function segmentEnd(text: string, index: number): 'separator' | 'punctuation' | null {
  const char = text[index];
  if (char === undefined || char === '/' || char === '\\') return 'separator';
  if (NAME_END.test(char)) return 'punctuation';
  if (!/[.!?]/.test(char)) return null;
  let next = index;
  while (/[.!?]/.test(text[next] ?? '')) next += 1;
  return next >= text.length || NAME_END.test(text[next]) ? 'punctuation' : null;
}

interface AliasPrefixes<T extends ExecutorPathAlias> {
  finder: RegExp;
  prefixes: Array<{ alias: T; pattern: RegExp }>;
}

function aliasPrefixes<T extends ExecutorPathAlias>(
  aliases: readonly T[], { escapedSeparators = false }: { escapedSeparators?: boolean } = {},
): AliasPrefixes<T> {
  const prefixes = aliases.map((alias) => {
    const windows = WINDOWS_PATH.test(alias.from);
    const separator = !windows ? '/' : escapedSeparators ? String.raw`(?:\\\\|[/\\])` : String.raw`[/\\]`;
    return {
      alias,
      pattern: new RegExp(alias.from.replace(/[\\/]+$/, '').split(/[\\/]/)
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(separator), windows ? 'iy' : 'y'),
    };
  });
  return { finder: new RegExp(prefixes.map((item) => item.pattern.source).join('|'), 'gi'), prefixes };
}

function followsDriveLetter(text: string, index: number): boolean {
  return /(?:^|[^A-Za-z0-9_])[A-Za-z]:$/.test(text.slice(Math.max(0, index - 3), index));
}

function separatorToken(value: string): string | undefined {
  return /\\\\|[\\/]/.exec(value)?.[0];
}

function nextAliasPrefix<T extends ExecutorPathAlias>(
  text: string, start: number, { finder, prefixes }: AliasPrefixes<T>,
  continuesName?: (alias: T, rest: string) => boolean,
  boundary: (text: string, index: number, start: number) => 'separator' | 'punctuation' | null = segmentEnd,
): { index: number; end: number; alias: T } | null {
  for (let from = start; from < text.length;) {
    finder.lastIndex = from;
    const found = finder.exec(text);
    if (!found) return null;
    const index = found.index;
    if (index === 0 || !/[A-Za-z0-9_]/.test(text[index - 1])) {
      for (const { alias, pattern } of prefixes) {
        if (!WINDOWS_PATH.test(alias.from) && followsDriveLetter(text, index)) continue;
        pattern.lastIndex = index;
        const hit = pattern.exec(text);
        if (!hit) continue;
        const end = index + hit[0].length;
        const kind = boundary(text, end, index);
        if (!kind || (kind === 'punctuation' && continuesName?.(alias, text.slice(end, end + 1024)))) continue;
        return { index, end, alias };
      }
    }
    from = index + 1;
  }
  return null;
}

const PATH_SUFFIX = /[/\\][^\s\x60'";:|&)<>}\]*?$%]*/y;

export type SeparatorStyle = 'target' | 'source';

function joinMapped(to: string, matched: string, suffix: string, style: SeparatorStyle, escapedSeparators = false): string {
  const base = to.replace(/[\\/]+$/, '');
  const escaped = escapedSeparators && separatorToken(matched.replace(/^[\\/]{2}(?=[^\\/])/, '')) === '\\\\';
  const suffixSeparators = escaped ? /\\\\|[\\/]/g : /[\\/]/g;
  if (style === 'source' && WINDOWS_PATH.test(base)) {
    const separator = escaped ? '\\\\' : /[\\/]/.exec(matched)?.[0] ?? '\\';
    return base.replace(/[\\/]/g, separator) + suffix.replace(suffixSeparators, separator);
  }
  const separator = to.includes('\\') ? (escaped ? '\\\\' : '\\') : '/';
  return (escaped && separator === '\\\\' ? base.replace(/\\/g, separator) : base) + suffix.replace(suffixSeparators, separator);
}

export type SpellingLevel = 'text' | 'decoded' | 'json';

export interface PathSpellingHooks {
  record?(level: SpellingLevel, output: string, input: string): void;
  restore?(level: SpellingLevel, input: string): string | undefined;
}

export interface ProjectPathTextOptions {
  separators?: SeparatorStyle;
  wholeSeparators?: SeparatorStyle;
  json?: boolean;
  continuesName?: (alias: ExecutorPathAlias, rest: string) => boolean;
  escapedSeparators?: boolean;
  spellings?: PathSpellingHooks;
  restoreOriginal?(offset: number, input: string): string | undefined;
  recordReplacement?(offset: number, input: string, output: string): void;
}

export function isPathTextField(key: string): boolean {
  return /^(?:cwd|workdir|working_?dir|script|files?|paths?|directories)$|(?:^|_)(?:paths?|files?|dirs?|directory|directories|root)$|(?:Paths?|Files?|Dirs?|Directory|Directories|Root)$/.test(key);
}

export type PathTextContext = 'text' | 'path' | 'ambiguous-path' | 'untyped';

export function pathTextContext(key: string): PathTextContext {
  if (key === 'script') return 'ambiguous-path';
  return isPathTextField(key) ? 'path' : 'text';
}

function isFollowedByColon(text: string, start: number): boolean {
  for (let index = start; index < text.length; index += 1) {
    const ch = text.charCodeAt(index);
    if (ch === 0x3a) return true;
    if (ch !== 0x20 && ch !== 0x09 && ch !== 0x0a && ch !== 0x0d) return false;
  }
  return false;
}

export function mapJsonPathText(
  text: string, project: (value: string, context: PathTextContext) => string, rootContext: PathTextContext = 'untyped',
  literals?: { record?(output: string, input: string): void; restore?(input: string, offset: number): string | undefined; replaced?(offset: number, input: string, output: string): void },
): string {
  JSON.parse(text);
  const frames: { type: 'object' | 'array'; context: PathTextContext; key?: string }[] = [];
  const valueContext = (): PathTextContext => {
    const frame = frames.at(-1);
    return frame?.type === 'object' ? pathTextContext(frame.key ?? '') : frame?.context ?? rootContext;
  };
  return text.replace(/"(?:\\[\s\S]|[^"\\])*"|[{}[\],:]/g, (token, offset: number) => {
    if (token === '{' || token === '[') {
      frames.push({ type: token === '{' ? 'object' : 'array', context: valueContext() });
      return token;
    }
    if (token === '}' || token === ']') {
      frames.pop();
      return token;
    }
    if (token === ',') {
      const frame = frames.at(-1);
      if (frame?.type === 'object') frame.key = undefined;
      return token;
    }
    if (token === ':') return token;
    const decoded = JSON.parse(token) as string;
    if (isFollowedByColon(text, offset + token.length)) {
      const frame = frames.at(-1);
      if (frame?.type === 'object') frame.key = decoded;
      return token;
    }
    const restored = literals?.restore?.(token, offset);
    if (restored !== undefined) {
      if (restored !== token) literals?.replaced?.(offset, token, restored);
      return restored;
    }
    const projected = project(decoded, valueContext());
    const output = projected === decoded ? token : JSON.stringify(projected);
    if (output !== token) literals?.record?.(output, token);
    if (output !== token) literals?.replaced?.(offset, token, output);
    return output;
  });
}

interface ProjectionPlan { size: number; entries: ExecutorPathAlias[]; prefixes?: AliasPrefixes<ExecutorPathAlias> }

const projectionPlans = new WeakMap<readonly ExecutorPathAlias[], Map<boolean, ProjectionPlan>>();

function projectionPlan(aliases: readonly ExecutorPathAlias[], escapedSeparators: boolean): ProjectionPlan {
  let byEscape = projectionPlans.get(aliases);
  if (!byEscape) projectionPlans.set(aliases, byEscape = new Map());
  const cached = byEscape.get(escapedSeparators);
  if (cached?.size === aliases.length) return cached;
  const entries = aliases.filter((alias) => alias.from.replace(/[\\/]+$/, '').length > 2)
    .sort((a, b) => b.from.length - a.from.length);
  const plan: ProjectionPlan = { size: aliases.length, entries, prefixes: entries.length ? aliasPrefixes(entries, { escapedSeparators }) : undefined };
  byEscape.set(escapedSeparators, plan);
  return plan;
}

export function projectPathText(
  text: string, aliases: readonly ExecutorPathAlias[], context: PathTextContext = 'text',
  isCompletePath?: (mapped: string) => boolean, options: ProjectPathTextOptions = {},
): string {
  const { entries, prefixes } = projectionPlan(aliases, options.escapedSeparators ?? false);
  if (!prefixes) return text;
  const { spellings } = options;
  let depth = 0;
  const replace = (input: string, mapped: () => string, offset: number | null): string => {
    const level: SpellingLevel = depth ? 'decoded' : 'text';
    const restored = (offset === null ? undefined : options.restoreOriginal?.(offset, input)) ?? spellings?.restore?.(level, input);
    const output = restored ?? mapped();
    if (output !== input) {
      if (restored === undefined) spellings?.record?.(level, output, input);
      if (offset !== null) options.recordReplacement?.(offset, input, output);
    }
    return output;
  };
  const project = (value: string, valueContext: PathTextContext = 'text', offset: number | null = 0): string => {
    if (options.json !== false && /^\s*[{["]/.test(value)) {
      depth += 1;
      try {
        return mapJsonPathText(value, (decoded, context) => project(decoded, context, null), valueContext === 'text' ? 'untyped' : valueContext, {
          record: (output, input) => spellings?.record?.('json', output, input),
          restore: (input, index) => (offset === null ? undefined : options.restoreOriginal?.(offset + index, input)) ?? spellings?.restore?.('json', input),
          replaced: (index, input, output) => { if (offset !== null) options.recordReplacement?.(offset + index, input, output); },
        });
      } catch { } finally {
        depth -= 1;
      }
    }
    if (value.includes('\n')) {
      let lineStart = 0;
      return value.split('\n').map((line) => {
        const output = project(line, valueContext, offset === null ? null : offset + lineStart);
        lineStart += line.length + 1;
        return output;
      }).join('\n');
    }
    const lineEnd = value.endsWith('\r') ? '\r' : '';
    const pathValue = lineEnd ? value.slice(0, -1) : value;
    if (valueContext !== 'text') {
      for (const alias of entries) {
        if (stripAliasPrefix(pathValue, alias.from) === null) continue;
        const suffix = pathValue.slice(alias.from.replace(/[\\/]+$/, '').length);
        const mapped = joinMapped(alias.to, pathValue, suffix, options.wholeSeparators ?? 'target', options.escapedSeparators);
        if (valueContext === 'path' || isCompletePath?.(mapped)) return replace(pathValue, () => mapped, offset) + lineEnd;
        break;
      }
    }
    let result = '';
    let position = 0;
    for (let hit = nextAliasPrefix(value, 0, prefixes, options.continuesName); hit;
      hit = nextAliasPrefix(value, position, prefixes, options.continuesName)) {
      PATH_SUFFIX.lastIndex = hit.end;
      const suffix = PATH_SUFFIX.exec(value)?.[0] ?? '';
      const input = value.slice(hit.index, hit.end + suffix.length);
      const { to } = hit.alias;
      result += value.slice(position, hit.index) + replace(input, () => joinMapped(to, input, suffix, options.separators ?? 'target', options.escapedSeparators), offset === null ? null : offset + hit.index);
      position = hit.end + suffix.length;
    }
    return result + value.slice(position);
  };
  return project(text, context);
}

const escapeJson = (value: string): string => JSON.stringify(value).slice(1, -1);

interface UnchangedRange { before: number; after: number; length: number }
interface OriginalSpelling { input: string; output: string }
interface OriginalProjection { text: string; spellings: Map<number, OriginalSpelling> }

function unchangedRanges(before: string, after: string): UnchangedRange[] {
  const ranges: UnchangedRange[] = [];
  const deadline = Date.now() + 75;
  const changes = diffLines(before, after, { timeout: 50, maxEditLength: 4096 });
  let oldOffset = 0;
  let newOffset = 0;
  let removed = '';
  let added = '';
  const refine = () => {
    const remaining = deadline - Date.now();
    const parts = remaining > 0 && removed.length + added.length <= 64 * 1024
      ? diffWordsWithSpace(removed, added, { timeout: Math.min(25, remaining), maxEditLength: 4096 }) : undefined;
    let oldPart = oldOffset - removed.length;
    let newPart = newOffset - added.length;
    for (const part of parts ?? []) {
      if (!part.added && !part.removed) ranges.push({ before: oldPart, after: newPart, length: part.value.length });
      if (!part.added) oldPart += part.value.length;
      if (!part.removed) newPart += part.value.length;
    }
    removed = '';
    added = '';
  };
  for (const change of changes ?? []) {
    if (change.removed) { removed += change.value; oldOffset += change.value.length; }
    else if (change.added) { added += change.value; newOffset += change.value.length; }
    else {
      refine();
      ranges.push({ before: oldOffset, after: newOffset, length: change.value.length });
      oldOffset += change.value.length;
      newOffset += change.value.length;
    }
  }
  refine();
  const uniqueLines = new Map<string, number | null>();
  let offset = 0;
  for (const line of before.split('\n')) {
    uniqueLines.set(line, uniqueLines.has(line) ? null : offset);
    offset += line.length + 1;
  }
  offset = 0;
  for (const line of after.split('\n')) {
    const old = uniqueLines.get(line);
    if (old !== undefined && old !== null && line) ranges.push({ before: old, after: offset, length: line.length });
    offset += line.length + 1;
  }
  return ranges;
}

function alignedSpellings(projection: OriginalProjection, ranges: readonly UnchangedRange[]): Map<number, OriginalSpelling> {
  const result = new Map<number, OriginalSpelling>();
  const entries = [...projection.spellings].sort((a, b) => a[0] - b[0]);
  for (const range of ranges) {
    let low = 0;
    let high = entries.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (entries[middle][0] < range.before) low = middle + 1;
      else high = middle;
    }
    for (let index = low; index < entries.length && entries[index][0] < range.before + range.length; index += 1) {
      const [offset, spelling] = entries[index];
      if (offset + spelling.input.length <= range.before + range.length) {
        result.set(range.after + offset - range.before, spelling);
      }
    }
  }
  return result;
}

export class PathSpellings {
  readonly projectedTexts: string[] = [];
  private readonly spellings = new Map<string, string[]>();
  private readonly used = new Map<string, number>();
  private readonly ambiguous = new Map<string, string[]>();
  private forced = new Map<string, string>();

  constructor(private readonly view: 'raw' | 'decoded' = 'raw') {}

  recorder(pass: 'A' | 'B'): PathSpellingHooks {
    return {
      record: (level, output, input) => {
        this.add(pass + ':' + level, output, input);
        if (pass === 'B' && level === 'decoded') this.add('B:escaped', escapeJson(output), escapeJson(input));
      },
    };
  }

  restorer(pass?: 'A' | 'B' | 'unique'): PathSpellingHooks {
    return { restore: (level, input) => this.restore(level, input, pass) };
  }

  alternatives(): Array<[string, string[]]> {
    return [...this.ambiguous];
  }

  force(choices: ReadonlyMap<string, string>): void {
    this.forced = new Map(choices);
    this.used.clear();
  }

  private add(namespace: string, output: string, input: string): void {
    const key = namespace + '\0' + output;
    const list = this.spellings.get(key);
    if (list) list.push(input);
    else this.spellings.set(key, [input]);
  }

  private order(level: SpellingLevel, pass?: 'A' | 'B' | 'unique'): string[] {
    if (pass === 'A') return level === 'json' ? [] : ['A:text'];
    if (level === 'json') return ['B:json'];
    if (level === 'decoded' || this.view === 'decoded') return ['B:decoded', 'A:text', 'B:text'];
    return ['A:text', 'B:text', 'B:escaped', 'B:decoded'];
  }

  private restore(level: SpellingLevel, input: string, pass?: 'A' | 'B' | 'unique'): string | undefined {
    const key = level + '\0' + input;
    const forced = this.forced.get(key);
    if (forced !== undefined) return forced;
    let picked: string | undefined;
    const choices: string[] = [];
    for (const namespace of this.order(level, pass)) {
      const counter = namespace + '\0' + input;
      const list = this.spellings.get(counter);
      if (!list) continue;
      if (picked === undefined) {
        const count = this.used.get(counter) ?? 0;
        this.used.set(counter, count + 1);
        picked = list[Math.min(count, list.length - 1)];
      }
      for (const item of list) if (!choices.includes(item)) choices.push(item);
    }
    if (choices.length > 1) this.ambiguous.set(key, choices);
    if (pass === 'unique' && choices.length !== 1) return undefined;
    return picked;
  }
}

const NO_PREFIXES: readonly string[] = [];

export class ExecutorWorkspace {
  readonly workingDir: string;
  private roots: string[];
  private extraDirs: string[];
  private aliases: ExecutorPathAlias[];
  private derived?: { aliases: ExecutorPathAlias[]; toLocal?: ExecutorPathAlias[]; prefixes?: readonly string[]; toAgent?: ExecutorPathAlias[] };
  private virtualRoot?: string;
  private virtualRoots: string[] = [];

  constructor(roots: ExecutorWorkspaceRoots) {
    if (!path.isAbsolute(roots.workingDir)) throw new ExecutorPathError('working directory must be absolute');
    this.workingDir = path.resolve(roots.workingDir);
    this.extraDirs = [];
    this.roots = [];
    this.aliases = [];
    this.setAliases(roots.aliases ?? []);
    this.setExtraDirs(roots.extraDirs ?? []);
  }

  setAliases(aliases: readonly ExecutorPathAlias[]): void {
    const expanded: ExecutorPathAlias[] = [];
    for (const alias of aliases) {
      if (!alias.from || !path.isAbsolute(alias.to)) continue;
      expanded.push(alias);
      const canonicalPaths = [realPathOrAncestor(alias.to), realPathOrAncestorPortable(alias.to)];
      for (const canonical of canonicalPaths) {
        if (path.resolve(canonical) !== path.resolve(alias.to)) expanded.push({ from: alias.from, to: canonical });
      }
    }
    this.installAliases(expanded);
  }

  private installAliases(expanded: readonly ExecutorPathAlias[]): void {
    const seen = new Set<string>();
    this.aliases = expanded
      .filter((alias) => {
        const key = alias.from + '\\0' + path.resolve(alias.to);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort((a, b) => b.from.length - a.from.length);
  }

  addAliases(aliases: readonly ExecutorPathAlias[], replaceFrom?: ReadonlySet<string>): void {
    const kept = replaceFrom?.size ? this.aliases.filter((alias) => !replaceFrom.has(alias.from)) : this.aliases;
    this.setAliases([...kept, ...aliases]);
  }

  setVirtualRoot(root?: string, previousRoots?: readonly string[]): void {
    this.virtualRoot = root;
    const roots = [root, ...(previousRoots ?? [])]
      .filter((item): item is string => typeof item === 'string' && item.length > 0);
    this.virtualRoots = [...new Set(roots)];
    if (root) this.virtualizeDirs(this.unaliasedSearchDirs());
  }

  private isInsideVirtualRoot(input: string): boolean {
    return this.virtualRoots.some((root) => stripAliasPrefix(input, root) !== null);
  }

  private isExplicitRoot(target: string): boolean {
    const resolved = path.resolve(target);
    return this.allRoots().some((root) => path.resolve(root) === resolved);
  }

  private unaliasedSearchDirs(): string[] {
    const dirs: string[] = [];
    for (const entry of (process.env.PATH ?? '').split(path.delimiter)) {
      if (!entry || !path.isAbsolute(entry) || this.toAgentPath(entry) !== entry) continue;
      try {
        if (fs.statSync(entry).isDirectory()) dirs.push(entry);
      } catch {
      }
    }
    return dirs;
  }

  virtualizeDirs(dirs: readonly string[]): string[] {
    if (!this.virtualRoot) return [...dirs];
    const native = /^[A-Za-z]:|^\\\\/.test(this.virtualRoot) ? path.win32 : path.posix;
    return dirs.map((dir) => {
      const real = this.resolve(dir);
      const exact = this.aliases.find((alias) => path.resolve(alias.to) === real);
      if (exact) return exact.from;
      const virtual = native.join(this.virtualRoot!, 'additional', 'runtime-' + this.aliases.length);
      this.setAliases([...this.aliases, { from: virtual, to: real }]);
      return virtual;
    });
  }

  async virtualizeDirsAsync(dirs: readonly string[]): Promise<void> {
    if (!this.virtualRoot) return;
    const native = /^[A-Za-z]:|^\\\\/.test(this.virtualRoot) ? path.win32 : path.posix;
    for (const dir of dirs) {
      const real = this.resolve(dir);
      if (this.aliases.some((alias) => path.resolve(alias.to) === real)) continue;
      const canonical = await Promise.all([
        realPathOrAncestorAsync(real), realPathOrAncestorAsync(real, portableRealpathAsync),
      ]);
      if (this.aliases.some((alias) => path.resolve(alias.to) === real)) continue;
      const from = native.join(this.virtualRoot, 'additional', 'runtime-' + this.aliases.length);
      this.installAliases([...this.aliases, ...[real, ...canonical].map((to) => ({ from, to }))]);
    }
  }

  setExtraDirs(extraDirs: readonly string[]): void {
    this.extraDirs = extraDirs.filter((dir) => path.isAbsolute(dir)).map((dir) => path.resolve(dir));
    this.roots = [this.workingDir, ...this.extraDirs].map((dir) => realPathOrAncestor(dir));
  }

  allRoots(): string[] {
    return [this.workingDir, ...this.extraDirs];
  }

  mapAlias(input: string): string {
    return this.localPathFromAgent(input) ?? input;
  }

  localPathFromAgent(input: string, aliases: readonly ExecutorPathAlias[] = this.aliases): string | null {
    for (const alias of aliases) {
      const rest = stripAliasPrefix(input, alias.from);
      if (rest !== null) return rest ? path.join(alias.to, ...rest.split('/')) : alias.to;
    }
    return null;
  }

  localGlobFromAgent(pattern: string): string | null {
    const windows = process.platform === 'win32';
    for (const alias of this.aliases) {
      if (stripAliasPrefix(pattern, alias.from) === null) continue;
      const from = alias.from.replace(/[\\/]+$/, '');
      const rest = pattern.slice(from.length).replace(/^[\\/]/, '');
      const local = alias.to.replace(windows ? /[\\/]+$/ : /\/+$/, '');
      const base = (windows ? local : local.replace(/\\/g, '\\\\')).replace(/[*?[\]{}]/g, (char) => `[${char}]`);
      if (!rest) return base;
      return `${base}/${WINDOWS_PATH.test(from) ? rest.replace(/\\/g, '/') : rest}`;
    }
    return null;
  }

  toAgentPath(input: string): string {
    if (!this.virtualRoot) return input;
    return this.pathToAgent(input, this.aliases);
  }

  private pathToAgent(input: string, pathAliases: readonly ExecutorPathAlias[]): string {
    const aliases = [...pathAliases].sort((a, b) => b.to.length - a.to.length);
    for (const alias of aliases) {
      if (isFilesystemRootPath(alias.to) && !this.isExplicitRoot(alias.to)) continue;
      const rest = stripAliasPrefix(input, alias.to);
      if (rest === null) continue;
      const native = /^[A-Za-z]:|^\\\\/.test(alias.from) ? path.win32 : path.posix;
      return rest ? native.join(alias.from, ...rest.split('/')) : alias.from;
    }
    return input;
  }

  mapTextForAgent(text: string, context: PathTextContext = 'text'): string {
    return this.projectForAgent(text, context);
  }

  private projectForAgent(text: string, context: PathTextContext, options: ProjectPathTextOptions = {}): string {
    if (!this.virtualRoot) return text;
    return projectPathText(text, this.agentAliases(), context, (mapped) => fs.existsSync(this.mapAlias(mapped)),
      { ...options, continuesName: this.continuesName });
  }

  async prepareAgentProjection(): Promise<ExecutorAgentProjection> {
    if (!this.virtualRoot) return { toAgentPath: (text) => text, mapTextForAgent: (text) => text, mapOutputForAgent: (data) => data };
    const aliases = this.aliases;
    const targets = [...new Set(aliases.map((alias) => alias.to))];
    const canonical = new Map(await Promise.all(targets.map(async (target) => {
      const paths = [realPathOrAncestorAsync(target)];
      if (process.platform === 'win32') paths.push(realPathOrAncestorAsync(target, portableRealpathAsync));
      return [target, await Promise.all(paths)] as const;
    })));
    const projectedAliases = this.agentAliases(aliases, canonical);
    const pathAliases = aliases.flatMap((alias) => [alias, ...canonical.get(alias.to)!.map((to) => ({ from: alias.from, to }))]);
    const project = (text: string, context: PathTextContext = 'text') =>
      projectPathText(text, projectedAliases, context, (mapped) => fs.existsSync(this.localPathFromAgent(mapped, aliases) ?? mapped),
        { continuesName: this.continuesName });
    return {
      toAgentPath: (input) => this.pathToAgent(input, pathAliases),
      mapTextForAgent: project,
      mapOutputForAgent: (data) => projectUtf8Output(data, project),
    };
  }

  private agentAliases(aliases: readonly ExecutorPathAlias[] = this.aliases, canonical?: ReadonlyMap<string, readonly string[]>): ExecutorPathAlias[] {
    if (canonical || aliases !== this.aliases) return this.buildAgentAliases(aliases, canonical);
    const derived = this.derivedAliases();
    if (!derived.toAgent) {
      derived.toAgent = this.buildAgentAliases(aliases, canonical);
      setImmediate(() => { derived.toAgent = undefined; });
    }
    return derived.toAgent;
  }

  private derivedAliases(): NonNullable<ExecutorWorkspace['derived']> {
    if (this.derived?.aliases !== this.aliases) this.derived = { aliases: this.aliases };
    return this.derived;
  }

  private buildAgentAliases(aliases: readonly ExecutorPathAlias[], canonical?: ReadonlyMap<string, readonly string[]>): ExecutorPathAlias[] {
    const seen = new Set<string>();
    return aliases.flatMap((alias) => {
      const targets = [alias.to, ...(canonical ? canonical.get(alias.to)! : [realPathOrAncestor(alias.to)])];
      return targets.flatMap((target) => {
        const real = target.replace(/\\/g, '/');
        const entries: ExecutorPathAlias[] = [{ from: real, to: alias.from }];
        if (/^[A-Za-z]:\//.test(real)) entries.push({ from: '/' + real[0].toLowerCase() + real.slice(2), to: alias.from });
        if (process.platform === 'win32') {
          const temporary = os.tmpdir().replace(/\\/g, '/').replace(/\/+$/, '');
          const relative = stripAliasPrefix(real, temporary);
          if (relative !== null) entries.push({ from: '/tmp' + (relative ? '/' + relative : ''), to: alias.from });
        }
        return entries.filter((entry) => {
          const normalizedFrom = entry.from.replace(/\\/g, '/');
          const keyFrom = process.platform === 'win32' ? normalizedFrom.toLowerCase() : normalizedFrom;
          const key = keyFrom + '\\0' + entry.to;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      });
    });
  }

  private readonly continuesName = (alias: ExecutorPathAlias, rest: string): boolean => {
    const real = alias.from.replace(/\\/g, '/').replace(/\/+$/, '');
    const cut = real.lastIndexOf('/');
    if (cut <= 0) return false;
    const name = real.slice(cut + 1);
    let parent = real.slice(0, cut);
    if (/^[A-Za-z]:$/.test(parent)) parent += '/';
    else if (process.platform === 'win32' && /^\/[A-Za-z](?:\/|$)/.test(parent)) parent = parent[1] + ':/' + parent.slice(3);
    let checked = 0;
    for (let length = 1; length <= Math.min(rest.length, 255) && checked < 8; length += 1) {
      if (/[\\/\r\n]/.test(rest[length - 1])) break;
      if (!segmentEnd(rest, length)) continue;
      checked += 1;
      if (fs.existsSync(parent.replace(/\/+$/, '') + '/' + name + rest.slice(0, length))) return true;
    }
    return false;
  };

  private agentPathsToLocal(): ExecutorPathAlias[] {
    const derived = this.derivedAliases();
    return derived.toLocal ??= this.aliases.map((alias) => ({ from: alias.from.replace(/\\/g, '/'), to: alias.to }));
  }

  private readonly localContinuesName = (alias: ExecutorPathAlias, rest: string): boolean => {
    const virtual = alias.from.replace(/[\\/]+$/, '').replace(/\\/g, '/');
    const cut = virtual.lastIndexOf('/');
    if (cut <= 0) return false;
    return this.continuesName({ ...alias, from: path.join(this.mapAlias(virtual.slice(0, cut)), virtual.slice(cut + 1)) }, rest);
  };

  mapTextFromAgent(text: string, context: PathTextContext = 'text'): string {
    if (!this.virtualRoot) return text;
    return projectPathText(text, this.agentPathsToLocal(), context, (mapped) => fs.existsSync(mapped), {
      separators: 'source', continuesName: this.localContinuesName, escapedSeparators: true,
    });
  }

  mapAliasInText(input: string): string {
    const local = this.mapAlias(input);
    if (local === input || !WINDOWS_PATH.test(local)) return local;
    const separator = /[\\/]/.exec(input)?.[0] ?? '\\';
    return local.replace(/[\\/]/g, separator);
  }

  mapContentFromAgent(text: string, original?: string | null, view: 'raw' | 'decoded' = 'raw'): string {
    if (!this.virtualRoot) return text;
    if (!original || view === 'decoded') return this.contentFromAgent(text, original ? this.contentSpellings(original, view) : undefined);
    const projections = this.originalProjections(original);
    if (projections.some((projection) => projection.text === text)) return original;
    if (projections.every((projection) => projection.text === original)) return this.contentFromAgent(text);
    let matched = new Map<number, OriginalSpelling>();
    let bestLength = -1;
    for (const projection of projections) {
      const candidate = alignedSpellings(projection, unchangedRanges(projection.text, text));
      const length = [...candidate.values()].reduce((sum, item) => sum + item.input.length, 0);
      if (length > bestLength) { matched = candidate; bestLength = length; }
    }
    return this.contentFromAgent(text, this.contentSpellings(original, view), { restoreOriginal: (offset, input) => {
      const spelling = matched.get(offset);
      return spelling?.input === input ? spelling.output : undefined;
    } }, 'unique');
  }

  mapEditFromAgent(oldString: string, newString: string, original: string | null): {
    oldString: string; newString: string; text?: string; restore?: (updated: string) => string;
  } {
    if (!this.virtualRoot) return { oldString, newString };
    if (!original) return { oldString: this.contentFromAgent(oldString), newString: this.contentFromAgent(newString) };
    const normalizedOld = oldString.replace(/\r\n/g, '\n');
    let selected: OriginalProjection | undefined;
    let mostMatches = 0;
    for (const projection of this.originalProjections(original.replace(/\r\n/g, '\n'))) {
      if (!normalizedOld) break;
      let count = 0;
      for (let offset = projection.text.indexOf(normalizedOld); offset >= 0; offset = projection.text.indexOf(normalizedOld, offset + normalizedOld.length)) count++;
      if (count > mostMatches) { selected = projection; mostMatches = count; }
    }
    if (selected) return { oldString, newString, text: selected.text, restore: (updated) => this.mapContentFromAgent(updated, original) };
    const spellings = this.contentSpellings(original, 'raw');
    const haystack = original.replace(/\r\n/g, '\n');
    const found = (value: string) => haystack.includes(value.replace(/\r\n/g, '\n'));
    let mappedOld = this.contentFromAgent(oldString, spellings);
    let chosen = new Map<string, string>();
    if (!found(mappedOld)) {
      const alternatives = spellings.alternatives().slice(0, 4);
      let combinations: Array<Map<string, string>> = [new Map()];
      for (const [key, values] of alternatives) {
        combinations = combinations.flatMap((choice) => values.map((value) => new Map(choice).set(key, value))).slice(0, 64);
      }
      for (const choice of combinations) {
        spellings.force(choice);
        const candidate = this.contentFromAgent(oldString, spellings);
        if (found(candidate)) {
          mappedOld = candidate;
          chosen = choice;
          break;
        }
      }
    }
    spellings.force(chosen);
    return { oldString: mappedOld, newString: this.contentFromAgent(newString, spellings) };
  }

  private contentFromAgent(text: string, spellings?: PathSpellings, options: ProjectPathTextOptions = {}, pass?: 'A' | 'B' | 'unique'): string {
    return projectPathText(text, this.agentPathsToLocal(), 'text', (mapped) => fs.existsSync(mapped), {
      ...options, separators: 'source', wholeSeparators: 'source', spellings: spellings?.restorer(pass), continuesName: this.localContinuesName,
      escapedSeparators: true,
    });
  }

  private contentSpellings(original: string, view: 'raw' | 'decoded'): PathSpellings {
    const spellings = new PathSpellings(view);
    spellings.projectedTexts.push(this.projectForAgent(original, 'text', { json: false, spellings: spellings.recorder('A') }));
    const json = this.projectForAgent(original, 'text', { spellings: spellings.recorder('B') });
    if (!spellings.projectedTexts.includes(json)) spellings.projectedTexts.push(json);
    return spellings;
  }

  private originalProjections(original: string): OriginalProjection[] {
    const spellings = this.contentSpellings(original, 'raw');
    return spellings.projectedTexts.map((text, index) => {
      spellings.force(new Map());
      const entries = new Map<number, OriginalSpelling>();
      const restored = this.contentFromAgent(text, spellings, { recordReplacement: (offset, input, output) => { entries.set(offset, { input, output }); } }, index === 0 ? 'A' : 'B');
      if (restored !== original) entries.clear();
      return { text, spellings: entries };
    });
  }

  agentPathPrefixes(): readonly string[] {
    if (!this.virtualRoot) return NO_PREFIXES;
    const derived = this.derivedAliases();
    return derived.prefixes ??= this.aliases.map((alias) => alias.from);
  }

  mapOutputForAgent(data: Buffer): Buffer {
    return projectUtf8Output(data, (text) => this.mapTextForAgent(text));
  }

  mapInputFromAgent(data: Buffer, original?: string | null): Buffer {
    const text = data.toString('utf8');
    if (data.includes(0) || !Buffer.from(text, 'utf8').equals(data)) return data;
    const projected = this.mapContentFromAgent(text, original);
    return projected === text ? data : Buffer.from(projected, 'utf8');
  }

  mapCommand(command: string, dialect: 'bash' | 'cmd' = 'bash'): string {
    const aliases = this.aliases.map((alias) => ({
      from: alias.from,
      to: process.platform === 'win32' ? alias.to.replace(/\\/g, '/') : alias.to,
    })).filter((alias) => alias.from.replace(/[\\/]+$/, '').length > 2)
      .sort((a, b) => b.from.length - a.from.length);
    if (!aliases.length) return command;
    const prefixes = aliasPrefixes(aliases, { escapedSeparators: true });
    type CommandDialect = 'bash' | 'powershell' | 'cmd';
    type QuoteState = 'none' | 'single' | 'double';
    type HeredocState = { delimiter: string; stripTabs: boolean; quoted: boolean };
    type CommandEdit = { start: number; end: number; replacement: string };
    type PayloadSpan = { start: number; end: number; edits: CommandEdit[] };
    type ScannerState = {
      pos: number;
      quote: QuoteState;
      segmentStart: number;
      wordStart: number;
      escaped: boolean;
      atLineStart: boolean;
      pendingHeredocs: HeredocState[];
      activeHeredoc: HeredocState | null;
    };
    const MAX_SHELL_DEPTH = 8;

    const stripCommandPrefixes = (text: string): string => {
      let rest = text.trimStart();
      for (;;) {
        const keyword = /^(?:(?:\{|!|then|do|else|elif|command|exec|nohup|time)(?:\s+|$)|env(?:\s+-[A-Za-z0-9-]+)*\s+|[A-Za-z_][A-Za-z0-9_]*=(?:[^\s'";|&()<>]+|'[^']*'|"[^"]*")\s+)/.exec(rest);
        if (!keyword) return rest;
        rest = rest.slice(keyword[0].length).trimStart();
      }
    };

    const shellCommandQuoteKind = (
      input: string,
      segmentStart: number,
      quoteStart: number,
    ): CommandDialect | null => {
      if (quoteStart - segmentStart > 512) return null;
      let probe = quoteStart - 1;
      while (probe >= segmentStart && /\s/.test(input[probe])) probe -= 1;
      if (probe < segmentStart || !/[cCkKrRdDmMnNoOaA:=]/.test(input[probe])) return null;
      const before = stripCommandPrefixes(input.slice(segmentStart, quoteStart));
      if (/^(?:[^\s;|&()'"]*[\\/])?(?:ba|z|da|k|a)?sh(?:\.exe)?\s+(?:-(?:o\s+[^\s;|&()'"]+|[a-bd-zA-Z]+|-[a-zA-Z0-9-]+)\s+)*-[a-zA-Z]*c\s*$/.test(before)) {
        return 'bash';
      }
      if (/^(?:[^\s;|&()'"]*[\\/])?(?:powershell|pwsh)(?:\.exe)?\s+(?:-(?!(?:f|fi|fil|file|c|co|com|comm|comma|comman|command)\b)[a-zA-Z]+(?:\s+[^\s;|&()'"-]+)?\s+)*-(?:c|co|com|comm|comma|comman|command)(?:\s+|[:=])$/i.test(before)) {
        return 'powershell';
      }
      if (/^(?:[^\s;|&()'"]*[\\/])?cmd(?:\.exe)?\s+(?:\/\/?(?![ckr]\b)[a-zA-Z](?::[^\s;|&()'"]*)?\s+)*\/\/?[ckr]\s*$/i.test(before)) {
        return 'cmd';
      }
      return null;
    };

    const parseHeredocStart = (input: string, index: number): { heredoc: HeredocState; nextPos: number } | null => {
      if (input[index] !== '<' || input[index + 1] !== '<' || input[index + 2] === '<') return null;
      let pos = index + 2;
      let stripTabs = false;
      if (input[pos] === '-') {
        stripTabs = true;
        pos += 1;
      }
      while (pos < input.length && (input[pos] === ' ' || input[pos] === '\t')) pos += 1;
      let delimiter = '';
      let quoted = false;
      while (pos < input.length && !/[\s;|&()<>]/.test(input[pos])) {
        const ch = input[pos];
        if (ch === "'" || ch === '"') {
          quoted = true;
          const endQuote = input.indexOf(ch, pos + 1);
          if (endQuote === -1) return null;
          delimiter += input.slice(pos + 1, endQuote);
          pos = endQuote + 1;
        } else if (ch === '\\' && pos + 1 < input.length && input[pos + 1] !== '\n') {
          quoted = true;
          delimiter += input[pos + 1];
          pos += 2;
        } else {
          delimiter += ch;
          pos += 1;
        }
      }
      if (!delimiter) return null;
      return { heredoc: { delimiter, stripTabs, quoted }, nextPos: pos };
    };

    const decodePayloadToken = (
      input: string,
      openIndex: number,
      outerQuote: 'single' | 'double',
      outerDialect: CommandDialect,
    ): { tokenEnd: number; decoded: string; srcOffsets: number[] } | null => {
      const srcOffsets: number[] = [];
      let decoded = '';
      let closeIndex = -1;
      if (outerDialect === 'bash' && outerQuote === 'single') {
        closeIndex = input.indexOf("'", openIndex + 1);
        if (closeIndex === -1) return null;
        decoded = input.slice(openIndex + 1, closeIndex);
        for (let i = openIndex + 1; i <= closeIndex; i += 1) srcOffsets.push(i);
      } else if (outerDialect === 'bash' && outerQuote === 'double') {
        for (let i = openIndex + 1; i < input.length; ) {
          const ch = input[i];
          if (ch === '\\' && /[$\x60"\\\n]/.test(input[i + 1] ?? '')) {
            if (input[i + 1] === '\n') {
              i += 2;
              continue;
            }
            srcOffsets.push(i);
            decoded += input[i + 1];
            i += 2;
            continue;
          }
          if (ch === '"') {
            closeIndex = i;
            break;
          }
          srcOffsets.push(i);
          decoded += ch;
          i += 1;
        }
        if (closeIndex === -1) return null;
        srcOffsets.push(closeIndex);
      } else if (outerDialect === 'powershell' && outerQuote === 'single') {
        for (let i = openIndex + 1; i < input.length; ) {
          const ch = input[i];
          if (ch === "'") {
            if (input[i + 1] === "'") {
              srcOffsets.push(i);
              decoded += "'";
              i += 2;
              continue;
            }
            closeIndex = i;
            break;
          }
          srcOffsets.push(i);
          decoded += ch;
          i += 1;
        }
        if (closeIndex === -1) return null;
        srcOffsets.push(closeIndex);
      } else if (outerDialect === 'powershell' && outerQuote === 'double') {
        for (let i = openIndex + 1; i < input.length; ) {
          const ch = input[i];
          if (ch === '\x60' && /[\x60$"']/.test(input[i + 1] ?? '')) {
            srcOffsets.push(i);
            decoded += input[i + 1];
            i += 2;
            continue;
          }
          if (ch === '"') {
            if (input[i + 1] === '"') {
              srcOffsets.push(i);
              decoded += '"';
              i += 2;
              continue;
            }
            closeIndex = i;
            break;
          }
          srcOffsets.push(i);
          decoded += ch;
          i += 1;
        }
        if (closeIndex === -1) return null;
        srcOffsets.push(closeIndex);
      } else if (outerDialect === 'cmd' && outerQuote === 'double') {
        for (let i = openIndex + 1; i < input.length; ) {
          const ch = input[i];
          if (ch === '\\' && input[i + 1] === '"') {
            srcOffsets.push(i);
            decoded += '"';
            i += 2;
            continue;
          }
          if (ch === '"') {
            closeIndex = i;
            break;
          }
          srcOffsets.push(i);
          decoded += ch;
          i += 1;
        }
        if (closeIndex === -1) return null;
        srcOffsets.push(closeIndex);
      } else {
        return null;
      }
      const afterClose = input[closeIndex + 1];
      if (afterClose !== undefined && !/[\s;|&()<>]/.test(afterClose)) return null;
      return { tokenEnd: closeIndex + 1, decoded, srcOffsets };
    };

    const encodeForOuterQuote = (
      value: string,
      outerDialect: CommandDialect,
      outerQuote: 'single' | 'double',
    ): string => {
      if (outerDialect === 'cmd') {
        return value.replace(/%/g, '%%').replace(/"/g, '\\"');
      }
      if (outerDialect === 'powershell') {
        return outerQuote === 'single' ? value.replace(/'/g, "''") : value.replace(/[\x60$"]/g, '\x60$&');
      }
      return outerQuote === 'single' ? value.replace(/'/g, "'\\''") : value.replace(/[\\$\x60"]/g, '\\$&');
    };

    const quoteForDialect = (
      value: string,
      currentDialect: CommandDialect,
      context: QuoteState,
      heredoc: 'none' | 'quoted' | 'unquoted',
    ): string => {
      if (heredoc === 'quoted') return value;
      if (heredoc === 'unquoted') return value.replace(/[\\$\x60]/g, '\\$&');
      if (currentDialect === 'cmd') {
        const safe = value.replace(/%/g, '%%');
        return context === 'double' ? safe : /[\s"&|<>^]/.test(safe) ? '"' + safe.replace(/"/g, '\\"') + '"' : safe;
      }
      if (currentDialect === 'powershell') {
        if (context === 'single') return value.replace(/'/g, "''");
        if (context === 'double') return value.replace(/[\x60$"]/g, '\x60$&');
        if (/^[A-Za-z0-9_./:\\-]+$/.test(value)) return value;
        return value.replace(/[\s'"\x60$;&|<>(){}[\]#*?@,]/g, '\x60$&');
      }
      if (/^[A-Za-z0-9_./:-]+$/.test(value)) return value;
      if (context === 'single') return value.replace(/'/g, "'\\''");
      if (context === 'double') return value.replace(/[\\$\x60"]/g, '\\$&');
      return /[\s'"\x60$;&|<>(){}!*?[\]\\]/.test(value)
        ? "'" + value.replace(/'/g, "'\\''") + "'"
        : value;
    };

    const createScanner = (): ScannerState => ({
      pos: 0,
      quote: 'none',
      segmentStart: 0,
      wordStart: 0,
      escaped: false,
      atLineStart: true,
      pendingHeredocs: [],
      activeHeredoc: null,
    });

    const advanceScanner = (
      state: ScannerState,
      input: string,
      end: number,
      currentDialect: CommandDialect,
      onPayload?: (
        openIndex: number,
        outerQuote: 'single' | 'double',
        innerDialect: CommandDialect,
      ) => number | null,
    ): void => {
      while (state.pos < end) {
        if (state.activeHeredoc) {
          if (state.atLineStart) {
            const newlineIdx = input.indexOf('\n', state.pos);
            const lineEnd = newlineIdx === -1 ? input.length : newlineIdx;
            const rawLine = input.slice(state.pos, lineEnd).replace(/\r$/, '');
            const candidate = state.activeHeredoc.stripTabs ? rawLine.replace(/^\t+/, '') : rawLine;
            if (candidate === state.activeHeredoc.delimiter) {
              const afterDelimiter = newlineIdx === -1 ? input.length : newlineIdx + 1;
              if (afterDelimiter > end) return;
              state.pos = afterDelimiter;
              state.activeHeredoc = state.pendingHeredocs.shift() ?? null;
              state.atLineStart = true;
              state.segmentStart = state.pos;
              state.wordStart = state.pos;
              continue;
            }
          }
          const nextNl = input.indexOf('\n', state.pos);
          if (nextNl === -1 || nextNl >= end) {
            state.pos = end;
            state.atLineStart = false;
            return;
          }
          state.pos = nextNl + 1;
          state.atLineStart = true;
          continue;
        }

        const i = state.pos;
        const char = input[i];
        state.atLineStart = char === '\n';

        if (state.escaped) {
          state.escaped = false;
          state.pos += 1;
          continue;
        }

        if (currentDialect === 'bash') {
          if (char === '\\' && (state.quote === 'none'
            || (state.quote === 'double' && /[$\x60"\\\n]/.test(input[i + 1] ?? '')))) {
            state.escaped = true;
            state.pos += 1;
            continue;
          }
          if (state.quote === 'none') {
            if (char === '#' && i === state.wordStart) {
              const nl = input.indexOf('\n', i);
              if (nl === -1 || nl >= end) {
                state.pos = end;
                return;
              }
              state.pos = nl;
              continue;
            }
            if (char === '\n' && state.pendingHeredocs.length > 0) {
              state.activeHeredoc = state.pendingHeredocs.shift() ?? null;
              state.pos += 1;
              state.atLineStart = true;
              continue;
            }
            if (char === '<' && input[i + 1] === '<') {
              if (input[i + 2] === '<') {
                let k = i + 3;
                while (input[k] === '<') k += 1;
                if (k > end) return;
                state.pos = k;
                state.wordStart = k;
                continue;
              }
              const parsed = parseHeredocStart(input, i);
              if (parsed) {
                if (parsed.nextPos > end) return;
                state.pendingHeredocs.push(parsed.heredoc);
                state.pos = parsed.nextPos;
                state.wordStart = state.pos;
                continue;
              }
            }
            if (/[\s;|&()<>]/.test(char)) state.wordStart = i + 1;
            if (/[;|&(\n]/.test(char)) state.segmentStart = i + 1;
            if (char === "'" || char === '"') {
              const outerQuote = char === "'" ? 'single' : 'double';
              if (onPayload) {
                const innerDialect = shellCommandQuoteKind(input, state.segmentStart, i);
                if (innerDialect) {
                  const skippedTo = onPayload(i, outerQuote, innerDialect);
                  if (skippedTo !== null) {
                    state.pos = skippedTo;
                    state.wordStart = state.pos;
                    continue;
                  }
                }
              }
              state.quote = outerQuote;
              state.pos += 1;
              continue;
            }
          } else if ((state.quote === 'single' && char === "'") || (state.quote === 'double' && char === '"')) {
            state.quote = 'none';
            state.pos += 1;
            continue;
          }
        } else if (currentDialect === 'powershell') {
          if (state.quote === 'none') {
            if (char === '#' && i === state.wordStart) {
              const nl = input.indexOf('\n', i);
              if (nl === -1 || nl >= end) {
                state.pos = end;
                return;
              }
              state.pos = nl;
              continue;
            }
            if (char === '\x60') {
              state.escaped = true;
              state.pos += 1;
              continue;
            }
            if (/[\s;|&()<>]/.test(char)) state.wordStart = i + 1;
            if (/[;|&(\n]/.test(char)) state.segmentStart = i + 1;
            if (char === "'" || char === '"') {
              const outerQuote = char === "'" ? 'single' : 'double';
              if (onPayload) {
                const innerDialect = shellCommandQuoteKind(input, state.segmentStart, i);
                if (innerDialect) {
                  const skippedTo = onPayload(i, outerQuote, innerDialect);
                  if (skippedTo !== null) {
                    state.pos = skippedTo;
                    state.wordStart = state.pos;
                    continue;
                  }
                }
              }
              state.quote = outerQuote;
              state.pos += 1;
              continue;
            }
          } else if (state.quote === 'single') {
            if (char === "'") {
              if (input[i + 1] === "'") {
                if (i + 2 > end) return;
                state.pos += 2;
                continue;
              }
              state.quote = 'none';
              state.pos += 1;
              continue;
            }
          } else if (state.quote === 'double') {
            if (char === '\x60') {
              state.escaped = true;
              state.pos += 1;
              continue;
            }
            if (char === '"') {
              if (input[i + 1] === '"') {
                if (i + 2 > end) return;
                state.pos += 2;
                continue;
              }
              state.quote = 'none';
              state.pos += 1;
              continue;
            }
          }
        } else {
          if (char === '^' && state.quote === 'none') {
            state.escaped = true;
            state.pos += 1;
            continue;
          }
          if (state.quote === 'none' && /[\s;|&()<>]/.test(char)) state.wordStart = i + 1;
          if (state.quote === 'none' && /[;|&(\n]/.test(char)) state.segmentStart = i + 1;
          if (state.quote === 'none' && char === '"') {
            if (onPayload) {
              const innerDialect = shellCommandQuoteKind(input, state.segmentStart, i);
              if (innerDialect) {
                const skippedTo = onPayload(i, 'double', innerDialect);
                if (skippedTo !== null) {
                  state.pos = skippedTo;
                  state.wordStart = state.pos;
                  continue;
                }
              }
            }
            state.quote = 'double';
          } else if (state.quote === 'double' && char === '"') {
            state.quote = 'none';
          }
        }
        state.pos += 1;
      }
    };

    const mapDialectEdits = (input: string, currentDialect: CommandDialect, depth: number): CommandEdit[] => {
      const payloadSpans: PayloadSpan[] = [];
      if (depth < MAX_SHELL_DEPTH) {
        const spanScanner = createScanner();
        advanceScanner(spanScanner, input, input.length, currentDialect, (openIndex, outerQuote, innerDialect) => {
          const decodedToken = decodePayloadToken(input, openIndex, outerQuote, currentDialect);
          if (!decodedToken) return null;
          const innerEdits = mapDialectEdits(decodedToken.decoded, innerDialect, depth + 1);
          const projected = innerEdits.map((edit) => ({
            start: decodedToken.srcOffsets[edit.start],
            end: decodedToken.srcOffsets[edit.end],
            replacement: encodeForOuterQuote(edit.replacement, currentDialect, outerQuote),
          }));
          payloadSpans.push({ start: openIndex, end: decodedToken.tokenEnd, edits: projected });
          return decodedToken.tokenEnd;
        });
      }

      let cursor = createScanner();
      const commandContext = (end: number): {
        quote: QuoteState;
        heredoc: 'none' | 'quoted' | 'unquoted';
        wordStart: number;
      } => {
        if (end < cursor.pos) cursor = createScanner();
        advanceScanner(cursor, input, end, currentDialect);
        return {
          quote: cursor.quote,
          heredoc: cursor.activeHeredoc ? (cursor.activeHeredoc.quoted ? 'quoted' : 'unquoted') : 'none',
          wordStart: cursor.wordStart,
        };
      };

      const inPathList = (index: number): boolean => {
        const { wordStart } = commandContext(index);
        const word = input.slice(wordStart, index);
        const assignment = (currentDialect === 'cmd' ? /^"?([A-Za-z_][A-Za-z0-9_]*)=/ : /^([A-Za-z_][A-Za-z0-9_]*)\+?=/).exec(word);
        if (!assignment) return false;
        const name = currentDialect === 'cmd' ? assignment[1].toUpperCase() : assignment[1];
        return /(?:PATH|_DIRS)$/.test(name) || ['PERL5LIB', 'PERLLIB', 'RUBYLIB', 'TEXINPUTS', 'INCLUDE', 'LIB'].includes(name);
      };
      const listSeparator = currentDialect === 'cmd' ? ';' : ':';

      const bashWordEndsAt = (text: string, index: number, inQuoted: boolean, start: number): boolean => {
        let i = inQuoted ? index + 1 : index;
        while (i < text.length) {
          const ch = text[i];
          if (ch === "'" || ch === '"') {
            if (text[i + 1] === ch) {
              i += 2;
              continue;
            }
            return text[i + 1] === '/';
          }
          if (/[\s/;|&()<>]/.test(ch)) return true;
          if (ch === listSeparator && inPathList(start)) return true;
          return false;
        }
        return true;
      };

      const commandBoundary = (text: string, index: number, start: number): 'separator' | 'punctuation' | null => {
        const char = text[index];
        if (char === undefined || char === '/') return 'separator';
        const { quote: context, heredoc } = commandContext(start);
        if (heredoc !== 'none') {
          if (char === '\\' || char === '\r' || char === '\n') return 'separator';
          if (heredoc === 'unquoted' && /[$\x60]/.test(char)) return 'separator';
          return null;
        }
        if (char === '\\') {
          if (currentDialect === 'bash' && context === 'none' && !WINDOWS_PATH.test(text.slice(start, index))) {
            return null;
          }
          return 'separator';
        }
        if ((context === 'single' && char === "'") || (context === 'double' && char === '"')) {
          if (currentDialect === 'bash') return bashWordEndsAt(text, index, true, start) ? 'separator' : null;
          if (currentDialect === 'powershell' && context === 'single' && text[index + 1] === "'") return null;
          return 'separator';
        }
        if (currentDialect === 'cmd' && /[%!^]/.test(char)) return 'separator';
        if (currentDialect === 'bash' && context !== 'single' && /[$\x60]/.test(char)) return 'separator';
        if (currentDialect === 'powershell' && context !== 'single' && /[$\x60]/.test(char)) return 'separator';
        if (char === listSeparator && inPathList(start)) return 'separator';
        if (context !== 'none') return null;
        if (currentDialect === 'bash' && (char === "'" || char === '"')) {
          return bashWordEndsAt(text, index, false, start) ? 'separator' : null;
        }
        return /[\s'"*?\[{};|&()<>]/.test(char) ? 'separator' : null;
      };

      const edits: CommandEdit[] = [];
      let spanIndex = 0;
      let searchFrom = 0;
      while (searchFrom < input.length) {
        const hit = nextAliasPrefix(input, searchFrom, prefixes, undefined, commandBoundary);
        if (!hit) break;
        const { alias, index: start } = hit;
        while (spanIndex < payloadSpans.length && payloadSpans[spanIndex].end <= start) {
          edits.push(...payloadSpans[spanIndex].edits);
          spanIndex += 1;
        }
        if (spanIndex < payloadSpans.length && start >= payloadSpans[spanIndex].start) {
          edits.push(...payloadSpans[spanIndex].edits);
          searchFrom = payloadSpans[spanIndex].end;
          spanIndex += 1;
          continue;
        }
        const separator = alias.to.includes('\\') ? '\\' : '/';
        const { quote: context, heredoc } = commandContext(start);
        const pathList = heredoc === 'none' && inPathList(start);
        const windowsPath = WINDOWS_PATH.test(input.slice(start, hit.end));
        let suffixEnd = hit.end;
        const suffixStart = suffixEnd;
        if ((windowsPath || currentDialect === 'cmd' || currentDialect === 'powershell') && /[/\\]/.test(input[suffixEnd] ?? '')) {
          for (; suffixEnd < input.length; suffixEnd += 1) {
            const char = input[suffixEnd];
            if (char === '\r' || char === '\n') break;
            if (heredoc !== 'none') {
              if (heredoc === 'unquoted' && /[$\x60]/.test(char)) break;
              continue;
            }
            const named = input[suffixEnd + 2];
            if (currentDialect === 'bash' && windowsPath && char === '\\' && input[suffixEnd + 1] === '\\'
              && named !== undefined && !/[\\/"'$\x60\r\n]/.test(named)
              && (context !== 'none' || !/[\s;|&()<>]/.test(named))) {
              suffixEnd += 1;
              continue;
            }
            if (currentDialect === 'powershell' && context === 'single' && char === "'" && input[suffixEnd + 1] === "'") {
              suffixEnd += 1;
              continue;
            }
            if (context === 'single' && char === "'") break;
            if (context === 'double' && char === '"') break;
            if (pathList && char === listSeparator) break;
            if (context === 'none' && /[\s'"\x60;:|&()<>}\]]/.test(char)) break;
            if (currentDialect === 'bash' && context !== 'single'
              && (/[$\x60]/.test(char) || (char === '\\'
                && (context === 'double' ? /[$\x60"\\\n]/ : /[\s'"$\x60\\;|&()<>]/).test(input[suffixEnd + 1] ?? '')))) break;
            if (currentDialect === 'powershell' && context !== 'single' && /[$\x60]/.test(char)) break;
            if (currentDialect === 'cmd' && /[%^!]/.test(char)) break;
          }
        }
        const suffixSeparators = windowsPath && currentDialect === 'bash' ? /\\\\|[\\/]/g : /[\\/]/g;
        const mappedBase = alias.to.replace(/[\\/]+$/, '');
        edits.push({
          start,
          end: hit.end,
          replacement: quoteForDialect(mappedBase, currentDialect, context, heredoc),
        });
        if (suffixEnd > suffixStart) {
          const suffix = input.slice(suffixStart, suffixEnd);
          for (const match of suffix.matchAll(suffixSeparators)) {
            if (match[0] === separator || match.index === undefined) continue;
            edits.push({
              start: suffixStart + match.index,
              end: suffixStart + match.index + match[0].length,
              replacement: separator,
            });
          }
        }
        searchFrom = suffixEnd;
      }
      while (spanIndex < payloadSpans.length) {
        edits.push(...payloadSpans[spanIndex].edits);
        spanIndex += 1;
      }
      return edits;
    };

    const edits = mapDialectEdits(command, dialect, 0);
    if (!edits.length) return command;
    let result = '';
    let pos = 0;
    for (const edit of edits) {
      result += command.slice(pos, edit.start) + edit.replacement;
      pos = edit.end;
    }
    return result + command.slice(pos);
  }

  resolve(input: string, baseDir = this.workingDir): string {
    if (typeof input !== 'string' || input.length === 0 || input.includes('\0')) {
      throw new ExecutorPathError('path is empty or invalid');
    }
    const trimmed = input.startsWith('@') ? input.slice(1) : input;
    const expanded = trimmed === '~' || trimmed.startsWith('~/')
      ? path.join(os.homedir(), trimmed.slice(1))
      : trimmed;
    const normalized = normalizeAgentInputPath(expanded);
    const local = this.localPathFromAgent(normalized);
    if (local !== null) {
      return path.resolve(this.mapAlias(baseDir), local);
    }
    if (/%[0-9A-Fa-f]{2}/.test(expanded)) {
      const decodedRaw = decodePercentSequences(expanded);
      const decoded = normalizeAgentInputPath(decodedRaw);
      if (
        decodedRaw !== expanded
        && (
          this.localPathFromAgent(decoded) !== null
          || this.isInsideVirtualRoot(decoded)
          || this.isInsideVirtualRoot(decodedRaw)
        )
      ) {
        throw new ExecutorPathError(
          `Path appears to URL-encode the remote workspace path (for example %20 instead of a space). Use the literal workspace path: ${this.toAgentPath(this.workingDir)}`,
        );
      }
    }
    if (this.isInsideVirtualRoot(normalized) || this.isInsideVirtualRoot(expanded)) {
      throw new ExecutorPathError(
        `Path is inside the virtual workspace root but does not map to a directory on this computer. Use paths under ${this.toAgentPath(this.workingDir)}.`,
      );
    }
    if (process.platform !== 'win32' && UNMAPPED_WINDOWS_PATH.test(normalized)) {
      throw new ExecutorPathError('Windows absolute paths must be mapped before use');
    }
    if (process.platform === 'win32' && this.virtualRoot && UNMAPPED_POSIX_PATH.test(normalized)) {
      throw new ExecutorPathError('POSIX absolute paths must be mapped before use');
    }
    return path.resolve(this.mapAlias(baseDir), normalized);
  }

  contains(absolutePath: string): boolean {
    const real = realPathOrAncestor(absolutePath);
    return this.roots.some((root) => isInside(real, root));
  }

  isSensitive(absolutePath: string): boolean {
    return isSensitiveCredentialPath(absolutePath) || isSensitiveCredentialPath(realPathOrAncestor(absolutePath));
  }
}
