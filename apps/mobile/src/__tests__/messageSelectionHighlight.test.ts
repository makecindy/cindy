import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('mobile message text selection highlight', () => {
  it.each(['MessageRenderer.tsx', 'MarkdownSelectableText.tsx'])('never overrides the platform selection highlight in %s', async (file) => {
    const source = await readFile(resolve(process.cwd(), 'src/session', file), 'utf8');

    expect(source).not.toMatch(/selectionColor=/);
  });
});
