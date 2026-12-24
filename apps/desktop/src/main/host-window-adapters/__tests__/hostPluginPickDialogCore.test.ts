import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createHostPluginPickDialog,
  isHostPluginPickDialogReply,
  isHostPluginPickDialogRequest,
} from '../hostPluginPickDialogCore.js';

interface Win { name: string; main: boolean }

function harness() {
  const owner = { ownerId: 'user-a', ownerGeneration: 3 };
  const main: Win = { name: 'main', main: true };
  const side: Win = { name: 'side', main: false };
  const docs = new Map<string, { window: Win; controller: AbortController }>([
    ['doc-main', { window: main, controller: new AbortController() }],
    ['doc-side', { window: side, controller: new AbortController() }],
  ]);
  const state = { owner: owner as typeof owner | null, boundary: false, pick: '/picked/dir' as string | null };
  const dialogs: Array<{ window: string; title: string; message: string; properties: string[]; settle(): void }> = [];
  const handle = createHostPluginPickDialog<Win>({
    readOwner: () => state.owner,
    isBoundaryPending: () => state.boundary,
    findDocumentWindow: id => {
      const doc = docs.get(id);
      return doc ? { window: doc.window, signal: doc.controller.signal } : undefined;
    },
    isMainWindow: win => win.main,
    dialogText: ({ fileAccess, lane }) => (lane === 'workspace'
      ? { title: 'Open workspace', message: 'Open a task for {{name}}' }
      : { title: 'Choose', message: fileAccess ? 'Let {{name}} read files' : 'Let {{name}} use a folder' }),
    showOpenDialog: (win, options) => new Promise(resolve => {
      dialogs.push({ window: win.name, ...options, settle: () => resolve(state.pick === null
        ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [state.pick] }) });
    }),
    realpath: async target => `/real${target}`,
  });
  const request = (extra: Record<string, unknown> = {}) => ({
    method: 'plugin.pickDialog', nonce: randomUUID(), documentId: 'doc-main', ownerId: 'user-a', ownerGeneration: 3,
    ghostName: 'Folder $& Tool', purpose: 'Pick the repo', fileAccess: false, ...extra,
  });
  const opened = async (count: number) => {
    for (let i = 0; i < 20 && dialogs.length < count; i++) await Promise.resolve();
    expect(dialogs).toHaveLength(count);
    return dialogs[count - 1]!;
  };
  return { handle, owner, state, docs, main, dialogs, request, opened };
}

describe('Host plugin directory picker on the original Desktop window', () => {
  it('opens one native folder dialog on the original main window and replies with the real path for that request', async () => {
    const h = harness();
    const raw = h.request();
    const reply = h.handle(raw, h.owner, new AbortController().signal);
    const dialog = await h.opened(1);
    expect(dialog).toMatchObject({ window: 'main', title: 'Choose', message: 'Let Folder $& Tool use a folder\nPick the repo',
      properties: ['openDirectory', 'createDirectory'] });
    dialog.settle();
    const result = await reply;
    expect(result).toEqual({ nonce: raw.nonce, ownerId: 'user-a', ownerGeneration: 3, documentId: 'doc-main',
      cancelled: false, directory: '/real/picked/dir' });
    expect(isHostPluginPickDialogReply(result)).toBe(true);

    await expect(h.handle(raw, h.owner, new AbortController().signal)).rejects.toThrow(/already used/);
    expect(h.dialogs).toHaveLength(1);
  });

  it('uses the file-access wording and reports a user cancel without a path', async () => {
    const h = harness();
    h.state.pick = null;
    const reply = h.handle(h.request({ fileAccess: true, purpose: null }), h.owner, new AbortController().signal);
    const dialog = await h.opened(1);
    expect(dialog.message).toBe('Let Folder $& Tool read files');
    dialog.settle();
    expect(await reply).toMatchObject({ cancelled: true, directory: null });
  });

  it('uses the workspace wording for a workspace request and never mixes it with file access', async () => {
    const h = harness();
    const reply = h.handle(h.request({ lane: 'workspace', purpose: 'Open the repo' }), h.owner, new AbortController().signal);
    const dialog = await h.opened(1);
    expect(dialog).toMatchObject({ title: 'Open workspace', message: 'Open a task for Folder $& Tool\nOpen the repo',
      properties: ['openDirectory', 'createDirectory'] });
    dialog.settle();
    expect(await reply).toMatchObject({ cancelled: false, directory: '/real/picked/dir' });
    await expect(h.handle(h.request({ lane: 'workspace', fileAccess: true }), h.owner, new AbortController().signal))
      .rejects.toThrow(/Invalid/);
    await expect(h.handle(h.request({ lane: 'files' }), h.owner, new AbortController().signal)).rejects.toThrow(/Invalid/);
    expect(h.dialogs).toHaveLength(1);
  });

  it('refuses a secondary or unknown window, a closed document, and a request for another account before any dialog', async () => {
    const h = harness();
    const signal = new AbortController().signal;
    await expect(h.handle(h.request({ documentId: 'doc-side' }), h.owner, signal)).rejects.toThrow(/unavailable/);
    await expect(h.handle(h.request({ documentId: 'doc-gone' }), h.owner, signal)).rejects.toThrow(/unavailable/);
    await expect(h.handle(h.request({ ownerGeneration: 2 }), h.owner, signal)).rejects.toThrow(/owner changed/);
    await expect(h.handle(h.request(), { ownerId: 'user-b', ownerGeneration: 3 }, signal)).rejects.toThrow(/owner changed/);
    h.state.boundary = true;
    await expect(h.handle(h.request(), h.owner, signal)).rejects.toThrow(/owner changed/);
    h.state.boundary = false;
    h.docs.get('doc-main')!.controller.abort();
    await expect(h.handle(h.request(), h.owner, signal)).rejects.toThrow(/unavailable/);
    await expect(h.handle({ ...h.request(), nonce: 'not-a-nonce' }, h.owner, signal)).rejects.toThrow(/Invalid/);
    expect(h.dialogs).toHaveLength(0);
  });

  it('keeps a single dialog open and refuses another request until the native dialog itself closes', async () => {
    const h = harness();
    const first = h.handle(h.request(), h.owner, new AbortController().signal);
    const dialog = await h.opened(1);
    await expect(h.handle(h.request(), h.owner, new AbortController().signal)).rejects.toThrow(/already open/);
    dialog.settle();
    await first;
    const next = h.handle(h.request(), h.owner, new AbortController().signal);
    (await h.opened(2)).settle();
    await expect(next).resolves.toMatchObject({ cancelled: false });
  });

  it('fails at once when the Host cancels, and drops the late choice the user makes in the still-open dialog', async () => {
    const h = harness();
    const controller = new AbortController();
    const pending = h.handle(h.request(), h.owner, controller.signal);
    const dialog = await h.opened(1);
    controller.abort(new Error('REQUEST_CANCELLED'));
    await expect(pending).rejects.toThrow(/REQUEST_CANCELLED/);
    await expect(h.handle(h.request(), h.owner, new AbortController().signal)).rejects.toThrow(/already open/);
    dialog.settle();
    await new Promise(resolve => setImmediate(resolve));
    const next = h.handle(h.request(), h.owner, new AbortController().signal);
    (await h.opened(2)).settle();
    await expect(next).resolves.toMatchObject({ cancelled: false });
  });

  it.each([
    ['the account switches', (h: ReturnType<typeof harness>) => { h.state.owner = { ownerId: 'user-b', ownerGeneration: 4 }; }, /owner changed/],
    ['the owner boundary starts', (h: ReturnType<typeof harness>) => { h.state.boundary = true; }, /owner changed/],
    ['the window stops being the main shell', (h: ReturnType<typeof harness>) => { h.main.main = false; }, /retired/],
    ['the document navigates away', (h: ReturnType<typeof harness>) => { h.docs.get('doc-main')!.controller.abort(); }, /aborted|retired/i],
  ])('discards the chosen folder when %s while the dialog is open', async (_label, change, error) => {
    const h = harness();
    const pending = h.handle(h.request(), h.owner, new AbortController().signal);
    const dialog = await h.opened(1);
    change(h);
    dialog.settle();
    await expect(pending).rejects.toThrow(error);
  });

  it('validates the request and reply shapes it trusts', () => {
    const h = harness();
    expect(isHostPluginPickDialogRequest(h.request())).toBe(true);
    for (const bad of [{ ghostName: '' }, { purpose: 'x'.repeat(201) }, { fileAccess: 'yes' }, { ownerGeneration: -1 }, { method: 'maintenance.chooseDirectory' }]) {
      expect(isHostPluginPickDialogRequest(h.request(bad))).toBe(false);
    }
    const base = { nonce: randomUUID(), ownerId: 'user-a', ownerGeneration: 3, documentId: 'doc-main' };
    expect(isHostPluginPickDialogReply({ ...base, cancelled: true, directory: null })).toBe(true);
    expect(isHostPluginPickDialogReply({ ...base, cancelled: true, directory: '/x' })).toBe(false);
    expect(isHostPluginPickDialogReply({ ...base, cancelled: false, directory: 'relative/dir' })).toBe(false);
    expect(isHostPluginPickDialogReply({ ...base, cancelled: false, directory: '/a\0b' })).toBe(false);
  });
});
