import { describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  i18n: {
    resolvedLanguage: 'en',
    language: 'en',
    t: (key: string) => key,
  },
}));

import { buildFileBrowserGridItems } from '@/session/fileBrowserGrid';

const entry = (size: number) => [{
  name: 'archive.zip',
  relPath: 'archive.zip',
  type: 'file' as const,
  size,
  mtimeMs: 0,
}];

describe('mobile file browser grid meta label', () => {
  it('uses the shared byte formatter so the list matches the preview', () => {
    expect(buildFileBrowserGridItems(entry(1024 * 1024 - 1), 'name', 0)[0].metaLabel).toBe('1.0 MB');
    expect(buildFileBrowserGridItems(entry(18700), 'name', 0)[0].metaLabel).toBe('18.3 KB');
    expect(buildFileBrowserGridItems(entry(1024), 'name', 0)[0].metaLabel).toBe('1.0 KB');
  });
});
