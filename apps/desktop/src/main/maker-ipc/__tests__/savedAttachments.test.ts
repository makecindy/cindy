import { describe, expect, it } from 'vitest';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { applySavedAttachments, localizePersistedContent, localizeUserMessage, type SavedAttachments } from '../savedAttachments.js';

const image = { url: 'cindy-media://blobs/a.png', absPath: '/media/a.png' };
const gif = { url: 'xdt-image://task/b.gif', absPath: '/cache/b.gif' };
const saved: SavedAttachments = new Map([['remote://image', image], ['remote://gif', gif]]);

describe('saved attachment addresses', () => {
  it('replaces every copy of an address on a queued message and leaves the rest alone', () => {
    const localFile = { id: 'l', name: 'n.txt', path: '/work/n.txt', ext: '.txt', size: 1, category: 'text' };
    const queued = (id: string, ref: string, ext: string) =>
      ({ id, name: id, url: ref, path: ref, ext, size: 1, category: 'image', base64: 'aGk=' });
    const item = {
      clientId: 'c', text: 'hi',
      files: [queued('i', 'remote://image', '.png'), queued('g', 'remote://gif', '.gif'), localFile],
      contextFiles: [queued('x', 'remote://image', '.png')],
      persistedContent: JSON.stringify({ text: 'hi', images: [{ url: 'remote://image' }], files: [{ name: 'b', path: 'remote://gif' }] }),
      chatMessage: {
        clientId: 'c', role: 'user', content: 'hi',
        images: [{ url: 'remote://image', mimeType: 'image/png' }, { base64: 'aGk=', mimeType: 'image/png' }],
        files: [{ name: 'b', path: 'remote://gif', url: 'remote://gif' }, { name: 'o', path: 'remote://other' }],
        retryFiles: [queued('i', 'remote://image', '.png')],
      },
    } as unknown as AgentInputQueuedMessage;
    applySavedAttachments(item, saved);

    const localImage = { url: image.url, path: image.absPath, pathOrigin: 'desktop-host', requiredImage: true, base64: undefined };
    expect(item.files![0]).toMatchObject(localImage);
    expect(item.files![1]).toMatchObject({ url: gif.url, path: gif.absPath, base64: undefined });
    expect(item.files![1]).not.toHaveProperty('requiredImage');
    expect(item.files![2]).toBe(localFile);
    expect(item.contextFiles![0]).toMatchObject(localImage);
    expect(JSON.parse(item.persistedContent)).toEqual({ text: 'hi', images: [{ url: image.url }], files: [{ name: 'b', path: gif.absPath }] });
    expect(item.chatMessage).toMatchObject({
      images: [{ url: image.url, mimeType: 'image/png' }, { base64: 'aGk=', mimeType: 'image/png' }],
      files: [{ name: 'b', path: gif.absPath, url: gif.url }, { name: 'o', path: 'remote://other' }],
      retryFiles: [localImage],
    });
  });

  it.each(['plain text', '{ "a": 1 }', '[1]', '{ "images": [{ "url": "remote://other" }] }'])(
    'keeps history without a saved address byte for byte: %s', content => {
      expect(localizePersistedContent(content, saved)).toBe(content);
    });

  it('uses the managed address for image blocks and the file path for file blocks', () => {
    const message = { type: 'user', content: [
      { type: 'text', text: 'remote://image' },
      { type: 'image', path: 'remote://image', base64: 'aGk=' },
      { type: 'file', path: 'remote://gif' },
      { type: 'file', path: 'remote://other' },
    ] };
    expect(localizeUserMessage(message, saved)).toEqual({ type: 'user', content: [
      { type: 'text', text: 'remote://image' },
      { type: 'image', path: image.url, pathOrigin: 'desktop-host', requiredImage: true, base64: undefined },
      { type: 'file', path: gif.absPath, base64: undefined },
      { type: 'file', path: 'remote://other' },
    ] });
    expect(localizeUserMessage('hi', saved)).toBe('hi');
  });
});
