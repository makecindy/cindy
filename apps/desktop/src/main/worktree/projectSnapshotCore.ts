import { isReviewSensitiveCredentialPath } from '@cindy/maker-core';
import { GitExecError, gitExec } from './gitExec.js';

const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const maxBytes = 24 * 1024;
const maxReadItemBytes = 12 * 1024;
const maxFileBytes = 4 * 1024 * 1024;
type Item =
  | { sha: string; subject: string }
  | { path: string; status: string }
  | { branch: string }
  | { path: string; kind: 'file' | 'directory' }
  | { path: string; line: number; text: string; part?: number };

function safePath(value: string): boolean {
  if (Buffer.byteLength(value) > 2048 || /[\\:\p{Cc}\p{Cf}\uFFFD]/u.test(value)) return false;
  if (value.split('/').some(part => !part || /[. ]$/.test(part) || /^(?:\.git|git~1)$/i.test(part))) return false;
  return !isReviewSensitiveCredentialPath('/' + value);
}

function pageNumber(value: unknown, fallback: number, min: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) throw new Error('Invalid snapshot page');
  return value;
}

function* entries(output: string, directory: string) {
  for (const entry of output.split('\0')) {
    const match = /^(040000 tree|100(?:644|755) blob) ([a-f0-9]+)\t(.+)$/.exec(entry);
    if (!match || !sha.test(match[2])) continue;
    const path = directory ? directory + '/' + match[3] : match[3];
    if (safePath(path)) yield { path, oid: match[2], directory: match[1] === '040000 tree' };
  }
}

function sanitizeLine(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, ' ');
}

function snippet(text: string, match: number): string {
  const start = Math.max(0, match - 240);
  const end = start + 1024;
  return (start ? '…' : '') + sanitizeLine(text.slice(start, end)) + (end < text.length ? '…' : '');
}

function clampChunkEnd(value: string, start: number, end: number): number {
  const minEnd = start + ((value.codePointAt(start) ?? 0) > 0xffff ? 2 : 1);
  const clamped = Math.min(value.length, Math.max(minEnd, end));
  if (clamped >= value.length || clamped <= minEnd) return clamped;
  const last = value.charCodeAt(clamped - 1);
  const next = value.charCodeAt(clamped);
  return last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? clamped - 1 : clamped;
}

function* chunkLine(path: string, line: number, text: string): Generator<Item> {
  const clean = sanitizeLine(text);
  const whole: Item = { path, line, text: clean };
  if (Buffer.byteLength(JSON.stringify(whole)) <= maxReadItemBytes) {
    yield whole;
    return;
  }
  let pos = 0;
  let part = 1;
  while (pos < clean.length) {
    let end = clampChunkEnd(clean, pos, pos + maxReadItemBytes);
    let chunk = clean.slice(pos, end);
    let size = Buffer.byteLength(JSON.stringify({ path, line, part, text: chunk }));
    while (size > maxReadItemBytes && end > pos + 1) {
      const nextEnd = Math.floor(pos + (end - pos) * (maxReadItemBytes * 0.9 / size));
      const shrunk = clampChunkEnd(clean, pos, nextEnd < end ? nextEnd : end - 1);
      end = shrunk < end ? shrunk : Math.max(pos + 1, end - 1);
      chunk = clean.slice(pos, end);
      size = Buffer.byteLength(JSON.stringify({ path, line, part, text: chunk }));
    }
    yield { path, line, part: part++, text: chunk };
    pos = end;
  }
}

function* matchingLines(output: string, commit: string, query: string, scope: string): Generator<Item> {
  for (let from = 0; from < output.length;) {
    const separator = output.indexOf('\0', from);
    const body = output.indexOf('\0', separator + 1);
    const end = output.indexOf('\n', body + 1);
    if (separator < 0 || body < 0 || end < 0) throw new Error('Invalid snapshot match');
    const name = output.slice(from, separator);
    const line = Number(output.slice(separator + 1, body));
    const text = output.slice(body + 1, end);
    from = end + 1;
    if (!name.startsWith(commit + ':') || !Number.isSafeInteger(line) || line < 1 || text.includes('\0')) continue;
    const path = name.slice(commit.length + 1);
    const index = text.indexOf(query);
    if (index === -1 || !safePath(path) || (scope && path !== scope && !path.startsWith(scope + '/'))) continue;
    yield { path, line, text: snippet(text, index) };
  }
}

function* readLines(path: string, source: string): Generator<Item> {
  if (source.includes('\0') || source.includes('\uFFFD')) throw new Error('Snapshot file is not UTF-8 text');
  let line = 0;
  for (let start = 0; start < source.length;) {
    const end = source.indexOf('\n', start);
    const text = source.slice(start, end === -1 ? undefined : end).replace(/\r$/, '');
    yield* chunkLine(path, ++line, text);
    if (end === -1) break;
    start = end + 1;
  }
}

function* changes(output: string, projectSubdir?: string): Generator<Item> {
  const prefix = projectSubdir ? projectSubdir + '/' : '';
  const fields = output.split('\0');
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const header = /^:(\d{6}) (\d{6}) [a-f0-9]+ [a-f0-9]+ ([AMD])$/.exec(fields[i]);
    const repoPath = fields[i + 1];
    if (!header || !safePath(repoPath)) continue;
    if (prefix && !repoPath.startsWith(prefix)) continue;
    const path = prefix ? repoPath.slice(prefix.length) : repoPath;
    if (prefix && !safePath(path)) continue;
    if ([header[1], header[2]].every(mode => ['000000', '100644', '100755'].includes(mode))) {
      yield { path, status: header[3] };
    }
  }
}

export async function readProjectSnapshot(
  baseRepo: string, commit: string, operation: string, args: Record<string, unknown>,
  project?: { sourceBranch: string; projectSubdir?: string },
): Promise<string> {
  const search = operation === 'snapshot_search';
  const history = ['snapshot_log', 'snapshot_show', 'snapshot_branches'].includes(operation);
  const target = history && args.sha !== undefined ? args.sha : commit;
  if (typeof commit !== 'string' || !sha.test(commit) || typeof target !== 'string'
    || !sha.test(target) || target.length !== commit.length || (!history && !search && operation !== 'snapshot_list' && operation !== 'snapshot_read')
    || Object.keys(args).some(key => ![history ? 'sha' : 'path', 'limit', 'offset'].includes(key) && !(search && key === 'query'))) {
    throw new Error('Invalid project snapshot request');
  }
  const projectSubdir = project?.projectSubdir;
  const safeRepositoryPath = (value: string) => !projectSubdir || safePath(projectSubdir + '/' + value);
  const path = args.path === undefined || args.path === '.' ? '' : args.path;
  if (typeof path !== 'string' || (path && (!safePath(path) || !safeRepositoryPath(path))) || (!path && operation === 'snapshot_read')) {
    throw new Error('Invalid project snapshot path');
  }
  const limit = Math.min(200, pageNumber(args.limit, 80, 1));
  const offset = pageNumber(args.offset, 0, 0);
  const deadlineAtMs = performance.now() + 30_000;
  async function git(argv: string[], maxBuffer = 16 * 1024 * 1024): Promise<string> {
    try {
      return (await gitExec(['--literal-pathspecs', '--no-replace-objects', ...argv], baseRepo, {
        disableFsMonitor: true, disableAutoMaintenance: true, repairSafeDirectory: false, deadlineAtMs, maxBuffer,
        extraEnv: { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' },
      })).stdout;
    } catch (error) {
      if (argv[0] === 'grep' && error instanceof GitExecError && error.exitCode === 1 && !error.stderr) return '';
      throw new Error('Project snapshot unavailable or too large. Narrow the path or query.');
    }
  }
  if ((await git(['cat-file', '-t', commit])).trim() !== 'commit') throw new Error('Snapshot requires a commit');
  if (target !== commit) {
    if ((await git(['cat-file', '-t', target])).trim() !== 'commit') throw new Error('Snapshot requires a commit');
    await git(['merge-base', '--is-ancestor', target, commit]);
  }
  let root = commit;
  if (projectSubdir) {
    if (!safePath(projectSubdir)) throw new Error('Invalid project snapshot directory');
    const tree = await git(['ls-tree', '-z', commit, '--', projectSubdir]);
    const entry = [...entries(tree, '')].find(item => item.directory && item.path === projectSubdir);
    if (!entry) throw new Error('Snapshot project directory not found');
    root = entry.oid;
  }
  const context = project ? { sourceBranch: project.sourceBranch, projectSubdir: projectSubdir ?? '.', includesUncommittedChanges: false } : {};
  let result: Iterable<Item>;
  let skip = offset;
  if (operation === 'snapshot_log') {
    if (offset > 2_147_483_647) throw new Error('Invalid snapshot page');
    const log = await git(['log', '--no-patch', '--no-color', '--no-decorate', '--no-notes', '--no-show-signature',
      '--format=%H%x09%s', '--skip=' + offset, '--max-count=' + (limit + 1), target, '--']);
    skip = 0;
    result = (function* (): Generator<Item> {
      for (const line of log.split('\n')) {
        const oid = line.slice(0, commit.length);
        if (sha.test(oid) && line[commit.length] === '\t') yield { sha: oid, subject: snippet(line.slice(commit.length + 1), 0) };
      }
    })();
  } else if (operation === 'snapshot_show') {
    const [resolved, parent] = (await git(['rev-list', '--parents', '-n', '1', target])).trim().split(' ');
    if (resolved !== target || (parent !== undefined && (!sha.test(parent) || parent.length !== commit.length))) {
      throw new Error('Invalid snapshot parent');
    }
    const revisions = [target];
    if (parent !== undefined) {
      await git(['merge-base', '--is-ancestor', parent, target]);
      revisions.unshift(parent);
    }
    result = changes(await git(['diff-tree', '--root', '--no-commit-id', '-r', '--raw', '-z',
      '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', ...revisions, '--',
      ...(projectSubdir ? [projectSubdir] : [])]), projectSubdir);
  } else if (operation === 'snapshot_branches') {
    const refs = await git(['for-each-ref', '--format=%(refname:strip=2)', '--sort=refname', '--contains', target, 'refs/heads/']);
    result = (function* (): Generator<Item> {
      for (const branch of refs.split('\n')) if (safePath(branch)) yield { branch };
    })();
  } else if (operation === 'snapshot_list') {
    const tree = await git(['ls-tree', '-z', path ? root + ':' + path : root]);
    result = (function* (): Generator<Item> {
      for (const entry of entries(tree, path)) yield { path: entry.path, kind: entry.directory ? 'directory' : 'file' };
    })();
  } else if (operation === 'snapshot_read') {
    const tree = await git(['ls-tree', '-z', root, '--', path]);
    const file = [...entries(tree, '')].find(entry => entry.path === path && !entry.directory);
    if (!file) throw new Error('Snapshot file not found');
    result = readLines(path, await git(['cat-file', 'blob', file.oid], maxFileBytes));
  } else {
    const query = args.query;
    if (typeof query !== 'string' || !query.trim() || query.length > 512 || /[\r\n\0]/.test(query)) {
      throw new Error('Invalid project snapshot search');
    }
    result = matchingLines(await git(['grep', '--no-color', '--no-textconv', '--no-recurse-submodules',
      '--no-column', '--full-name', '-n', '-z', '-I', '-F', '-e', query, root, '--', ...(path ? [path] : [])]), root, query, path);
  }
  const items: Item[] = [];
  let seen = 0;
  let bytes = Buffer.byteLength(history ? target : path) + Buffer.byteLength(JSON.stringify(context)) + 256;
  let nextOffset: number | null = null;
  for (const item of result) {
    if ('path' in item && !safeRepositoryPath(item.path)) continue;
    if (seen++ < skip) continue;
    bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes > maxBytes || items.length >= limit) {
      nextOffset = offset + items.length;
      break;
    }
    items.push(item);
  }
  return JSON.stringify({ commit, ...context, ...(history ? { sha: target } : { path }), offset, items, nextOffset });
}
