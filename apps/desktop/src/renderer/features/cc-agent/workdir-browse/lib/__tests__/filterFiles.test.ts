import { describe, expect, it } from 'vitest';

import { FILTER_RESULT_LIMIT, createFileFilter, filterFiles } from '../filterFiles';

describe('filterFiles', () => {
  it.each([
    { form: 'NFD', indexed: 'cafe\u0301', query: 'CAFÉ' },
    { form: 'NFC', indexed: 'café', query: 'CAFE\u0301' },
  ])('matches $form file and directory names without changing returned paths', ({ indexed, query }) => {
    const inDirectory = `资料 (${indexed})/简报.txt`;
    const inName = `文档/简报 (${indexed}).TXT`;
    const plain = '文档/简报 (cafe).TXT';
    const files = [inDirectory, plain, inName];

    expect(filterFiles(` ${query} `, files)).toEqual([inName, inDirectory]);
    expect(filterFiles(`简报 (${query}).txt`, files)).toEqual([inName]);
    expect(filterFiles('cafe', files)).toEqual([plain]);
  });

  it('ranks basenames before directory matches before applying the limit', () => {
    const files = ['报告/说明.md', '旧报告.txt', '报告.txt'];
    expect(filterFiles('报告', files.slice(0, 2), 2)).toEqual(['旧报告.txt', '报告/说明.md']);
    expect(filterFiles('报告', files, 2)).toEqual(['旧报告.txt', '报告.txt']);
    expect(filterFiles('报告', files)).toEqual(['旧报告.txt', '报告.txt', '报告/说明.md']);
    expect(filterFiles('  ', files)).toEqual([]);
  });

  it('keeps a later filename match when directory matches fill the result limit', () => {
    const directoryMatches = Array.from({ length: FILTER_RESULT_LIMIT }, (_, i) => `报告/${i}.txt`);
    const results = filterFiles('报告', [...directoryMatches, '总结/报告.md']);

    expect(results).toHaveLength(FILTER_RESULT_LIMIT);
    expect(results).toEqual(['总结/报告.md', ...directoryMatches.slice(0, -1)]);
  });

  it('preserves the order within each group and fills remaining slots with path matches', () => {
    const files = ['docs/z.txt', 'src/Docs.md', 'docs/a.txt', 'notes.txt', 'DOCS.txt'];
    expect(filterFiles(' Docs ', files, 3)).toEqual(['src/Docs.md', 'DOCS.txt', 'docs/z.txt']);
    expect(filterFiles('docs', files, 2)).toEqual(['src/Docs.md', 'DOCS.txt']);
    expect(filterFiles('docs/a', files)).toEqual(['docs/a.txt']);
    expect(filterFiles('docs/', files, 1)).toEqual(['docs/z.txt']);
    expect(filterFiles('docs', files, 0)).toEqual([]);
  });
});

describe('createFileFilter', () => {
  it('reuses one snapshot across a changing query without changing NFC, rank, or limit', () => {
    const files = ['cafe\u0301/review.md', 'src/Café.md', 'café/reference.md', 'cafe/notes.md'];
    const read = createFileFilter(files);

    expect(read('CAFE\u0301', 2)).toEqual(['src/Café.md', 'cafe\u0301/review.md']);
    expect(read('café/re', 2)).toEqual(['cafe\u0301/review.md', 'café/reference.md']);
    expect(read('cafe/', 1)).toEqual(['cafe/notes.md']);
    expect(read('')).toEqual([]);
    expect(read('src/café', 1)).toEqual(['src/Café.md']);
  });

  it('visits later paths after an early result limit and uses refreshed paths even at the same index', () => {
    const files = ['log.txt', 'log.txt.bak', 'core/Cafe\u0301.md'];
    const read = createFileFilter(files);

    expect(read('log', 1)).toEqual(['log.txt']);
    expect(read('café')).toEqual(['core/Cafe\u0301.md']);

    const refreshed = ['other.txt', 'src/café.md', 'core/README.md'];
    const readRefreshed = createFileFilter(refreshed);
    expect(readRefreshed('log')).toEqual([]);
    expect(readRefreshed('café')).toEqual(['src/café.md']);
    expect(read('café')).toEqual(['core/Cafe\u0301.md']);
  });
});
