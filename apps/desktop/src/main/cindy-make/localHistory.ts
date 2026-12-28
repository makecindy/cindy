import os from 'node:os';
import path from 'node:path';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { snapshotContent, PERSONAL_UPSTREAM_REF, type ContentGit } from './sourceContent.js';

export const MAKE_GIT_IDENTITY = [
  '-c',
  'user.name=Cindy Make',
  '-c',
  'user.email=cindy-make@localhost.invalid',
  '-c',
  'commit.gpgSign=false',
  '-c',
  'core.editor=true',
];
const CONFLICT_MARKER_CHECK_CONFIG = [
  '-c',
  'core.whitespace=-blank-at-eol,-blank-at-eof,-space-before-tab,-indent-with-non-tab,-tab-in-indent,cr-at-eol',
];
const WHITESPACE_DIFF_CHECK_ERRORS = new Set([
  'trailing whitespace',
  'space before tab in indent',
  'indent with spaces',
  'tab in indent',
]);

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

async function readChangedPaths(
  git: ContentGit,
  cwd: string,
  before: string,
  after: string,
  output: string,
): Promise<Set<string> | undefined> {
  await git(
    [
      '-c',
      'diff.relative=false',
      'diff',
      '--name-only',
      '-z',
      '--no-renames',
      '--no-ext-diff',
      '--no-textconv',
      `--output=${output}`,
      before,
      after,
      '--',
    ],
    cwd,
  );
  const raw = await readFile(output, 'utf8').catch(() => '');
  if (!raw || !raw.endsWith('\0')) return undefined;
  const changed = new Set<string>();
  for (const filePath of raw.slice(0, -1).split('\0')) {
    if (!filePath || hasControlCharacter(filePath)) return undefined;
    changed.add(filePath);
  }
  return changed;
}

function isWhitespaceOnlyDiffCheckOutput(raw: string, changedPaths: ReadonlySet<string>): boolean {
  if (!raw || !raw.endsWith('\n') || changedPaths.size === 0) return false;
  const lines = raw.slice(0, -1).split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const rawHeader = lines[index];
    const header = rawHeader.endsWith('\r') ? rawHeader.slice(0, -1) : rawHeader;
    const match = /^(.+):(\d+): (.+)$/.exec(header);
    if (!match || !changedPaths.has(match[1])) return false;
    const message = match[3];
    if (message === 'new blank line at EOF.') continue;
    if (!message.endsWith('.')) return false;
    const kinds = message.slice(0, -1).split(', ');
    if (kinds.length === 0 || !kinds.every((kind) => WHITESPACE_DIFF_CHECK_ERRORS.has(kind)))
      return false;
    const preview = lines[index + 1];
    if (preview === undefined || !preview.startsWith('+')) return false;
    index += 1;
  }
  return true;
}

export async function assertNoConflictMarkers(
  git: ContentGit,
  cwd: string,
  before: string,
  after: string,
): Promise<void> {
  const args = [
    '-c',
    'diff.relative=false',
    ...CONFLICT_MARKER_CHECK_CONFIG,
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    '--color=never',
    '--check',
  ];
  try {
    await git([...args, before, after, '--'], cwd);
  } catch (error) {
    if ((error as { exitCode?: number })?.exitCode !== 2) throw error;
    const temporary = await mkdtemp(path.join(os.tmpdir(), 'cindy-make-check-'));
    try {
      const changedPaths = await readChangedPaths(
        git,
        cwd,
        before,
        after,
        path.join(temporary, 'changed-paths.txt'),
      );
      if (!changedPaths) throw error;
      const output = path.join(temporary, 'diff-check.txt');
      try {
        await git([...args, `--output=${output}`, before, after, '--'], cwd);
      } catch (rerunError) {
        if ((rerunError as { exitCode?: number })?.exitCode !== 2) throw rerunError;
        const raw = await readFile(output, 'utf8').catch(() => '');
        if (isWhitespaceOnlyDiffCheckOutput(raw, changedPaths)) return;
        throw rerunError;
      }
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
}
export const historyError = (code: 'dirty' | 'baselineChanged' | 'gitFailed') =>
  Object.assign(new Error(code), { code });
const HASH = /^[0-9a-f]{40,64}$/i;
export async function gitOperationExists(
  git: ContentGit,
  cwd: string,
  name: string,
): Promise<boolean> {
  const file = (await git(['rev-parse', '--path-format=absolute', '--git-path', name], cwd)).trim();
  try {
    await lstat(path.resolve(cwd, file));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
export async function assertNoGitOperation(
  git: ContentGit,
  cwd: string,
  allowMerge = false,
): Promise<void> {
  for (const name of [
    'rebase-merge',
    'rebase-apply',
    'CHERRY_PICK_HEAD',
    ...(allowMerge ? [] : ['MERGE_HEAD']),
  ])
    if (await gitOperationExists(git, cwd, name)) throw historyError('dirty');
  if ((await git(['ls-files', '--unmerged'], cwd)).trim()) throw historyError('dirty');
}
export async function backupLocalHistory(
  git: ContentGit,
  cwd: string,
  id = randomUUID(),
): Promise<{ head: string; tree: string }> {
  const head = (await git(['rev-parse', 'HEAD'], cwd)).trim();
  const tree = await snapshotContent(git, cwd);
  const index = (await git(['write-tree'], cwd)).trim();
  if (![head, tree, index].every((value) => HASH.test(value))) throw historyError('gitFailed');
  const root = 'refs/cindy-make/history-backups/' + id;
  await git(['update-ref', root + '/head', head], cwd);
  await git(['update-ref', root + '/files', tree], cwd);
  await git(['update-ref', root + '/index', index], cwd);
  return { head, tree };
}
export async function commitLocalFiles(
  git: ContentGit,
  cwd: string,
  message: string,
  allowMerge = false,
  expectedTree?: string,
): Promise<{ commit: string; tree: string }> {
  await assertNoGitOperation(git, cwd, allowMerge);
  const tree = await snapshotContent(git, cwd);
  if (expectedTree !== undefined && tree !== expectedTree) throw historyError('baselineChanged');
  const before = (await git(['rev-parse', 'HEAD^{tree}'], cwd)).trim();
  const merging = allowMerge && (await gitOperationExists(git, cwd, 'MERGE_HEAD'));
  if (tree !== before || merging) {
    await backupLocalHistory(git, cwd);
    await assertNoConflictMarkers(git, cwd, before, tree);
    await git(['add', '--all', '--', '.'], cwd);
    if (
      (await git(['write-tree'], cwd)).trim() !== tree ||
      (await snapshotContent(git, cwd)) !== tree
    )
      throw historyError('baselineChanged');
    await git(
      [
        ...MAKE_GIT_IDENTITY,
        'commit',
        '--signoff',
        '--author=Cindy Make <cindy-make@localhost.invalid>',
        '-m',
        message,
      ],
      cwd,
    );
  }
  const commit = (await git(['rev-parse', 'HEAD'], cwd)).trim();
  if (
    !HASH.test(commit) ||
    (await git(['rev-parse', 'HEAD^{tree}'], cwd)).trim() !== tree ||
    (await snapshotContent(git, cwd)) !== tree
  )
    throw historyError('baselineChanged');
  return { commit, tree };
}
async function diffTreeEntries(
  git: ContentGit,
  cwd: string,
  before: string,
  after: string,
  output: string,
): Promise<Map<string, { before: string; after: string }> | undefined> {
  await git(
    [
      'diff',
      '--raw',
      '-z',
      '--no-renames',
      '--no-abbrev',
      '--no-ext-diff',
      '--no-textconv',
      `--output=${output}`,
      before,
      after,
      '--',
    ],
    cwd,
  );
  const raw = await readFile(output, 'utf8');
  const entries = new Map<string, { before: string; after: string }>();
  if (!raw) return entries;
  const tokens = raw.split('\0');
  if (tokens.at(-1) !== '' || tokens.length % 2 !== 1) return undefined;
  for (let index = 0; index + 1 < tokens.length; index += 2) {
    const meta = tokens[index];
    const filePath = tokens[index + 1];
    if (!meta.startsWith(':') || !filePath) return undefined;
    const parts = meta.slice(1).split(' ');
    if (parts.length < 5) return undefined;
    entries.set(filePath, {
      before: `${parts[0]}:${parts[2]}`,
      after: `${parts[1]}:${parts[3]}`,
    });
  }
  return entries;
}

type RecordedUpstreamClassification = 'adopt' | 'rewind' | 'ambiguous';

async function classifyRecordedUpstreamWorkingTree(
  git: ContentGit,
  source: string,
  base: string,
  recorded: string,
  head: string,
  diskTree: string,
): Promise<RecordedUpstreamClassification> {
  const baseTree = (await git(['rev-parse', base + '^{tree}'], source)).trim();
  const recordedTree = (await git(['rev-parse', recorded + '^{tree}'], source)).trim();
  const headTree = (await git(['rev-parse', head + '^{tree}'], source)).trim();
  if (![baseTree, recordedTree, headTree].every((value) => HASH.test(value))) return 'ambiguous';
  if (baseTree === recordedTree) return 'rewind';
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'cindy-make-history-diff-'));
  try {
    const official = await diffTreeEntries(
      git,
      source,
      baseTree,
      recordedTree,
      path.join(temporary, 'official.diff'),
    );
    const personal = await diffTreeEntries(
      git,
      source,
      baseTree,
      headTree,
      path.join(temporary, 'personal.diff'),
    );
    const working =
      diskTree === headTree
        ? new Map<string, { before: string; after: string }>()
        : await diffTreeEntries(
            git,
            source,
            headTree,
            diskTree,
            path.join(temporary, 'working.diff'),
          );
    if (!official || !personal || !working || official.size === 0) return 'ambiguous';
    let matchedOfficial = 0;
    let divergedOfficial = 0;
    for (const [filePath, officialChange] of official) {
      const headChange = personal.get(filePath);
      const diskChange = working.get(filePath);
      const headEntry = headChange ? headChange.after : officialChange.before;
      const diskEntry = diskChange ? diskChange.after : headEntry;
      if (diskEntry === officialChange.after) {
        matchedOfficial += 1;
      } else if (diskEntry !== headEntry) {
        divergedOfficial += 1;
      }
    }
    if (matchedOfficial > 0) return 'adopt';
    if (divergedOfficial === 0) return 'rewind';
    return 'ambiguous';
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function commitPersonalFiles(
  git: ContentGit,
  source: string,
  options: { adoptRecordedUpstream?: boolean } = {},
): Promise<{ commit: string; tree: string }> {
  await assertNoGitOperation(git, source);
  const recorded = (
    await git(['rev-parse', '--verify', PERSONAL_UPSTREAM_REF + '^{commit}'], source).catch(
      (error) => {
        if ((error as { exitCode?: number }).exitCode === 128) return '';
        throw error;
      },
    )
  ).trim();
  const head = (await git(['rev-parse', 'HEAD'], source)).trim();
  if (recorded && recorded !== head) {
    let basedOnRecorded = true;
    try {
      await git(['merge-base', '--is-ancestor', recorded, head], source);
    } catch (error) {
      if ((error as { exitCode?: number }).exitCode !== 1) throw error;
      basedOnRecorded = false;
    }
    if (!basedOnRecorded) {
      const mergeBase = (
        await git(['merge-base', head, recorded], source).catch((error) => {
          if ((error as { exitCode?: number }).exitCode === 1) return '';
          throw error;
        })
      ).trim();
      const diskTree = options.adoptRecordedUpstream ? '' : await snapshotContent(git, source);
      const classification: RecordedUpstreamClassification =
        options.adoptRecordedUpstream === true
          ? 'adopt'
          : HASH.test(mergeBase)
            ? await classifyRecordedUpstreamWorkingTree(
                git,
                source,
                mergeBase,
                recorded,
                head,
                diskTree,
              )
            : 'ambiguous';
      if (classification === 'adopt') {
        const saved = await backupLocalHistory(git, source);
        if (saved.head !== head || (!options.adoptRecordedUpstream && saved.tree !== diskTree))
          throw historyError('baselineChanged');
        await git(['reset', '--mixed', recorded], source);
        if ((await snapshotContent(git, source)) !== saved.tree)
          throw historyError('baselineChanged');
      } else if (classification === 'rewind') {
        await git(['update-ref', PERSONAL_UPSTREAM_REF, mergeBase, recorded], source);
      } else {
        throw historyError('baselineChanged');
      }
    }
  }
  return commitLocalFiles(git, source, 'Cindy Make: preserve personal changes');
}
