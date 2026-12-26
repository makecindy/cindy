import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createHostPluginTaskFocus,
  isHostPluginTaskFocusReply,
  isHostPluginTaskFocusRequest,
} from '../hostPluginTaskFocusCore.js';

interface Win { name: string; main: boolean }

function harness() {
  const owner = { ownerId: 'user-a', ownerGeneration: 3 };
  const main: Win = { name: 'main', main: true };
  const side: Win = { name: 'side', main: false };
  const docs = new Map<string, { window: Win; controller: AbortController }>([
    ['doc-main', { window: main, controller: new AbortController() }],
    ['doc-side', { window: side, controller: new AbortController() }],
  ]);
  const state = { owner: owner as typeof owner | null, boundary: false };
  const opened: Array<{ window: string; sessionId: string }> = [];
  const handle = createHostPluginTaskFocus<Win>({
    readOwner: () => state.owner,
    isBoundaryPending: () => state.boundary,
    findDocumentWindow: id => {
      const doc = docs.get(id);
      return doc ? { window: doc.window, signal: doc.controller.signal } : undefined;
    },
    isMainWindow: win => win.main,
    openSession: (win, sessionId) => { opened.push({ window: win.name, sessionId }); },
  });
  const request = (extra: Record<string, unknown> = {}) => ({
    method: 'plugin.focusTask', nonce: randomUUID(), documentId: 'doc-main', ownerId: 'user-a', ownerGeneration: 3,
    sessionId: 'task-1', ...extra,
  });
  return { handle, owner, state, docs, main, opened, request };
}

describe('Host plugin task focus on the original Desktop window', () => {
  it('opens the task once in the original main window and replies for that request only', async () => {
    const h = harness();
    const raw = h.request();
    const reply = await h.handle(raw, h.owner, new AbortController().signal);
    expect(reply).toEqual({ nonce: raw.nonce, ownerId: 'user-a', ownerGeneration: 3, documentId: 'doc-main',
      sessionId: 'task-1', focused: true });
    expect(isHostPluginTaskFocusReply(reply)).toBe(true);
    expect(h.opened).toEqual([{ window: 'main', sessionId: 'task-1' }]);
    await expect(h.handle(raw, h.owner, new AbortController().signal)).rejects.toThrow(/already used/);
    expect(h.opened).toHaveLength(1);
  });

  it('refuses another window, account, boundary, closed document or cancelled call before navigating', async () => {
    const h = harness();
    const signal = new AbortController().signal;
    await expect(h.handle(h.request({ documentId: 'doc-side' }), h.owner, signal)).rejects.toThrow(/unavailable/);
    await expect(h.handle(h.request({ documentId: 'doc-gone' }), h.owner, signal)).rejects.toThrow(/unavailable/);
    await expect(h.handle(h.request({ ownerGeneration: 2 }), h.owner, signal)).rejects.toThrow(/owner changed/);
    await expect(h.handle(h.request(), { ownerId: 'user-b', ownerGeneration: 3 }, signal)).rejects.toThrow(/owner changed/);
    h.state.owner = { ownerId: 'user-a', ownerGeneration: 4 };
    await expect(h.handle(h.request(), h.owner, signal)).rejects.toThrow(/owner changed/);
    h.state.owner = h.owner;
    h.state.boundary = true;
    await expect(h.handle(h.request(), h.owner, signal)).rejects.toThrow(/owner changed/);
    h.state.boundary = false;
    const cancelled = new AbortController();
    cancelled.abort(new Error('REQUEST_CANCELLED'));
    await expect(h.handle(h.request(), h.owner, cancelled.signal)).rejects.toThrow(/REQUEST_CANCELLED/);
    h.docs.get('doc-main')!.controller.abort();
    await expect(h.handle(h.request(), h.owner, signal)).rejects.toThrow(/unavailable/);
    expect(h.opened).toEqual([]);
  });

  it('validates the request and reply shapes it trusts', () => {
    const h = harness();
    expect(isHostPluginTaskFocusRequest(h.request())).toBe(true);
    for (const bad of [{ sessionId: '' }, { sessionId: '../x y' }, { sessionId: 'x'.repeat(201) }, { nonce: 'n' },
      { ownerGeneration: -1 }, { method: 'plugin.pickDialog' }]) {
      expect(isHostPluginTaskFocusRequest(h.request(bad))).toBe(false);
    }
    const base = { nonce: randomUUID(), ownerId: 'user-a', ownerGeneration: 3, documentId: 'doc-main', sessionId: 'task-1' };
    expect(isHostPluginTaskFocusReply({ ...base, focused: true })).toBe(true);
    expect(isHostPluginTaskFocusReply({ ...base, focused: false })).toBe(false);
    expect(isHostPluginTaskFocusReply({ ...base, sessionId: 'a\0b', focused: true })).toBe(false);
  });
});
