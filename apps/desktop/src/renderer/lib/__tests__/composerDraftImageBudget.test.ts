import { afterEach, expect, it, vi } from 'vitest';
import { cancelPendingDraftAttachments, holdDraftInlineImages, removeRemoteOptimisticDraftFragment, trackPendingDraftAttachment, clearDraft, discardDraft, getDraft, plainTextToTiptapDoc, registerDraftFlush, saveDraft } from '../composerDraftStore';
import { buildUserMessageAttachmentPayload } from '../messageAttachmentPayload';
import type { AttachedFile } from '../fileTypes';

const keys = ['budget-first', 'budget-second', 'budget-third', 'budget-active', 'budget-text'];
const text = plainTextToTiptapDoc('keep this text');
const inline = 'YWFh'.repeat(1024 * 1024);
const url = 'cindy-media://blobs/' + '1'.repeat(64) + '.png';
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function saveImage(key: string, payload = inline) {
  const file: AttachedFile = { id: key, name: 'image.png', ext: '.png', path: 'clipboard://paste',
    mimeType: 'image/png', size: payload.length * 0.75, category: 'image', base64: payload };
  saveDraft(key, { text, attachments: [file] });
  return file;
}

function installCache(cacheImageFromBuffer: (params: { sessionId: string; buffer: Uint8Array }) => Promise<{ url: string }>) {
  vi.stubGlobal('window', { electronAPI: { cacheImageFromBuffer } });
}

afterEach(() => {
  for (const key of keys) clearDraft(key);
  vi.unstubAllGlobals();
});

it('spills the least recently accessed inactive image without changing text or send content', async () => {
  const writes: string[] = [];
  installCache(async ({ sessionId, buffer }) => {
    expect(Buffer.from(buffer).toString('base64')).toBe(inline);
    writes.push(sessionId);
    return { url };
  });
  const release = registerDraftFlush('budget-active', () => {});
  try {
    const active = saveImage('budget-active', inline.repeat(3));
    saveImage('budget-first');
    saveImage('budget-second');
    getDraft('budget-first');
    saveImage('budget-third');
    saveDraft('budget-text', { text, attachments: [] });
    await turn();
    expect(writes).toEqual(['budget-second']);
    expect(getDraft('budget-active')?.attachments[0]).toBe(active);
    const restored = getDraft('budget-second')!;
    expect(restored.text).toEqual(text);
    expect(restored.attachments[0]).not.toHaveProperty('base64');
    expect(buildUserMessageAttachmentPayload(restored.attachments).imageAttachments?.[0]).toMatchObject({ url });
    expect(getDraft('budget-text')).toEqual({ text, attachments: [] });
    clearDraft('budget-second');
    expect(getDraft('budget-second')).toBeUndefined();
  } finally { release(); }
});

it.each(['release', 'cancel'])('rechecks the budget on last %s after plugin registration during a disk write', async action => {
  const key = 'budget-first';
  let finish!: (cached: { url: string }) => void;
  const cache = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue({ url });
  installCache(cache);
  const file = saveImage(key, inline.repeat(3));
  await Promise.resolve();
  const first = trackPendingDraftAttachment(key);
  const last = trackPendingDraftAttachment(key);
  try {
    finish({ url });
    await turn();
    expect(getDraft(key)?.attachments[0] === file).toBe(true);
    first.release();
    await turn();
    expect(cache).toHaveBeenCalledTimes(1);
    if (action === 'cancel') cancelPendingDraftAttachments(key);
    else last.release();
    await turn();
    expect(cache).toHaveBeenCalledTimes(2);
    expect(getDraft(key)?.attachments[0]?.url).toBe(url);
  } finally { first.release(); last.release(); }
});

it('skips a permanently failing oldest image and continues the same drain', async () => {
  const writes: string[] = [];
  installCache(async ({ sessionId }) => {
    writes.push(sessionId);
    if (sessionId === 'budget-first') throw new Error('image rejected');
    return { url };
  });
  const failed = saveImage('budget-first', inline.repeat(3));
  saveImage('budget-second');
  await turn();
  expect(writes).toEqual(['budget-first', 'budget-second']);
  expect(getDraft('budget-first')?.attachments).toEqual([failed]);
  expect(getDraft('budget-second')?.attachments[0]).toMatchObject({ url, id: 'budget-second' });
});

it('retains the only copy on disk failure and retries on another change', async () => {
  const write = vi.fn().mockRejectedValueOnce(new Error('disk full')).mockResolvedValue({ url });
  installCache(write);
  const file = saveImage('budget-first', inline.repeat(3));
  await turn();
  expect(getDraft('budget-first')?.attachments[0]).toBe(file);
  expect(write).toHaveBeenCalledTimes(1);
  saveDraft('budget-text', { text, attachments: [] });
  await turn();
  expect(write).toHaveBeenCalledTimes(2);
  expect(getDraft('budget-first')?.attachments[0]?.url).toBe(url);
});

it.each(['reopen', 'discard', 'replace'])('ignores a stale disk completion after %s', async (action) => {
  let finish!: (result: { url: string }) => void;
  installCache(() => new Promise((resolve) => { finish = resolve; }));
  const file = saveImage('budget-first', inline.repeat(3));
  await Promise.resolve();
  const release = action === 'reopen' ? registerDraftFlush('budget-first', () => {}) : undefined;
  if (action === 'discard') discardDraft('budget-first');
  if (action === 'replace') saveDraft('budget-first', { text, attachments: [] });
  finish({ url });
  await turn();
  try {
    if (action === 'reopen') expect(getDraft('budget-first')?.attachments[0]).toBe(file);
    if (action === 'discard') expect(getDraft('budget-first')).toBeUndefined();
    if (action === 'replace') expect(getDraft('budget-first')).toEqual({ text, attachments: [] });
  } finally { clearDraft('budget-first'); release?.(); }
});

it('defers spilling while inline image holds are active and spills after the last release', async () => {
  const key = 'budget-first';
  const cache = vi.fn().mockResolvedValue({ url });
  installCache(cache);
  const first = holdDraftInlineImages(key);
  const second = holdDraftInlineImages(key);
  try {
    const file = saveImage(key, inline.repeat(3));
    await turn();
    expect(cache).not.toHaveBeenCalled();
    expect(getDraft(key)?.attachments[0]).toBe(file);
    first();
    first();
    await turn();
    expect(cache).not.toHaveBeenCalled();
    second();
    await turn();
    expect(cache).toHaveBeenCalledTimes(1);
    expect(getDraft(key)?.attachments[0]?.url).toBe(url);
  } finally {
    first();
    second();
  }
});

it('matches a spilled inline image in removeRemoteOptimisticDraftFragment only for the exact spilled url and metadata', async () => {
  const key = 'budget-first';
  const cache = vi.fn().mockResolvedValue({ url });
  installCache(cache);
  const file = saveImage(key, inline.repeat(3));
  await turn();
  const spilled = getDraft(key)?.attachments[0];
  expect(spilled?.url).toBe(url);
  expect(spilled?.base64).toBeUndefined();

  const removed = removeRemoteOptimisticDraftFragment(
    { text, attachments: [spilled!], browserComments: [] },
    { text, attachments: [file], browserComments: [] },
  );
  expect(removed.attachments).toEqual([]);

  const otherUrl = 'cindy-media://blobs/' + 'b'.repeat(64) + '.png';
  const replaced = { ...spilled!, url: otherUrl };
  expect(
    removeRemoteOptimisticDraftFragment(
      { text, attachments: [replaced], browserComments: [] },
      { text, attachments: [file], browserComments: [] },
    ).attachments,
  ).toEqual([replaced]);

  const edited = { ...spilled!, name: 'renamed.png' };
  expect(
    removeRemoteOptimisticDraftFragment(
      { text, attachments: [edited], browserComments: [] },
      { text, attachments: [file], browserComments: [] },
    ).attachments,
  ).toEqual([edited]);
});
