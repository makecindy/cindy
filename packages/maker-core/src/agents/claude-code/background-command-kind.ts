export type BackgroundCommandKind = 'work' | 'service';

const MAX_SCAN_CHARS = 4_000;
const MAX_SHELL_DEPTH = 3;

const WRAPPER_HEADS = new Set(['sudo', 'nohup', 'time', 'exec', 'env', 'command', 'npx', 'bunx', 'pnpx']);
const SHELL_HEADS = new Set(['bash', 'sh', 'zsh']);
const SCRIPT_RUNNER_HEADS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'turbo', 'nx', 'lerna', 'make', 'just']);
const SCRIPT_RUNNER_EXEC_SUBCOMMANDS = new Set(['exec', 'dlx', 'x']);
const SCRIPT_RUN_SUBCOMMANDS = new Set(['run', 'run-script']);
const PACKAGE_ADMIN_SUBCOMMANDS = new Set([
  'install', 'i', 'ci', 'add', 'remove', 'rm', 'uninstall', 'update', 'up', 'upgrade', 'link',
  'unlink', 'publish', 'pack', 'init', 'create', 'audit', 'outdated', 'list', 'ls', 'why',
  'config', 'cache', 'store', 'prune', 'dedupe', 'rebuild', 'login', 'logout', 'whoami', 'view',
  'info', 'search', 'help', 'version', 'fetch', 'import', 'patch', 'approve-builds',
]);
const VALUE_OPTIONS = new Set([
  '--filter', '-f', '--prefix', '--cwd', '--dir', '-c', '--workspace', '--include', '--omit',
  '--registry', '--loglevel', '--reporter', '--config', '--userconfig', '--cache', '--tag',
]);
const LONG_LIVED_SCRIPT_WORDS = new Set(['dev', 'start', 'serve', 'watch', 'preview', 'storybook']);

const SCRIPT_INTERPRETER_HEADS = new Set(['node', 'tsx', 'ts-node', 'deno', 'python', 'python3']);
const SCRIPT_INTERPRETER_VALUE_OPTIONS = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader', '--env-file', '--conditions',
  '--tsconfig', '--config',
]);
const NON_SERVING_INTERPRETER_OPTIONS = new Set([
  '-c', '--check', '--test', '-e', '--eval', '-p', '--print', '-m', '-h', '--help', '--version',
]);
const SERVER_SCRIPT_WORDS = new Set(['server', 'serve']);
const SERVER_SCRIPT_QUALIFIERS = new Set([
  'dev', 'local', 'preview', 'static', 'web', 'api', 'http', 'https', 'mock', 'game',
]);

const WATCH_CAPABLE_HEADS = new Set([
  'vitest', 'jest', 'tsc', 'tsx', 'mocha', 'ava', 'karma', 'webpack', 'rollup', 'esbuild', 'tsup',
  'parcel', 'sass', 'tailwindcss',
]);

const SERVICE_HEADS = new Set([
  'nodemon',
  'webpack-dev-server',
  'http-server',
  'live-server',
  'browser-sync',
  'json-server',
  'serve',
  'uvicorn',
  'gunicorn',
  'hypercorn',
  'daphne',
  'ngrok',
  'cloudflared',
  'redis-server',
  'mongod',
  'watchexec',
  'fswatch',
  'metro',
]);

const SERVICE_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  next: new Set(['dev', 'start']),
  nuxt: new Set(['dev', 'preview', 'start']),
  astro: new Set(['dev', 'preview']),
  remix: new Set(['dev']),
  webpack: new Set(['serve']),
  ng: new Set(['serve']),
  expo: new Set(['start']),
  'react-native': new Set(['start']),
  hugo: new Set(['server', 'serve']),
  jekyll: new Set(['serve', 's']),
  mkdocs: new Set(['serve']),
  docusaurus: new Set(['start', 'serve']),
  flask: new Set(['run']),
  rails: new Set(['s', 'server']),
  wrangler: new Set(['dev']),
  netlify: new Set(['dev']),
  vercel: new Set(['dev']),
  tauri: new Set(['dev']),
  storybook: new Set(['dev']),
  jupyter: new Set(['notebook', 'lab']),
  streamlit: new Set(['run']),
  cargo: new Set(['watch']),
  kubectl: new Set(['port-forward']),
  'electron-forge': new Set(['start']),
  'electron-vite': new Set(['dev', 'preview']),
  deno: new Set(['serve']),
};

export function classifyBackgroundCommand(command: string | null | undefined): BackgroundCommandKind {
  if (typeof command !== 'string') return 'work';
  return isLongLivedCommand(command.slice(0, MAX_SCAN_CHARS), 0) ? 'service' : 'work';
}

const PLUGIN_ENGINE_DAEMON_FLAG_KEY = /^is_?daemon$/i;
const PLUGIN_ENGINE_COMMAND_KEYS: ReadonlySet<string> = new Set([
  'command',
  'commandline',
  'command_line',
  'cmd',
  'script',
]);

export function isLongRunningPluginEngineTool(input: unknown): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const fields = input as Record<string, unknown>;
  for (const [key, value] of Object.entries(fields)) {
    if (value === true && PLUGIN_ENGINE_DAEMON_FLAG_KEY.test(key)) return true;
  }
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value !== 'string' || !PLUGIN_ENGINE_COMMAND_KEYS.has(key.toLowerCase())) continue;
    if (classifyBackgroundCommand(value) === 'service') return true;
  }
  return false;
}

function isLongLivedCommand(command: string, depth: number): boolean {
  const segments = splitCommandSegments(command);
  if (!segments || segments.some((segment) => startsUnparsedStructure(tokenize(segment)[0]))) {
    return false;
  }
  return segments.some((segment) => isLongLivedSegment(tokenize(segment), depth));
}

function splitCommandSegments(command: string): string[] | null {
  const segments: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  const push = (): void => {
    segments.push(current);
    current = '';
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(command[i - 1]!))) return null;
    if (ch === '<' && command[i + 1] === '<') {
      if (command[i + 2] === '<') {
        current += '<<<';
        i += 2;
        continue;
      }
      return null;
    }
    if (ch === '&') {
      const prev = command[i - 1];
      const next = command[i + 1];
      if (prev === '>' || prev === '<' || next === '>') {
        current += ch;
        continue;
      }
      if (next !== '&') return null;
      i += 1;
      push();
      continue;
    }
    if (ch === '\n' || ch === ';' || ch === '|') {
      if (ch === '|' && command[i + 1] === '|') i += 1;
      push();
      continue;
    }
    current += ch;
  }
  push();
  return segments;
}

const CONTROL_FLOW_WORDS = new Set([
  'if', 'then', 'elif', 'else', 'fi', 'while', 'until', 'for', 'do', 'done', 'case', 'esac',
  'select', 'function', '{', '}',
]);

function startsUnparsedStructure(firstToken: string | undefined): boolean {
  if (firstToken === undefined) return false;
  return CONTROL_FLOW_WORDS.has(firstToken) || firstToken.startsWith('(') || firstToken.startsWith(')');
}

function tokenize(segment: string): string[] {
  return segment.trim().split(/\s+/).filter(Boolean);
}

function unquote(token: string): string {
  return token.replace(/^['"]+|['"]+$/g, '');
}

function isLongLivedSegment(rawTokens: string[], depth: number): boolean {
  let tokens = rawTokens;
  for (;;) {
    const first = tokens[0];
    if (first === undefined) return false;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) {
      tokens = tokens.slice(1);
      continue;
    }
    if (programName(first) === 'env') {
      let i = 1;
      while (i < tokens.length) {
        const option = tokens[i]!;
        if (option === '--') { i += 1; break; }
        if (option === '-u' || option === '--unset' || option === '-C' || option === '--chdir') {
          if (i + 1 >= tokens.length || /['"\\]/.test(tokens[i + 1]!)) return false;
          i += 2;
        } else if (/^(?:--unset=.+|--chdir=.+|-u.+|-C.+|-|-i|--ignore-environment|-0|--null|-v|--debug)$/.test(option)) {
          if (/['"\\]/.test(option)) return false;
          i += 1;
        } else if (option.startsWith('-')) {
          return false;
        } else {
          break;
        }
      }
      tokens = tokens.slice(i);
      continue;
    }
    if (WRAPPER_HEADS.has(programName(first))) {
      tokens = tokens.slice(1);
      while (tokens[0]?.startsWith('-')) tokens = tokens.slice(1);
      continue;
    }
    break;
  }
  const head = programName(tokens[0]!);
  const args = tokens.slice(1).map((token) => unquote(token).toLowerCase());
  const positional = args.filter((arg) => !arg.startsWith('-'));

  if (WATCH_CAPABLE_HEADS.has(head) && args.some(isWatchFlag)) return true;
  if (SCRIPT_INTERPRETER_HEADS.has(head) && runsServerScript(head, args)) return true;

  if (SHELL_HEADS.has(head)) {
    const scriptIndex = tokens.findIndex((token, index) => index > 0 && /^-[a-z]*c$/.test(token));
    if (scriptIndex < 0 || depth >= MAX_SHELL_DEPTH) return false;
    return isLongLivedCommand(unquote(tokens.slice(scriptIndex + 1).join(' ')), depth + 1);
  }

  if (SCRIPT_RUNNER_HEADS.has(head)) {
    const parsed = parsePackageRunnerCommand(tokens);
    if (!parsed) return false;
    if (SCRIPT_RUNNER_EXEC_SUBCOMMANDS.has(parsed.subcommand)) {
      if (depth >= MAX_SHELL_DEPTH) return false;
      let rest = tokens.slice(parsed.subcommandIndex + 1);
      while (rest[0]?.startsWith('-')) rest = rest.slice(1);
      return isLongLivedSegment(rest, depth + 1);
    }
    if (PACKAGE_ADMIN_SUBCOMMANDS.has(parsed.subcommand)) return false;
    if (args.some(isWatchFlag)) return true;
    const scriptName = SCRIPT_RUN_SUBCOMMANDS.has(parsed.subcommand)
      ? parsed.positionals[1]
      : parsed.subcommand === 'workspace'
        ? parsed.positionals[2]
        : parsed.subcommand;
    return scriptName !== undefined
      && (isLongLivedScriptName(scriptName)
        || (head === 'bun' && isServerScriptFile(scriptName) && !args.some(isInfoOnlyFlag)));
  }

  if (SERVICE_HEADS.has(head)) return true;
  const subcommands = SERVICE_SUBCOMMANDS[head];
  if (subcommands && positional[0] !== undefined && subcommands.has(positional[0])) return true;

  switch (head) {
    case 'vite':
      return !positional.some((arg) => arg === 'build' || arg === 'optimize');
    case 'tail':
      return args.some((arg) => arg === '--follow' || /^-[a-z0-9]*f[a-z0-9]*$/i.test(arg));
    case 'docker':
      return positional[0] === 'compose' && isForegroundComposeUp(args.slice(args.indexOf('compose') + 1));
    case 'docker-compose':
      return isForegroundComposeUp(args);
    case 'php':
      return args.includes('-s') || (positional[0] === 'artisan' && positional[1] === 'serve');
    case 'firebase':
      return positional[0] === 'serve' || positional[0] === 'emulators:start';
    case 'deno':
      return positional[0] === 'task' && positional.slice(1).some(isLongLivedScriptName);
    case 'python':
    case 'python3':
      return isLongLivedPython(args, positional);
    default:
      return false;
  }
}

function runsServerScript(head: string, args: readonly string[]): boolean {
  let i = head === 'deno' && args[0] === 'run' ? 1 : 0;
  for (; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!arg.startsWith('-')) {
      const scriptArgs = args.slice(i + 1);
      return isServerScriptFile(arg) && !scriptArgs.some(isInfoOnlyFlag);
    }
    if (NON_SERVING_INTERPRETER_OPTIONS.has(arg)) return false;
    if (SCRIPT_INTERPRETER_VALUE_OPTIONS.has(arg)) i += 1;
  }
  return false;
}

function isInfoOnlyFlag(arg: string): boolean {
  return arg === '--help' || arg === '--version';
}

function isServerScriptFile(file: string): boolean {
  const name = /([^/]+)\.(?:[cm]?[jt]s|py)$/.exec(file)?.[1];
  if (!name) return false;
  const words = name.split(/[-_.]/);
  return words.some((word) => SERVER_SCRIPT_WORDS.has(word))
    && words.every((word) => SERVER_SCRIPT_WORDS.has(word) || SERVER_SCRIPT_QUALIFIERS.has(word));
}

function isWatchFlag(arg: string): boolean {
  if (arg === '--watch' || arg === '--watchall') return true;
  if (!arg.startsWith('--watch=')) return false;
  const value = arg.slice('--watch='.length);
  return value !== 'false' && value !== '0' && value !== 'no' && value !== 'off';
}

function isLongLivedScriptName(name: string): boolean {
  const parts = name.split(':');
  return LONG_LIVED_SCRIPT_WORDS.has(parts[0]!) || parts.includes('watch');
}

function parsePackageRunnerCommand(
  tokens: readonly string[],
): { subcommand: string; subcommandIndex: number; positionals: string[] } | null {
  const positionals: string[] = [];
  let subcommandIndex = -1;
  for (let i = 1; i < tokens.length; i += 1) {
    const token = unquote(tokens[i]!).toLowerCase();
    if (token === '--') break;
    if (token.startsWith('-')) {
      if (!token.includes('=') && VALUE_OPTIONS.has(token)) i += 1;
      continue;
    }
    if (subcommandIndex < 0) subcommandIndex = i;
    positionals.push(token);
  }
  const subcommand = positionals[0];
  return subcommand === undefined ? null : { subcommand, subcommandIndex, positionals };
}

function programName(token: string): string {
  const name = unquote(token).toLowerCase();
  const slash = name.lastIndexOf('/');
  return slash >= 0 ? name.slice(slash + 1) : name;
}

function isForegroundComposeUp(args: readonly string[]): boolean {
  const positional = args.filter((arg) => !arg.startsWith('-'));
  if (positional[0] !== 'up') return false;
  return !args.some((arg) => arg === '-d' || arg === '--detach');
}

function isLongLivedPython(args: readonly string[], positional: readonly string[]): boolean {
  const moduleIndex = args.indexOf('-m');
  if (moduleIndex >= 0) {
    const moduleName = args[moduleIndex + 1];
    if (moduleName === 'http.server' || moduleName === 'uvicorn' || moduleName === 'gunicorn') return true;
    return moduleName === 'flask' && args.slice(moduleIndex + 2).includes('run');
  }
  return positional[0]?.endsWith('manage.py') === true && positional[1] === 'runserver';
}
