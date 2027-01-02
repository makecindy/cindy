import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isSensitiveCredentialPath } from '@cindy/maker-core';
import { diffLines, diffWordsWithSpace } from 'diff';

export interface ExecutorPathAlias {
  from: string;
  to: string;
  inbound?: true;
  exact?: true;
  inboundPrefix?: true;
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

export function isInside(child: string, parent: string): boolean {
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
  prefixes: Array<{ alias: T; matchEnd: (text: string, index: number) => number }>;
}

type AgentAliasSnapshot = readonly Readonly<ExecutorPathAlias>[];

function samePathAliases(left: AgentAliasSnapshot, right: AgentAliasSnapshot): boolean {
  if (left.length !== right.length) return false;
  return left.every((alias, index) => {
    const other = right[index];
    return other?.from === alias.from && other.to === alias.to && other.exact === alias.exact
      && other.inboundPrefix === alias.inboundPrefix;
  });
}

function compareAliasSources(a: ExecutorPathAlias, b: ExecutorPathAlias): number {
  return b.from.length - a.from.length || Number(b.exact === true) - Number(a.exact === true);
}

function afterRootSeparators(value: string, start: number): number {
  while (value[start] === '/' || value[start] === '\\') start += 1;
  return start;
}

function aliasRemainder(input: string, alias: ExecutorPathAlias): string | null {
  const rest = stripAliasPrefix(input, alias.from);
  if (rest === null || !alias.exact) return rest;
  return afterRootSeparators(rest, 0) === rest.length ? '' : null;
}

function canonicalPathUnit(unit: string): string {
  const upper = unit.toUpperCase();
  return upper.length !== 1 || (unit.charCodeAt(0) >= 128 && upper.charCodeAt(0) < 128) ? unit : upper;
}

function windowsPrefixEnd(text: string, index: number, prefix: string, escapedSeparators: boolean): number {
  let cursor = index;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] !== '/') {
      if (cursor >= text.length || (prefix[i] !== text[cursor] && canonicalPathUnit(prefix[i]) !== canonicalPathUnit(text[cursor]))) return -1;
      cursor++;
      continue;
    }
    const first = i;
    while (prefix[i + 1] === '/') i++;
    const count = i - first + 1;
    const start = cursor;
    let pairs = 0;
    while (text[cursor] === '/' || text[cursor] === '\\') {
      if (escapedSeparators && text.startsWith('\\\\', cursor)) {
        pairs++;
        cursor += 2;
      } else {
        cursor++;
      }
      if (cursor - start - pairs > count) return -1;
    }
    if (cursor - start < count) return -1;
  }
  return cursor;
}

function aliasPrefixes<T extends ExecutorPathAlias>(
  aliases: readonly T[], { escapedSeparators = false }: { escapedSeparators?: boolean } = {},
): AliasPrefixes<T> {
  const prefixes = aliases.map((alias) => {
    const prefix = alias.from.replace(/[\\/]+$/, '').replace(/\\/g, '/');
    const matchEnd = WINDOWS_PATH.test(alias.from)
      ? (text: string, index: number) => windowsPrefixEnd(text, index, prefix, escapedSeparators)
      : (text: string, index: number) => text.startsWith(prefix, index) ? index + prefix.length : -1;
    return { alias, matchEnd };
  });
  const rooted = aliases.every(({ from }) => /^[\\/]|^[a-z]:/i.test(from));
  const finder = new RegExp(rooted ? /[\\/]|[a-z]:/gi : /[\s\S]/g);
  return { finder, prefixes };
}

function followsDriveLetter(text: string, index: number): boolean {
  return /(?:^|[^A-Za-z0-9_])[A-Za-z]:$/.test(text.slice(Math.max(0, index - 3), index));
}

const QUOTED_WORD_END = /[\s/;|&()<>*?[{]/;

function quotedWordContinues(text: string, index: number, inBacktick = false): boolean {
  let position = index;
  while (text[position] === '\\' && /[\r\n]/.test(text[position + 1] ?? '')) position += 2;
  const char = text[position];
  if (char === undefined || (inBacktick && char === '\x60')) return false;
  if (QUOTED_WORD_END.test(char)) return false;
  return !/['"\\]/.test(char);
}

type AssignedValue = { value: string; end: number };

function readAssignedValue(command: string, from: number, limit: number): AssignedValue | undefined {
  let index = from;
  const quote = command[index] === '"' || command[index] === "'" ? command[index] : null;
  if (quote) index += 1;
  let value = '';
  for (; index < limit; index += 1) {
    const char = command[index];
    if (quote) {
      if (char === quote) return { value, end: index + 1 };
      value += char;
      continue;
    }
    if (char === '\\' && /[\r\n]/.test(command[index + 1] ?? '')) { index += 1; continue; }
    if (/[\s;&|()\r\n]/.test(char)) return { value, end: index };
    value += char;
  }
  return undefined;
}

function literalUnsetNames(command: string): string[] | undefined {
  if (!/^unset[ \t]/.test(command)) return undefined;
  const word = /[ \t]+((?:[A-Za-z0-9_-]|'[A-Za-z0-9_-]*'|"[A-Za-z0-9_-]*"|\\[A-Za-z0-9_-])+)/y;
  word.lastIndex = 'unset'.length;
  const names: string[] = [];
  let options = true;
  while (word.lastIndex < command.length) {
    const match = word.exec(command);
    if (!match) return undefined;
    const name = match[1].replace(/['"\\]/g, '');
    if (options && name === '-v') continue;
    if (options && name === '--') {
      options = false;
      continue;
    }
    options = false;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return undefined;
    names.push(name);
  }
  return names.length ? names : undefined;
}

type LiteralShellWord = { value: string; quoted: boolean };

function unescapeDoubleQuotedPayload(segment: string): string | undefined {
  let out = '';
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (ch === '$' || ch === '\x60') return undefined;
    if (ch === '\\') {
      const next = segment[i + 1];
      if (next === undefined) return undefined;
      if (next === '\n') {
        i += 1;
        continue;
      }
      if (next === '"' || next === '\\' || next === '$' || next === '\x60') {
        out += next;
        i += 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function parseLiteralShellWords(segment: string, outerDoubleQuoted = false): LiteralShellWord[] | undefined {
  const source = outerDoubleQuoted ? unescapeDoubleQuotedPayload(segment) : segment;
  if (source === undefined) return undefined;
  const words: LiteralShellWord[] = [];
  let i = 0;
  while (i < source.length) {
    while (i < source.length && (source[i] === ' ' || source[i] === '\t')) i += 1;
    if (i >= source.length) break;
    let value = '';
    let quoted = false;
    let hasBracket = false;
    const start = i;
    while (i < source.length) {
      const ch = source[i];
      if (ch === ' ' || ch === '\t') break;
      if (ch === "'") {
        quoted = true;
        const close = source.indexOf("'", i + 1);
        if (close < 0) return undefined;
        value += source.slice(i + 1, close);
        i = close + 1;
        continue;
      }
      if (ch === '"') {
        quoted = true;
        i += 1;
        let closed = false;
        while (i < source.length) {
          const inner = source[i];
          if (inner === '"') {
            i += 1;
            closed = true;
            break;
          }
          if (inner === '$' || inner === '\x60') return undefined;
          if (inner === '\\') {
            const next = source[i + 1];
            if (next === undefined) return undefined;
            if (next === '\n') {
              i += 2;
              continue;
            }
            if (next === '"' || next === '\\' || next === '$' || next === '\x60') {
              value += next;
              i += 2;
              continue;
            }
          }
          value += inner;
          i += 1;
        }
        if (!closed) return undefined;
        continue;
      }
      if (ch === '\\') {
        const next = source[i + 1];
        if (next === undefined) return undefined;
        i += 2;
        if (next === '\n') continue;
        quoted = true;
        value += next;
        continue;
      }
      if (/[$`\x3c\x3e*?~{}]/.test(ch)) return undefined;
      if (ch === '[' || ch === ']') hasBracket = true;
      value += ch;
      i += 1;
    }
    if (i === start) return undefined;
    if (hasBracket && (quoted || !/^(?:\[|\]|\[\[|\]\])$/.test(value))) return undefined;
    words.push({ value, quoted });
  }
  return words;
}

const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;

type TestStatus = boolean | 'invalid' | undefined;

function evaluateIntegerComparison(left: string, operator: string, right: string, doubleBracket: boolean): TestStatus {
  if (!['-eq', '-ne', '-gt', '-ge', '-lt', '-le'].includes(operator)) return undefined;
  if (!/^[+-]?(?:0|[1-9]\d*)$/.test(left) || !/^[+-]?(?:0|[1-9]\d*)$/.test(right)) return undefined;
  const rawA = BigInt(left);
  const rawB = BigInt(right);
  if (!doubleBracket && (rawA < INT64_MIN || rawA > INT64_MAX || rawB < INT64_MIN || rawB > INT64_MAX)) return 'invalid';
  const a = doubleBracket ? BigInt.asIntN(64, rawA) : rawA;
  const b = doubleBracket ? BigInt.asIntN(64, rawB) : rawB;
  if (operator === '-eq') return a === b;
  if (operator === '-ne') return a !== b;
  if (operator === '-gt') return a > b;
  if (operator === '-ge') return a >= b;
  if (operator === '-lt') return a < b;
  if (operator === '-le') return a <= b;
  return undefined;
}

function evaluateTestArgs(args: readonly LiteralShellWord[], doubleBracket: boolean): TestStatus {
  if (args.length === 0) return doubleBracket ? undefined : false;
  if (args.length === 1) {
    if (doubleBracket && !args[0].quoted && args[0].value === '!') return undefined;
    return args[0].value.length > 0;
  }
  if (args.length === 2) {
    const [first, second] = args;
    if (first.value === '!' && (!doubleBracket || !first.quoted)) {
      const inner = evaluateTestArgs([second], doubleBracket);
      return inner === 'invalid' ? 'invalid' : inner === undefined ? undefined : !inner;
    }
    if (first.value === '-n' && (!doubleBracket || !first.quoted)) return second.value.length > 0;
    if (first.value === '-z' && (!doubleBracket || !first.quoted)) return second.value.length === 0;
    return undefined;
  }
  if (args.length === 3) {
    const [left, operator, right] = args;
    if (!doubleBracket || !operator.quoted) {
      if (operator.value === '=' || operator.value === '==') return left.value === right.value;
      if (operator.value === '!=') return left.value !== right.value;
      const numeric = evaluateIntegerComparison(left.value, operator.value, right.value, doubleBracket);
      if (numeric !== undefined) return numeric;
    }
    if (left.value === '!' && (!doubleBracket || !left.quoted)) {
      const inner = evaluateTestArgs([operator, right], doubleBracket);
      return inner === 'invalid' ? 'invalid' : inner === undefined ? undefined : !inner;
    }
    if (!doubleBracket && operator.value === '-o') return left.value.length > 0 || right.value.length > 0;
    if (!doubleBracket && operator.value === '-a') return left.value.length > 0 && right.value.length > 0;
    return undefined;
  }
  if (args.length === 4 && args[0].value === '!' && (!doubleBracket || !args[0].quoted)) {
    const inner = evaluateTestArgs(args.slice(1), doubleBracket);
    return inner === 'invalid' ? 'invalid' : inner === undefined ? undefined : !inner;
  }
  return undefined;
}

function staticCommandStatus(simple: string, outerDoubleQuoted = false): boolean | undefined {
  if (!simple) return undefined;
  const words = parseLiteralShellWords(simple, outerDoubleQuoted);
  if (!words?.length) return undefined;
  let offset = 0;
  let negated = false;
  while (offset < words.length && !words[offset].quoted && words[offset].value === '!') {
    negated = !negated;
    offset += 1;
  }
  if (offset >= words.length) return undefined;
  const head = words[offset];
  let status: TestStatus;
  if (!head.quoted && (head.value === 'true' || head.value === ':')) {
    status = true;
  } else if (!head.quoted && head.value === 'false') {
    status = false;
  } else if (!head.quoted && head.value === 'test') {
    status = evaluateTestArgs(words.slice(offset + 1), false);
  } else if (!head.quoted && head.value === '[') {
    const closing = words.at(-1);
    if (words.length - offset < 2 || closing?.value !== ']') return undefined;
    status = evaluateTestArgs(words.slice(offset + 1, -1), false);
  } else if (!head.quoted && head.value === '[[') {
    const closing = words.at(-1);
    if (words.length - offset < 2 || closing?.quoted || closing?.value !== ']]') return undefined;
    status = evaluateTestArgs(words.slice(offset + 1, -1), true);
  }
  if (status === 'invalid') status = false;
  return status === undefined ? undefined : negated ? !status : status;
}

type VariableBoundaryKind = 'separator' | 'empty' | 'separator-or-empty' | 'other';

function valueBoundaryKind(value: string | undefined): VariableBoundaryKind {
  if (value === undefined) return 'other';
  if (value === '') return 'empty';
  return value[0] === '/' || value[0] === '\\' ? 'separator' : 'other';
}

function joinBoundaryKind(a: VariableBoundaryKind, b: VariableBoundaryKind): VariableBoundaryKind {
  if (a === b) return a;
  if (a === 'other' || b === 'other') return 'other';
  return 'separator-or-empty';
}

function assignedVariableValue(
  command: string,
  start: number,
  upTo: number,
  name: string,
  codeEnd: (index: number) => number | undefined,
  outerDoubleQuoted = false,
  initialBoundary: VariableBoundaryKind = 'other',
): { boundary: VariableBoundaryKind; exportedBoundary: VariableBoundaryKind } {
  type Scope = {
    exported: boolean | undefined;
    segmentStart: number;
    boundary: VariableBoundaryKind;
    exportedBoundary: VariableBoundaryKind;
    status: boolean | undefined;
    connector: string;
  };
  let scope: Scope = {
    segmentStart: start,
    exported: false,
    boundary: initialBoundary,
    exportedBoundary: initialBoundary,
    status: undefined,
    connector: '',
  };
  const parents: Array<{ scope: Scope; close: string }> = [];
  const assignment = /^\s*(export\s+)?([A-Za-z_][A-Za-z0-9_]*)=/;
  const continuations = new Set<number>();
  for (const token of command.slice(start, upTo).matchAll(/&&|\|\||[;&|()\n\x60]/g)) {
    const index = start + token.index;
    if (token[0] === '\n' && index > start && command[index - 1] === '\\' && codeEnd(index - 1) !== undefined) {
      continuations.add(index - 1);
      continue;
    }
    const end = codeEnd(index);
    if (end === undefined) continue;
    const operator = token[0];
    const parent = parents.at(-1);
    if (operator === '(' || (operator === '\x60' && parent?.close !== operator)) {
      parents.push({ scope, close: operator === '(' ? ')' : operator });
      scope = {
        segmentStart: index + 1,
        exported: scope.exported,
        boundary: scope.boundary,
        exportedBoundary: scope.exportedBoundary,
        status: undefined,
        connector: '',
      };
      continue;
    }
    if (operator === ')' || operator === '\x60') {
      if (parent?.close === operator) {
        scope = parent.scope;
        parents.pop();
      }
      continue;
    }

    const segment = command.slice(scope.segmentStart, end).replace(/\\\n/g, (pair, offset) =>
      continuations.has(scope.segmentStart + offset) ? '' : pair);
    if (operator === '\n' && !segment.trim() && /^(?:&&|\|\|)$/.test(scope.connector)) {
      scope.segmentStart = index + 1;
      continue;
    }
    let executes = scope.status;
    if (scope.connector === '||' && executes !== undefined) executes = !executes;
    if (scope.connector !== '&&' && scope.connector !== '||') executes = true;
    if (executes !== false) {
      const prefix = assignment.exec(segment);
      const assigned = prefix && readAssignedValue(segment + operator, prefix[0].length, segment.length + 1);
      const standalone = assigned && assigned.end <= segment.length && !segment.slice(assigned.end).trim();
      const synchronous = operator !== '&' && operator !== '|' && scope.connector !== '|';
      const simple = segment.trim();
      const exportName = /^export\s+([A-Za-z_][A-Za-z0-9_]*)$/.exec(simple);
      const unsetNames = literalUnsetNames(simple);
      if (synchronous) {
        let nextBoundary = scope.boundary;
        let nextExported = scope.exported;
        let nextExportedBoundary = scope.exportedBoundary;
        if (standalone && prefix?.[2] === name) {
          const assignedBoundary = valueBoundaryKind(assigned.value);
          nextBoundary = assignedBoundary;
          if (prefix[1]) {
            nextExported = true;
            nextExportedBoundary = assignedBoundary;
          } else if (nextExported === true) {
            nextExportedBoundary = assignedBoundary;
          } else if (nextExported === false) {
            nextExportedBoundary = 'empty';
          } else {
            nextExportedBoundary = joinBoundaryKind(assignedBoundary, 'empty');
          }
        }
        if (exportName?.[1] === name) {
          nextExported = true;
          nextExportedBoundary = nextBoundary;
        }
        if (unsetNames?.includes(name)) {
          nextBoundary = 'empty';
          nextExported = false;
          nextExportedBoundary = 'empty';
        }
        if (executes) {
          scope.boundary = nextBoundary;
          scope.exported = nextExported;
          scope.exportedBoundary = nextExportedBoundary;
        } else {
          scope.boundary = joinBoundaryKind(scope.boundary, nextBoundary);
          scope.exported = scope.exported === nextExported ? scope.exported : undefined;
          scope.exportedBoundary = joinBoundaryKind(scope.exportedBoundary, nextExportedBoundary);
        }
      }
      const standaloneStatus = standalone
        ? (segment[prefix[0].length] === "'" || !/[$\x60]/.test(assigned.value) ? true : undefined)
        : undefined;
      const commandStatus = synchronous
        ? (standaloneStatus ?? (exportName || unsetNames ? true : staticCommandStatus(simple, outerDoubleQuoted)))
        : undefined;
      if (executes) {
        scope.status = commandStatus;
      } else if (scope.connector === '||' && commandStatus === true) {
        scope.status = true;
      } else if (scope.connector === '&&' && commandStatus === false) {
        scope.status = false;
      } else {
        scope.status = undefined;
      }
    }
    scope.segmentStart = index + operator.length;
    scope.connector = operator;
  }
  return scope;
}

function variableSuffixReachesPathBoundary(
  command: string,
  expansion: number,
  variableBoundary: (name: string) => VariableBoundaryKind,
  outerClose: string | undefined,
  isBoundary: (index: number, quoted: boolean) => boolean,
): boolean {
  const variable = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/y;
  let quoted = false;
  while (command[expansion] === '$') {
    variable.lastIndex = expansion;
    const matched = variable.exec(command);
    if (!matched) return false;
    const kind = variableBoundary(matched[1] ?? matched[2]);
    if (kind === 'other') return false;
    if (kind === 'separator') return true;
    expansion = variable.lastIndex;
    while (command[expansion] !== outerClose) {
      const char = command[expansion];
      if (char === '"') {
        quoted = !quoted;
        expansion += 1;
      } else if (char === '\\' && command[expansion + 1] === '\n') {
        expansion += 2;
      } else if (!quoted && char === "'" && command[expansion + 1] === "'") {
        expansion += 2;
      } else break;
    }
  }
  return isBoundary(expansion, quoted);
}

function matchingExpansionClose(text: string, open: number, limit = text.length): number {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  for (let position = open + 2; position < limit; position += 1) {
    const char = text[position];
    if (char === '\\' && quote !== "'") { position += 1; continue; }
    if (quote) { if (char === quote) quote = null; continue; }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (char === '$' && text[position + 1] === '{') { depth += 1; position += 1; continue; }
    if (char === '}') {
      if (depth === 0) return position;
      depth -= 1;
    }
  }
  return -1;
}

function closesParameterExpansion(text: string, index: number): boolean {
  if (index < 2 || text[index] !== '}') return false;
  let open = text.lastIndexOf('${', index - 2);
  while (open >= 0) {
    if (matchingExpansionClose(text, open, index + 1) === index) return true;
    if (open === 0) return false;
    open = text.lastIndexOf('${', open - 1);
  }
  return false;
}

function parameterExpansionEnd(text: string, index: number): number {
  let position = index;
  while (closesParameterExpansion(text, position)) position += 1;
  return position;
}

function separatorToken(value: string): string | undefined {
  return /\\\\|[\\/]/.exec(value)?.[0];
}

function nextAliasPrefix<T extends ExecutorPathAlias>(
  text: string, start: number, { finder, prefixes }: AliasPrefixes<T>,
  continuesName?: (alias: T, rest: string) => boolean,
  boundary: (text: string, index: number, start: number, alias?: T) => 'separator' | 'punctuation' | null = segmentEnd,
): { index: number; end: number; alias: T } | null {
  for (let from = start; from < text.length;) {
    finder.lastIndex = from;
    const found = finder.exec(text);
    if (!found) return null;
    const index = found.index;
    if (index === 0 || !/[A-Za-z0-9_]/.test(text[index - 1])) {
      for (const { alias, matchEnd } of prefixes) {
        if (!WINDOWS_PATH.test(alias.from) && followsDriveLetter(text, index)) continue;
        const end = matchEnd(text, index);
        if (end < 0) continue;
        if (alias.exact) {
          const next = afterRootSeparators(text, end);
          if (next > end && next < text.length && !/[\s"'`|&;<>)}\]]/.test(text[next])) continue;
        }
        const kind = boundary(text, end, index, alias);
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

function mappedBase(to: string, hasSuffix: boolean): string {
  if (!hasSuffix && /^(?:[A-Za-z]:)?[\\/]$/.test(to)) return to;
  return to.replace(/[\\/]+$/, '');
}

function joinMapped(to: string, matched: string, suffix: string, style: SeparatorStyle, escapedSeparators = false): string {
  const base = mappedBase(to, suffix.length > 0);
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

export const agentContentPathOptions = {
  separators: 'source', wholeSeparators: 'source', escapedSeparators: true,
} as const;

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
    .sort(compareAliasSources);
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
        if (aliasRemainder(pathValue, alias) === null) continue;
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
      result += value.slice(position, hit.index) + replace(input, () => joinMapped(hit.alias.to, input, suffix, options.separators ?? 'target', options.escapedSeparators), offset === null ? null : offset + hit.index);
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
  private derived?: {
    aliases: ExecutorPathAlias[];
    toLocal?: ExecutorPathAlias[];
    prefixes?: readonly string[];
    toAgent?: AgentAliasSnapshot;
    toAgentCheckedThisBatch?: boolean;
    preparedProjection?: { canonicalKey: string; projection: ExecutorAgentProjection };
    preparingProjection?: Promise<ExecutorAgentProjection>;
  };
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
      const canonicalPaths = alias.exact ? [] : [realPathOrAncestor(alias.to), realPathOrAncestorPortable(alias.to)];
      for (const canonical of canonicalPaths) {
        if (path.resolve(canonical) !== path.resolve(alias.to)) expanded.push({ ...alias, to: canonical });
      }
    }
    this.installAliases(expanded);
  }

  private installAliases(expanded: readonly ExecutorPathAlias[]): void {
    const seen = new Set<string>();
    this.aliases = expanded
      .filter((alias) => {
        const key = alias.from + '\\0' + (alias.exact ? 'exact' : 'prefix') + '\\0'
          + (alias.inboundPrefix ? 'inbound-prefix' : 'inbound-exact') + '\\0' + path.resolve(alias.to);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort(compareAliasSources);
  }

  addAliases(aliases: readonly ExecutorPathAlias[], replaceFrom?: ReadonlySet<string>): void {
    const slashed = (from: string) => from.replace(/\\/g, '/');
    const inbound = new Map(aliases.map((alias) => [slashed(alias.from), alias.inbound === true]));
    const kept = this.aliases.filter((alias) => !replaceFrom?.has(alias.from)
      && (inbound.get(slashed(alias.from)) ?? alias.inbound === true) === (alias.inbound === true));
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
      const exact = this.aliases.find((alias) => !alias.inbound && path.resolve(alias.to) === real);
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
      if (this.aliases.some((alias) => !alias.inbound && path.resolve(alias.to) === real)) continue;
      const canonical = await Promise.all([
        realPathOrAncestorAsync(real), realPathOrAncestorAsync(real, portableRealpathAsync),
      ]);
      if (this.aliases.some((alias) => !alias.inbound && path.resolve(alias.to) === real)) continue;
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
      const rest = aliasRemainder(input, alias.inboundPrefix ? { ...alias, exact: undefined } : alias);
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
    const aliases = pathAliases.filter((alias) => !alias.inbound).sort(
      (a, b) => b.to.length - a.to.length || Number(b.exact === true) - Number(a.exact === true),
    );
    for (const alias of aliases) {
      if (isFilesystemRootPath(alias.to) && !this.isExplicitRoot(alias.to)) continue;
      const rest = aliasRemainder(input, { ...alias, from: alias.to });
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
    const derived = this.derivedAliases();
    if (derived.preparingProjection) return derived.preparingProjection;
    const aliases = this.aliases;
    const preparing = (async (): Promise<ExecutorAgentProjection> => {
      const targets = [...new Set(aliases.map((alias) => alias.to))];
      const resolvedEntries = await Promise.all(targets.map(async (target) => {
        const paths = [realPathOrAncestorAsync(target)];
        if (process.platform === 'win32') paths.push(realPathOrAncestorAsync(target, portableRealpathAsync));
        return [target, await Promise.all(paths)] as const;
      }));
      const canonicalKey = resolvedEntries
        .map(([target, paths]) => `${target}\0${paths.join('\u0001')}`)
        .join('\u0002');
      if (this.derived === derived && derived.preparedProjection?.canonicalKey === canonicalKey) {
        return derived.preparedProjection.projection;
      }
      const canonical = new Map(resolvedEntries);
      const projectedAliases = this.agentAliases(aliases, canonical);
      const pathAliases = aliases.flatMap((alias) => alias.exact
        ? [alias]
        : [alias, ...canonical.get(alias.to)!.map((to) => ({ ...alias, to }))]);
      const project = (text: string, context: PathTextContext = 'text') =>
        projectPathText(text, projectedAliases, context, (mapped) => fs.existsSync(this.localPathFromAgent(mapped, aliases) ?? mapped),
          { continuesName: this.continuesName });
      const projection: ExecutorAgentProjection = {
        toAgentPath: (input) => this.pathToAgent(input, pathAliases),
        mapTextForAgent: project,
        mapOutputForAgent: (data) => projectUtf8Output(data, project),
      };
      if (this.derived === derived) {
        derived.preparedProjection = { canonicalKey, projection };
      }
      return projection;
    })();
    derived.preparingProjection = preparing;
    try {
      return await preparing;
    } finally {
      if (derived.preparingProjection === preparing) derived.preparingProjection = undefined;
    }
  }

  private agentAliases(aliases: readonly ExecutorPathAlias[] = this.aliases, canonical?: ReadonlyMap<string, readonly string[]>): AgentAliasSnapshot {
    if (canonical || aliases !== this.aliases) return this.buildAgentAliases(aliases, canonical);
    const derived = this.derivedAliases();
    if (derived.toAgentCheckedThisBatch && derived.toAgent) return derived.toAgent;
    const built = this.buildAgentAliases(aliases, canonical);
    if (!derived.toAgent || !samePathAliases(derived.toAgent, built)) {
      for (const alias of built) Object.freeze(alias);
      derived.toAgent = Object.freeze(built);
    }
    derived.toAgentCheckedThisBatch = true;
    setImmediate(() => { derived.toAgentCheckedThisBatch = false; });
    return derived.toAgent;
  }

  private derivedAliases(): NonNullable<ExecutorWorkspace['derived']> {
    if (this.derived?.aliases !== this.aliases) this.derived = { aliases: this.aliases };
    return this.derived;
  }

  private buildAgentAliases(aliases: readonly ExecutorPathAlias[], canonical?: ReadonlyMap<string, readonly string[]>): ExecutorPathAlias[] {
    const seen = new Set<string>();
    const isWin32 = process.platform === 'win32';
    const temporary = isWin32 ? os.tmpdir().replace(/\\/g, '/').replace(/\/+$/, '') : '';
    return aliases.filter((alias) => !alias.inbound).flatMap((alias) => {
      const targets = alias.exact ? [alias.to] : [alias.to, ...(canonical ? canonical.get(alias.to)! : [realPathOrAncestor(alias.to)])];
      return targets.flatMap((target) => {
        const real = target.replace(/\\/g, '/');
        const entries: ExecutorPathAlias[] = [{ from: real, to: alias.from, ...(alias.exact ? { exact: true as const } : {}) }];
        if (/^[A-Za-z]:\//.test(real)) entries.push({ from: '/' + real[0].toLowerCase() + real.slice(2), to: alias.from, ...(alias.exact ? { exact: true as const } : {}) });
        if (isWin32) {
          const relative = stripAliasPrefix(real, temporary);
          if (relative !== null) entries.push({ from: '/tmp' + (relative ? '/' + relative : ''), to: alias.from, ...(alias.exact ? { exact: true as const } : {}) });
        }
        return entries.filter((entry) => {
          const normalizedFrom = entry.from.replace(/\\/g, '/');
          const keyFrom = process.platform === 'win32' ? normalizedFrom.toLowerCase() : normalizedFrom;
        const key = keyFrom + '\\0' + entry.to + '\\0' + (entry.exact ? 'exact' : 'prefix');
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
      ...options, ...agentContentPathOptions, spellings: spellings?.restorer(pass), continuesName: this.localContinuesName,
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
    return ExecutorWorkspace.projectCommand(command, this.aliases, dialect, process.platform);
  }

  static projectCommand(command: string, mappings: readonly ExecutorPathAlias[], dialect: 'bash' | 'cmd', platform: NodeJS.Platform) {
    let upperCommand: string | undefined;
    const candidate = mappings.findLast(({ from }) => {
      const prefix = from.endsWith('/') || from.endsWith('\\') ? from.replace(/[\\/]+$/, '') : from;
      if (prefix.length <= 2 || prefix.length > command.length) return false;
      if (!WINDOWS_PATH.test(from)) return command.includes(prefix.replaceAll('\\', '/'));
      const tail = prefix.slice(Math.max(prefix.lastIndexOf('/'), prefix.lastIndexOf('\\')) + 1);
      return !/^[ -~]+$/.test(tail) || (upperCommand ??= command.toUpperCase()).includes(tail.toUpperCase());
    });
    if (!candidate) return command;
    const aliases = mappings.map((alias) => ({
      from: alias.from,
      to: platform === 'win32' ? alias.to.replace(/\\/g, '/') : alias.to,
    })).filter((alias) => alias.from.replace(/[\\/]+$/, '').length > 2)
      .sort((a, b) => b.from.length - a.from.length);
    if (!aliases.length) return command;
    const prefixes = aliasPrefixes(aliases, { escapedSeparators: true });
    type QuoteState = 'none' | 'single' | 'double';
    type InnerQuoteState = 'none' | 'single' | 'double';
    type ScannerState = {
      pos: number;
      quote: QuoteState;
      innerQuote: InnerQuoteState;
      payloadDoubleQuote: boolean;
      segmentStart: number;
      wordStart: number;
      commentStart?: number;
      atWordStart: boolean;
      escaped: boolean;
      inBacktick: boolean;
      nestedBacktick: boolean;
      payloadStart: number;
      payloadScript: boolean;
      shellPayload: boolean;
      opaqueNested: boolean;
    };

    const parseCommandPrefixes = (text: string, name?: string) => {
      let value: string | undefined;
      let rest = text.trimStart();
      for (;;) {
        const keyword = /^(?:(?:\{|!|then|do|else|elif|command|exec|nohup|time)(?:\s+|$)|env(?:\s+-[A-Za-z0-9-]+)*\s+|([A-Za-z_][A-Za-z0-9_]*)=(?:[^\s'";|&()<>]*|'[^']*'|"[^"]*")\s+)/.exec(rest);
        if (!keyword) return { rest, value };
        if (name && keyword[1] === name) {
          value = readAssignedValue(rest, name.length + 1, keyword[0].length)?.value;
        }
        rest = rest.slice(keyword[0].length).trimStart();
      }
    };

    const isSubshellPayloadQuote = (segmentStart: number, quoteStart: number): boolean => {
      if (quoteStart - segmentStart > 512) return false;
      let probe = quoteStart - 1;
      while (probe >= segmentStart && /\s/.test(command[probe])) probe -= 1;
      if (probe < segmentStart || !/[cCkKrRdDmMnNoOaA:=]/.test(command[probe])) return false;
      const { rest: before } = parseCommandPrefixes(command.slice(segmentStart, quoteStart));
      if (!before) return false;
      const trailingSpace = /\s$/.test(before);
      const tokens = before.trim().split(/\s+/);
      if (tokens.length < 2) return false;
      const exe = tokens[0];
      if (/['";|&()<>]/.test(exe)) return false;
      const base = exe.slice(Math.max(exe.lastIndexOf('/'), exe.lastIndexOf('\\')) + 1).toLowerCase();
      const last = tokens[tokens.length - 1];
      const middle = tokens.slice(1, -1);
      if (/^(?:ba|z|da|k|a)?sh(?:\.exe)?$/.test(base)) {
        if (!trailingSpace || !/^-[a-zA-Z]*c$/.test(last)) return false;
        for (let i = 0; i < middle.length; i += 1) {
          const tok = middle[i];
          if (tok === '-o' || tok === '+o') {
            if (i + 1 >= middle.length || /['";|&()<>]/.test(middle[i + 1])) return false;
            i += 1;
            continue;
          }
          if (/^-(?:[a-bd-zA-Z]+|-[a-zA-Z0-9-]+)$/.test(tok)) continue;
          return false;
        }
        return true;
      }
      if (/^(?:powershell|pwsh)(?:\.exe)?$/.test(base)) {
        const isCommandFlag = trailingSpace
          ? /^-(?:c|co|com|comm|comma|comman|command)$/i.test(last)
          : /^-(?:c|co|com|comm|comma|comman|command)[:=]$/i.test(last);
        if (!isCommandFlag) return false;
        for (let i = 0; i < middle.length; i += 1) {
          const tok = middle[i];
          if (!/^-[a-zA-Z]+$/.test(tok)) return false;
          if (/^-(?:f|fi|fil|file|c|co|com|comm|comma|comman|command)$/i.test(tok)) return false;
          if (i + 1 < middle.length && !middle[i + 1].startsWith('-')) {
            if (/['";|&()<>]/.test(middle[i + 1])) return false;
            i += 1;
          }
        }
        return true;
      }
      if (/^cmd(?:\.exe)?$/.test(base)) {
        if (!/^\/\/?[ckr]$/i.test(last)) return false;
        for (const tok of middle) {
          if (!/^\/\/?(?![ckr]\b)[a-zA-Z](?::[^\s;|&()'"]*)?$/i.test(tok)) return false;
        }
        return true;
      }
      return false;
    };

    const advanceState = (state: ScannerState, end: number): void => {
      for (let i = state.pos; i < end; i += 1) {
        const char = command[i];
        if (state.escaped) {
          if (dialect === 'bash' && char === '"' && state.quote === 'double' && state.payloadScript
            && (state.payloadDoubleQuote || state.innerQuote === 'none') && state.commentStart === undefined) {
            let slashes = 0;
            for (let cursor = i - 1; cursor >= 0 && command[cursor] === '\\'; cursor -= 1) slashes += 1;
            if (slashes % 4 === 1) {
              state.payloadDoubleQuote = !state.payloadDoubleQuote;
              if (!state.payloadDoubleQuote) state.innerQuote = 'none';
            }
          }
          state.escaped = false;
          continue;
        }
        if (dialect === 'bash') {
          const outer = state.quote === 'none';
          const closesPayload = state.payloadScript && char === (state.quote === 'single' ? "'" : '"');
          if (state.commentStart !== undefined) {
            if (state.quote === 'double' && char === '\\' && /[$\x60"\\\n]/.test(command[i + 1] ?? '')) {
              state.escaped = true;
              continue;
            }
            if (char !== '\n' && !closesPayload) continue;
            state.commentStart = undefined;
          }
          if (outer || (state.payloadScript && state.innerQuote === 'none' && !state.payloadDoubleQuote)) {
            if (char === '#' && state.atWordStart) {
              state.commentStart = i;
              continue;
            }
            if (!outer && char === '\\' && /[ \t\n;|&()<>]/.test(command[i + 1] ?? '')) {
              state.escaped = true;
            }
            if (char !== '\\' || command[i + 1] !== '\n') {
              state.atWordStart = /[ \t\n;|&()<>]/.test(char);
            }
          }
          if (closesPayload) state.atWordStart = false;
        }
        if (dialect === 'bash' && char === '\\' && (state.quote === 'none'
          || (state.quote === 'double' && /[$\x60"\\\n]/.test(command[i + 1] ?? '')))) {
          if (state.quote !== 'none') {
            state.shellPayload = false;
            if (command[i + 1] === '\x60' || (command[i + 1] === '$' && /[({'\x27]/.test(command[i + 2] ?? ''))) {
              state.opaqueNested = true;
            }
          }
          state.escaped = true;
          continue;
        }
        if (dialect === 'cmd' && char === '^' && state.quote === 'none') { state.escaped = true; continue; }
        if (dialect === 'bash' && state.quote === 'none' && char === '\x60') state.inBacktick = !state.inBacktick;
        if (state.quote === 'none' && /[\s;|&()<>]/.test(char)) state.wordStart = i + 1;
        if (state.quote === 'none' && /[;|&(\n]/.test(char)) state.segmentStart = i + 1;
        if (dialect === 'bash' && state.quote === 'none' && char === "'") {
          state.quote = 'single';
          state.innerQuote = 'none';
          state.payloadDoubleQuote = false;
          state.shellPayload = isSubshellPayloadQuote(state.segmentStart, i);
          state.payloadStart = state.shellPayload ? i + 1 : 0;
          state.payloadScript = state.shellPayload;
          state.atWordStart = state.payloadScript;
          state.nestedBacktick = false;
          state.opaqueNested = false;
        } else if (state.quote === 'none' && char === '"') {
          state.quote = 'double';
          state.innerQuote = 'none';
          state.payloadDoubleQuote = false;
          state.shellPayload = isSubshellPayloadQuote(state.segmentStart, i);
          state.payloadStart = state.shellPayload ? i + 1 : 0;
          state.payloadScript = state.shellPayload;
          state.atWordStart = state.payloadScript;
          state.nestedBacktick = false;
          state.opaqueNested = false;
        } else if (state.quote === 'single' && char === "'") {
          state.quote = 'none';
          state.innerQuote = 'none';
          state.payloadDoubleQuote = false;
          state.shellPayload = false;
          state.payloadScript = false;
          state.nestedBacktick = false;
          state.opaqueNested = false;
        } else if (state.quote === 'double' && char === '"') {
          state.quote = 'none';
          state.innerQuote = 'none';
          state.payloadDoubleQuote = false;
          state.shellPayload = false;
          state.payloadScript = false;
          state.nestedBacktick = false;
          state.opaqueNested = false;
        } else if (state.quote === 'single') {
          if (char === '\\' || char === '\x60') {
            if (dialect === 'bash' && char === '\x60' && state.payloadScript) state.nestedBacktick = !state.nestedBacktick;
            state.shellPayload = false;
            if ((char === '\\' && (command[i + 1] === '\\' || command[i + 1] === '"'))
              || (char === '\x60' && (command[i + 1] === '\x60' || command[i + 1] === '"'))) {
              state.escaped = true;
            } else if (char === '\x60') {
              state.opaqueNested = true;
            }
          } else if (char === '\n' || char === '\r' || (char === '$' && /[({'\x27]/.test(command[i + 1] ?? ''))) {
            state.shellPayload = false;
            state.opaqueNested = true;
          } else if (char === '"') {
            state.innerQuote = state.innerQuote === 'double' ? 'none' : 'double';
          }
        } else if (state.quote === 'double') {
          if (char === '\\') {
            state.shellPayload = false;
          } else if (char === '\x60' || char === '\n' || char === '\r'
            || (dialect === 'bash' && char === '$')
            || (dialect === 'cmd' && (char === '%' || char === '!'))) {
            state.shellPayload = false;
            state.opaqueNested = true;
            if (dialect === 'bash' && char === '\x60') state.nestedBacktick = !state.nestedBacktick;
          } else if (char === "'") {
            state.innerQuote = state.innerQuote === 'single' ? 'none' : 'single';
          }
        }
      }
      state.pos = end;
    };

    const baseState: ScannerState = {
      pos: 0,
      quote: 'none',
      innerQuote: 'none',
      payloadDoubleQuote: false,
      segmentStart: 0,
      wordStart: 0,
      atWordStart: true,
      escaped: false,
      inBacktick: false,
      nestedBacktick: false,
      payloadStart: 0,
      payloadScript: false,
      shellPayload: false,
      opaqueNested: false,
    };

    const contextAt = (index: number, anchor?: ScannerState): ScannerState => {
      if (anchor && index >= anchor.pos) {
        const copy: ScannerState = { ...anchor };
        advanceState(copy, index);
        return copy;
      }
      if (index >= baseState.pos) {
        advanceState(baseState, index);
        return { ...baseState };
      }
      const fresh: ScannerState = {
        pos: 0,
        quote: 'none',
        innerQuote: 'none',
        payloadDoubleQuote: false,
        segmentStart: 0,
        wordStart: 0,
        atWordStart: true,
        escaped: false,
        inBacktick: false,
        nestedBacktick: false,
        payloadStart: 0,
        payloadScript: false,
        shellPayload: false,
        opaqueNested: false,
      };
      advanceState(fresh, index);
      return fresh;
    };

    const quote = (value: string, context: QuoteState): string => {
      if (dialect === 'cmd') {
        const safe = value.replace(/%/g, '%%');
        return context === 'double' ? safe : /[\s"&|<>^]/.test(safe) ? '"' + safe.replace(/"/g, '\\"') + '"' : safe;
      }
      if (/^[A-Za-z0-9_./:-]+$/.test(value)) return value;
      if (context === 'single') return value.replace(/'/g, "'\\''");
      if (context === 'double') return value.replace(/[\\$\x60"]/g, '\\$&');
      return /[\s'"\x60$;&|<>(){}!*?[\]\\]/.test(value)
        ? "'" + value.replace(/'/g, "'\\''") + "'"
        : value;
    };
    const inPathList = (wordStart: number, index: number): boolean => {
      const word = command.slice(wordStart, index);
      const assignment = (dialect === 'cmd' ? /^"?([A-Za-z_][A-Za-z0-9_]*)=/ : /^([A-Za-z_][A-Za-z0-9_]*)\+?=/).exec(word);
      if (!assignment) return false;
      const name = dialect === 'cmd' ? assignment[1].toUpperCase() : assignment[1];
      return /(?:PATH|_DIRS)$/.test(name) || ['PERL5LIB', 'PERLLIB', 'RUBYLIB', 'TEXINPUTS', 'INCLUDE', 'LIB'].includes(name);
    };
    const isSafeNestedTarget = (value: string, allowSpaces: boolean): boolean =>
      (allowSpaces ? /^[\p{L}\p{N}_./: +-]+$/u : /^[\p{L}\p{N}_./:+-]+$/u).test(value);
    const listSeparator = dialect === 'cmd' ? ';' : ':';
    const pathListSeparatorAt = (text: string, index: number, start: number, state: ScannerState): boolean => {
      if (text[index] !== listSeparator) return false;
      if (inPathList(state.wordStart, start)) return true;
      if (!(state.shellPayload || state.opaqueNested) || state.wordStart >= start) return false;
      let wordStart = state.wordStart;
      while (wordStart < start && /["']/.test(text[wordStart])) wordStart += 1;
      return inPathList(wordStart, start);
    };
    const variableSuffixBoundary = (
      text: string, expansion: number, upTo: number, start: number, state: ScannerState, nested = false,
    ): boolean => {
      const payloadStart = nested && state.payloadScript ? state.payloadStart : 0;
      const codeEndAt = (from: number) => {
        const scanner = contextAt(from);
        return (index: number): number | undefined => {
          advanceState(scanner, index);
          const active = from
            ? scanner.payloadStart === from && scanner.payloadScript && scanner.innerQuote === 'none' && !scanner.payloadDoubleQuote
            : scanner.quote === 'none';
          if (!active || scanner.escaped) return undefined;
          if (scanner.commentStart !== undefined && text[index] !== '\n') return undefined;
          return scanner.commentStart ?? index;
        };
      };
      const variableBoundary = (name: string): VariableBoundaryKind => {
        if (payloadStart > 0 && state.quote === 'double') {
          let escapes = 0;
          for (let i = expansion - 1; i >= payloadStart && text[i] === '\\'; i -= 1) escapes += 1;
          if (escapes % 2 === 0) {
            return assignedVariableValue(text, 0, payloadStart, name, codeEndAt(0)).boundary;
          }
        }
        let initialBoundary: VariableBoundaryKind = 'other';
        if (payloadStart > 0) {
          const prefix = parseCommandPrefixes(text.slice(state.segmentStart, payloadStart - 1), name);
          if (prefix.value !== undefined) {
            initialBoundary = valueBoundaryKind(prefix.value);
          } else {
            initialBoundary = assignedVariableValue(text, 0, payloadStart, name, codeEndAt(0)).exportedBoundary;
          }
        }
        return assignedVariableValue(
          text,
          payloadStart,
          upTo,
          name,
          codeEndAt(payloadStart),
          payloadStart > 0 && state.quote === 'double',
          initialBoundary,
        ).boundary;
      };
      const outerClose = nested ? (state.quote === 'single' ? "'" : '"') : undefined;
      return variableSuffixReachesPathBoundary(text, expansion, variableBoundary, outerClose, (index, quoted) => {
        const char = text[index];
        if (quoted || (char === "'" && char !== outerClose)) {
          const first = quoted ? index : index + 1;
          return text[first] === '/' || pathListSeparatorAt(text, first, start, state);
        }
        return char === undefined || /[\s/\\;|&()<>*?[{]/.test(char)
          || char === outerClose
          || ((state.inBacktick || state.nestedBacktick) && char === '\x60')
          || pathListSeparatorAt(text, index, start, state);
      });
    };
    const nestedWordEnd = (text: string, nextIndex: number, start: number, state: ScannerState, upTo = nextIndex): boolean => {
      if (dialect === 'bash' && text[nextIndex] === '$'
        && variableSuffixBoundary(text, nextIndex, upTo, start, state, true)) return true;
      const afterExpansion = parameterExpansionEnd(text, nextIndex);
      if (afterExpansion > nextIndex) {
        if (pathListSeparatorAt(text, afterExpansion, start, state)) return true;
        return !quotedWordContinues(text, afterExpansion);
      }
      return pathListSeparatorAt(text, nextIndex, start, state);
    };
    const isNestedQuoteBoundary = (
      text: string,
      index: number,
      stateAtStart: ScannerState,
      aliasTo: string,
      start: number,
    ): boolean => {
      if (stateAtStart.quote === 'none') return false;
      const char = text[index];
      const outerClose = stateAtStart.quote === 'single' ? "'" : '"';
      const isOuterBoundary = (nextIndex: number): boolean => {
        let pos = nextIndex;
        let inOuter = true;
        let inner: InnerQuoteState = 'none';
        const limit = Math.min(text.length, nextIndex + 64);
        while (pos < limit) {
          const ch = text[pos];
          if (inOuter) {
            if (inner === 'none') {
              if (QUOTED_WORD_END.test(ch) || (ch === '\\' && /[$\x60]/.test(text[pos + 1] ?? ''))) return true;
              if (ch === outerClose) {
                inOuter = false;
                pos += 1;
                continue;
              }
              if (stateAtStart.quote === 'single' && ch === '"') { inner = 'double'; pos += 1; continue; }
              if (stateAtStart.quote === 'double' && ch === "'") { inner = 'single'; pos += 1; continue; }
              return false;
            }
            if (ch === '/') return true;
            if (inner === 'double' && ch === '"') { inner = 'none'; pos += 1; continue; }
            if (inner === 'single' && ch === "'") { inner = 'none'; pos += 1; continue; }
            return false;
          }
          if (inner === 'none') {
            if (/[\s/;|&()<>$\x60*?[{]/.test(ch)) return true;
            if (ch === "'") { inner = 'single'; pos += 1; continue; }
            if (ch === '"') { inner = 'double'; pos += 1; continue; }
            return false;
          }
          if (ch === '/') return true;
          if (inner === 'single' && ch === "'") { inner = 'none'; pos += 1; continue; }
          if (inner === 'double' && ch === '"') { inner = 'none'; pos += 1; continue; }
          return false;
        }
        return pos >= text.length && inner === 'none';
      };
      const closesNestedBacktick = (nextIndex: number): boolean =>
        stateAtStart.nestedBacktick && text[nextIndex] === '\x60';
      if ((stateAtStart.innerQuote === 'double' && char === '"') || (stateAtStart.innerQuote === 'single' && char === "'")) {
        if (nestedWordEnd(text, index + 1, start, stateAtStart, index)) return isSafeNestedTarget(aliasTo, true);
        if (closesNestedBacktick(index + 1) && isOuterBoundary(index + 2)) return isSafeNestedTarget(aliasTo, true);
        return !stateAtStart.opaqueNested && isOuterBoundary(index + 1) && isSafeNestedTarget(aliasTo, true);
      }
      if (closesNestedBacktick(index) && isOuterBoundary(index + 1)) return isSafeNestedTarget(aliasTo, false);
      if (stateAtStart.opaqueNested) return false;
      if (stateAtStart.shellPayload && stateAtStart.innerQuote === 'none' && /[\s;|&()<>]/.test(char)) {
        return isSafeNestedTarget(aliasTo, false);
      }
      return false;
    };
    const commandBoundary = (
      text: string,
      index: number,
      start: number,
      alias?: { from: string; to: string },
    ): 'separator' | 'punctuation' | null => {
      const char = text[index];
      if (char === undefined || char === '/' || char === '\\') return 'separator';
      const stateAtStart = contextAt(start);
      const { quote: context, inBacktick } = contextAt(index, stateAtStart);
      if ((context === 'single' && char === "'") || (context === 'double' && char === '"')) {
        const afterExpansion = parameterExpansionEnd(text, index + 1);
        if (pathListSeparatorAt(text, afterExpansion, start, stateAtStart)) return 'separator';
        if (alias && dialect === 'bash' && text[afterExpansion] === '$'
          && variableSuffixBoundary(text, afterExpansion, index, start, stateAtStart)) {
          return 'separator';
        }
        return quotedWordContinues(text, afterExpansion, inBacktick) ? null : 'separator';
      }
      if (dialect === 'cmd' && /[%!^]/.test(char)) return 'separator';
      if (dialect === 'bash' && context !== 'single' && /[$\x60]/.test(char)) return 'separator';
      if (char === listSeparator && inPathList(stateAtStart.wordStart, start)) return 'separator';
      if (context !== 'none') {
        return alias && isNestedQuoteBoundary(text, index, stateAtStart, alias.to.replace(/[\\/]+$/, ''), start)
          ? 'separator'
          : null;
      }
      return /[\s'"*?\[{};|&()<>]/.test(char) ? 'separator' : null;
    };
    let result = '';
    let end = 0;
    for (let hit = nextAliasPrefix(command, 0, prefixes, undefined, commandBoundary); hit; hit = nextAliasPrefix(command, end, prefixes, undefined, commandBoundary)) {
      const { alias, index: start } = hit;
      const separator = alias.to.includes('\\') ? '\\' : '/';
      const stateAtStart = contextAt(start);
      const { quote: context } = stateAtStart;
      const pathList = inPathList(stateAtStart.wordStart, start);
      const windowsPath = WINDOWS_PATH.test(command.slice(start, hit.end));
      let suffixEnd = hit.end;
      const suffixStart = suffixEnd;
      if ((windowsPath || dialect === 'cmd') && /[/\\]/.test(command[suffixEnd] ?? '')) {
        for (; suffixEnd < command.length; suffixEnd += 1) {
          const char = command[suffixEnd];
          if (char === '\r' || char === '\n') break;
          const named = command[suffixEnd + 2];
          if (dialect === 'bash' && windowsPath && char === '\\' && command[suffixEnd + 1] === '\\'
            && named !== undefined && !/[\\/"'$\x60\r\n]/.test(named)
            && (context !== 'none' || !/[\s;|&()<>]/.test(named))) {
            suffixEnd += 1;
            continue;
          }
          if (context === 'single' && char === "'") break;
          if (context === 'double' && char === '"') break;
          if (stateAtStart.innerQuote === 'double' && char === '"') break;
          if (stateAtStart.innerQuote === 'single' && char === "'") break;
          if (stateAtStart.shellPayload && stateAtStart.innerQuote === 'none' && /[\s'"\x60;|&()<>}\]]/.test(char)) break;
          if (pathList && char === listSeparator) break;
          if (context === 'none' && /[\s'"\x60;:|&()<>}\]]/.test(char)) break;
          if (dialect === 'bash' && context !== 'single'
            && (/[$\x60]/.test(char) || (char === '\\'
              && (context === 'double' ? /[$\x60"\\\n]/ : /[\s'"$\x60\\;|&()<>]/).test(command[suffixEnd + 1] ?? '')))) break;
          if (dialect === 'cmd' && /[%^!]/.test(char)) break;
        }
      }
      const suffixSeparators = windowsPath && dialect === 'bash' ? /\\\\|[\\/]/g : /[\\/]/g;
      const base = mappedBase(alias.to, /[\\/]/.test(command[suffixStart] ?? ''));
      result += command.slice(end, start) + quote(base, context)
        + command.slice(suffixStart, suffixEnd).replace(suffixSeparators, separator);
      end = suffixEnd;
    }
    return result + command.slice(end);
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
    if (process.platform === 'win32' && /^\/[A-Za-z](?:[\\/]|$)/.test(expanded)) {
      throw new ExecutorPathError('Unmapped Git Bash drive path. Use a Windows path with a drive letter (for example D:/project/file) or a workspace-relative path.');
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
