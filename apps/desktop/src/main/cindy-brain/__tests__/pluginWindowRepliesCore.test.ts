import { expect, it, vi } from 'vitest';
import {
  acquireDocumentPanelSlot, createPluginWindowReplies, releaseDocumentPanelSlot, resolvePluginWindowReply,
} from '../pluginWindowRepliesCore.js';

it.each([
  ['forge', 'forge-oidc-install:resolve-confirm'], ['form', 'ghosts:form:resolve'], ['picker', 'ghosts:model-picker:resolve'],
] as const)('%s replies stay on the original document and request', async (kind, channel) => {
  const replies = createPluginWindowReplies();
  let current = true;
  let waiting = true;
  const settle = vi.fn(() => { const hadRequest = waiting; waiting = false; return hadRequest; });
  const old = {}, next = {};
  const target = (document: object) => ({ document, replies, forge: settle, form: settle,
    picker: async () => ({ handled: settle(), accepted: true }) });
  replies.issue(old, kind, 'request', () => current, 90000);
  const answer = { requestId: 'request', confirmed: true };
  expect((await resolvePluginWindowReply(channel, answer, target(next))).handled).toBe(false);
  current = false;
  expect((await resolvePluginWindowReply(channel, answer, target(old))).handled).toBe(false);
  expect(settle).not.toHaveBeenCalled();
  replies.issue(next, kind, 'next', () => true, 90000);
  const fresh = { ...answer, requestId: 'next' };
  expect((await resolvePluginWindowReply(channel, fresh, target(next))).handled).toBe(true);
  expect((await resolvePluginWindowReply(channel, fresh, target(next))).handled).toBe(false);
});

it('releases only the queued grant of the closing document', async () => {
  const queued = Promise.withResolvers<{ acquired: boolean; token: string }>();
  let document = 1;
  const release = vi.fn();
  const result = acquireDocumentPanelSlot(() => document === 1, () => queued.promise, release);
  document++;
  queued.resolve({ acquired: true, token: 'old' });
  expect(await result).toEqual({ acquired: false, token: null });
  expect(release.mock.calls).toEqual([['old']]);
  expect(releaseDocumentPanelSlot(() => false, () => { throw new Error('released next'); })).toEqual({ released: false });
});
