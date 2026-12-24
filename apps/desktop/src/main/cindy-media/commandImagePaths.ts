import os from 'node:os';
import path from 'node:path';
import type { NativeToolMedia } from '@cindy/maker-shared/tool-process-media';

const COMMAND_TOOL_NAMES = new Set([
  'bash', 'powershell', 'exec', 'exec_command', 'shell', 'local_shell', 'run_command', 'commandexecution',
]);
const IMAGE_PATH = /\.(?:png|jpe?g|gif|webp)$/i;
const WORD = /(?:"(?:\\.|[^"\\\n])*"|'[^'\n]*'|\\.|[^\s"'`;|&()<>,\\])+/g;
const QUOTED = /"((?:\\.|[^"\\\n]){0,512})"|'([^'\n]{0,512})'/g;
const WINDOWS_PATH = /[A-Za-z]:\\[^\s"'<>|*?]+\.(?:png|jpe?g|gif|webp)\b/gi;
const LINE_PATH = /(?:~?\/|[A-Za-z]:\\)[^\n"'<>|*?]*\.(?:png|jpe?g|gif|webp)$/i;
const MAX_SCAN_CHARS = 64 * 1024;
const MAX_PATHS = 60;
const MAX_LINE_CHARS = 1024;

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

function expand(value: string, variables: ReadonlyMap<string, string>): string | null {
  const text = value.replace(/^~(?=\/|$)/, os.homedir())
    .replace(/\$(?:\{(\w+)\}|(\w+))/g, (match, braced?: string, bare?: string) => variables.get(braced ?? bare!) ?? match);
  return /[$*?{}\0]/.test(text) ? null : text;
}

function imagePathsIn(text: string, variables: ReadonlyMap<string, string>): string[] {
  const found = new Set<string>();
  const add = (value: string) => {
    if (found.size >= MAX_PATHS || !IMAGE_PATH.test(value)) return;
    const expanded = expand(value, variables);
    if (expanded) found.add(expanded);
  };
  for (const [word] of text.matchAll(WORD)) {
    const value = unquote(word).replace(/^[[{]+|[\]}:.]+$/g, '');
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

export function readCommandImageScope(toolName: string, input: unknown): CommandImageScope | undefined {
  if (!COMMAND_TOOL_NAMES.has(toolName.toLowerCase()) || !input || typeof input !== 'object') return undefined;
  const { command, cmd, cwd, run_in_background: background } = input as Record<string, unknown>;
  if (background === true) return undefined;
  const raw = command ?? cmd;
  const text = (Array.isArray(raw) ? raw.filter((part) => typeof part === 'string').join('\n') : raw);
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
      const dir = expand(value, variables);
      if (dir) dirs.push(dir);
    }
    previous = value;
  }
  return { paths: imagePathsIn(script, variables), dirs };
}

export function commandImageSource(scope: CommandImageScope, output: string, startedAt: number): CommandImageSource | undefined {
  const printed = output.length > MAX_SCAN_CHARS ? output.slice(-MAX_SCAN_CHARS) : output;
  const paths = [...new Set([...scope.paths, ...imagePathsIn(printed, new Map())])];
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
