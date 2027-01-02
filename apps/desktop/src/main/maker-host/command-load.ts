import { classifyBackgroundCommand } from '@cindy/maker-core/background-command-kind';

const MAX_SCAN_CHARS = 8_000;
const MAX_SHELL_DEPTH = 3;

const PREFIX_WORDS = new Set([
  'if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', '}',
  'env', 'time', 'nohup', 'exec', 'command', 'sudo', 'nice', 'timeout', 'gtimeout', 'caffeinate', 'stdbuf', 'setsid',
  'npx', 'bunx', 'pnpx',
]);
const PREFIX_VALUE_OPTIONS = new Set(['-n', '-u', '-s', '-k', '-C', '-p', '--package']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash']);
const INTERPRETERS = /^(?:node|tsx|ts-node|deno|python(?:\d(?:\.\d+)?)?|ruby|perl)$/;
const INTERPRETER_VALUE_OPTIONS = new Set(['-r', '--require', '--import', '--loader', '--env-file', '--conditions', '-W', '-X', '-I']);
const INLINE_OR_INFO_OPTIONS = new Set(['-e', '--eval', '-p', '--print', '-c', '--check', '-v', '-V', '--version', '-h', '--help', '-']);
const HEAVY_PYTHON_MODULES = new Set(['pytest', 'unittest', 'build', 'compileall', 'tox', 'nox']);
const PACKAGE_MANAGER_VALUE_OPTIONS = new Map<string, ReadonlySet<string>>([
  ['npm', new Set(['--workspace', '-w', '--prefix', '-C'])],
  ['pnpm', new Set(['--filter', '-F', '--filter-prod', '--dir', '-C', '--prefix', '--workspace-concurrency'])],
  ['yarn', new Set(['--cwd'])],
  ['bun', new Set(['--filter', '-F', '--cwd'])],
]);
const PACKAGE_MANAGER_BUILTINS = new Set([
  'install', 'i', 'ci', 'add', 'remove', 'rm', 'uninstall', 'update', 'up', 'upgrade', 'link', 'unlink', 'publish', 'pack',
  'init', 'create', 'audit', 'outdated', 'list', 'ls', 'why', 'config', 'cache', 'store', 'prune', 'dedupe', 'rebuild',
  'login', 'logout', 'whoami', 'view', 'info', 'search', 'help', 'version', 'fetch', 'import', 'patch', 'root', 'bin', 'pm',
]);
const HEAVY_PROGRAMS = new Set([
  'vitest', 'jest', 'mocha', 'ava', 'tsc', 'vue-tsc', 'esbuild', 'webpack', 'rollup', 'tsup', 'eslint', 'pytest', 'tox',
  'make', 'gmake', 'ninja', 'xcodebuild', 'gradle', 'gradlew', 'mvn', 'mvnw', 'bazel', 'buck2',
  'ffmpeg', 'blender', 'godot', 'handbrakecli', 'electron-builder',
]);
const HEAVY_SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
  cargo: new Set(['build', 'b', 'test', 't', 'check', 'c', 'clippy', 'bench', 'run', 'r', 'doc', 'install', 'nextest']),
  go: new Set(['build', 'test', 'vet', 'run', 'install', 'generate']),
  dotnet: new Set(['build', 'test', 'publish', 'run', 'pack']),
  swift: new Set(['build', 'test', 'run']),
  flutter: new Set(['build', 'test', 'analyze']),
  docker: new Set(['build', 'buildx']),
  playwright: new Set(['test']),
  cmake: new Set(['--build']),
  vite: new Set(['build']),
  next: new Set(['build']),
  turbo: new Set(['run', 'build', 'test', 'lint', 'typecheck']),
  nx: new Set(['run', 'run-many', 'affected', 'build', 'test']),
  uv: new Set(['build']),
};
const SCRIPT_FILE = /\.(?:sh|bash|zsh|py|rb|pl|[cm]?[jt]s)$/i;

export function isHeavyCommand(command: unknown): boolean {
  if (typeof command !== 'string' || !command.trim()) return false;
  if (classifyBackgroundCommand(command) === 'service') return false;
  return containsHeavyCommand(command, 0);
}

function containsHeavyCommand(command: string, depth: number): boolean {
  return splitSimpleCommands(command.slice(0, MAX_SCAN_CHARS)).some((words) => isHeavyWords(words, depth));
}

function programName(word: string | undefined): string {
  return (word ?? '').split(/[\\/]/).pop()!.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
}

function skipPrefixes(words: string[]): string[] {
  let i = 0;
  while (i < words.length) {
    const word = words[i]!;
    if (/^[A-Za-z_]\w*\+?=/.test(word)) { i += 1; continue; }
    if (!PREFIX_WORDS.has(programName(word))) break;
    i += 1;
    while (i < words.length && (words[i]!.startsWith('-') || /^\d+(?:\.\d+)?[smhd]?$/.test(words[i]!))) {
      i += PREFIX_VALUE_OPTIONS.has(words[i]!) ? 2 : 1;
    }
  }
  return words.slice(i);
}

function isHeavyWords(input: string[], depth: number): boolean {
  const words = skipPrefixes(input);
  const program = programName(words[0]);
  if (!program) return false;
  if (SHELLS.has(program)) return isHeavyShell(words, depth);
  if (INTERPRETERS.test(program)) return isHeavyInterpreter(program, words.slice(1));
  const valueOptions = PACKAGE_MANAGER_VALUE_OPTIONS.get(program);
  if (valueOptions) return isHeavyPackageCommand(program, valueOptions, words.slice(1), depth);
  if (HEAVY_PROGRAMS.has(program)) return !words.slice(1).some((word) => word === '--version' || word === '--help');
  if ((program === 'uv' || program === 'poetry') && words[1] === 'run') return isHeavyWords(words.slice(2), depth);
  const subcommands = HEAVY_SUBCOMMANDS[program];
  if (subcommands) return words.slice(1).some((word) => subcommands.has(word));
  return SCRIPT_FILE.test(words[0]!);
}

function isHeavyShell(words: string[], depth: number): boolean {
  for (let i = 1; i < words.length; i += 1) {
    const word = words[i]!;
    if (!word.startsWith('-') && !word.startsWith('+')) return true;
    if (/^-[a-z]*c$/.test(word)) {
      return depth < MAX_SHELL_DEPTH && containsHeavyCommand(words[i + 1] ?? '', depth + 1);
    }
    if (word === '-n' || word === '--version' || word === '--help') return false;
    if (word === '-o') i += 1;
  }
  return false;
}

function isHeavyInterpreter(program: string, args: string[]): boolean {
  const start = program === 'deno' && args[0] === 'run' ? 1 : 0;
  for (let i = start; i < args.length; i += 1) {
    const word = args[i]!;
    if (program === 'node' && word === '--test') return true;
    if (word === '-m') return HEAVY_PYTHON_MODULES.has(args[i + 1] ?? '');
    if (INLINE_OR_INFO_OPTIONS.has(word)) return false;
    if (!word.startsWith('-')) return true;
    if (INTERPRETER_VALUE_OPTIONS.has(word)) i += 1;
  }
  return false;
}

function isHeavyPackageCommand(program: string, valueOptions: ReadonlySet<string>, args: string[], depth: number): boolean {
  let i = 0;
  const skipOptions = (): void => {
    while (args[i]?.startsWith('-')) i += valueOptions.has(args[i]!) ? 2 : 1;
  };
  skipOptions();
  const subcommand = args[i];
  if (subcommand === undefined || PACKAGE_MANAGER_BUILTINS.has(subcommand)) return false;
  if (subcommand === 'exec' || subcommand === 'dlx' || subcommand === 'x') {
    i += 1;
    skipOptions();
    return depth < MAX_SHELL_DEPTH && isHeavyWords(args.slice(i), depth + 1);
  }
  if (subcommand === 'run' || subcommand === 'run-script' || subcommand === 'test' || subcommand === 't') return true;
  if (program === 'npm') return false;
  return !isLocalBinary(subcommand) || isHeavyWords(args.slice(i), depth + 1);
}

function isLocalBinary(name: string): boolean {
  return /^(?:prettier|tsx|ts-node|eslint|playwright|vite|next|turbo|nx|electron|tsc|vitest|jest)$/.test(name);
}

function splitSimpleCommands(source: string): string[][] {
  const commands: string[][] = [];
  const heredocs: string[] = [];
  let words: string[] = [];
  let word = '';
  let inWord = false;
  let quote: '"' | "'" | null = null;
  let dropNextWord = false;

  const endWord = (): void => {
    if (!inWord) return;
    if (dropNextWord) dropNextWord = false;
    else words.push(word);
    word = '';
    inWord = false;
  };
  const endCommand = (): void => {
    endWord();
    dropNextWord = false;
    if (words.length > 0) commands.push(words);
    words = [];
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < source.length) word += source[++i]!;
      else word += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inWord = true;
    } else if (ch === '\\' && /^(?:[A-Za-z]:|\.{1,2}(?:\\|$))/.test(word)) {
      word += ch;
    } else if (ch === '\\') {
      i += 1;
      if (source[i] !== '\n' && source[i] !== undefined) {
        word += source[i]!;
        inWord = true;
      }
    } else if (ch === '#' && !inWord) {
      while (i + 1 < source.length && source[i + 1] !== '\n') i += 1;
    } else if (ch === '\n') {
      endCommand();
      i = skipHeredocs(source, i, heredocs);
    } else if (ch === '<' && source[i + 1] === '<' && source[i + 2] !== '<') {
      endWord();
      const match = /^<<-?\s*(?:"([^"\n]+)"|'([^'\n]+)'|\\?([^\s;|&<>()]+))/.exec(source.slice(i, i + 200));
      if (match) {
        heredocs.push(match[1] ?? match[2] ?? match[3]!);
        i += match[0].length - 1;
      }
    } else if (ch === '>' || ch === '<') {
      if (/^\d*$/.test(word)) { word = ''; inWord = false; }
      endWord();
      while (/[<>&|]/.test(source[i + 1] ?? '')) i += 1;
      dropNextWord = true;
    } else if (ch === '&' && source[i + 1] === '>') {
      endWord();
    } else if (ch === ';' || ch === '&' || ch === '|' || ch === '(' || ch === ')') {
      endCommand();
    } else if (/\s/.test(ch)) {
      endWord();
    } else {
      word += ch;
      inWord = true;
    }
  }
  endCommand();
  return commands;
}

function skipHeredocs(source: string, newlineAt: number, heredocs: string[]): number {
  let lineStart = newlineAt + 1;
  while (heredocs.length > 0 && lineStart < source.length) {
    const lineEnd = source.indexOf('\n', lineStart);
    const end = lineEnd < 0 ? source.length : lineEnd;
    if (source.slice(lineStart, end).trim() === heredocs[0]) heredocs.shift();
    lineStart = end + 1;
  }
  return lineStart - 1;
}
