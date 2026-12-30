import { describe, expect, it } from 'vitest';
import type { FileContent } from '../../hooks/useFileContent';
import { hasReaderDisplay } from '../readerContent';

const text = { kind: 'text' } as FileContent;

describe('hasReaderDisplay', () => {
  it.each(['README.md', 'notes.txt', 'src/main.ts', 'LICENSE'])('offers reading options for %s', (path) => {
    expect(hasReaderDisplay(path, text)).toBe(true);
  });

  it.each(['a.png', 'a.svg', 'a.pdf', 'a.csv', 'a.xlsx', 'a.mp4', 'a.drawio'])('hides them for %s', (path) => {
    expect(hasReaderDisplay(path, text)).toBe(false);
  });

  it('hides them until text is on screen', () => {
    expect(hasReaderDisplay(null, text)).toBe(false);
    expect(hasReaderDisplay('README.md', { kind: 'loading' } as FileContent)).toBe(false);
  });
});
