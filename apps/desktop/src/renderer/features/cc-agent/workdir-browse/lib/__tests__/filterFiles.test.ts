import { describe, expect, it } from 'vitest';

import { filterFiles } from '../filterFiles';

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

  it('ranks basenames before directory matches within the first hits up to the limit', () => {
    const files = ['报告/说明.md', '旧报告.txt', '报告.txt'];
    expect(filterFiles('报告', files, 2)).toEqual(['旧报告.txt', '报告/说明.md']);
    expect(filterFiles('  ', files)).toEqual([]);
  });
});
