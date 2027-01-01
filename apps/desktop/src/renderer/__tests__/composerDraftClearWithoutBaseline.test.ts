// @vitest-environment jsdom
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPOSER_DRAFT_GET_CHANNEL,
  COMPOSER_DRAFT_NEW_SESSION_KEY,
  type ComposerDraftMutation,
} from '@cindy/device-link';
import {
  clearDraft,
  getDraft,
  saveDraft,
  setComposerDraftOwner,
  waitForComposerDraftHydration,
  watchRemoteComposerDraft,
} from '@/lib/composerDraftStore';
import { composerDocumentToPlainText, plainTextToComposerDocument } from '@/lib/composerListDocument';
import { remoteNewMakerDraftKey } from '@/features/cc-agent/newMakerDraftKeys';
import { useComposerDraftHost } from '@/state/useComposerDraftHost';
import { createComposerDraftStore } from '../../main/maker-host/composerDraftsCore.js';

const PEER = 'mac-studio';
const SESSION = COMPOSER_DRAFT_NEW_SESSION_KEY;
const localKey = remoteNewMakerDraftKey(PEER);

describe.each(['manual', 'sent'] as const)('a %s clear of a remote draft that was never read here', (reason) => {
  let root: string;
  let ownerSeq = 0;
  let owner: string;
  let peer: ReturnType<typeof createComposerDraftStore>;
  let peerClockAheadMs: number;
  let offline: boolean;
  let dropReads: boolean;
  let sent: ComposerDraftMutation[];
  let reopen: ((payload: { deviceId: string }) => void) | undefined;
  let stopWatching: () => void;
  const calls = new Set<Promise<unknown>>();

  const shownText = () => composerDocumentToPlainText(getDraft(localKey)?.text ?? null);
  const peerText = async () => (await peer.get(SESSION)).draft?.text ?? null;
  const sentOps = () => sent.map(({ op }) => op);

  async function settle(): Promise<void> {
    for (let round = 0; round < 6; round += 1) {
      await vi.advanceTimersByTimeAsync(500);
      while (calls.size > 0) {
        await Promise.allSettled([...calls]);
        await vi.advanceTimersByTimeAsync(0);
      }
    }
  }

  async function typeOnPeer(text: string): Promise<void> {
    await peer.mutate({ op: 'setText', sessionKey: SESSION, text }, { caller: 'local' });
    await vi.advanceTimersByTimeAsync(1_000);
  }

  async function reconnect(): Promise<void> {
    offline = false;
    dropReads = false;
    reopen?.({ deviceId: PEER });
    await settle();
  }

  async function watchDraft(): Promise<void> {
    await waitForComposerDraftHydration();
    stopWatching = watchRemoteComposerDraft(PEER, SESSION);
    await settle();
  }

  async function clearWhileOffline(): Promise<void> {
    offline = true;
    await watchDraft();
    clearDraft(localKey, { reason });
    await settle();
    expect(sent).toEqual([]);
  }

  async function switchAccountAndBack(): Promise<void> {
    stopWatching();
    setComposerDraftOwner('someone-else');
    await settle();
    setComposerDraftOwner(owner);
    await watchDraft();
  }

  beforeEach(async () => {
    vi.useFakeTimers({
      now: new Date('2026-12-09T09:07:00Z'),
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    localStorage.clear();
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-draft-clear-'));
    await fs.mkdir(path.join(root, 'peer'));
    peerClockAheadMs = 0;
    peer = createComposerDraftStore({
      resolveOwnerScope: () => 'peer',
      resolveProfileRoot: () => root,
      resolveFilePath: () => path.join(root, 'peer', 'composer-drafts.json'),
      now: () => Date.now() + peerClockAheadMs,
    });
    offline = false;
    dropReads = false;
    sent = [];
    stopWatching = () => {};
    vi.stubGlobal('electronAPI', {
      composerDraft: {
        list: async () => ({ drafts: [], revision: 0, clearedBySessionKey: {} }),
        mutate: async () => ({ applied: true, draft: null, revision: 1 }),
        onChanged: () => () => {},
      },
      deviceLink: {
        invoke: (_deviceId: string, channel: string, args: unknown[]) => {
          const reads = channel === COMPOSER_DRAFT_GET_CHANNEL;
          if (offline || (reads && dropReads)) return Promise.reject(new Error('[NOT_CONNECTED] offline'));
          const mutation = args[0] as ComposerDraftMutation;
          if (!reads) sent.push(mutation);
          const call = reads
            ? peer.get(args[0])
            : peer.mutate(mutation, { caller: 'remote', sourceDeviceId: 'this-computer' });
          calls.add(call);
          void call.finally(() => calls.delete(call)).catch(() => {});
          return call;
        },
        onRemotePush: () => () => {},
        onPresenceChanged: () => () => {},
        onPeerLinkReopened: (listener: typeof reopen) => {
          reopen = listener;
          return () => { reopen = undefined; };
        },
        onStatusChanged: () => () => {},
      },
    });
    await typeOnPeer('old draft');
    owner = `clear-owner-${reason}-${ownerSeq += 1}`;
    setComposerDraftOwner(owner);
    renderHook(() => useComposerDraftHost());
  });

  afterEach(async () => {
    stopWatching();
    cleanup();
    setComposerDraftOwner(null);
    vi.unstubAllGlobals();
    vi.useRealTimers();
    localStorage.clear();
    await fs.rm(root, { recursive: true, force: true });
  });

  it.each([
    { resumed: 'in the same session', switched: false },
    { resumed: 'after switching accounts and back', switched: true },
  ])('keeps and shows a draft written on the peer after an offline clear, without resending it ($resumed)', async ({ switched }) => {
    await clearWhileOffline();
    await typeOnPeer('newer on the peer');
    if (switched) await switchAccountAndBack();
    await reconnect();
    expect(await peerText()).toBe('newer on the peer');
    expect(shownText()).toBe('newer on the peer');
    expect(sentOps()).toEqual(['clear']);

    await reconnect();
    await reconnect();
    expect(sentOps()).toEqual(['clear']);
    expect(await peerText()).toBe('newer on the peer');
  });

  it('still removes the older peer draft and does not bring it back', async () => {
    await clearWhileOffline();
    await reconnect();
    expect(await peerText()).toBeNull();
    expect(shownText()).toBe('');

    await reconnect();
    expect(shownText()).toBe('');
    expect(sentOps()).toEqual(['clear']);
  });

  it('saves text typed after the offline clear over the older peer draft', async () => {
    await clearWhileOffline();
    saveDraft(localKey, { text: plainTextToComposerDocument('next message'), attachments: [] });
    await settle();
    await reconnect();
    expect(await peerText()).toBe('next message');
    expect(shownText()).toBe('next message');
    expect(sentOps()).toEqual(['clear', 'setText']);
  });

  it('keeps the peer draft typed later than text queued after the offline clear, without resending', async () => {
    await clearWhileOffline();
    saveDraft(localKey, { text: plainTextToComposerDocument('next message'), attachments: [] });
    await settle();
    await typeOnPeer('newer on the peer');
    await reconnect();
    expect(await peerText()).toBe('newer on the peer');
    expect(shownText()).toBe('newer on the peer');
    const ops = sentOps();
    await reconnect();
    expect(sentOps()).toEqual(ops);
    expect(await peerText()).toBe('newer on the peer');
    expect(shownText()).toBe('newer on the peer');
  });

  it('keeps text typed after the offline clear when it is newer than the peer draft', async () => {
    await clearWhileOffline();
    await typeOnPeer('newer on the peer');
    saveDraft(localKey, { text: plainTextToComposerDocument('next message'), attachments: [] });
    await settle();
    await reconnect();
    expect(await peerText()).toBe('next message');
    expect(shownText()).toBe('next message');
    const ops = sentOps();
    await reconnect();
    expect(sentOps()).toEqual(ops);
    expect(await peerText()).toBe('next message');
    expect(shownText()).toBe('next message');
  });

  it('removes the older peer draft right away while connected even if the peer clock runs ahead', async () => {
    peerClockAheadMs = 600_000;
    await typeOnPeer('old draft stamped by a fast clock');
    dropReads = true;
    await watchDraft();
    clearDraft(localKey, { reason });
    await settle();
    expect(await peerText()).toBeNull();
    await reconnect();
    expect(shownText()).toBe('');
    expect(sentOps()).toEqual(['clear']);
  });
});
