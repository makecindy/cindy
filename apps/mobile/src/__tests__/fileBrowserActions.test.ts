import { expect, it, vi } from 'vitest';
import { readComposerDocumentDraftSync, saveComposerDraft } from '@/session/composerDraftStore';
import { mergePathIntoComposerDraft } from '@/session/fileBrowserActions';

vi.mock('@/session/remoteMediaDiskCache', () => ({ imageMimeFromUrl: vi.fn() }));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { setItem: vi.fn(async () => undefined) },
}));

it('can add a parent directory and a shorter file next to existing mentions', () => {
  const id = 'related-paths';
  mergePathIntoComposerDraft(id, 'src/app.tsx');
  expect(mergePathIntoComposerDraft(id, 'src', 'dir')).toBe('@src/app.tsx @src/ ');
  const draft = '@src/app.tsx @src/ @src/app.ts ';
  expect(mergePathIntoComposerDraft(id, 'src/app.ts')).toBe(draft);
  expect(mergePathIntoComposerDraft(id, 'src/', 'dir')).toBe(draft);
  expect(mergePathIntoComposerDraft(id, 'src/app.ts')).toBe(draft);
  expect(readComposerDocumentDraftSync(id)?.nodes.filter(node => node.type === 'mention'))
    .toMatchObject([{ kind: 'file' }, { kind: 'dir' }, { kind: 'file' }]);
});

it('recognizes whole quoted paths but not substrings in text drafts', () => {
  const id = 'text-draft';
  const text = 'user@example.org\n@"my notes.txt" here';
  saveComposerDraft(id, text);
  expect(mergePathIntoComposerDraft(id, 'my notes.txt')).toBe(text);
  expect(mergePathIntoComposerDraft(id, 'example.org')).toBe(text + ' @example.org ');
});
