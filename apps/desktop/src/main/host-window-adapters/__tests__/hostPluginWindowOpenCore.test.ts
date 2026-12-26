import { describe, expect, it } from 'vitest';
import { createHostPluginWindowOpenRelay } from '../hostPluginWindowOpenCore.js';

interface Win { id: string; destroyed: boolean; trusted: boolean; main: boolean }

function relay() {
  const owner = { dataOwnerId: 'user-a', ownerGeneration: 3 };
  const stream = { id: 'stream-1', signal: new AbortController().signal, owner };
  const state = { stream: stream as typeof stream | undefined, owner: owner as typeof owner | null };
  const main: Win = { id: 'doc-main', destroyed: false, trusted: true, main: true };
  const side: Win = { id: 'doc-side', destroyed: false, trusted: true, main: false };
  const windows = [main, side];
  const sent: Array<{ window: string; channel: string; payload: unknown; ownerStamp: unknown }> = [];
  const receive = createHostPluginWindowOpenRelay<Win>({
    readStream: () => state.stream,
    readOwner: () => state.owner,
    findDocumentWindow: id => windows.find(win => win.id === id),
    isTrustedWindow: (win): win is Win => Boolean(win?.trusted),
    isWindowDestroyed: win => win.destroyed,
    isMainShellWindow: win => win.main,
    sendToWindow: (win, channel, payload, ownerStamp) => { sent.push({ window: win.id, channel, payload, ownerStamp }); },
  });
  const frame = (document: string, extra: Record<string, unknown> = {}) =>
    ({ instanceId: 'ask-demo', sessionId: 'session-1', document, streamId: 'stream-1', ownerStamp: owner, ...extra });
  return { receive, state, main, side, sent, frame, owner };
}

describe('Host plugin window opens on the Desktop relay', () => {
  it('sends each open only to the original main window, without the routing fields, and with the account stamp', () => {
    const r = relay();
    expect(r.receive('ghosts:task-view-open', r.frame('doc-main'))).toBe(true);
    expect(r.receive('ghosts:preview-open', r.frame('doc-main', { url: 'https://example.test/' }))).toBe(true);
    expect(r.receive('ghosts:schedule-draft', r.frame('doc-main', { requestId: 'draft-1' }))).toBe(true);
    expect(r.sent).toEqual([
      { window: 'doc-main', channel: 'ghosts:task-view-open', payload: { instanceId: 'ask-demo', sessionId: 'session-1' }, ownerStamp: r.owner },
      { window: 'doc-main', channel: 'ghosts:preview-open',
        payload: { instanceId: 'ask-demo', sessionId: 'session-1', url: 'https://example.test/' }, ownerStamp: r.owner },
      { window: 'doc-main', channel: 'ghosts:schedule-draft',
        payload: { instanceId: 'ask-demo', sessionId: 'session-1', requestId: 'draft-1' }, ownerStamp: r.owner },
    ]);
    expect(r.receive('ghosts:confirm-request', r.frame('doc-main'))).toBe(false);
  });

  it('drops an open for a secondary, missing, closed or untrusted window and never falls back to another window', () => {
    const r = relay();
    r.receive('ghosts:task-view-open', r.frame('doc-side'));
    r.receive('ghosts:task-view-open', r.frame('doc-gone'));
    r.receive('ghosts:task-view-open', r.frame(''));
    r.main.destroyed = true;
    r.receive('ghosts:task-view-open', r.frame('doc-main'));
    r.main.destroyed = false;
    r.main.trusted = false;
    r.receive('ghosts:task-view-open', r.frame('doc-main'));
    expect(r.sent).toEqual([]);
  });

  it('drops an open from another stream, another account, a retired stream or during an account switch', () => {
    const r = relay();
    expect(r.receive('ghosts:preview-open', r.frame('doc-main', { streamId: 'stream-2' }))).toBe(true);
    r.receive('ghosts:preview-open', r.frame('doc-main', { ownerStamp: { dataOwnerId: 'user-b', ownerGeneration: 3 } }));
    r.receive('ghosts:preview-open', r.frame('doc-main', { ownerStamp: { dataOwnerId: 'user-a', ownerGeneration: 2 } }));
    r.receive('ghosts:preview-open', null);
    r.state.owner = null;
    r.receive('ghosts:preview-open', r.frame('doc-main'));
    r.state.owner = r.owner;
    const retired = new AbortController();
    retired.abort();
    r.state.stream = { id: 'stream-1', signal: retired.signal, owner: r.owner };
    r.receive('ghosts:preview-open', r.frame('doc-main'));
    r.state.stream = undefined;
    r.receive('ghosts:preview-open', r.frame('doc-main'));
    expect(r.sent).toEqual([]);
  });
});
