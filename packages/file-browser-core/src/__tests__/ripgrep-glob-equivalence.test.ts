import { execFileSync, spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { listAllFiles } from '../listAllFiles.js';
import { RipgrepSearcher } from '../search/RipgrepSearcher.js';
import type { SearchEvent, SearchMatch } from '../search/types.js';
import { KNOWN_TEXT_FILENAMES, SUPPORTED_TEXT_EXTS } from '../textFileExts.js';

const hasRealRg = spawnSync('rg', ['--version'], { stdio: 'ignore', windowsHide: true }).status === 0;
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })),
  );
});

function runLegacyRgMatches(workdir: string, query: string, caseSensitive: boolean): string[] {
  const legacyGlobArgs: string[] = [];
  for (const ext of SUPPORTED_TEXT_EXTS) legacyGlobArgs.push('--iglob', `*${ext}`);
  for (const name of KNOWN_TEXT_FILENAMES) legacyGlobArgs.push('--iglob', name);
  const args = [
    '--json',
    '-F',
    '--max-count=200',
    '--hidden',
    ...legacyGlobArgs,
    ...(caseSensitive ? [] : ['-i']),
    '--',
    query,
    workdir,
  ];
  let stdout = '';
  try {
    stdout = execFileSync('rg', args, { cwd: workdir, encoding: 'utf8', windowsHide: true });
  } catch (err) {
    const execErr = err as { status?: number; stdout?: string };
    if (execErr.status !== 1) throw err;
    stdout = execErr.stdout ?? '';
  }
  const hits: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    const parsed = JSON.parse(line) as { type: string; data?: { path?: { text?: string }; line_number?: number } };
    if (parsed.type === 'match' && parsed.data?.path?.text && parsed.data.line_number) {
      const rel = path.relative(workdir, parsed.data.path.text).split(path.sep).join('/');
      hits.push(`${rel}:${parsed.data.line_number}`);
    }
  }
  return hits.sort();
}

function runSearcherMatches(
  workdir: string,
  query: string,
  caseSensitive: boolean,
  maxMatches = 1000,
  exclude?: string[],
): Promise<{ hits: string[]; truncated: boolean; total: number }> {
  const searcher = new RipgrepSearcher({
    rgPath: 'rg',
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  const matches: SearchMatch[] = [];
  return new Promise((resolve, reject) => {
    const searchId = searcher.start({ query, workdir, caseSensitive, maxMatches, exclude });
    searcher.on('event', (ev: SearchEvent) => {
      if (ev.searchId !== searchId) return;
      if (ev.type === 'match') matches.push(ev);
      else if (ev.type === 'end') {
        resolve({ hits: matches.map((m) => `${m.relPath}:${m.lineNumber}`).sort(), truncated: ev.truncated, total: ev.totalMatches });
      } else if (ev.type === 'error') reject(new Error(ev.message));
    });
  });
}

describe('RipgrepSearcher brace glob real rg equivalence', () => {
  it.skipIf(!hasRealRg)('returns matching lines beyond 200 in one file up to the requested limit', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-rg-limit-'));
    tempDirs.push(dir);
    await fs.writeFile(path.join(dir, 'many.ts'), 'needle\n'.repeat(230));

    const matches = await runSearcherMatches(dir, 'needle', true);
    expect(matches.truncated).toBe(false);
    expect(matches.hits).toHaveLength(230);
    expect(matches.hits).toContain('many.ts:230');

    const limited = await runSearcherMatches(dir, 'needle', true, 200);
    expect(limited.hits).toHaveLength(200);
    expect(limited.truncated).toBe(true);
  });

  it.skipIf(!hasRealRg)('neither returns nor counts matches in an excluded folder', async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-rg-exclude-')));
    tempDirs.push(dir);
    const excluded = ['data [x]', 'École ', '私の　助手', 'no\u00a0break', 'end　', 'one.json/a.json'];
    for (const name of ['Data [x]/deep', 'open/Data [x]', 'École ', '私の　助手', 'no\u00a0break', 'end　', 'one.json']) {
      await fs.mkdir(path.join(dir, name), { recursive: true });
      await fs.writeFile(path.join(dir, name, 'a.json'), 'needle\n'.repeat(3));
    }
    const found = await runSearcherMatches(dir, 'needle', true, 3, excluded);
    expect(found.hits).toEqual([1, 2, 3].map((line) => `open/Data [x]/a.json:${line}`));
    expect(await runSearcherMatches(dir, 'needle', true, 4, excluded)).toMatchObject({ total: 3, truncated: false });
    expect(await listAllFiles({ workdir: dir, rgPath: 'rg', cap: 1, exclude: excluded })).toMatchObject({ files: ['open/Data [x]/a.json'], truncated: false });
  });

  it.skipIf(!hasRealRg)('matches the exact same files as individual --iglob arguments across extensions, dotfiles, compound exts, and filenames', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-rg-brace-eq-'));
    tempDirs.push(dir);
    await fs.mkdir(path.join(dir, 'nested'), { recursive: true });
    const needle = 'BRACE_GLOB_EQUIVALENCE_NEEDLE';
    const fixtures: Array<[string, string]> = [
      ['flow.mmd', `graph LR; A-->${needle}\n`],
      ['graph.Mermaid', `graph LR; A-->${needle}\n`],
      ['code.ts', `const a = "${needle}";\n`],
      ['UPPER.TXT', `line ${needle}\n`],
      ['nested/Readme.Md', `# ${needle}\n`],
      ['app.csproj.user', `<Setting>${needle}</Setting>\n`],
      ['UPPER.CSPROJ.USER', `<Setting>${needle}</Setting>\n`],
      ['.env.local', `TOKEN=${needle}\n`],
      ['.gitignore', `# ${needle}\n`],
      ['custom.gitignore', `# ${needle}\n`],
      ['.node-version', `${needle}\n`],
      ['Dockerfile', `RUN echo ${needle}\n`],
      ['nested/MAKEFILE', `all: # ${needle}\n`],
      ['CMakeLists', `# ${needle}\n`],
      ['ignored.nupkg', `${needle}\n`],
      ['ignored.unknownext', `${needle}\n`],
      ['ignored.png', `${needle}\n`],
    ];
    await Promise.all(fixtures.map(([rel, content]) => fs.writeFile(path.join(dir, rel), content, 'utf8')));

    const expected = [
      '.env.local:1',
      '.gitignore:1',
      '.node-version:1',
      'CMakeLists:1',
      'Dockerfile:1',
      'UPPER.CSPROJ.USER:1',
      'UPPER.TXT:1',
      'app.csproj.user:1',
      'code.ts:1',
      'custom.gitignore:1',
      'flow.mmd:1',
      'graph.Mermaid:1',
      'nested/MAKEFILE:1',
      'nested/Readme.Md:1',
    ];

    const { hits: actualCaseSensitive } = await runSearcherMatches(dir, needle, true);
    const legacyCaseSensitive = runLegacyRgMatches(dir, needle, true);
    expect(actualCaseSensitive).toEqual(expected);
    expect(actualCaseSensitive).toEqual(legacyCaseSensitive);

    const { hits: actualCaseInsensitive } = await runSearcherMatches(dir, needle.toLowerCase(), false);
    const legacyCaseInsensitive = runLegacyRgMatches(dir, needle.toLowerCase(), false);
    expect(actualCaseInsensitive).toEqual(expected);
    expect(actualCaseInsensitive).toEqual(legacyCaseInsensitive);
  });
});
