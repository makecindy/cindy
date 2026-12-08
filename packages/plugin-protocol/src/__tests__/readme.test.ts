import { describe, expect, it } from 'vitest';

import {
  collectGhostReadmeImagePaths,
  inlineGhostReadmeReferenceImages,
  resolveGhostReadmeAssetPath,
} from '../readme.js';

describe('resolveGhostReadmeAssetPath', () => {
  it.each<[string, string, string | null]>([
    ['README.md', 'assets/shot.png', 'assets/shot.png'],
    ['docs/README.md', './shot.webp', 'docs/shot.webp'],
    ['docs/README.md', '../assets/shot.png', 'assets/shot.png'],
    ['docs/README.md', 'img%2Fshot.png', 'docs/img/shot.png'],
    ['README.md', '../outside.png', null],
    ['README.md', 'https://example.com/a.png', null],
    ['README.md', '//example.com/a.png', null],
    ['README.md', 'data:image/png;base64,AAAA', null],
    ['README.md', '/abs/a.png', null],
    ['README.md', 'a.png?x=1', null],
    ['README.md', 'icon.svg', null],
    ['README.md', 'my shot.png', null],
  ])('%s + %s', (readmePath, src, expected) => {
    expect(resolveGhostReadmeAssetPath(readmePath, src)).toBe(expected);
  });

  it('collects only real markdown images, including reference style', () => {
    const markdown = [
      '![a](assets/a.png) ![b](https://cdn.example.com/b.png)',
      '<img src="./assets/html.jpg">',
      '`![inline](assets/code.png)`',
      '```md',
      '![fenced](assets/fenced.png)',
      '```',
      '![ref][shot] ![short] ![dup](assets/a.png)',
      '',
      '[shot]: assets/shot.webp "title"',
      '[short]: <assets/short.gif>',
    ].join('\n');
    expect(collectGhostReadmeImagePaths(markdown, 'README.md')).toEqual([
      'assets/a.png',
      'assets/shot.webp',
      'assets/short.gif',
    ]);
  });

  it('scans pathological bodies in linear time', () => {
    const started = Date.now();
    expect(collectGhostReadmeImagePaths('!['.repeat(65536), 'README.md')).toEqual([]);
    expect(collectGhostReadmeImagePaths('![a]('.repeat(26000), 'README.md')).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('rewrites reference images to inline form for the phone', () => {
    const markdown = [
      '![ref][shot] ![short] ![none][missing]',
      '`![code][shot]`',
      '```',
      '[shot]: assets/in-code.png',
      '```',
      '',
      '[shot]: assets/shot.webp',
      '[short]: assets/short.gif',
    ].join('\n');
    expect(inlineGhostReadmeReferenceImages(markdown)).toBe(
      [
        '![ref](assets/shot.webp) ![short](assets/short.gif) ![none][missing]',
        '`![code][shot]`',
        '```',
        '[shot]: assets/in-code.png',
        '```',
        '',
      ].join('\n'),
    );
  });
});
