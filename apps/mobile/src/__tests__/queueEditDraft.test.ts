import { describe, expect, it } from 'vitest';
import { textComposerDocument } from '@/session/composerDocument';
import { buildQueuedTextMessage, buildQueueRowPresentation, EMPTY_INPUT_PROJECTION } from '@/session/inputProjection';
import { buildPendingSendItems } from '@/session/pendingSendItems';
import { createQueueEditDraftScope } from '@/session/queueEditDraft';
import type { InputProjection, RemoteSession } from '@/session/types';

function fixture(draft = 'changed') {
  const owner = { accountKey: 'account', accountId: 'user', generation: 1 };
  const scope = createQueueEditDraftScope(owner, 'device', 'task');
  const item = buildQueuedTextMessage({ id: 'task' } as RemoteSession, 'original', new Date(), 'queued');
  const projection = { ...EMPTY_INPUT_PROJECTION, sessionId: 'task', pendingQueue: [item] };
  const target = scope.begin(item, textComposerDocument(item.text))!;
  target.suspend(textComposerDocument(draft));
  const rows = buildPendingSendItems({
    queue: [item], settling: [], outbox: [], editingClientId: null,
    hiddenClientIds: new Set(), sendingClientIds: new Set(), steeringClientIds: new Set(),
    presentationByClientId: new Map([[item.clientId, buildQueueRowPresentation({
      item, projection, originalIndex: 0, queueLength: 1,
    })]]),
  });
  return { owner, scope, item, projection, rows };
}

describe('queue edit drafts across task screens', () => {
  it('allows a cleared text field and isolates accounts, sign-ins, devices and tasks with the same message id', () => {
    const { owner, item, projection, rows } = fixture('');
    for (const other of [
      createQueueEditDraftScope({ ...owner, accountKey: 'other' }, 'device', 'task'),
      createQueueEditDraftScope({ ...owner, generation: 2 }, 'device', 'task'),
      createQueueEditDraftScope(owner, 'other-device', 'task'),
    ]) expect(other.take(projection, rows)).toBeUndefined();
    const otherTask = createQueueEditDraftScope(owner, 'device', 'other-task');
    expect(otherTask.take({ ...projection, sessionId: 'other-task' }, rows)).toBeUndefined();
    const reopened = createQueueEditDraftScope(owner, 'device', 'task');
    expect(reopened.take(EMPTY_INPUT_PROJECTION, [])).toBeUndefined();
    expect(reopened.take({ ...projection, queueEditLocks: [item.clientId] }, rows)).toBeUndefined();
    expect(reopened.take(projection, rows)).toEqual({ item, document: textComposerDocument('') });
    expect(reopened.take(projection, rows)).toBeUndefined();
  });

  it.each(['consumed', 'different message', 'changed text', 'changed metadata', 'sending', 'hidden', 'read-only'] as const)(
    'discards the copy if the original can no longer be edited (%s)', scenario => {
      const { scope, item, projection, rows } = fixture();
      const next: InputProjection = { ...projection };
      if (scenario === 'consumed') next.pendingQueue = [];
      if (scenario === 'different message') next.pendingQueue = [{ ...item, clientId: 'other' }];
      if (scenario === 'changed text') next.pendingQueue = [{ ...item, text: 'changed on computer' }];
      if (scenario === 'changed metadata') next.pendingQueue = [{ ...item, persistedContent: 'other content' }];
      if (scenario === 'sending') rows[0].phase = 'sending';
      if (scenario === 'hidden') rows.pop();
      if (scenario === 'read-only') rows[0].actions!.edit.disabled = true;
      expect(scope.take(next, rows)).toBeUndefined();
      expect(scope.take(projection, fixture().rows)).toBeUndefined();
    },
  );

  it('does not reopen unchanged text, rich documents or a previous edit after switching messages', () => {
    const { scope, item, projection, rows } = fixture('original');
    expect(scope.take(projection, rows)).toBeUndefined();
    const target = scope.begin(item, textComposerDocument(item.text))!;
    target.suspend({ version: 1, nodes: [{ type: 'quote', quote: { text: 'quoted' } }] });
    expect(scope.take(projection, rows)).toBeUndefined();
    target.suspend(textComposerDocument('changed'));
    scope.begin({ ...item, clientId: 'other' }, textComposerDocument('other'));
    expect(scope.take(projection, rows)).toBeUndefined();
  });
});
