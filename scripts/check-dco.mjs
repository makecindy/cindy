#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { isSignOffHookInstalled } from './install-dco-hook.mjs';

const FIELD_SEP = '\u001f';
const RECORD_SEP = '\u001e';
const LOG_FORMAT = ['%H', '%P', '%an', '%ae', '%cn', '%ce', '%B'].join(FIELD_SEP) + RECORD_SEP;

const SIGN_OFF_LINE = /^Signed-off-by: (.*) <(.*)>\s*$/i;

const BOT_EMAILS = new Set(['noreply@github.com']);
const BOT_EMAIL_SUFFIX = '[bot]@users.noreply.github.com';

const DEFAULT_BASE_CANDIDATES = ['upstream/main', 'origin/main', 'main'];

const git = (args, options = {}) =>
  execFileSync('git', args, { encoding: 'utf8', ...options }).trim();

export function normalizeEmail(email) {
  return String(email ?? '').trim().toLowerCase();
}

export function normalizeName(name) {
  return String(name ?? '').trim().toLowerCase();
}

const ATEXT = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]";
const DOMAIN_LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?';
const EMAIL_LOCAL_PART = new RegExp(`^${ATEXT}+(?:\\.${ATEXT}+)*$`);
const EMAIL_DOMAIN = new RegExp(`^${DOMAIN_LABEL}(?:\\.${DOMAIN_LABEL})*\\.[A-Za-z]{2,}$`);
const MAX_TOTAL = 254;
const MAX_LOCAL_PART = 64;
const MAX_DOMAIN = 254;
const MAX_DOMAIN_LABEL = 63;

export function looksLikeEmail(email) {
  const value = String(email ?? '').trim();
  if (value.length > MAX_TOTAL) return false;
  const at = value.lastIndexOf('@');
  if (at <= 0 || at === value.length - 1) return false;

  const localPart = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (localPart.length > MAX_LOCAL_PART || domain.length > MAX_DOMAIN) return false;
  if (domain.split('.').some((label) => label.length > MAX_DOMAIN_LABEL)) return false;

  return EMAIL_LOCAL_PART.test(localPart) && EMAIL_DOMAIN.test(domain);
}

export function parseSignOffs(message) {
  const signOffs = [];
  for (const line of String(message ?? '').split(/\r?\n/)) {
    const match = SIGN_OFF_LINE.exec(line);
    if (match) signOffs.push({ name: match[1], email: match[2] });
  }
  return signOffs;
}

export function looksLikeBotAddress(email) {
  const normalizedEmail = normalizeEmail(email);
  return BOT_EMAILS.has(normalizedEmail) || normalizedEmail.endsWith(BOT_EMAIL_SUFFIX);
}

export function exemptReason(commit) {
  if (commit.parents.length > 1) return 'merge commit';
  return null;
}

export function validateCommit(commit) {
  const signOffs = parseSignOffs(commit.message);
  if (signOffs.length === 0) {
    return ['No Signed-off-by trailer.'];
  }

  const email = commit.authorEmail || commit.committerEmail;
  if (!looksLikeEmail(email)) {
    return [`${email} is not a valid email address.`];
  }

  const identities = [
    { name: normalizeName(commit.authorName), email: normalizeEmail(commit.authorEmail) },
    { name: normalizeName(commit.committerName), email: normalizeEmail(commit.committerEmail) },
  ];
  const matches = (signOff) =>
    identities.some(
      (identity) =>
        identity.name === String(signOff.name).toLowerCase() &&
        identity.email === String(signOff.email).toLowerCase()
    );
  if (signOffs.some(matches)) return [];

  const got = signOffs.map((signOff) => `"${signOff.name} <${signOff.email}>"`).join(', ');
  return [
    `Expected a sign-off from "${commit.authorName} <${commit.authorEmail}>" or ` +
      `"${commit.committerName} <${commit.committerEmail}>", got ${got}. ` +
      'The name and the address have to match one of them as a whole.',
  ];
}

export function validateCommits(commits) {
  const failures = [];
  const exempted = [];
  let checked = 0;

  for (const commit of commits) {
    const reason = exemptReason(commit);
    if (reason) {
      exempted.push({ commit, reason });
      continue;
    }
    checked += 1;
    const errors = validateCommit(commit);
    if (errors.length > 0) failures.push({ commit, errors });
  }

  return { failures, exempted, checked };
}

export function parseGitLog(stdout) {
  return String(stdout)
    .split(RECORD_SEP)
    .map((record) => record.replace(/^\r?\n/, ''))
    .filter((record) => record.trim() !== '')
    .map((record) => {
      const [sha, parents, authorName, authorEmail, committerName, committerEmail, message] =
        record.split(FIELD_SEP);
      return {
        sha: (sha ?? '').trim(),
        parents: (parents ?? '').trim() ? parents.trim().split(/\s+/) : [],
        authorName: authorName ?? '',
        authorEmail: authorEmail ?? '',
        committerName: committerName ?? '',
        committerEmail: committerEmail ?? '',
        message: message ?? '',
      };
    });
}

export function shortSha(sha) {
  return String(sha ?? '').slice(0, 8);
}

export function subjectOf(commit) {
  return String(commit.message ?? '').split(/\r?\n/, 1)[0].trim();
}

function readArg(name) {
  const index = process.argv.indexOf(name);
  return index !== -1 ? process.argv[index + 1] : undefined;
}

function revParse(ref) {
  try {
    return git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

function resolveRange() {
  const explicitBase = readArg('--base');
  const explicitHead = readArg('--head');
  const eventPath = process.env.GITHUB_EVENT_PATH;

  let base = explicitBase;
  let head = explicitHead ?? 'HEAD';

  if (!base && eventPath) {
    const event = JSON.parse(readFileSync(eventPath, 'utf8'));
    const pr = event.pull_request;
    if (!pr) throw new Error('Event payload has no pull_request; check the workflow trigger.');
    base = pr.base?.sha;
    head = explicitHead ?? pr.head?.sha ?? 'HEAD';
    if (!base) throw new Error('Event payload is missing pull_request.base.sha.');
  }

  if (!base) {
    base = DEFAULT_BASE_CANDIDATES.find((candidate) => revParse(candidate));
    if (!base) {
      throw new Error(
        `No default base ref found (${DEFAULT_BASE_CANDIDATES.join(' / ')}); pass --base <ref>.`
      );
    }
  }

  const baseSha = revParse(base);
  if (!baseSha) throw new Error(`Cannot resolve base ref: ${base} (fetch it first if missing).`);
  const headSha = revParse(head);
  if (!headSha) throw new Error(`Cannot resolve head ref: ${head}.`);

  let start = baseSha;
  try {
    start = git(['merge-base', baseSha, headSha]);
  } catch {
  }

  return { start, head: headSha, baseRef: base };
}

function reportFailures({ failures, start }) {
  const plural = failures.length === 1 ? 'commit' : 'commits';
  console.error(`DCO check failed: ${failures.length} ${plural} without a valid Signed-off-by.\n`);
  for (const { commit, errors } of failures) {
    console.error(`- ${shortSha(commit.sha)} ${subjectOf(commit)}`);
    for (const error of errors) console.error(`  ${error}`);
    if (looksLikeBotAddress(commit.authorEmail)) {
      console.error('  This looks like a bot address. Bot commits are exempt on the pull request,');
      console.error('  where the DCO App can check the GitHub account type — this check cannot,');
      console.error('  so it reports them rather than trusting a forgeable address.');
    }
  }
  console.error('\nHow to fix, on your pull request branch:');
  console.error('  most recent commit only:  git commit --amend -s --no-edit');
  console.error(`  several commits:          git rebase --signoff ${start}`);
  console.error('  then update the PR:       git push --force-with-lease');
  console.error('\nTo stop forgetting, commit with `git commit -s`, or install the hook shipped');
  console.error('with this repository once: `pnpm dco:install-hook` (.githooks/prepare-commit-msg).');
  console.error('The DCO file at the repository root states what the sign-off certifies;');
  console.error('CONTRIBUTING.en.md explains the requirement in full.');
}

function main() {
  const { start, head, baseRef } = resolveRange();
  const stdout = execFileSync('git', ['log', `--format=${LOG_FORMAT}`, `${start}..${head}`], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const commits = parseGitLog(stdout);

  if (commits.length === 0) {
    console.log(`No new commits in ${shortSha(start)}..${shortSha(head)}; nothing to check.`);
    return;
  }

  const { failures, exempted, checked } = validateCommits(commits);
  if (failures.length > 0) {
    reportFailures({ failures, start });
    process.exit(1);
  }

  const exemptNote = exempted.length > 0 ? `, ${exempted.length} exempt (merge commits)` : '';
  console.log(
    `DCO check passed: ${checked} ${checked === 1 ? 'commit' : 'commits'} signed off${exemptNote} ` +
      `— range ${shortSha(start)}..${shortSha(head)} (base ${baseRef}).`
  );

  if (!process.env.GITHUB_EVENT_PATH && !isSignOffHookInstalled()) {
    console.log('Tip: `pnpm dco:install-hook` signs off local commits automatically.');
  }
}

const isDirectRun =
  process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  try {
    main();
  } catch (error) {
    console.error(String(error?.message ?? error));
    process.exit(1);
  }
}
