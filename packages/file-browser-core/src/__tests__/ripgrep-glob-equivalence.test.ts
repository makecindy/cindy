import { execFileSync, spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { listAllFiles } from '../listAllFiles.js';
import { readFile } from '../scanner.js';
import { RipgrepSearcher } from '../search/RipgrepSearcher.js';
import type { SearchEvent, SearchMatch } from '../search/types.js';
import { KNOWN_TEXT_FILENAMES, SUPPORTED_TEXT_EXTS } from '../textFileExts.js';

function resolveRealRg(): string | null {
  const exe = process.platform === 'win32' ? 'rg.exe' : 'rg';
  const bundled = path.resolve(
    import.meta.dirname,
    '../../../../apps/ripgrep-bin',
    `${process.platform}-${process.arch}`,
    exe,
  );
  for (const candidate of ['rg', bundled]) {
    if (spawnSync(candidate, ['--version'], { stdio: 'ignore', windowsHide: true }).status === 0) return candidate;
  }
  return null;
}

const REAL_RG = resolveRealRg();
const hasRealRg = REAL_RG !== null;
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
    stdout = execFileSync(REAL_RG!, args, { cwd: workdir, encoding: 'utf8', windowsHide: true });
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
  extra?: { excludeCaseInsensitive?: boolean; projectRootOnly?: boolean },
): Promise<{ hits: string[]; truncated: boolean; total: number; totalFiles: number }> {
  const searcher = new RipgrepSearcher({
    rgPath: REAL_RG!,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    projectRootOnly: extra?.projectRootOnly,
  });
  const matches: SearchMatch[] = [];
  return new Promise((resolve, reject) => {
    const searchId = searcher.start({
      query,
      workdir,
      caseSensitive,
      maxMatches,
      exclude,
      excludeCaseInsensitive: extra?.excludeCaseInsensitive,
    });
    searcher.on('event', (ev: SearchEvent) => {
      if (ev.searchId !== searchId) return;
      if (ev.type === 'match') matches.push(ev);
      else if (ev.type === 'end') {
        resolve({
          hits: matches.map((m) => `${m.relPath}:${m.lineNumber}`).sort(),
          truncated: ev.truncated,
          total: ev.totalMatches,
          totalFiles: ev.totalFiles,
        });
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

  it.skipIf(process.platform === 'win32' || !hasRealRg)('reads the exact POSIX name accepted before counting files', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-rg-literal-'));
    tempDirs.push(dir);
    const literal = 'docs\\report.txt';
    const nested = 'docs/report.txt';
    await fs.mkdir(path.join(dir, 'docs'));
    await fs.writeFile(path.join(dir, literal), 'literal');
    await fs.writeFile(path.join(dir, nested), 'nested');

    for (const [selected, content] of [[literal, 'literal'], [nested, 'nested']] as const) {
      const seen: string[] = [];
      const result = await listAllFiles({
        workdir: dir, rgPath: REAL_RG!, projectRootOnly: true, cap: 1,
        accepts: rel => {
          seen.push(rel);
          return rel === selected;
        },
      });
      expect(seen.sort()).toEqual([nested, literal]);
      expect(result).toMatchObject({ files: [selected], truncated: false });
      expect(await readFile(dir, result.files[0]!)).toMatchObject({ content, relPath: selected, resolvedPath: selected });
    }
  });

  it.skipIf(!hasRealRg)('neither returns nor counts matches in an excluded folder while keeping nearby siblings visible', async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-rg-exclude-')));
    tempDirs.push(dir);
    const trailingAscii = process.platform !== 'win32';
    const excluded = [
      'data [x]',
      ...(trailingAscii ? ['École '] : []),
      '私の　助手',
      'no\u00a0break',
      'end　',
      'one.json/a.json',
    ];
    const folders = [
      'data [x]/deep',
      'data (x)',
      'data 1x2',
      'open/Data [x]',
      ...(trailingAscii ? ['École ', 'École'] : []),
      '私の　助手',
      'no\u00a0break',
      'end　',
      'end',
      'one.json',
    ];
    for (const name of folders) {
      await fs.mkdir(path.join(dir, name), { recursive: true });
      await fs.writeFile(path.join(dir, name, 'a.json'), 'needle\n'.repeat(3));
    }
    const visibleFiles = [
      'data (x)/a.json',
      'data 1x2/a.json',
      'end/a.json',
      ...(trailingAscii ? ['École/a.json'] : []),
      'open/Data [x]/a.json',
    ].sort();
    const expectedHits = visibleFiles.flatMap((file) => [1, 2, 3].map((line) => `${file}:${line}`)).sort();

    const found = await runSearcherMatches(dir, 'needle', true, expectedHits.length, excluded);
    expect(found.hits).toEqual(expectedHits);
    expect(found.totalFiles).toBe(visibleFiles.length);
    expect(await runSearcherMatches(dir, 'needle', true, expectedHits.length + 1, excluded)).toMatchObject({
      total: expectedHits.length,
      totalFiles: visibleFiles.length,
      truncated: false,
    });
    const listed = await listAllFiles({ workdir: dir, rgPath: REAL_RG!, cap: visibleFiles.length, exclude: excluded });
    expect(listed.files.slice().sort()).toEqual(visibleFiles);
    expect(listed.truncated).toBe(false);

    const caseDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-rg-case-')));
    tempDirs.push(caseDir);
    await fs.mkdir(path.join(caseDir, 'Secret'), { recursive: true });
    await fs.writeFile(path.join(caseDir, 'Secret', 'a.json'), 'needle\n');
    const csListed = await listAllFiles({ workdir: caseDir, rgPath: REAL_RG!, exclude: ['secret'], excludeCaseInsensitive: false });
    expect(csListed.files).toEqual(['Secret/a.json']);
    const csSearch = await runSearcherMatches(caseDir, 'needle', true, 10, ['secret'], { excludeCaseInsensitive: false });
    expect(csSearch.hits).toEqual(['Secret/a.json:1']);
    const ciListed = await listAllFiles({ workdir: caseDir, rgPath: REAL_RG!, exclude: ['secret'], excludeCaseInsensitive: true });
    expect(ciListed.files).toEqual([]);
  });

  it.skipIf(!hasRealRg)('ignores RIPGREP_CONFIG_PATH --follow when projectRootOnly is true, while default preserves user config', async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-rg-cfg-')));
    const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-rg-out-')));
    const cfgDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-rg-rc-')));
    tempDirs.push(dir, outside, cfgDir);
    await fs.writeFile(path.join(dir, 'local.txt'), 'needle\n');
    await fs.writeFile(path.join(outside, 'secret.txt'), 'needle\n');
    await fs.symlink(outside, path.join(dir, 'link'), 'junction');
    const cfg = path.join(cfgDir, 'rg.conf');
    await fs.writeFile(cfg, '--follow\n');
    const prev = process.env.RIPGREP_CONFIG_PATH;
    process.env.RIPGREP_CONFIG_PATH = cfg;
    try {
      const isolatedFiles = await listAllFiles({ workdir: dir, rgPath: REAL_RG!, projectRootOnly: true });
      expect(isolatedFiles.files).toEqual(['local.txt']);
      const isolatedSearch = await runSearcherMatches(dir, 'needle', true, 10, undefined, { projectRootOnly: true });
      expect(isolatedSearch.hits).toEqual(['local.txt:1']);

      const localFiles = await listAllFiles({ workdir: dir, rgPath: REAL_RG! });
      expect(localFiles.files.slice().sort()).toEqual(['link/secret.txt', 'local.txt']);
      const localSearch = await runSearcherMatches(dir, 'needle', true, 10);
      expect(localSearch.hits).toEqual(['link/secret.txt:1', 'local.txt:1']);
    } finally {
      if (prev === undefined) delete process.env.RIPGREP_CONFIG_PATH;
      else process.env.RIPGREP_CONFIG_PATH = prev;
    }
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
