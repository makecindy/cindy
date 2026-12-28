import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import * as nodePath from 'node:path';

const GIT_DIRECTORY_NAME = /^(?:\.git|git~\d+)$/;
const GIT_CONTROL_ENTRIES: ReadonlySet<string> = new Set([
  'config', 'config.worktree', 'commondir', 'hooks', 'modules', 'worktrees',
  'rebase-merge', 'rebase-apply',
]);
const GIT_LAYOUT_ENTRIES = ['HEAD', 'objects', 'refs', 'commondir'] as const;
const IGNORED_NAME_CHARS = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;
const MAX_GIT_CONFIG_BYTES = 1_048_576;

function comparableName(name: string): string {
  return name
    .replace(IGNORED_NAME_CHARS, '')
    .replace(/:.*$/, '')
    .replace(/[. ]+$/, '')
    .toLowerCase();
}

function isControlEntry(entries: readonly string[]): boolean {
  const [first, second] = entries;
  if (first === undefined) return false;
  return GIT_CONTROL_ENTRIES.has(first)
    || (first === 'info' && (second === undefined || second === 'attributes'));
}

function isGitControlPath(target: string): boolean {
  const names = target.split(/[\\/]/).filter(Boolean).map(comparableName);
  if (names.at(-1) === '.gitconfig') return true;
  return names.some((name, index) => {
    const rest = names.slice(index + 1);
    if (GIT_DIRECTORY_NAME.test(name)) return rest.length === 0 || isControlEntry(rest);
    return name === '.config' && rest[0] === 'git'
      && (rest[1] === undefined || rest[1] === 'config' || rest[1] === 'attributes');
  });
}

function entryExists(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
}

function hasGitLayout(directory: string, adding?: string): boolean {
  const has = (name: string): boolean => name === adding || entryExists(nodePath.join(directory, name));
  return has('HEAD') && (has('commondir') || (has('objects') && has('refs')));
}

function altersGitLayout(target: string): boolean {
  let child = nodePath.resolve(target);
  if (hasGitLayout(child)) return true;
  const entries: string[] = [];
  for (;;) {
    const directory = nodePath.dirname(child);
    if (directory === child) return false;
    entries.unshift(comparableName(nodePath.basename(child)));
    const adding = GIT_LAYOUT_ENTRIES.find((name) => name.toLowerCase() === entries[0]);
    if (isControlEntry(entries)) {
      if (hasGitLayout(directory, adding)) return true;
    } else if (adding && hasGitLayout(directory, adding) && !hasGitLayout(directory)) {
      return true;
    }
    child = directory;
  }
}

export function gitWriteNeedsConsent(target: string, evidence: 'host' | 'lexical'): boolean {
  if (isGitControlPath(target)) return true;
  return evidence === 'host'
    ? altersGitLayout(target)
    : comparableName(target.split(/[\\/]/).at(-1) ?? '') === 'head';
}

function readOptionalFile(path: string): string | null {
  const stats = statSync(path, { throwIfNoEntry: false });
  if (!stats) return null;
  if (!stats.isFile() || stats.size > MAX_GIT_CONFIG_BYTES) throw new Error('unverifiable git metadata');
  return readFileSync(path, 'utf8');
}

function findRepository(start: string): { gitDir: string; workTree: string } | null {
  let directory = start;
  for (;;) {
    const dotGit = nodePath.join(directory, '.git');
    const stats = statSync(dotGit, { throwIfNoEntry: false });
    if (stats?.isFile()) {
      const pointer = /^gitdir: ([^\r\n]+)/.exec(readOptionalFile(dotGit) ?? '');
      if (!pointer) throw new Error('unverifiable git metadata');
      return { gitDir: nodePath.resolve(directory, pointer[1]!), workTree: directory };
    }
    if (stats?.isDirectory() && hasGitLayout(dotGit)) return { gitDir: dotGit, workTree: directory };
    if (hasGitLayout(directory)) return { gitDir: directory, workTree: directory };
    const parent = nodePath.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

const INERT_GIT_SETTINGS = new RegExp(
  '^[ \\t]*(?:'
  + 'fsmonitor[ \\t]*=[ \\t]*(?:true|false|yes|no|on|off|0|1)'
  + '|(?:clean|smudge|process)[ \\t]*=[ \\t]*git-lfs (?:(?:clean|smudge)(?: --skip)? -- %f|filter-process(?: --skip)?)'
  + '|helper[ \\t]*=[ \\t]*[\\w.=-]*(?: [\\w.=-]+)*'
  + ')[ \\t]*$',
  'gim',
);
const PROGRAM_GIT_SETTING = new RegExp(
  '(?:^|[\\s\\]])(?:'
  + 'fsmonitor|external|command|textconv|clean|smudge|process|program|pager|whatchanged'
  + '|sshcommand|askpass|gitproxy|uploadpack|alternaterefscommand|helper|allow'
  + ')[ \\t]*=|\\[[ \\t]*(?:pager|include|includeif)\\b',
  'im',
);
const HOOKS_PATH_SETTING = /(?:^|[\s\]])hookspath[ \t]*=[ \t]*(.*)$/gim;
const WORK_TREE_SETTING = /(?:^|[\s\]])worktree[ \t]*=/im;

function configurationRunsPrograms(gitDir: string, workTree: string): boolean {
  const sharedPath = readOptionalFile(nodePath.join(gitDir, 'commondir'))?.trim();
  const commonDir = sharedPath ? nodePath.resolve(gitDir, sharedPath) : gitDir;
  const hookDirectories = [nodePath.join(commonDir, 'hooks')];
  for (const path of [nodePath.join(commonDir, 'config'), nodePath.join(gitDir, 'config.worktree')]) {
    const text = (readOptionalFile(path) ?? '').replace(/\r\n/g, '\n').replace(INERT_GIT_SETTINGS, '');
    if (PROGRAM_GIT_SETTING.test(text)) return true;
    for (const [, rawValue] of text.matchAll(HOOKS_PATH_SETTING)) {
      const value = rawValue!.trim();
      if (!/^[\p{L}\p{N}_ ./@+-]+$/u.test(value)) return true;
      if (!nodePath.isAbsolute(value) && WORK_TREE_SETTING.test(text)) return true;
      hookDirectories.push(nodePath.resolve(workTree, value));
    }
  }
  return hookDirectories.some((directory) =>
    ['post-index-change', 'post-index-change.exe'].some((name) => entryExists(nodePath.join(directory, name))));
}

export function repositoryRunningPrograms(cwd: string): string | null {
  let start: string;
  try {
    start = realpathSync(cwd);
  } catch {
    return null;
  }
  try {
    const repository = findRepository(start);
    return repository && configurationRunsPrograms(repository.gitDir, repository.workTree)
      ? repository.gitDir
      : null;
  } catch {
    return start;
  }
}
