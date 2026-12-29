import { describe, expect, it } from 'vitest';
import { deriveNavRailEntriesFromDbRows } from '../messageNavIndex';

const row = (clientId: string, content: unknown, createdAt: number) => ({
  clientId, role: 'user', content: JSON.stringify(content), agentMeta: null, sessionId: 's1', createdAt,
});

describe('message nav index attachment kind', () => {
  it('records whether an attachment-only prompt contains only images or includes files', () => {
    const entries = deriveNavRailEntriesFromDbRows([
      row('image', { text: '', images: [{ originalName: 'photo.png', url: 'https://example.test/photo.png', mimeType: 'image/png' }], files: [] }, 1000),
      row('file', { text: '', images: [], files: [{ name: 'notes.pdf', path: '/tmp/notes.pdf' }] }, 2000),
      row('mixed', { text: '', images: [{ originalName: 'photo.png', url: 'https://example.test/photo.png', mimeType: 'image/png' }], files: [{ name: 'notes.pdf', path: '/tmp/notes.pdf' }] }, 3000),
      row('unnamed-image', { text: '', images: [{ mediaId: 'img-1' }], files: [] }, 4000),
      row('with-text', { text: 'Look at this', images: [{ originalName: 'photo.png', url: 'https://example.test/photo.png', mimeType: 'image/png' }], files: [] }, 5000),
      row('array-image', [{ type: 'image', path: '/tmp/photo.png' }], 6000),
      row('array-file', [{ type: 'file', path: '/tmp/notes.pdf' }], 7000),
    ]);
    expect(entries.map(e => [e.id, e.preview, e.attachmentsOnly, e.attachmentKind])).toEqual([
      ['image', 'photo.png', undefined, 'image'],
      ['file', 'notes.pdf', undefined, 'file'],
      ['mixed', 'photo.png · notes.pdf', undefined, 'file'],
      ['unnamed-image', '', 1, 'image'],
      ['with-text', 'Look at this', undefined, undefined],
      ['array-image', 'photo.png', undefined, 'image'],
      ['array-file', 'notes.pdf', undefined, 'file'],
    ]);
  });
});
