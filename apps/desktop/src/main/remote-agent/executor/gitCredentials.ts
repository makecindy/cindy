import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';

import type { GitRead } from '@cindy/maker-core';

import { isShareCredentialPath, textSpellsOutSecret } from '../credentials';
import { resolveExecutorShell } from './shell';

const GIT_CREDENTIAL_WAIT_MS = 8_000;
const SCAN_TIMEOUT_MS = 120_000;
const QUERY_TIMEOUT_MS = 15_000;
const MAX_CREDENTIAL_PATHS = 4_096;
const MAX_REPOS = 16;
const MAX_PATHSPEC_LENGTH = 256;
const MAX_PATHSPEC_WILDCARDS = 8;

const CONTENT_SUBCOMMANDS: ReadonlySet<string> = new Set(['diff', 'show', 'log', 'whatchanged', 'grep', 'status']);
const CONFIG_SUBCOMMANDS: ReadonlySet<string> = new Set(['remote', 'config', 'var']);
const SECRET_CONFIG_KEY = /(?:^|\.)(?:password|passwd|pass|token|secret|smtppass|apikey|api-key|extraheader)$/i;
const PATHSPEC_SUBCOMMANDS: ReadonlySet<string> = new Set(['log', 'whatchanged', 'grep']);
const UNCOVERED_OPTION = /^--(?:no-i|rec|sub|alt|std)/;
const PSEUDO_REF = /(?:ORIG|FETCH|MERGE|CHERRY_PICK|REVERT|REBASE|BISECT)_HEAD|AUTO_MERGE/;
const GIT_ENV_ASSIGNMENT = /\bGIT_[A-Z0-9_]*\s*=/i;
const GIT_CONFIG_ENV_ASSIGNMENT = /\b(?:HOME|XDG_CONFIG_HOME)\s*=/i;
const HISTORY_PATHS = ['log', '--diff-merges=separate', '--root', '--no-renames', '--diff-filter=A', '--name-only', '--format=', '-z', '--no-show-signature', '--no-textconv', '--no-ext-diff'];
const SHOWN_FILES: Readonly<Record<string, { sub: string; args: readonly string[] }>> = {
  diff: { sub: 'diff', args: ['--name-only', '--no-renames', '--no-relative', '--no-color', '-z', '--no-textconv', '--no-ext-diff'] },
  show: { sub: 'show', args: ['--diff-merges=separate', '--name-only', '--format=', '--no-renames', '--no-relative', '--no-color', '-z', '--no-textconv', '--no-ext-diff', '--no-show-signature'] },
  log: { sub: 'log', args: ['--diff-merges=separate', '--name-only', '--format=', '--root', '--no-renames', '--no-relative', '--no-color', '-z', '--no-textconv', '--no-ext-diff', '--no-show-signature'] },
  whatchanged: { sub: 'log', args: ['--diff-merges=separate', '--name-only', '--format=', '--root', '--no-renames', '--no-relative', '--no-color', '-z', '--no-textconv', '--no-ext-diff', '--no-show-signature'] },
};
const MIXED_OUTPUT_OPTION = /^--(?:graph|stat|numstat|shortstat|dirstat|summary|raw|name-|check|compact-summary|patch-with|line-prefix)/;
const VALUELESS_OPTIONS: ReadonlySet<string> = new Set([
  '-p', '-u', '--patch', '-W', '--function-context', '--cached', '--staged', '--merge-base', '-R', '--check',
  '-a', '--text', '-w', '-b', '--ignore-all-space', '--ignore-space-change', '--ignore-blank-lines',
  '--minimal', '--patience', '--histogram', '--word-diff', '--color-words', '--color', '--no-color',
  '--no-ext-diff', '--no-textconv', '--no-prefix', '--full-index', '--binary', '-M', '-C', '-B', '--find-renames', '--no-renames',
  '-m', '-c', '--cc', '--root', '--follow', '--full-diff', '--all', '--branches', '--tags', '--remotes',
  '--no-merges', '--merges', '--first-parent', '--reverse', '--oneline', '--decorate', '--no-decorate',
  '--abbrev-commit', '--source', '--left-right', '--date-order', '--topo-order', '-g', '--walk-reflogs',
]);

function cannotTakeNextAsValue(token: string | undefined): boolean {
  return token === undefined
    || !token.startsWith('-')
    || /^--[\w-]+=/.test(token)
    || /^-(?:\d+|[nUMCBl]\d+)$/.test(token)
    || VALUELESS_OPTIONS.has(token);
}

interface RepoHistory {
  tips: Set<string>;
  credentials: Set<string>;
}

interface RepoEntry {
  history: RepoHistory | null;
  refreshing: Promise<RepoHistory | null> | null;
  unavailable: boolean;
}

function git(
  args: readonly string[],
  cwd: string,
  opts: { stdin?: string; onRecord?: (record: string) => boolean | void; timeoutMs?: number } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['--no-replace-objects', ...args], {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const timer = setTimeout(() => child.kill(), opts.timeoutMs ?? QUERY_TIMEOUT_MS);
    let output = '';
    let pending = '';
    let stopped = false;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (!opts.onRecord) {
        output += chunk;
        return;
      }
      if (stopped) return;
      const records = (pending + chunk).split('\0');
      pending = records.pop() ?? '';
      for (const record of records) {
        if (opts.onRecord(record) !== true) continue;
        stopped = true;
        child.kill();
        return;
      }
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (stopped) {
        resolve(output);
        return;
      }
      if (code !== 0) {
        reject(new Error(`git ${args[0]} exited with ${code ?? 'a signal'}`));
        return;
      }
      if (pending) opts.onRecord?.(pending);
      resolve(output);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(opts.stdin ?? '');
  });
}

function credentialCollector(top: string): { add(file: string): void; result(): Set<string> | null } {
  const credentials = new Set<string>();
  return {
    add(file) {
      if (file && credentials.size <= MAX_CREDENTIAL_PATHS && isShareCredentialPath(path.join(top, file))) credentials.add(file);
    },
    result: () => (credentials.size > MAX_CREDENTIAL_PATHS ? null : credentials),
  };
}

async function scanHistory(top: string, extraArgs: readonly string[], stdin?: string): Promise<Set<string> | null> {
  const collector = credentialCollector(top);
  await git([...HISTORY_PATHS, ...extraArgs], top, { stdin, timeoutMs: SCAN_TIMEOUT_MS, onRecord: collector.add });
  return collector.result();
}

async function indexCredentials(top: string, timeoutMs: number): Promise<Set<string> | null> {
  const collector = credentialCollector(top);
  let submodule = false;
  await git(['ls-files', '--stage', '-z'], top, {
    timeoutMs,
    onRecord: (record) => {
      const tab = record.indexOf('\t');
      if (tab < 0) return;
      if (record.startsWith('160000 ')) submodule = true;
      collector.add(record.slice(tab + 1));
    },
  });
  return submodule ? null : collector.result();
}

async function currentTips(top: string): Promise<Set<string>> {
  const output = await git(['rev-list', '--all', '--reflog', '--no-walk'], top);
  return new Set(output.split(/\r?\n/).filter(Boolean));
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((item) => b.has(item));
}

function isOutside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative.startsWith('..') || path.isAbsolute(relative);
}

async function exists(target: string): Promise<boolean> {
  return fsp.stat(target).then(() => true, () => false);
}

type PathspecToken =
  | { kind: 'star' }
  | { kind: 'any' }
  | { kind: 'literal'; value: string };

function pathspecIsTooComplex(spec: string): boolean {
  let wildcardCount = 0;
  for (const char of spec) {
    if (char === '*' || char === '?' || char === '[') wildcardCount += 1;
  }
  return spec.length > MAX_PATHSPEC_LENGTH || wildcardCount > MAX_PATHSPEC_WILDCARDS;
}

function pathspecIsTooComplexForRead(read: GitRead): boolean {
  if (!PATHSPEC_SUBCOMMANDS.has(read.sub)) return false;
  const separator = read.args.indexOf('--');
  if (separator < 0 || separator === read.args.length - 1) return false;
  return read.args.slice(separator + 1).some(pathspecIsTooComplex);
}

function compilePathspec(spec: string): PathspecToken[] {
  const tokens: PathspecToken[] = [];
  for (let index = 0; index < spec.length; index += 1) {
    const char = spec.charAt(index);
    if (char === '*') tokens.push({ kind: 'star' });
    else if (char === '?') tokens.push({ kind: 'any' });
    else if (char === '[') {
      tokens.push({ kind: 'any' });
      const close = spec.indexOf(']', index + 2);
      if (close > 0) index = close;
    } else tokens.push({ kind: 'literal', value: char });
  }
  return tokens;
}

function globMatches(tokens: readonly PathspecToken[], value: string): boolean {
  let patternIndex = 0;
  let valueIndex = 0;
  let lastStarIndex = -1;
  let starValueIndex = 0;
  while (valueIndex < value.length) {
    const token = tokens[patternIndex];
    if (token?.kind === 'literal' && token.value === value.charAt(valueIndex)) {
      patternIndex += 1;
      valueIndex += 1;
    } else if (token?.kind === 'any') {
      patternIndex += 1;
      valueIndex += 1;
    } else if (token?.kind === 'star') {
      lastStarIndex = patternIndex;
      starValueIndex = valueIndex;
      patternIndex += 1;
    } else if (lastStarIndex >= 0) {
      patternIndex = lastStarIndex + 1;
      starValueIndex += 1;
      valueIndex = starValueIndex;
    } else {
      return false;
    }
  }
  while (tokens[patternIndex]?.kind === 'star') patternIndex += 1;
  return patternIndex === tokens.length;
}

function pathspecCouldSelect(spec: string): (file: string) => boolean {
  if (!/[*?[]/.test(spec)) return (file) => spec === '' || file === spec || file.startsWith(`${spec}/`);
  if (pathspecIsTooComplex(spec)) return () => false;
  const tokens = compilePathspec(spec);
  return (file) => {
    for (let end = file.length; end > 0; end = file.lastIndexOf('/', end - 1)) {
      if (globMatches(tokens, file.slice(0, end))) return true;
    }
    return false;
  };
}

function pathspecsAvoid(read: GitRead, cwd: string, top: string, credentials: ReadonlySet<string>): boolean {
  if (!PATHSPEC_SUBCOMMANDS.has(read.sub)) return false;
  const separator = read.args.indexOf('--');
  if (separator < 0 || separator === read.args.length - 1) return false;
  if (pathspecIsTooComplexForRead(read)) return false;
  if (read.args.slice(0, separator).some((arg) => arg === '--full-diff' || arg.startsWith('--full-diff='))) return false;
  if (read.args.slice(0, separator).some((arg) => !arg.startsWith('-') && arg.includes(':'))) return false;
  const files = [...credentials].map((file) => file.toLowerCase());
  return read.args.slice(separator + 1).every((spec) => {
    if (!spec || spec.startsWith(':') || spec.includes('\\')) return false;
    const target = path.resolve(cwd, spec);
    if (isOutside(top, target)) return false;
    const selects = pathspecCouldSelect(path.relative(top, target).split(path.sep).join('/').toLowerCase());
    return !files.some(selects);
  });
}

function revisionOperands(read: GitRead): string[] | null {
  if (!SHOWN_FILES[read.sub] && !PATHSPEC_SUBCOMMANDS.has(read.sub)) return [];
  const separator = read.args.indexOf('--');
  const args = read.args.slice(0, separator < 0 ? read.args.length : separator);
  if (read.sub === 'grep') {
    let patternProvided = false;
    const revisions: string[] = [];
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index];
      if (arg === '-e' || arg === '--regexp') {
        if (args[index + 1] === undefined) return null;
        index += 1;
        patternProvided = true;
      } else if (/^(?:-e.+|--regexp=)/.test(arg)) {
        patternProvided = true;
      } else if (arg === '--cached' || arg === '--line-number' || /^-[nivwhHlLcoqEGFP]+$/.test(arg)) {
        continue;
      } else if (arg.startsWith('-')) {
        return null;
      } else if (!patternProvided) {
        patternProvided = true;
      } else {
        revisions.push(arg);
      }
    }
    return patternProvided ? revisions : null;
  }
  return args.flatMap((arg) => {
    if (arg.startsWith('-')) return [];
    return arg.split(/\.\.\.?/).filter(Boolean);
  });
}

async function revisionsAreCovered(
  read: GitRead,
  cwd: string,
  tips: ReadonlySet<string>,
  deadline: number,
): Promise<boolean> {
  const revisions = revisionOperands(read);
  if (!revisions) return false;
  if (read.sub === 'show' && revisions.length === 0) revisions.push('HEAD');
  for (const revision of revisions) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    const commit = await git(['rev-parse', '--verify', '--quiet', revision + '^{commit}'], cwd, { timeoutMs: remaining })
      .then((output) => output.trim(), () => '');
    if (!commit) return false;
    if (tips.has(commit)) continue;
    let covered = false;
    for (const tip of tips) {
      const tipRemaining = deadline - Date.now();
      if (tipRemaining <= 0) return false;
      const isAncestor = await git(['merge-base', '--is-ancestor', commit, tip], cwd, { timeoutMs: tipRemaining })
        .then(() => true, () => false);
      if (isAncestor) {
        covered = true;
        break;
      }
    }
    if (!covered) return false;
  }
  return true;
}

async function shownFilesArgs(read: GitRead, cwd: string): Promise<string[] | null> {
  const listing = SHOWN_FILES[read.sub];
  const separator = read.args.indexOf('--');
  const args = read.args.filter((arg, index) => !(arg === '--check'
    && (separator < 0 || index < separator) && cannotTakeNextAsValue(read.args[index - 1])));
  if (!listing || args.some((arg) => MIXED_OUTPUT_OPTION.test(arg))) return null;
  const objectsMustBeCommits = read.sub === 'diff' || read.sub === 'show';
  const resolves = (spec: string) => git(['rev-parse', '--verify', '--quiet', spec], cwd).then(() => true, () => false);
  const argsSeparator = args.indexOf('--');
  let insertAt = argsSeparator < 0 ? args.length : argsSeparator;
  let sawCommit = false;
  for (let index = 0; index < insertAt; index += 1) {
    const arg = args[index];
    if (arg.startsWith('-')) continue;
    const range = arg.split(/\.\.\.?/);
    if (range.length > 1) {
      for (const side of objectsMustBeCommits ? range : []) {
        if (!(await resolves((side || 'HEAD') + '^{commit}'))) return null;
      }
      sawCommit = objectsMustBeCommits;
      continue;
    }
    if (await resolves(`${arg}^{commit}`)) {
      sawCommit = true;
      continue;
    }
    if (await resolves(arg)) {
      if (objectsMustBeCommits) return null;
      continue;
    }
    if (await exists(path.resolve(cwd, arg))) insertAt = index;
  }
  if (read.sub === 'show' && !sawCommit && !(await resolves('HEAD^{commit}'))) return null;
  if (!cannotTakeNextAsValue(args[insertAt - 1])) return null;
  return [listing.sub, ...args.slice(0, insertAt), ...listing.args, ...args.slice(insertAt)];
}

function lineMentionsCredential(top: string, line: string): boolean {
  if (!line) return false;
  const parts = line.split(/\s+/).map((part) => part.replace(/^"|"$/g, '').replace(/^[ab]\//, ''));
  return [line, ...parts].some((candidate) => Boolean(candidate) && isShareCredentialPath(path.join(top, candidate)));
}

async function shownFilesAvoidCredentials(read: GitRead, cwd: string, top: string, timeoutMs: number): Promise<boolean> {
  const args = await shownFilesArgs(read, cwd);
  if (!args) return false;
  let credential = false;
  await git(args, cwd, {
    timeoutMs,
    onRecord: (record) => {
      credential = record.split('\n').some((line) => lineMentionsCredential(top, line));
      return credential;
    },
  });
  return !credential;
}

function requestedConfigKey(read: GitRead): string | undefined {
  if (read.sub !== 'config') return undefined;
  const args = read.args;
  const key = args.length === 1 ? args[0]
    : args.length === 2 && ['--get', '--get-all', 'get'].includes(args[0] ?? '') ? args[1]
      : undefined;
  return key && !key.startsWith('-') && key.includes('.') ? key.toLowerCase() : undefined;
}

function configEntryHoldsSecret(key: string, value: string): boolean {
  return textSpellsOutSecret(`${key}=${value}`) || (SECRET_CONFIG_KEY.test(key) && value.trim() !== '');
}

async function configReadProvesSafe(read: GitRead, deadline: number): Promise<boolean> {
  if (read.sub === 'remote') {
    const actionIndex = read.args.findIndex((arg) => !arg.startsWith('-'));
    if (read.args[actionIndex] === 'show' && read.args[actionIndex + 1] !== '-n') return false;
  }
  const configSources = ['--file', '--blob', '--global', '--system', '--local', '--worktree'];
  if (!read.cwd || read.args.some((arg) => {
    if (/[$`]/.test(arg) || /^-[^-]*f/.test(arg)) return true;
    const name = arg.split('=')[0].replace(/^--no-/, '--');
    return name.startsWith('--') && name.length > 2 && configSources.some((option) => option.startsWith(name));
  })) return false;
  const cwd = await fsp.realpath(read.cwd);
  const remaining = deadline - Date.now();
  if (remaining <= 0) return false;
  if (read.sub === 'var') {
    if (read.args.length !== 1 || (read.args[0] !== '-l' && !/^GIT_[A-Z0-9_]+$/.test(read.args[0]))) return false;
    const output = await git(['var', ...read.args], cwd, { timeoutMs: remaining });
    if (textSpellsOutSecret(output)) return false;
    if (read.args[0] !== '-l') return true;
  }
  const key = requestedConfigKey(read);
  const configRemaining = deadline - Date.now();
  if (configRemaining <= 0) return false;
  const entries = (await git(['config', '--list', '-z'], cwd, { timeoutMs: configRemaining })).split('\0').filter(Boolean);
  return !entries.some((entry) => {
    const newline = entry.indexOf('\n');
    const name = newline < 0 ? entry : entry.slice(0, newline);
    const lowered = name.toLowerCase();
    const shown = read.sub === 'remote'
      ? lowered.startsWith('remote.') || lowered.startsWith('url.')
      : key === undefined || lowered === key;
    return shown && configEntryHoldsSecret(name, newline < 0 ? '' : entry.slice(newline + 1));
  });
}

async function mailmapSourcesAllowProbe(
  read: GitRead, cwd: string, top: string, entries: readonly string[], deadline: number,
): Promise<boolean> {
  if (!/^(?:log|show|whatchanged|blame)$/.test(read.sub)) return true;
  const fileIsSafe = async (file: string): Promise<boolean> => {
    if (isShareCredentialPath(file)) return false;
    try {
      return !isShareCredentialPath(await fsp.realpath(file));
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
  };
  if (!(await fileIsSafe(path.join(top, '.mailmap')))) return false;
  if (entries.some((entry) => /^mailmap\.file\n/i.test(entry))) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    const file = (await git(['config', '--path', '-z', '--get', 'mailmap.file'], cwd, { timeoutMs: remaining })).replace(/\0$/, '');
    if (file && !(await fileIsSafe(path.resolve(top, file)))) return false;
  }
  for (const entry of entries) {
    if (!/^mailmap\.blob\n/i.test(entry)) continue;
    const value = entry.slice(entry.indexOf('\n') + 1);
    if (!value) continue;
    const objectPath = /^[A-Za-z0-9_./@{}~^+\-]+:(.+)$/.exec(value)?.[1];
    if (!objectPath || isShareCredentialPath(path.posix.resolve('/', objectPath))) return false;
  }
  return true;
}

async function diffHelpersAllowCredentialProbe(read: GitRead, cwd: string, top: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  if (!CONTENT_SUBCOMMANDS.has(read.sub) && !read.metadataOnly) return true;
  if (read.args.some((arg) => {
    const name = arg.split('=')[0];
    return arg.includes('%G') || (name.startsWith('--') && name.length > 2 && '--show-signature'.startsWith(name));
  })) return false;
  const disabled = new Set<string>();
  for (const arg of read.args) {
    if (arg !== '--no-textconv' && arg !== '--no-ext-diff') break;
    disabled.add(arg);
  }
  const textconvEnabled = !disabled.has('--no-textconv');
  const externalDiffEnabled = !disabled.has('--no-ext-diff');
  if (externalDiffEnabled && process.env.GIT_EXTERNAL_DIFF !== undefined) return false;
  const entries = (await git(['config', '--list', '-z'], cwd, { timeoutMs })).split('\0');
  if (!(await mailmapSourcesAllowProbe(read, cwd, top, entries, deadline))) return false;
  const defaultRemerge = entries.some((entry) => /^log\.diffmerges\n(?:r|remerge)\s*$/i.test(entry));
  const mayRemerge = /^(?:log|show|whatchanged)$/.test(read.sub) && read.args.some((arg, index, args) => {
    if (arg === '-m') return defaultRemerge;
    const name = arg.split('=')[0];
    if (!name.startsWith('--') || name.length <= 2) return false;
    if ('--remerge-diff'.startsWith(name)) return true;
    if (!'--diff-merges'.startsWith(name)) return false;
    const mode = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : args[index + 1];
    return mode === 'r' || mode === 'remerge' || (defaultRemerge && (mode === 'on' || mode === 'm'));
  });
  return !entries.some((entry) => {
    const newline = entry.indexOf('\n');
    const key = newline < 0 ? entry : entry.slice(0, newline);
    const lowered = key.toLowerCase();
    if (lowered === 'core.fsmonitor' || lowered === 'core.hookspath' || /^gpg(?:\..+)?\.program$/i.test(key)) return true;
    const value = newline < 0 ? '' : entry.slice(newline + 1).trim();
    if (lowered === 'log.showsignature') return !/^(?:false|no|off|0)$/i.test(value);
    if (newline < 0 || !value) return false;
    if (mayRemerge && /^merge\..+\.driver$/i.test(key)) return true;
    if ((lowered === 'format.pretty' || lowered.startsWith('pretty.')) && value.includes('%G')) return true;
    const standardLfs = (key === 'filter.lfs.clean' && value === 'git-lfs clean -- %f')
      || (key === 'filter.lfs.process' && value === 'git-lfs filter-process');
    return (/^filter\..+\.(?:clean|process)$/i.test(key) && !standardLfs)
      || (textconvEnabled && /^diff\..+\.textconv$/i.test(key))
      || (externalDiffEnabled && (/^diff\..+\.command$/i.test(key) || key.toLowerCase() === 'diff.external'));
  });
}

async function shellStartupAllowsGitProbe(waitMs: number): Promise<boolean> {
  const shell = resolveExecutorShell();
  if (shell.dialect !== 'bash') return false;
  if (['/bin/bash', '/usr/bin/bash'].includes(shell.file)) return true;
  if (path.basename(shell.file) !== 'zsh') {
    if (process.platform !== 'win32' || process.env.CLAUDE_CODE_GIT_BASH_PATH !== undefined) return false;
    const normalized = (file: string) => path.win32.normalize(file).replace(/[\\/]$/, '').toLowerCase();
    const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter((root): root is string => {
      if (!root || !/^[a-z]:\\/i.test(path.win32.normalize(root))) return false;
      const drive = path.win32.parse(root).root;
      return ['Program Files', 'Program Files (x86)'].some((directory) => normalized(root) === normalized(path.win32.join(drive, directory)));
    });
    const trusted = roots.flatMap((root) => [
      path.win32.join(root, 'Git', 'bin', 'bash.exe'),
      path.win32.join(root, 'Git', 'usr', 'bin', 'bash.exe'),
    ]).map(normalized);
    if (!trusted.includes(normalized(shell.file))) return false;
    const actual = await fsp.realpath(shell.file).catch(() => undefined);
    return actual !== undefined && normalized(actual) === normalized(shell.file);
  }
  if (!['/bin/zsh', '/usr/bin/zsh'].includes(shell.file)) return false;
  const home = process.env.HOME;
  if (!home || !path.isAbsolute(home)) return false;
  const startupFiles = ['/etc/zshenv', '/etc/zsh/zshenv', path.join(home, '.zshenv')]
    .flatMap((file) => [file, file + '.zwc']);
  const checks = Promise.all(startupFiles.map((file) => fsp.lstat(file).then(
    () => true,
    (error: NodeJS.ErrnoException) => error.code !== 'ENOENT',
  ))).then((present) => !present.some(Boolean));
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      checks,
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), Math.max(0, waitMs)); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class GitCredentialHistory {
  private readonly repos = new Map<string, RepoEntry>();

  constructor(private readonly opts: { waitMs?: number } = {}) {}

  async provesSafe(command: string, reads: readonly GitRead[], signal?: AbortSignal): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, this.opts.waitMs ?? GIT_CREDENTIAL_WAIT_MS);
    if (reads.length === 0 || GIT_ENV_ASSIGNMENT.test(command) || GIT_CONFIG_ENV_ASSIGNMENT.test(command)) return false;
    if (['BASH_ENV', 'ENV', 'ZDOTDIR'].some((key) => process.env[key] !== undefined)
      || Object.keys(process.env).some((key) => key.startsWith('BASH_FUNC_'))) return false;
    const searchPath = process.env.PATH;
    if (!searchPath || searchPath.split(path.delimiter).some((entry) => !path.isAbsolute(entry))) return false;
    if (reads.some((read) => read.usesInheritedGitRuntime !== true)) return false;
    if (reads.some((read) => read.priorSegmentsMayMutate)) return false;
    if (signal?.aborted || deadline <= Date.now()) return false;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const stopped = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()));
      onAbort = () => resolve(false);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([this.readsProveSafe(reads, deadline, signal).catch(() => false), stopped]);
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }

  private async readsProveSafe(reads: readonly GitRead[], deadline: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted || deadline <= Date.now()
      || !(await shellStartupAllowsGitProbe(deadline - Date.now()).catch(() => false))) {
      return false;
    }
    for (const read of reads) {
      if (signal?.aborted || deadline <= Date.now()) return false;
      const check = CONFIG_SUBCOMMANDS.has(read.sub)
        ? configReadProvesSafe(read, deadline) : this.readProvesSafe(read, deadline, signal);
      const safe = await check.catch(() => false);
      if (signal?.aborted || deadline <= Date.now() || !safe) return false;
    }
    return true;
  }

  private async readProvesSafe(read: GitRead, deadline: number, signal?: AbortSignal): Promise<boolean> {
    if (!read.cwd || (!CONTENT_SUBCOMMANDS.has(read.sub) && !read.metadataOnly)) return false;
    if (read.args.some((arg) => /[$`]/.test(arg) || UNCOVERED_OPTION.test(arg) || PSEUDO_REF.test(arg))) return false;
    const cwd = await fsp.realpath(read.cwd);
    if (pathspecIsTooComplexForRead(read)) return false;
    const rootTimeout = deadline - Date.now();
    if (rootTimeout <= 0 || signal?.aborted) return false;
    const [topLine, commonLine] = (await git(['rev-parse', '--show-toplevel', '--git-common-dir'], cwd, {
      timeoutMs: rootTimeout,
    })).split(/\r?\n/);
    if (!topLine || !commonLine) return false;
    const top = path.resolve(topLine);
    const commonDir = path.resolve(cwd, commonLine);
    if (process.env.GIT_REPLACE_REF_BASE !== undefined) return false;
    const replacementTimeout = deadline - Date.now();
    if (replacementTimeout <= 0) return false;
    const replacements = await git(['for-each-ref', '--format=%(refname)', 'refs/replace'], top, {
      timeoutMs: replacementTimeout,
    });
    if (replacements.trim()) return false;
    const helperTimeout = deadline - Date.now();
    if (helperTimeout <= 0 || !(await diffHelpersAllowCredentialProbe(read, cwd, top, helperTimeout))) return false;
    const hook = path.join(commonDir, 'hooks', 'post-index-change');
    const hookPresent = await Promise.all([hook, hook + '.exe'].map((file) => fsp.lstat(file).then(
      () => true,
      (error: NodeJS.ErrnoException) => error.code !== 'ENOENT',
    )));
    if (hookPresent.some(Boolean)) return false;
    const modulesPresent = await fsp.lstat(path.join(commonDir, 'modules')).then(
      () => true,
      (error: NodeJS.ErrnoException) => error.code !== 'ENOENT',
    );
    if (modulesPresent) return false;
    if (read.sub === 'diff' && read.args.some((arg) => !arg.startsWith('-') && isOutside(top, path.resolve(cwd, arg)))) {
      return false;
    }
    const indexTimeout = deadline - Date.now();
    if (indexTimeout <= 0 || signal?.aborted) return false;
    const index = await indexCredentials(top, indexTimeout);
    if (!index) return false;
    if (read.metadataOnly) return true;
    const history = await this.waitForHistory(top, commonDir, deadline, signal);
    if (history) {
      const credentials = new Set([...history.credentials, ...index]);
      if (await revisionsAreCovered(read, cwd, history.tips, deadline)
        && (credentials.size === 0 || pathspecsAvoid(read, cwd, top, credentials))) return true;
    }
    const remaining = deadline - Date.now();
    if (signal?.aborted || remaining <= 0) return false;
    return shownFilesAvoidCredentials(read, cwd, top, remaining);
  }

  private async waitForHistory(
    top: string,
    commonDir: string,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<RepoHistory | null> {
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
      onAbort = () => resolve(null);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([this.history(top, commonDir), timeout]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }

  private history(top: string, commonDir: string): Promise<RepoHistory | null> {
    let entry = this.repos.get(commonDir);
    if (!entry) {
      entry = { history: null, refreshing: null, unavailable: false };
      this.repos.set(commonDir, entry);
      if (this.repos.size > MAX_REPOS) this.repos.delete(this.repos.keys().next().value as string);
    }
    if (entry.unavailable) return Promise.resolve(null);
    const current = entry;
    current.refreshing ??= this.refresh(current, top).finally(() => {
      current.refreshing = null;
    });
    return current.refreshing;
  }

  private async refresh(entry: RepoEntry, top: string): Promise<RepoHistory | null> {
    try {
      const tips = await currentTips(top);
      const previous = entry.history;
      if (previous && sameSet(previous.tips, tips)) return previous;
      let credentials: Set<string> | null | undefined;
      if (previous) {
        const stdin = [...previous.tips].map((tip) => `^${tip}\n`).join('');
        const added = await scanHistory(top, ['--stdin', '--all', '--reflog'], stdin).catch(() => undefined);
        if (added !== undefined) credentials = added && new Set([...previous.credentials, ...added]);
      }
      if (credentials === undefined) credentials = await scanHistory(top, ['--all', '--reflog']);
      if (!credentials || credentials.size > MAX_CREDENTIAL_PATHS) {
        entry.unavailable = true;
        return null;
      }
      entry.history = { tips, credentials };
      return entry.history;
    } catch {
      entry.unavailable = true;
      return null;
    }
  }
}
