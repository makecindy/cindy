import { describe, expect, it } from 'vitest';

import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { applyLocalAttachmentRefs, restoreSentAttachmentRefs } from '../localAttachmentRefs.js';

const CLOUD = 'cindy-oss-attach://saved';
const OTHER = 'cindy-oss-attach://not-downloaded';
const refs = new Map([[CLOUD, { url: 'xdt-image://task/report.pdf', absPath: '/data/report.pdf' }]]);
const file = (path: string, patch: object = {}) => ({
  id: path, name: 'report.pdf', path, ext: '.pdf', size: 4, category: 'pdf' as const, mimeType: 'application/pdf', ...patch,
});

function makeItem(patch: Partial<AgentInputQueuedMessage>): AgentInputQueuedMessage {
  return {
    clientId: 'q', text: 'read it', persistedContent: 'read it',
    chatMessage: { clientId: 'q', role: 'user', content: 'read it' },
    ...patch,
  } as AgentInputQueuedMessage;
}

describe('applyLocalAttachmentRefs', () => {
  it('updates the same item and leaves attachments without a saved copy alone', () => {
    const untouched = file(OTHER, { url: OTHER });
    const item = makeItem({
      files: [file(CLOUD, { url: CLOUD, base64: 'AA==' }), untouched],
      contextFiles: [file(CLOUD)],
      persistedContent: JSON.stringify({ text: 'read it', files: [{ name: 'a', path: CLOUD }, { name: 'b', path: OTHER }], note: 1 }),
      chatMessage: { clientId: 'q', role: 'user', content: 'read it',
        files: [{ name: 'a', path: CLOUD, url: CLOUD }, { name: 'b', path: OTHER }] },
    });
    applyLocalAttachmentRefs(item, refs);
    const local = { url: 'xdt-image://task/report.pdf', path: '/data/report.pdf' };
    expect(item.files).toEqual([{ ...file(CLOUD), ...local, base64: undefined }, untouched]);
    expect(item.files![0]!.pathOrigin).toBeUndefined();
    expect(item.contextFiles).toEqual([{ ...file(CLOUD), ...local, base64: undefined }]);
    expect(item.chatMessage.files).toEqual([{ name: 'a', ...local }, { name: 'b', path: OTHER }]);
    expect(JSON.parse(item.persistedContent)).toEqual({
      text: 'read it', files: [{ name: 'a', path: local.path }, { name: 'b', path: OTHER }], note: 1,
    });
  });

  it.each(['plain text', '[1]', 'null', '{"text":"no attachments"}'])('keeps saved content %s unchanged', (persistedContent) => {
    const item = makeItem({ persistedContent });
    applyLocalAttachmentRefs(item, refs);
    expect(item.persistedContent).toBe(persistedContent);
    expect(item).not.toHaveProperty('files');
    expect(item).not.toHaveProperty('contextFiles');
  });
});

describe('restoreSentAttachmentRefs', () => {
  it('follows a local copy that was saved again back to the ref it was sent with', () => {
    const item = makeItem({ files: [file(CLOUD, { url: CLOUD })] });
    applyLocalAttachmentRefs(item, refs);
    applyLocalAttachmentRefs(item, new Map([['/data/report.pdf', { url: 'xdt-image://task/again.pdf', absPath: '/data/again.pdf' }]]));
    expect(item.files![0]).toMatchObject({ path: '/data/again.pdf' });
    expect(restoreSentAttachmentRefs(item).files![0]).toMatchObject({ path: CLOUD, url: CLOUD });
    expect(item.files![0]).toMatchObject({ path: '/data/again.pdf' });
  });

  it('returns an item without local copies unchanged and ignores malformed records', () => {
    const plain = makeItem({ files: [file(OTHER)] });
    expect(restoreSentAttachmentRefs(plain)).toBe(plain);
    const malformed = makeItem({ files: [file(OTHER)], localizedAttachments: [null, { source: 1 }] as never });
    expect(restoreSentAttachmentRefs(malformed).files).toEqual(plain.files);
    expect(restoreSentAttachmentRefs({ localizedAttachments: 5 })).toEqual({});
  });
});
