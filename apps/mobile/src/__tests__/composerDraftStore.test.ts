import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableOutboxRecord } from '@/session/durableOutbox';

const store = vi.hoisted(() => new Map<string, string>());

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => store.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      store.delete(key);
    }),
    getAllKeys: vi.fn(async () => [...store.keys()]),
    multiGet: vi.fn(async (keys: readonly string[]) =>
      keys.map((key): [string, string | null] => [key, store.get(key) ?? null])),
    multiSet: vi.fn(async (entries: readonly [string, string][]) => {
      for (const [key, value] of entries) store.set(key, value);
    }),
    multiRemove: vi.fn(async (keys: readonly string[]) => {
      for (const key of keys) store.delete(key);
    }),
  },
}));

describe('composerDraftStore', () => {
  it('keeps a newer clear on disk when cold hydration has already read an older draft', async () => {
    const {
      __testing, composerDraftEditedAt, flushComposerDraftWrites, readComposerDocumentDraft, readComposerDraft,
      saveComposerDocumentDraft, saveComposerDraft,
    } = await import('@/session/composerDraftStore');
    const { composerDocumentProjectedText, composerDocumentsEqual, textComposerDocument } = await import('@/session/composerDocument');
    const sessionId = 'recovery-clear-while-reading-sync';
    const documentKey = __testing.documentStorageKeyForSession(sessionId);
    const textKey = __testing.storageKeyForSession(sessionId);
    store.set(documentKey, JSON.stringify({
      ...textComposerDocument('older B'), draftEditedAt: 100, pendingSend: { clientId: 'committed-A' },
    }));
    store.set(textKey, 'older B');
    const initial = textComposerDocument('');
    const composerDocumentRef = { current: initial };
    const applyComposerDocument = (document: typeof initial, options?: { persist?: boolean; preserveEditedAt?: boolean }) => {
      composerDocumentRef.current = document;
      if (options?.persist !== false) {
        saveComposerDocumentDraft(sessionId, document, options);
        saveComposerDraft(sessionId, composerDocumentProjectedText(document));
      }
    };

    const syncReadStarted = Promise.withResolvers<void>();
    const syncRead = Promise.withResolvers<void>();
    const hydrationFinished = Promise.withResolvers<void>();
    const preserveRecoveredLocalDraft = vi.fn();
    const page = readFileSync('app/sessions/[sessionId].tsx', 'utf8');
    const effectStart = page.lastIndexOf('  useEffect(() => {', page.indexOf('const key = activeComposerDraftScopeKey;'));
    const effectEnd = page.indexOf('}, [activeComposerDraftScopeKey,', effectStart);
    const effect = ts.transpileModule(`(${page.slice(effectStart, effectEnd)} });`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const cleanup = runInNewContext(effect, {
      useEffect: (hydrate: () => () => void) => hydrate(),
      activeComposerDraftScopeKey: sessionId,
      appliedRouteDraftRef: { current: null },
      getMobileAuthOwner: () => ({}),
      isMobileAuthOwnerCurrent: () => true,
      setComposerDraftHydrated: (hydrated: boolean) => { if (hydrated) hydrationFinished.resolve(); },
      sessionId, deviceId: 'mac', routeDraft: undefined, applyComposerDocument, composerDocumentRef,
      readImmediateComposerDraftScope: () => ({ document: initial, quotes: [] }),
      getQuotes: () => [], clearQuotes: () => {}, hydrateQuotes: async () => {},
      resolveOrderedQuoteDraft: () => undefined,
      reconcileMobileOutboxDrafts: async () => undefined,
      t: (key: string) => key,
      readComposerDraft, readComposerDocumentDraft, composerDraftEditedAt, composerDocumentsEqual,
      composerDocumentProjectedText, preserveRecoveredLocalDraft, flushComposerDraftWrites,
      readSyncedComposerDraft: () => { syncReadStarted.resolve(); return syncRead.promise; },
      setError: (message: string) => hydrationFinished.reject(new Error(message)),
    }) as () => void;

    await syncReadStarted.promise;
    const now = vi.spyOn(Date, 'now').mockReturnValue(200);
    try {
      applyComposerDocument(textComposerDocument('new edit'));
      now.mockReturnValue(300);
      applyComposerDocument(textComposerDocument(''));
      await flushComposerDraftWrites(sessionId);
      syncRead.resolve();
      await hydrationFinished.promise;
      await flushComposerDraftWrites(sessionId);
      expect(store.get(documentKey)).toBeUndefined();
      expect(store.get(textKey)).toBeUndefined();
      expect(composerDocumentRef.current).toEqual(initial);
      expect(preserveRecoveredLocalDraft).toHaveBeenCalledExactlyOnceWith('mac', sessionId, '', undefined, 300);
    } finally {
      cleanup();
      now.mockRestore();
    }
  });

  it.each(['both', 'text-only', 'new-draft'] as const)('reconciles a committed send after a crash with %s remaining', async (state) => {
    const { __testing, reconcileCommittedComposerDraft, readComposerDraft, readComposerDocumentDraft } = await import('@/session/composerDraftStore');
    const { textComposerDocument, emptyComposerDocument } = await import('@/session/composerDocument');
    const before = textComposerDocument('already sent');
    const after = emptyComposerDocument();
    store.set(__testing.storageKeyForSession('s1'), state === 'new-draft' ? 'later edit' : 'already sent');
    if (state !== 'text-only') store.set(__testing.documentStorageKeyForSession('s1'), JSON.stringify(state === 'new-draft' ? textComposerDocument('later edit') : before));
    await reconcileCommittedComposerDraft('s1', { before, after }, () => {});
    expect(await readComposerDraft('s1')).toBe(state === 'new-draft' ? 'later edit' : null);
    expect(await readComposerDocumentDraft('s1')).toEqual(state === 'new-draft' ? textComposerDocument('later edit') : state === 'text-only' ? null : after);
  });
  it('propagates draft handoff storage failure and retries the unmodified disk proof', async () => {
    const { __testing, reconcileCommittedComposerDraft } = await import('@/session/composerDraftStore');
    const { textComposerDocument, emptyComposerDocument } = await import('@/session/composerDocument');
    const storage = (await import('@react-native-async-storage/async-storage')).default;
    const before = textComposerDocument('sent');
    store.set(__testing.documentStorageKeyForSession('s1'), JSON.stringify(before));
    store.set(__testing.storageKeyForSession('s1'), 'sent');
    vi.mocked(storage.multiSet).mockRejectedValueOnce(new Error('disk busy'));
    await expect(reconcileCommittedComposerDraft('s1', { before, after: emptyComposerDocument() }, () => {})).rejects.toThrow('disk busy');
    await reconcileCommittedComposerDraft('s1', { before, after: emptyComposerDocument() }, () => {});
    expect(store.get(__testing.storageKeyForSession('s1'))).toBe('');
  });
  it('keeps a second draft with identical text after reconciling the committed first send', async () => {
    const { __testing, reconcileCommittedComposerDraft, readComposerDocumentDraft } = await import('@/session/composerDraftStore');
    const { textComposerDocument, emptyComposerDocument } = await import('@/session/composerDocument');
    const before = textComposerDocument('same message');
    store.set(__testing.documentStorageKeyForSession('s1'), JSON.stringify({
      ...before, pendingSend: { clientId: 'first-send', before },
    }));

    await reconcileCommittedComposerDraft('s1', { before, after: emptyComposerDocument() }, () => {}, 'first-send');
    expect(await readComposerDocumentDraft('s1')).toEqual(before);
    expect(JSON.parse(store.get(__testing.documentStorageKeyForSession('s1'))!)).toMatchObject({
      pendingSend: { clientId: 'first-send' },
    });
    expect(JSON.parse(store.get(__testing.documentStorageKeyForSession('s1'))!).pendingSend.before).toBeUndefined();
  });

  it('recovers both texts from the draft when the process stopped before the first send reached the outbox', async () => {
    const { __testing, readComposerDocumentDraft } = await import('@/session/composerDraftStore');
    const { textComposerDocument } = await import('@/session/composerDocument');
    store.set(__testing.documentStorageKeyForSession('s1'), JSON.stringify({
      ...textComposerDocument('message B'),
      pendingSend: { clientId: 'first-send', before: textComposerDocument('message A') },
    }));

    expect(await readComposerDocumentDraft('s1')).toEqual(textComposerDocument('message A\n\nmessage B'));
  });

  it('restores a detached failed send by its original ID and keeps the next editor draft separate after restart', async () => {
    const drafts = await import('@/session/composerDraftStore');
    const { emptyComposerDocument, textComposerDocument } = await import('@/session/composerDocument');
    const before = textComposerDocument('message A');
    const next = textComposerDocument('message B');
    const record = {
      accountId: 'account-a', deviceId: 'device-a',
      item: { sessionId: 's1', clientId: 'send-a', text: 'message A' },
      draftHandoff: { before, after: emptyComposerDocument(), detached: true },
    } as DurableOutboxRecord;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await drafts.persistComposerDraftBeforeDetach('s1', before, () => {});
    drafts.saveComposerDocumentDraft('s1', next);
    await drafts.persistDetachedComposerSend(record, () => {});

    vi.clearAllTimers();
    vi.useRealTimers();
    // reset-modules: cold launch loses the composer draft and send caches while keeping the journal
    vi.resetModules();
    const restarted = await import('@/session/composerDraftStore');
    expect(await restarted.readDetachedComposerSend('s1', 'account-b', 'device-a')).toBeUndefined();
    expect(await restarted.readDetachedComposerSend('s1', 'account-a', 'device-b')).toBeUndefined();
    expect(await restarted.readDetachedComposerSend('s1', 'account-a', 'device-a')).toEqual(record);
    expect(await restarted.readComposerDocumentDraft('s1')).toEqual(next);
    await restarted.reconcileCommittedComposerDraft('s1', record.draftHandoff!, () => {}, 'send-a');
    expect(await restarted.readDetachedComposerSend('s1', 'account-a', 'device-a')).toBeUndefined();
    expect(await restarted.readComposerDocumentDraft('s1')).toEqual(next);
  });

  it.each(['native', 'WebView'] as const)('keeps an explicit clear across an aborted %s detach and restart', async (input) => {
    const drafts = await import('@/session/composerDraftStore');
    const { emptyComposerDocument, textComposerDocument } = await import('@/session/composerDocument');
    const sessionId = `cleared-before-${input}-detach`;
    const before = textComposerDocument('message A');
    const cleared = emptyComposerDocument();
    const guard = () => {};
    drafts.saveComposerDocumentDraft(sessionId, before);
    drafts.saveComposerDraft(sessionId, 'message A');
    await drafts.flushComposerDraftWrites(sessionId);
    drafts.saveComposerDocumentDraft(sessionId, cleared);
    drafts.saveComposerDraft(sessionId, '');
    await drafts.flushComposerDraftWrites(sessionId);

    if (input === 'native') {
      const release = await drafts.persistComposerDraftBeforeDetach(sessionId, before, guard);
      release();
    } else {
      await drafts.persistWebComposerSendBeforeDetach({
        accountId: 'account-a', deviceId: 'device-a',
        item: { sessionId, clientId: 'send-a', text: 'message A' },
        draftHandoff: { before, after: cleared, detached: true },
      } as DurableOutboxRecord, guard);
      await drafts.discardUnconfirmedWebComposerSend(sessionId, 'send-a', guard);
    }
    await drafts.flushComposerDraftWrites(sessionId);

    // reset-modules: reopen with the on-disk draft after an unconfirmed detach
    vi.resetModules();
    const restarted = await import('@/session/composerDraftStore');
    expect(await restarted.readComposerDocumentDraft(sessionId)).toEqual(input === 'native' ? null : cleared);
    expect(await restarted.readComposerDraft(sessionId)).toBeNull();
    expect(await restarted.readDetachedComposerSend(sessionId, 'account-a', 'device-a')).toBeUndefined();
  });

  it.each([false, true])('restores only proven WebView separations after restart (detached=%s)', async (detached) => {
    const drafts = await import('@/session/composerDraftStore');
    const { emptyComposerDocument, textComposerDocument } = await import('@/session/composerDocument');
    const before = textComposerDocument('message A');
    const continued = textComposerDocument('message B');
    const record = {
      accountId: 'account-a', deviceId: 'device-a',
      item: { sessionId: 's1', clientId: 'send-a', text: 'message A' },
      draftHandoff: { before, after: emptyComposerDocument(), detached: true },
    } as DurableOutboxRecord;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await drafts.persistWebComposerSendBeforeDetach(record, () => {});
    if (detached) {
      drafts.saveComposerDocumentDraft('s1', continued);
      await drafts.persistDetachedComposerSend(record, () => {});
    }
    vi.clearAllTimers();
    vi.useRealTimers();
    // reset-modules: cold launch reads only the persisted WebView checkpoint or confirmed separation
    vi.resetModules();
    const restarted = await import('@/session/composerDraftStore');
    expect(await restarted.readDetachedComposerSend('s1', 'account-a', 'device-a')).toEqual(detached ? record : undefined);
    expect(await restarted.readComposerDocumentDraft('s1')).toEqual(detached ? continued : before);
  });

  it.each(['message B', ''])('confirms a late WebView separation exactly once and restores draft %j after restart', async (draft) => {
    const drafts = await import('@/session/composerDraftStore');
    const { emptyComposerDocument, textComposerDocument } = await import('@/session/composerDocument');
    const sessionId = draft ? 'late-detach-edited' : 'late-detach-cleared';
    const before = textComposerDocument('message A');
    const continued = textComposerDocument(draft);
    const record = {
      accountId: 'account-a', deviceId: 'device-a',
      item: { sessionId, clientId: 'send-a', text: 'message A' },
      draftHandoff: { before, after: emptyComposerDocument(), detached: true },
    } as DurableOutboxRecord;
    const wrongRecord = { ...record, item: { ...record.item, clientId: 'send-other' } };
    const guard = () => {};
    const documentKey = drafts.__testing.documentStorageKeyForSession(sessionId);

    await drafts.persistWebComposerSendBeforeDetach(record, guard);
    drafts.saveComposerDocumentDraft(sessionId, continued);
    await drafts.flushComposerDraftWrites(sessionId);
    const awaiting = store.get(documentKey);
    expect(await drafts.confirmLateWebComposerSend(wrongRecord, guard)).toBe(false);
    expect(store.get(documentKey)).toBe(awaiting);
    expect(await drafts.confirmLateWebComposerSend(record, guard)).toBe(true);
    const confirmed = store.get(documentKey);
    expect(JSON.parse(confirmed!)).toMatchObject({
      ...continued, pendingSend: { clientId: 'send-a', recovery: record },
    });
    expect(JSON.parse(confirmed!).pendingSend.awaitingWebDetach).toBeUndefined();
    expect(await drafts.confirmLateWebComposerSend(record, guard)).toBe(false);
    expect(store.get(documentKey)).toBe(confirmed);

    // reset-modules: cold launch reads only the persisted confirmation and continuation
    vi.resetModules();
    const restarted = await import('@/session/composerDraftStore');
    expect(await restarted.readDetachedComposerSend(sessionId, 'account-a', 'device-a')).toEqual(record);
    expect(await restarted.readComposerDocumentDraft(sessionId)).toEqual(continued);
  });

  it.each(['message A and B', ''])('discards only the matching unconfirmed WebView send while retaining draft %j', async (draft) => {
    const drafts = await import('@/session/composerDraftStore');
    const { emptyComposerDocument, textComposerDocument } = await import('@/session/composerDocument');
    const sessionId = draft ? 'discard-detach-edited' : 'discard-detach-cleared';
    const guard = () => {};
    const before = textComposerDocument('message A');
    const latest = textComposerDocument(draft);
    const first = {
      accountId: 'account-a', deviceId: 'device-a',
      item: { sessionId, clientId: 'send-a', text: 'message A' },
      draftHandoff: { before, after: emptyComposerDocument(), detached: true },
    } as DurableOutboxRecord;
    const next = {
      ...first,
      item: { ...first.item, clientId: 'send-next', text: draft },
      draftHandoff: { ...first.draftHandoff!, before: latest },
    };
    const key = drafts.__testing.documentStorageKeyForSession(sessionId);
    await drafts.persistWebComposerSendBeforeDetach(first, guard);
    drafts.saveComposerDocumentDraft(sessionId, latest);
    await drafts.flushComposerDraftWrites(sessionId);
    const awaiting = store.get(key);
    expect(JSON.parse(awaiting!).pendingSend.awaitingWebDetach).toBe(true);

    await drafts.discardUnconfirmedWebComposerSend(sessionId, 'send-other', guard);
    expect(store.get(key)).toBe(awaiting);

    await drafts.discardUnconfirmedWebComposerSend(sessionId, first.item.clientId, guard);
    const discarded = JSON.parse(store.get(key)!);
    expect(discarded.nodes).toEqual(latest.nodes);
    expect(discarded.pendingSend?.recovery).toBeUndefined();
    expect(discarded.pendingSend?.awaitingWebDetach).toBeUndefined();

    await drafts.persistWebComposerSendBeforeDetach(next, guard);
    const nextAwaiting = store.get(key);
    expect(JSON.parse(nextAwaiting!).pendingSend).toMatchObject({
      clientId: next.item.clientId, awaitingWebDetach: true,
    });
    await drafts.discardUnconfirmedWebComposerSend(sessionId, first.item.clientId, guard);
    expect(store.get(key)).toBe(nextAwaiting);

    expect(await drafts.confirmLateWebComposerSend(next, guard)).toBe(true);
    const confirmed = store.get(key);
    await drafts.discardUnconfirmedWebComposerSend(sessionId, next.item.clientId, guard);
    expect(store.get(key)).toBe(confirmed);
    expect(await drafts.readDetachedComposerSend(sessionId, 'account-a', 'device-a')).toEqual(next);
    expect(await drafts.readComposerDocumentDraft(sessionId)).toEqual(latest);
  });

  it.each(['debounce', 'leave flush'] as const)(
    'keeps the latest native draft across a cold restart after %s while detachment is pending',
    async (write) => {
      const drafts = await import('@/session/composerDraftStore');
      const { textComposerDocument } = await import('@/session/composerDocument');
      const sessionId = `native-detach-${write}`;
      const before = textComposerDocument('message A');
      const latest = textComposerDocument('message A and latest B');
      const key = drafts.__testing.documentStorageKeyForSession(sessionId);
      vi.useFakeTimers();
      try {
        await drafts.persistComposerDraftBeforeDetach(sessionId, before, () => {});
        drafts.saveComposerDocumentDraft(sessionId, textComposerDocument('message A and older B'));
        drafts.saveComposerDocumentDraft(sessionId, latest);
        drafts.saveComposerDraft(sessionId, 'message A and latest B');
        expect(drafts.readComposerDocumentDraftSync(sessionId)).toEqual(latest);
        expect(JSON.parse(store.get(key)!)).toMatchObject(before);

        if (write === 'debounce') {
          await vi.advanceTimersByTimeAsync(drafts.__testing.persistDebounceMs - 1);
          expect(JSON.parse(store.get(key)!)).toMatchObject(before);
          await vi.advanceTimersByTimeAsync(1);
        } else {
          await drafts.flushComposerDraftWrites(sessionId);
        }

        expect(JSON.parse(store.get(key)!)).toMatchObject(latest);
        // reset-modules: cold launch with the native detach request still pending
        vi.resetModules();
        const restarted = await import('@/session/composerDraftStore');
        expect(await restarted.readComposerDraft(sessionId)).toBe('message A and latest B');
        expect(await restarted.readComposerDocumentDraft(sessionId)).toEqual(latest);
        expect(await restarted.readDetachedComposerSend(sessionId, 'account-a', 'device-a')).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('propagates a recovery write failure and retains the last persisted and active drafts', async () => {
    const drafts = await import('@/session/composerDraftStore');
    const { emptyComposerDocument, textComposerDocument } = await import('@/session/composerDocument');
    const storage = (await import('@react-native-async-storage/async-storage')).default;
    const before = textComposerDocument('message A');
    const next = textComposerDocument('message B');
    const record = {
      accountId: 'account-a', deviceId: 'device-a',
      item: { sessionId: 's1', clientId: 'send-a', text: 'message A' },
      draftHandoff: { before, after: emptyComposerDocument(), detached: true },
    } as DurableOutboxRecord;

    await drafts.persistComposerDraftBeforeDetach('s1', before, () => {});
    drafts.saveComposerDocumentDraft('s1', emptyComposerDocument());
    await drafts.flushComposerDraftWrites('s1');
    drafts.saveComposerDocumentDraft('s1', next);
    vi.mocked(storage.setItem).mockRejectedValueOnce(new Error('recovery storage unavailable'));
    await expect(drafts.persistDetachedComposerSend(record, () => {})).rejects.toThrow('recovery storage unavailable');
    expect(JSON.parse(store.get(drafts.__testing.documentStorageKeyForSession('s1'))!)).toEqual(before);
    expect(drafts.readComposerDocumentDraftSync('s1')).toEqual(next);
    await drafts.persistDetachedComposerSend(record, () => {});
    expect(await drafts.readDetachedComposerSend('s1', 'account-a', 'device-a')).toEqual(record);
  });

  it.each(['before-retry', 'after-retry'] as const)('keeps a detached send and its edited draft separate across a %s restart', async (restart) => {
    let drafts = await import('@/session/composerDraftStore');
    const { composerDocumentProjectedText, emptyComposerDocument, textComposerDocument } = await import('@/session/composerDocument');
    const { createDurableOutbox } = await import('@/session/durableOutbox');
    const { buildOutboxItem } = await import('@/session/sessionOutbox');
    const storage = (await import('@react-native-async-storage/async-storage')).default;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const before = textComposerDocument('message A');
    const next = textComposerDocument('message B');
    const latest = {
      version: 1 as const,
      nodes: [
        { type: 'text' as const, text: 'message A is a deliberate prefix of the edited B ' },
        { type: 'mention' as const, kind: 'agent' as const, label: 'Triage', raw: '@Triage' },
      ],
    };
    const after = emptyComposerDocument();
    const record: DurableOutboxRecord = {
      version: 1, accountId: 'account-a', deviceId: 'device-a', createdAt: 1, state: 'queued',
      item: buildOutboxItem({
        clientId: 'send-a', sessionId: 's1', text: 'message A', permissionModeAtSend: 'ask',
        readyAttachments: [], readyPreviews: [], claimedUploads: [],
      }),
      uploads: [],
      draftHandoff: { before, after, detached: true },
    };
    const write = vi.mocked(storage.setItem).getMockImplementation()!;
    const documentKey = drafts.__testing.documentStorageKeyForSession('s1');
    let denyJournal = true;
    vi.mocked(storage.setItem).mockImplementation(async (key, value) => {
      if (key === documentKey && JSON.parse(value).pendingSend?.recovery && denyJournal) {
        throw new Error('recovery record unavailable');
      }
      await write(key, value);
    });
    try {
      drafts.saveComposerDocumentDraft('s1', textComposerDocument('message Amessage B'));
      await drafts.persistComposerDraftBeforeDetach('s1', before, () => {});
      drafts.saveComposerDocumentDraft('s1', next);
      await expect(drafts.persistDetachedComposerSend(record, () => {})).rejects.toThrow('recovery record unavailable');

      let outbox = createDurableOutbox(storage);
      await outbox.activate(record.accountId);
      outbox.showLocalSave(record);
      outbox.noteLocalSaveFailure(record, 'recovery record unavailable');
      const persist = (pending: DurableOutboxRecord, guard: () => void) =>
        drafts.persistDetachedComposerSend(pending, guard);
      await outbox.retryLocalSave(outbox.getLocalSaves()[0]!, persist);
      expect(outbox.getSnapshot()).toEqual([]);
      expect(outbox.getLocalSaves()).toMatchObject([{ record, error: 'recovery record unavailable' }]);
      expect(drafts.readComposerDocumentDraftSync('s1')).toEqual(next);

      drafts.saveComposerDocumentDraft('s1', latest);
      const latestText = composerDocumentProjectedText(latest);
      drafts.saveComposerDraft('s1', latestText);
      await drafts.flushComposerDraftWrites('s1');
      expect(store.get(drafts.__testing.storageKeyForSession('s1'))).toBe(latestText);
      if (restart === 'before-retry') {
        // reset-modules: forced exit during write refusal drops in-memory recovery state
        vi.resetModules();
        drafts = await import('@/session/composerDraftStore');
        outbox = createDurableOutbox(storage);
        await outbox.activate(record.accountId);
        expect(outbox.getSnapshot()).toEqual([]);
        const recovery = await drafts.readDetachedComposerSend('s1', record.accountId, record.deviceId);
        expect(await drafts.readComposerDocumentDraft('s1')).toEqual(latest);
        expect(recovery).toEqual(record);
        outbox.restoreLocalSave(recovery!, 'recovery record unavailable');
        await outbox.retryLocalSave(outbox.getLocalSaves()[0]!, persist);
        expect(outbox.getSnapshot()).toEqual([]);
        expect(outbox.getLocalSaves()).toMatchObject([{ record, error: 'recovery record unavailable' }]);
        await expect(drafts.persistComposerDraftBeforeDetach('s1', latest, () => {})).rejects.toThrow('COMPOSER_DRAFT_RECOVERY_NOT_READY');
      }
      denyJournal = false;
      await outbox.retryLocalSave(outbox.getLocalSaves()[0]!, persist);
      expect(outbox.getLocalSaves()).toEqual([]);
      expect(outbox.getSnapshot().map(({ item }) => [item.clientId, item.text])).toEqual([['send-a', 'message A']]);

      // reset-modules: restart after retry must use the outbox and draft from disk only
      vi.resetModules();
      const reopenedDrafts = await import('@/session/composerDraftStore');
      const reopenedOutbox = createDurableOutbox(storage, async (saved, guard) => {
        await reopenedDrafts.reconcileCommittedComposerDraft('s1', saved.draftHandoff!, guard, saved.item.clientId);
      });
      await reopenedOutbox.activate(record.accountId);
      await reopenedOutbox.reconcileDrafts('s1');
      expect(reopenedOutbox.getSnapshot().map(({ item }) => item.clientId)).toEqual(['send-a']);
      expect(await reopenedDrafts.readDetachedComposerSend('s1', record.accountId, record.deviceId)).toBeUndefined();
      expect(await reopenedDrafts.readComposerDocumentDraft('s1')).toEqual(latest);
    } finally {
      vi.mocked(storage.setItem).mockImplementation(write);
      vi.clearAllTimers();
    }
  }, 20_000);

  it('retains the newer failed send after startup reconciles an older send and autosaves the next draft', async () => {
    let drafts = await import('@/session/composerDraftStore');
    const { textComposerDocument, emptyComposerDocument } = await import('@/session/composerDocument');
    const { createDurableOutbox } = await import('@/session/durableOutbox');
    const { buildOutboxItem } = await import('@/session/sessionOutbox');
    const storage = (await import('@react-native-async-storage/async-storage')).default;
    const owner = 'account-a';
    const device = 'device-a';
    const session = 's1';
    const record = (text: string, clientId: string, createdAt: number): DurableOutboxRecord => ({
      version: 1, accountId: owner, deviceId: device, createdAt, state: 'queued', uploads: [],
      item: buildOutboxItem({
        clientId, sessionId: session, text, permissionModeAtSend: 'ask',
        readyAttachments: [], readyPreviews: [], claimedUploads: [],
      }),
      draftHandoff: { before: textComposerDocument(text), after: emptyComposerDocument(), detached: true },
    });
    const sent = record('message A', 'send-a', 1);
    const failed = record('message B', 'send-b', 2);
    const next = textComposerDocument('message C');
    const edited = textComposerDocument('message C edited after restart');
    const write = vi.mocked(storage.setItem).getMockImplementation()!;
    const documentKey = drafts.__testing.documentStorageKeyForSession(session);
    let denyRecovery = true;
    vi.mocked(storage.setItem).mockImplementation(async (key, value) => {
      if (denyRecovery && key === documentKey && JSON.parse(value).pendingSend?.recovery?.item?.clientId === 'send-b') {
        throw new Error('recovery record unavailable');
      }
      await write(key, value);
    });
    const save = (pending: DurableOutboxRecord, guard: () => void) => drafts.persistDetachedComposerSend(pending, guard);
    const start = async () => {
      const outbox = createDurableOutbox(storage, (entry, guard) =>
        drafts.reconcileCommittedComposerDraft(session, entry.draftHandoff!, guard, entry.item.clientId));
      await outbox.activate(owner);
      await outbox.reconcileDrafts(session);
      const recovery = await drafts.readDetachedComposerSend(session, owner, device);
      if (recovery) outbox.restoreLocalSave(recovery, 'recovery record unavailable');
      return outbox;
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let outbox = await start();
      await drafts.persistComposerDraftBeforeDetach(session, sent.draftHandoff!.before, () => {});
      drafts.saveComposerDocumentDraft(session, failed.draftHandoff!.before);
      await save(sent, () => {});
      await outbox.add(sent);
      expect(outbox.getSnapshot()[0]?.draftHandoff).toBeDefined();
      await drafts.persistComposerDraftBeforeDetach(session, failed.draftHandoff!.before, () => {});
      drafts.saveComposerDocumentDraft(session, next);
      await expect(save(failed, () => {})).rejects.toThrow('recovery record unavailable');

      vi.clearAllTimers();
      // reset-modules: cold launch reconciles A while the newer B exists only in persisted recovery
      vi.resetModules();
      drafts = await import('@/session/composerDraftStore');
      expect(await drafts.readDetachedComposerSend(session, 'other-account', device)).toBeUndefined();
      expect(await drafts.readDetachedComposerSend(session, owner, 'other-device')).toBeUndefined();
      await expect(drafts.readDetachedComposerSend(session, owner, device, () => {
        throw new Error('OUTBOX_OWNER_CHANGED');
      })).rejects.toThrow('OUTBOX_OWNER_CHANGED');
      outbox = await start();
      expect(outbox.getSnapshot().map(({ item }) => item.clientId)).toEqual(['send-a']);
      expect(outbox.getLocalSaves().map(({ record }) => record.item.clientId)).toEqual(['send-b']);
      expect(await drafts.readComposerDocumentDraft(session)).toEqual(next);
      drafts.saveComposerDocumentDraft(session, edited);
      drafts.saveComposerDraft(session, 'message C edited after restart');
      await drafts.flushComposerDraftWrites(session);

      // reset-modules: second cold launch must restore B after autosave with empty process caches
      vi.resetModules();
      drafts = await import('@/session/composerDraftStore');
      outbox = await start();
      expect(outbox.getSnapshot().map(({ item }) => item.clientId)).toEqual(['send-a']);
      expect(outbox.getLocalSaves().map(({ record }) => record.item.clientId)).toEqual(['send-b']);
      expect(await drafts.readComposerDocumentDraft(session)).toEqual(edited);
      await drafts.reconcileCommittedComposerDraft(session, sent.draftHandoff!, () => {}, 'send-a');
      await drafts.discardDetachedComposerSend(session, 'send-a', () => {});
      await expect(save(sent, () => {})).rejects.toThrow('COMPOSER_DRAFT_RECOVERY_NOT_READY');
      expect(await drafts.readDetachedComposerSend(session, owner, device)).toEqual(failed);
      expect(await drafts.readComposerDocumentDraft(session)).toEqual(edited);
      await outbox.retryLocalSave(outbox.getLocalSaves()[0]!, save);
      expect(outbox.getLocalSaves()[0]?.error).toBe('recovery record unavailable');
      denyRecovery = false;
      await outbox.retryLocalSave(outbox.getLocalSaves()[0]!, save);
      expect(outbox.getSnapshot().map(({ item }) => [item.clientId, item.text])).toEqual([
        ['send-a', 'message A'], ['send-b', 'message B'],
      ]);
      expect(outbox.getLocalSaves()).toEqual([]);
      expect(await drafts.readComposerDocumentDraft(session)).toEqual(edited);
      await outbox.reconcileDrafts(session);
      const continued = record('message C edited after restart', 'send-c', 3);
      const release = await drafts.persistComposerDraftBeforeDetach(session, edited, () => {});
      try {
        drafts.saveComposerDocumentDraft(session, emptyComposerDocument());
        await save(continued, () => {});
        await outbox.add(continued);
      } finally {
        release();
      }
      await outbox.reconcileDrafts(session);
      expect(outbox.getSnapshot().map(({ item }) => [item.clientId, item.text])).toEqual([
        ['send-a', 'message A'], ['send-b', 'message B'], ['send-c', 'message C edited after restart'],
      ]);
      expect(outbox.getLocalSaves()).toEqual([]);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
      vi.mocked(storage.setItem).mockImplementation(write);
    }
  }, 20_000);

  it('retries a detached send after reconciling an older attachment with the same text as the current draft', async () => {
    let drafts = await import('@/session/composerDraftStore');
    const { emptyComposerDocument, textComposerDocument } = await import('@/session/composerDocument');
    const { createDurableOutbox } = await import('@/session/durableOutbox');
    const { buildOutboxItem } = await import('@/session/sessionOutbox');
    const storage = (await import('@react-native-async-storage/async-storage')).default;
    const before = textComposerDocument('attachment caption also used in C');
    const failedDraft = textComposerDocument('message B');
    const after = emptyComposerDocument();
    const makeRecord = (clientId: string, text: string, createdAt: number, detached?: true): DurableOutboxRecord => ({
      version: 1, accountId: 'account-a', deviceId: 'device-a', createdAt, state: 'queued', uploads: [],
      item: buildOutboxItem({
        clientId, sessionId: 's1', text, permissionModeAtSend: 'ask',
        readyAttachments: [], readyPreviews: [], claimedUploads: [],
      }),
      draftHandoff: { before: textComposerDocument(text), after, detached },
    });
    const sent = makeRecord('send-a', 'attachment caption also used in C', 1);
    const failed = makeRecord('send-b', 'message B', 2, true);
    const openOutbox = async () => {
      const outbox = createDurableOutbox(storage, (record, guard) =>
        drafts.reconcileCommittedComposerDraft('s1', record.draftHandoff!, guard,
          record.draftHandoff!.detached ? record.item.clientId : undefined));
      await outbox.activate(sent.accountId);
      return outbox;
    };
    let outbox = await openOutbox();
    await outbox.add(sent);
    await drafts.persistComposerDraftBeforeDetach('s1', failedDraft, () => {});
    drafts.saveComposerDocumentDraft('s1', before);
    drafts.saveComposerDraft('s1', 'attachment caption also used in C');
    await drafts.persistDetachedComposerSend(failed, () => {});
    await drafts.flushComposerDraftWrites('s1');

    // reset-modules: startup reads the old attachment handoff before recovering B
    vi.resetModules();
    drafts = await import('@/session/composerDraftStore');
    outbox = await openOutbox();
    await outbox.reconcileDrafts('s1');
    expect(await drafts.readDetachedComposerSend('s1', failed.accountId, failed.deviceId)).toEqual(failed);
    expect(await drafts.readComposerDocumentDraft('s1')).toEqual(before);
    outbox.restoreLocalSave(failed, 'disk busy');
    await outbox.retryLocalSave(outbox.getLocalSaves()[0]!, drafts.persistDetachedComposerSend);
    expect(outbox.getLocalSaves()).toEqual([]);
    expect(outbox.getSnapshot().map(({ item }) => item.clientId)).toEqual(['send-a', 'send-b']);
    expect(await drafts.readComposerDocumentDraft('s1')).toEqual(before);
  }, 20_000);

  it.each([
    ['primary', 'autosave'],
    ['primary', 'leave'],
    ['primary', 'clear'],
    ['backup', 'leave'],
    ['backup', 'clear'],
  ] as const)('preserves an unread %s recovery and latest draft during startup %s', async (location, action) => {
    const drafts = await import('@/session/composerDraftStore');
    const { emptyComposerDocument, textComposerDocument } = await import('@/session/composerDocument');
    const { createDurableOutbox } = await import('@/session/durableOutbox');
    const { buildOutboxItem } = await import('@/session/sessionOutbox');
    const storage = (await import('@react-native-async-storage/async-storage')).default;
    const session = 's1';
    const account = 'account-a';
    const device = 'device-a';
    const failed: DurableOutboxRecord = {
      version: 1, accountId: account, deviceId: device, createdAt: 1, state: 'queued', uploads: [],
      item: buildOutboxItem({
        clientId: 'send-a', sessionId: session, text: 'message A', permissionModeAtSend: 'ask',
        readyAttachments: [], readyPreviews: [], claimedUploads: [],
      }),
      draftHandoff: { before: textComposerDocument('message A'), after: emptyComposerDocument(), detached: true },
    };
    const primaryKey = drafts.__testing.documentStorageKeyForSession(session);
    const recoveryKey = location === 'primary' ? primaryKey : 'xdt.mobileComposerDetachedDraft.v1.s1';
    const oldDraft = textComposerDocument('previous B');
    const updated = action === 'clear' ? emptyComposerDocument() : textComposerDocument('latest B');
    store.set(recoveryKey, JSON.stringify({ ...oldDraft, pendingSend: { clientId: 'send-a', recovery: failed } }));
    store.set(drafts.__testing.storageKeyForSession(session), 'previous B');
    const outbox = createDurableOutbox(storage, (record, guard) =>
      drafts.reconcileCommittedComposerDraft(session, record.draftHandoff!, guard, record.item.clientId));
    let allowActivation!: () => void;
    const activationGate = new Promise<void>((resolve) => { allowActivation = resolve; });
    vi.mocked(storage.getAllKeys).mockImplementationOnce(async () => {
      await activationGate;
      return [...store.keys()];
    });
    const startup = (async () => {
      await outbox.activate(account);
      await outbox.reconcileDrafts(session);
      const recovery = await drafts.readDetachedComposerSend(session, account, device);
      if (recovery) outbox.restoreLocalSave(recovery, 'disk busy');
    })();
    try {
      vi.useFakeTimers();
      drafts.saveComposerDocumentDraft(session, updated);
      drafts.saveComposerDraft(session, action === 'clear' ? '' : 'latest B');
      if (action === 'autosave') await vi.advanceTimersByTimeAsync(drafts.__testing.persistDebounceMs);
      else await drafts.flushComposerDraftWrites(session);
    } finally {
      vi.useRealTimers();
      allowActivation();
      await startup;
    }
    expect(outbox.getLocalSaves().map(({ record }) => record.item.clientId)).toEqual(['send-a']);
    const latest = await drafts.readComposerDocumentDraft(session);
    expect(latest).toEqual(updated);
    const editedAt = drafts.composerDraftEditedAt(latest!);
    expect(editedAt).toBeTypeOf('number');
    expect(JSON.parse(store.get(recoveryKey)!)).toMatchObject({
      ...updated, draftEditedAt: editedAt, pendingSend: { clientId: 'send-a', recovery: failed },
    });
    expect(store.get(drafts.__testing.storageKeyForSession(session))).toBe(action === 'clear' ? undefined : 'latest B');
    expect(await drafts.readDetachedComposerSend(session, 'other-account', device)).toBeUndefined();
    expect(await drafts.readDetachedComposerSend(session, account, 'other-device')).toBeUndefined();
    const localSave = outbox.getLocalSaves()[0]!;
    await outbox.retryLocalSave(localSave, drafts.persistDetachedComposerSend);
    await outbox.retryLocalSave(localSave, drafts.persistDetachedComposerSend);
    expect(outbox.getLocalSaves()).toEqual([]);
    expect(outbox.getSnapshot().map(({ item }) => [item.clientId, item.text])).toEqual([['send-a', 'message A']]);
    expect(await drafts.readComposerDocumentDraft(session)).toEqual(updated);
    expect(JSON.parse(store.get(primaryKey)!)).toMatchObject(updated);
  });

  it.each([
    ['primary', 'latest B'],
    ['backup', 'latest B'],
    ['primary', ''],
  ] as const)('deletes a failed send before its %s draft finishes hydrating without discarding %j', async (location, draft) => {
    const drafts = await import('@/session/composerDraftStore');
    const { emptyComposerDocument, textComposerDocument } = await import('@/session/composerDocument');
    const storage = (await import('@react-native-async-storage/async-storage')).default;
    const session = 's1';
    const current = textComposerDocument(draft);
    const failed = {
      accountId: 'account-a', deviceId: 'device-a',
      item: { sessionId: session, clientId: 'send-a', text: 'message A' },
      draftHandoff: { before: textComposerDocument('message A'), after: emptyComposerDocument(), detached: true },
    } as DurableOutboxRecord;
    const primaryKey = drafts.__testing.documentStorageKeyForSession(session);
    const backupKey = 'xdt.mobileComposerDetachedDraft.v1.s1';
    const key = location === 'primary' ? primaryKey : backupKey;
    const journal = JSON.stringify({ ...current, draftEditedAt: 3000, pendingSend: { clientId: 'send-a', recovery: failed } });
    store.set(key, journal);

    expect(await drafts.readDetachedComposerSend(session, 'account-a', 'device-a')).toEqual(failed);
    expect(drafts.readComposerDocumentDraftSync(session)).toBeNull();
    let resumeRead!: () => void;
    const readGate = new Promise<void>((resolve) => { resumeRead = resolve; });
    vi.mocked(storage.getItem).mockImplementationOnce(async (requestedKey) => {
      const captured = store.get(requestedKey) ?? null;
      await readGate;
      return captured;
    });
    const unfinishedRead = drafts.readComposerDocumentDraft(session);
    try {
      await drafts.discardDetachedComposerSend(session, 'send-a', () => {});
      await drafts.flushComposerDraftWrites(session);
      expect(store.has(backupKey)).toBe(false);
      expect(JSON.parse(store.get(primaryKey)!)).toEqual({
        ...current, draftEditedAt: 3000, pendingSend: { clientId: 'send-a' },
      });
      expect(await drafts.readDetachedComposerSend(session, 'account-a', 'device-a')).toBeUndefined();
    } finally {
      resumeRead();
      await unfinishedRead;
    }

    // reset-modules: cold launch after leaving must read only the updated draft envelope
    vi.resetModules();
    const restarted = await import('@/session/composerDraftStore');
    expect(await restarted.readComposerDocumentDraft(session)).toEqual(current);
    expect(await restarted.readDetachedComposerSend(session, 'account-a', 'device-a')).toBeUndefined();
  });

  it('rehydrates the original local draft edit time without restamping the recovered draft', async () => {
    const drafts = await import('@/session/composerDraftStore');
    const { textComposerDocument } = await import('@/session/composerDocument');
    const session = 's1';
    const storedDraft = textComposerDocument('\n');
    store.set(drafts.__testing.documentStorageKeyForSession(session), JSON.stringify({
      ...storedDraft, pendingSend: { clientId: 'send-a' }, draftEditedAt: 5000,
    }));
    const opened = await drafts.readComposerDocumentDraft(session);
    expect(opened).toEqual(storedDraft);
    expect(drafts.composerDraftEditedAt(opened!)).toBe(5000);
    drafts.saveComposerDocumentDraft(session, opened!, { preserveEditedAt: true });
    expect(drafts.composerDraftEditedAt(opened!)).toBe(5000);
  });

  beforeEach(async () => {
    vi.useRealTimers();
    vi.clearAllMocks();
    const { clearComposerDrafts } = await import('@/session/composerDraftStore');
    await clearComposerDrafts();
    store.clear();
    vi.clearAllMocks();
  });

  afterEach(async () => {
    vi.useRealTimers();
    const { clearComposerDrafts } = await import('@/session/composerDraftStore');
    await clearComposerDrafts();
    store.clear();
  });

  it('stores a draft in memory and persistent storage until the target session consumes it', async () => {
    const {
      __testing,
      consumeComposerDraft,
      flushComposerDraftWrites,
      readComposerDraft,
      readComposerDraftSync,
      saveComposerDraft,
    } = await import('@/session/composerDraftStore');

    saveComposerDraft('s1', 'rewrite this');

    expect(readComposerDraftSync('s1')).toBe('rewrite this');
    await expect(readComposerDraft('s1')).resolves.toBe('rewrite this');
    expect(store.get(__testing.storageKeyForSession('s1'))).toBeUndefined();
    await flushComposerDraftWrites('s1');
    expect(store.get(__testing.storageKeyForSession('s1'))).toBe('rewrite this');
    await expect(consumeComposerDraft('s1')).resolves.toBe('rewrite this');
    expect(readComposerDraftSync('s1')).toBeNull();
    await expect(readComposerDraft('s1')).resolves.toBeNull();
  });

  it('restores a draft from persistent storage when memory is empty', async () => {
    const {
      __testing,
      clearComposerDrafts,
      readComposerDraft,
      readComposerDraftSync,
    } = await import('@/session/composerDraftStore');

    store.set(__testing.storageKeyForSession('s1'), 'from disk');
    expect(readComposerDraftSync('s1')).toBeNull();
    await expect(readComposerDraft('s1')).resolves.toBe('from disk');
    expect(readComposerDraftSync('s1')).toBe('from disk');

    await clearComposerDrafts();
  });

  it('persists the semantic document so atom order survives remounts', async () => {
    const {
      __testing,
      flushComposerDraftWrites,
      readComposerDocumentDraft,
      readComposerDocumentDraftSync,
      saveComposerDocumentDraft,
    } = await import('@/session/composerDraftStore');
    const document = {
      version: 1 as const,
      nodes: [
        { type: 'quote' as const, quote: { text: 'selected' } },
        { type: 'text' as const, text: 'reply' },
      ],
    };

    saveComposerDocumentDraft('s1', document);
    expect(readComposerDocumentDraftSync('s1')).toEqual(document);
    await flushComposerDraftWrites('s1');
    expect(JSON.parse(store.get(__testing.documentStorageKeyForSession('s1')) ?? '')).toEqual(document);
    await expect(readComposerDocumentDraft('s1')).resolves.toEqual(document);
  });

  it('does not let a stale document read replace a newer semantic draft', async () => {
    const asyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const {
      readComposerDocumentDraft,
      readComposerDocumentDraftSync,
      saveComposerDocumentDraft,
    } = await import('@/session/composerDraftStore');
    let resolveGetItem!: (value: string | null) => void;
    vi.mocked(asyncStorage.getItem).mockImplementationOnce(() => new Promise((resolve) => {
      resolveGetItem = resolve;
    }));
    const oldDocument = { version: 1, nodes: [{ type: 'text', text: 'old' }] };
    const newDocument = { version: 1 as const, nodes: [{ type: 'text' as const, text: 'new' }] };

    const readPromise = readComposerDocumentDraft('s1');
    saveComposerDocumentDraft('s1', newDocument);
    resolveGetItem(JSON.stringify(oldDocument));

    await expect(readPromise).resolves.toEqual(newDocument);
    expect(readComposerDocumentDraftSync('s1')).toEqual(newDocument);
  });

  it('clears empty drafts and ignores missing session ids', async () => {
    const {
      consumeComposerDraft,
      readComposerDraft,
      saveComposerDraft,
    } = await import('@/session/composerDraftStore');

    saveComposerDraft('', 'missing session');
    saveComposerDraft('s1', 'old text');
    saveComposerDraft('s1', '');

    await expect(consumeComposerDraft('')).resolves.toBeNull();
    await expect(readComposerDraft('s1')).resolves.toBeNull();
  });

  it('debounces persistent writes while keeping memory current', async () => {
    vi.useFakeTimers();
    const asyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const {
      __testing,
      readComposerDraftSync,
      saveComposerDraft,
    } = await import('@/session/composerDraftStore');

    saveComposerDraft('s1', 'r');
    saveComposerDraft('s1', 'rewrite');

    expect(readComposerDraftSync('s1')).toBe('rewrite');
    expect(vi.mocked(asyncStorage.setItem)).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(__testing.persistDebounceMs - 1);
    expect(vi.mocked(asyncStorage.setItem)).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);

    expect(vi.mocked(asyncStorage.setItem)).toHaveBeenCalledTimes(1);
    expect(store.get(__testing.storageKeyForSession('s1'))).toBe('rewrite');
  });

  it('debounces semantic document writes while keeping memory current', async () => {
    vi.useFakeTimers();
    const asyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const {
      __testing,
      readComposerDocumentDraftSync,
      saveComposerDocumentDraft,
    } = await import('@/session/composerDraftStore');
    const first = { version: 1 as const, nodes: [{ type: 'text' as const, text: 'r' }] };
    const latest = { version: 1 as const, nodes: [{ type: 'text' as const, text: 'rewrite' }] };

    saveComposerDocumentDraft('s1', first);
    saveComposerDocumentDraft('s1', latest);

    expect(readComposerDocumentDraftSync('s1')).toEqual(latest);
    expect(vi.mocked(asyncStorage.setItem)).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(__testing.persistDebounceMs);

    expect(vi.mocked(asyncStorage.setItem)).toHaveBeenCalledTimes(1);
    expect(JSON.parse(store.get(__testing.documentStorageKeyForSession('s1')) ?? '')).toEqual(latest);
  });

  it('does not let a stale async read overwrite a newer memory draft', async () => {
    const asyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const {
      __testing,
      flushComposerDraftWrites,
      readComposerDraft,
      readComposerDraftSync,
      saveComposerDraft,
    } = await import('@/session/composerDraftStore');
    let resolveGetItem!: (value: string | null) => void;
    vi.mocked(asyncStorage.getItem).mockImplementationOnce(() => new Promise((resolve) => {
      resolveGetItem = resolve;
    }));

    const readPromise = readComposerDraft('s1');
    saveComposerDraft('s1', 'new draft');
    resolveGetItem('old draft');

    await expect(readPromise).resolves.toBe('new draft');
    expect(readComposerDraftSync('s1')).toBe('new draft');
    await flushComposerDraftWrites('s1');
    expect(store.get(__testing.storageKeyForSession('s1'))).toBe('new draft');
  });

  it('cancels pending persistent writes when a draft is cleared', async () => {
    vi.useFakeTimers();
    const asyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const {
      __testing,
      readComposerDraftSync,
      saveComposerDraft,
    } = await import('@/session/composerDraftStore');

    saveComposerDraft('s1', 'old draft');
    saveComposerDraft('s1', '');

    expect(readComposerDraftSync('s1')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(__testing.persistDebounceMs);
    expect(vi.mocked(asyncStorage.setItem)).not.toHaveBeenCalled();
    expect(store.get(__testing.storageKeyForSession('s1'))).toBeUndefined();
  });

  it('flushes pending clears before reporting durable draft state', async () => {
    const asyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const {
      __testing,
      flushComposerDraftWrites,
      saveComposerDraft,
    } = await import('@/session/composerDraftStore');
    const key = __testing.storageKeyForSession('s1');
    let resolveRemove!: () => void;
    vi.mocked(asyncStorage.removeItem).mockImplementationOnce((removeKey: string) => new Promise((resolve) => {
      resolveRemove = () => {
        store.delete(removeKey);
        resolve();
      };
    }));
    store.set(key, 'old draft');

    saveComposerDraft('s1', '');
    let flushed = false;
    const flushPromise = flushComposerDraftWrites('s1').then(() => {
      flushed = true;
    });
    await flushMicrotasks();

    expect(flushed).toBe(false);
    expect(store.get(key)).toBe('old draft');
    expect(vi.mocked(asyncStorage.removeItem)).toHaveBeenCalledWith(key);

    resolveRemove();
    await flushPromise;

    expect(flushed).toBe(true);
    expect(store.get(key)).toBeUndefined();
  });

  it('orders a new persistent write after an in-flight clear', async () => {
    const asyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const {
      __testing,
      flushComposerDraftWrites,
      saveComposerDraft,
    } = await import('@/session/composerDraftStore');
    const key = __testing.storageKeyForSession('s1');
    let resolveRemove!: () => void;
    vi.mocked(asyncStorage.removeItem).mockImplementationOnce((removeKey: string) => new Promise((resolve) => {
      resolveRemove = () => {
        store.delete(removeKey);
        resolve();
      };
    }));
    store.set(key, 'old draft');

    saveComposerDraft('s1', '');
    saveComposerDraft('s1', 'new draft');
    const flushPromise = flushComposerDraftWrites('s1');
    await flushMicrotasks();

    expect(store.get(key)).toBe('old draft');
    expect(vi.mocked(asyncStorage.removeItem)).toHaveBeenCalledWith(key);

    resolveRemove();
    await flushPromise;

    expect(store.get(key)).toBe('new draft');
  });
  it.each(['text', 'document'] as const)('discards a delayed %s read after the clear marker was trimmed by many other clears', async (kind) => {
    const storage = (await import('@react-native-async-storage/async-storage')).default;
    const { __testing, clearComposerDraft, readComposerDraft, readComposerDocumentDraft } = await import('@/session/composerDraftStore');
    const { textComposerDocument } = await import('@/session/composerDocument');
    store.set(__testing.storageKeyForSession('target'), 'stale text');
    store.set(__testing.documentStorageKeyForSession('target'), JSON.stringify(textComposerDocument('stale text')));
    let release!: (value: string | null) => void;
    vi.mocked(storage.getItem).mockImplementationOnce(() => new Promise<string | null>((resolve) => { release = resolve; }));
    const pending = kind === 'text' ? readComposerDraft('target') : readComposerDocumentDraft('target');
    clearComposerDraft('target');
    for (let i = 0; i < 300; i += 1) clearComposerDraft(`other-${i}`);
    release(kind === 'text' ? 'stale text' : JSON.stringify(textComposerDocument('stale text')));
    expect(await pending).toBeNull();
    expect(kind === 'text' ? await readComposerDraft('target') : await readComposerDocumentDraft('target')).toBeNull();
  });
});
