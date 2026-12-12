#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export const HOOK_MARKER = 'cindy-dco-signoff-hook';
export const HOOK_NAME = 'prepare-commit-msg';
export const HOOK_SOURCE_PATH = join('.githooks', HOOK_NAME);

export function readHookSource() {
  return readFileSync(join(REPO_ROOT, HOOK_SOURCE_PATH), 'utf8');
}

export function resolveHooksPathFrom(hooksPath, cwd) {
  return isAbsolute(hooksPath) ? hooksPath : resolve(cwd, hooksPath);
}

export function resolveHooksDir(cwd = process.cwd()) {
  const git = (args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  try {
    return git(['rev-parse', '--path-format=absolute', '--git-path', 'hooks']);
  } catch {
    return resolveHooksPathFrom(git(['rev-parse', '--git-path', 'hooks']), cwd);
  }
}

export function classifyHook(existingContent, expectedContent) {
  if (existingContent === null) return 'missing';
  const expected = expectedContent ?? readHookSource();
  if (existingContent === expected) return 'installed';
  return existingContent.includes(HOOK_MARKER) ? 'modified' : 'foreign';
}

export function readHook(hookPath) {
  try {
    return readFileSync(hookPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

export function isExecutable(hookPath) {
  try {
    return (statSync(hookPath).mode & 0o100) !== 0;
  } catch {
    return false;
  }
}

export function isSignOffHookInstalled(cwd = process.cwd()) {
  try {
    const hookPath = join(resolveHooksDir(cwd), HOOK_NAME);
    return classifyHook(readHook(hookPath)) !== 'missing';
  } catch {
    return true;
  }
}

function main() {
  const checkOnly = process.argv.includes('--check');
  const force = process.argv.includes('--force');
  const hooksDir = resolveHooksDir();
  const hookPath = join(hooksDir, HOOK_NAME);
  const source = readHookSource();
  const state = classifyHook(readHook(hookPath), source);

  if (checkOnly) {
    const executableNote =
      state === 'installed' && !isExecutable(hookPath) ? ', but NOT executable — Git will ignore it' : '';
    const label = {
      installed: `installed, matching ${HOOK_SOURCE_PATH}${executableNote}`,
      modified: "present but differs from this repo's version (older, or edited locally)",
      missing: 'not installed',
      foreign: 'a different prepare-commit-msg hook is present; not taken over',
    }[state];
    console.log(`DCO sign-off hook: ${label} (${hookPath})`);
    return;
  }

  if (state === 'installed') {
    if (!isExecutable(hookPath)) {
      chmodSync(hookPath, 0o755);
      console.log(`Restored the executable bit on ${hookPath}`);
      console.log('(Git silently ignores hooks that are not executable, so commits were unsigned.)');
      return;
    }
    console.log(`DCO sign-off hook already up to date: ${hookPath}`);
    return;
  }

  if (state === 'foreign') {
    console.error(`A ${HOOK_NAME} hook not managed by this repository already exists:`);
    console.error(`  ${hookPath}`);
    console.error(`Leaving it untouched. Either merge the logic from ${HOOK_SOURCE_PATH} into it`);
    console.error('— this installer will then keep its hands off that file, so you own keeping the');
    console.error('merged copy in sync — or use `git config core.hooksPath .githooks` instead.');
    process.exit(1);
  }

  if (state === 'modified' && !force) {
    console.error(`${hookPath} came from this repository but no longer matches ${HOOK_SOURCE_PATH}.`);
    console.error('It is either an older version of the hook, or a copy you have edited since.');
    console.error('Not overwriting it. Compare first, then decide:');
    console.error(`  git diff --no-index ${hookPath} ${join(REPO_ROOT, HOOK_SOURCE_PATH)}`);
    console.error('  node scripts/install-dco-hook.mjs --force   # overwrite with this repo\'s version');
    process.exit(1);
  }

  mkdirSync(hooksDir, { recursive: true });
  writeFileSync(hookPath, source, 'utf8');
  chmodSync(hookPath, 0o755);
  console.log(`${state === 'modified' ? 'Overwrote' : 'Installed'} DCO sign-off hook: ${hookPath}`);
  console.log(
    `Copied from ${HOOK_SOURCE_PATH}. git commit will now append Signed-off-by; ` +
      'delete the installed file to uninstall.'
  );
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  try {
    main();
  } catch (error) {
    console.error(String(error?.message ?? error));
    process.exit(1);
  }
}
