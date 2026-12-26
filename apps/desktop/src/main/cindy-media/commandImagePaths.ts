import os from 'node:os';
import path from 'node:path';
import type { NativeToolMedia } from '@cindy/maker-shared/tool-process-media';

const COMMAND_TOOL_NAMES = new Set([
  'bash', 'powershell', 'exec', 'exec_command', 'shell', 'local_shell', 'run_command', 'commandexecution',
]);
const COMMAND_INPUT_KEYS = ['command', 'cmd', 'CommandLine', 'commandLine', 'command_line'];
const DAEMON_FLAG = /^is_?daemon$/i;
const IMAGE_PATH = /\.(?:png|jpe?g|gif|webp)$/i;
const WORD = /(?:"(?:\\.|[^"\\\n])*"|'[^'\n]*'|\\.|[^\s"'`;|&()<>,\\])+/g;
const QUOTED = /"((?:\\.|[^"\\\n]){0,512})"|'([^'\n]{0,512})'/g;
const WINDOWS_PATH = /[A-Za-z]:\\[^\s"'<>|*?]+\.(?:png|jpe?g|gif|webp)\b/gi;
const LINE_PATH = /(?:~?\/|[A-Za-z]:\\)[^\n"'<>|*?]*\.(?:png|jpe?g|gif|webp)$/i;
const MAX_SCAN_CHARS = 64 * 1024;
const MAX_PATHS = 60;
const MAX_LINE_CHARS = 1024;
const WINDOWS_LINE_START = /[A-Za-z]:\\|~\\/g;
const WINDOWS_IMAGE_END = /\.(?:png|jpe?g|gif|webp)(?![\\/A-Za-z0-9_.-])/gi;
const FORBIDDEN_LINE_PATH = /["'`<>|*?\0\r\n]/;

export interface CommandImageScope {
  paths: string[];
  dirs: string[];
}

export interface CommandImageSource extends CommandImageScope {
  startedAt: number;
}

const unquote = (word: string) => word
  .replace(/"((?:\\.|[^"\\\n])*)"|'([^'\n]*)'|\\(.)/g, (_match, double?: string, single?: string, escaped?: string) =>
    double !== undefined ? double.replace(/\\(["\\$`])/g, '$1') : single ?? escaped ?? '');

const edgePunctuation = (value: string) => value.replace(/^[[{]+|[\]}:.]+$/g, '');

const unwrapQuotes = (word: string) => {
  if (word.length < 2) return word;
  const quote = word[0];
  return (quote === '"' || quote === "'") && word[word.length - 1] === quote ? word.slice(1, -1) : word;
};

const looksWindowsPath = (value: string) =>
  /^(?:[A-Za-z]:[\\/]|\\\\|~\\|\.{1,2}\\)/.test(value)
  || (!value.includes(':') && /^(?!\/[\\/])[^\\\s]+\\/.test(value));

const hasEscapedShellCharacter = (value: string) => /\\(?=[\s"'`$])/.test(value);

function expand(value: string, variables: ReadonlyMap<string, string>): string | null {
  const home = process.platform === 'win32' ? /^~(?=[\\/]|$)/ : /^~(?=\/|$)/;
  const text = value.replace(home, os.homedir())
    .replace(/\$(?:\{(\w+)\}|(\w+))/g, (match, braced?: string, bare?: string) => variables.get(braced ?? bare!) ?? match);
  const windowsPath = process.platform === 'win32'
    ? text.replace(/^\/([A-Za-z])\/([\s\S]*)$/, (_match, drive: string, rest: string) =>
      `${drive.toUpperCase()}:\\${rest.replace(/\//g, '\\')}`)
    : text;
  return /[$*?{}\0]/.test(windowsPath) ? null : windowsPath;
}

function windowsLinePaths(line: string): string[] {
  const trimmed = line.trimEnd();
  if (trimmed.length > MAX_LINE_CHARS) return [];
  const ends = [...trimmed.matchAll(WINDOWS_IMAGE_END)].map((match) => (match.index ?? 0) + match[0].length);
  if (!ends.length) return [];
  const found: string[] = [];
  for (const startMatch of trimmed.matchAll(WINDOWS_LINE_START)) {
    const start = startMatch.index ?? 0;
    const end = ends.find((value) => value > start);
    if (end === undefined) continue;
    const candidate = trimmed.slice(start, end);
    if (!FORBIDDEN_LINE_PATH.test(candidate)) found.push(candidate);
  }
  return found;
}

function imagePathsIn(text: string, variables: ReadonlyMap<string, string>, allowNetworkPaths: boolean): string[] {
  const found = new Set<string>();
  const add = (value: string) => {
    if (found.size >= MAX_PATHS || !IMAGE_PATH.test(value)) return;
    const expanded = expand(value, variables);
    if (!expanded) return;
    const networkPath = process.platform === 'win32' && /^[\\/]{2}/.test(expanded);
    if (networkPath && !(allowNetworkPaths && expanded.startsWith('\\\\'))) return;
    found.add(expanded);
  };
  if (process.platform === 'win32') {
    for (const line of text.split('\n')) {
      for (const value of windowsLinePaths(line)) {
        if (!hasEscapedShellCharacter(value)) add(value);
      }
    }
    for (const [word] of text.matchAll(WORD)) {
      const rawWord = unwrapQuotes(word);
      const raw = edgePunctuation(rawWord);
      const equals = rawWord.lastIndexOf('=');
      for (const candidate of equals >= 0 ? [raw, edgePunctuation(unwrapQuotes(rawWord.slice(equals + 1)))] : [raw]) {
        if (looksWindowsPath(candidate) && !hasEscapedShellCharacter(candidate)) add(candidate);
      }
    }
  }
  for (const [word] of text.matchAll(WORD)) {
    const value = edgePunctuation(unquote(word));
    add(value);
    add(value.slice(value.lastIndexOf('=') + 1));
    const absolute = value.search(/~?\//);
    if (absolute > 0 && /[:=]/.test(value[absolute - 1])) add(value.slice(absolute));
  }
  for (const [, double, single] of text.matchAll(QUOTED)) add(double ?? single ?? '');
  for (const [windows] of text.matchAll(WINDOWS_PATH)) add(windows);
  for (const line of text.split('\n')) {
    const match = line.length <= MAX_LINE_CHARS && LINE_PATH.exec(line.trimEnd());
    if (match) add(match[0]);
  }
  return [...found];
}

function readCommandText(input: Record<string, unknown>): string | undefined {
  for (const key of COMMAND_INPUT_KEYS) {
    const raw = input[key];
    if (typeof raw === 'string') return raw;
    if (Array.isArray(raw)) return raw.filter((part) => typeof part === 'string').join('\n');
  }
  return undefined;
}

export function readCommandImageScope(toolName: string, input: unknown, acpKind?: string): CommandImageScope | undefined {
  const kind = acpKind?.trim().toLowerCase() || undefined;
  const acpCommand = kind === 'execute';
  const commandTool = kind !== undefined ? acpCommand : COMMAND_TOOL_NAMES.has(toolName.toLowerCase());
  if (!commandTool) return undefined;
  if ((!input || typeof input !== 'object') && !acpCommand) return undefined;
  const fields = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  const { cwd, run_in_background: background } = fields;
  if (background === true) return undefined;
  if (Object.entries(fields).some(([key, value]) => value === true && DAEMON_FLAG.test(key))) return undefined;
  const raw = readCommandText(fields);
  const text = typeof raw === 'string' ? raw : acpCommand ? toolName : undefined;
  if (typeof text !== 'string') return undefined;
  const script = text.slice(0, MAX_SCAN_CHARS);
  const variables = new Map([['HOME', os.homedir()]]);
  const dirs = typeof cwd === 'string' && cwd ? [cwd] : [];
  let previous = '';
  for (const [word] of script.matchAll(WORD)) {
    const value = unquote(word);
    const assignment = /^([A-Za-z_]\w*)=(.*)$/s.exec(value);
    if (assignment) {
      const assigned = expand(assignment[2], variables);
      if (assigned) variables.set(assignment[1], assigned);
    } else if (previous === 'cd' && dirs.length < 8) {
      const rawDir = unwrapQuotes(word).trimEnd();
      const windowsPath = process.platform === 'win32'
        && looksWindowsPath(rawDir)
        && !hasEscapedShellCharacter(rawDir);
      const dir = expand(windowsPath ? rawDir : value, variables);
      if (dir) dirs.push(dir);
    }
    previous = value;
  }
  return { paths: imagePathsIn(script, variables, true), dirs };
}

export function commandImageSource(scope: CommandImageScope, output: string, startedAt: number): CommandImageSource | undefined {
  const printed = output.length > MAX_SCAN_CHARS ? output.slice(-MAX_SCAN_CHARS) : output;
  const paths = [...new Set([...scope.paths, ...imagePathsIn(printed, new Map(), false)])];
  return paths.length ? { paths, dirs: scope.dirs, startedAt } : undefined;
}

export function commandImageItems(source: CommandImageSource, workdir: string): NativeToolMedia[] {
  const bases = [workdir];
  for (const dir of source.dirs) bases.push(path.resolve(bases[bases.length - 1], dir));
  const resolved = new Set<string>();
  for (const value of source.paths) {
    for (const base of path.isAbsolute(value) ? [workdir] : bases) {
      if (resolved.size < MAX_PATHS) resolved.add(path.resolve(base, value));
    }
  }
  return [...resolved].map((file) => ({ kind: 'image', path: file, createdAfter: source.startedAt }));
}
