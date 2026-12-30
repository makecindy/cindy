// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import type { Session } from '@/lib/ccAgent.types';
import { __testing as dataOwnerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const disk = vi.hoisted(() => {
  const here = new Set<string>();
  return {
    here,
    resolve: (url: string) => {
      if (!here.has(url)) throw new Error('not on this computer');
      return { absPath: `/here/${encodeURIComponent(url)}`, mimeType: url.endsWith('.webp') ? 'image/webp' : 'image/png' };
    },
  };
});

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), warning: vi.fn() } }));
vi.mock('../../main/device-link/mediaTransfer.desktop', () => ({
  uploadLocalFile: vi.fn(async (file: string) => ({
    key: `uploads/${file.split('%2F').pop()}`, contentType: file.endsWith('.webp') ? 'image/webp' : 'image/png', size: 10, sha256: 'a'.repeat(64),
  })),
  uploadBuffer: vi.fn(), removeRemote: vi.fn(async () => {}), mimeOf: () => 'image/png',
}));
vi.mock('../../main/imageCacheStore.desktop', () => ({ resolveSafe: disk.resolve }));
vi.mock('../../main/cindy-media/blobStore.desktop', () => ({ resolveSafe: disk.resolve }));
vi.mock('../../main/maker-ipc/reviewOutboundInput', () => ({ withPreparedOutboundReview: vi.fn() }));
vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []), around: vi.fn(async () => []), create: vi.fn(async () => ({})), updateContent: vi.fn(async () => ({})),
}));
vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => { throw new Error('[NOT_FOUND] missing'); }),
  update: vi.fn(async () => ({})), touchUserSend: vi.fn(async () => ({})),
  rewindCommit: vi.fn(), rewindPreview: vi.fn(async () => ({ canRewind: false })),
}));
vi.mock('@/lib/sessionsBus', () => ({ emitPatch: vi.fn() }));
vi.mock('@/lib/userPromptStore', () => ({ getUserPrompt: () => '' }));

import { UserMessageEditBox } from '@/components/chat/UserMessageEditBox';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { __resetStickySessionOriginForTest } from '@/features/device-link/stickySessionOrigin';
import * as editLastUserMessage from '@/lib/editLastUserMessage';
import { findEditImageDevice } from '@/lib/editRemoteImages';
import { ApiError } from '@/lib/httpClient';
import { makerChatStore } from '@/lib/makerChatStore';
import type { RewindDraftImage } from '@/lib/rewindDraftAttachments';
import * as sessionService from '@/lib/sessionService';
import { toast } from '@/lib/toast';
import { readUserMessageEditDraft } from '@/lib/userMessageEditDrafts';
import { rewriteOutboundMedia } from '../../main/device-link/outboundMedia';
import { parseRemoteMediaUrl } from '../../shared/remoteMediaUrl';

const DEVICE = 'computer-x';
const LEGACY = 'xdt-image://task/shot.png';
const BLOB = `cindy-media://blobs/${'c'.repeat(64)}.png`;
const BASE = 'xdt-image://task/base.png';
const STROKES = [{ points: [{ x: 0.1, y: 0.2 }, { x: 0.3, y: 0.4 }] }];
const UNAVAILABLE = 'chat.userMessage.editImagesUnavailable';

type SentItem = { files?: Array<Record<string, unknown>>; persistedContent?: string };
type Push = { deviceId: string; channel: string; payload: unknown };

const image = (url: string, extra: Record<string, unknown> = {}) =>
  ({ url, mimeType: 'image/png', originalName: 'shot.png', ...extra }) as RewindDraftImage;

describe('editing a sent message with images in a task on another computer', () => {
  let sequence = 0;
  let sessionId: string;
  let rows: Array<Record<string, unknown>>;
  let sent: SentItem[];
  let fetched: string[];
  let holder: string;
  let hanging: Set<string>;
  let fetchOriginal: (url: string) => Promise<void>;
  let push: (event: Push) => void;
  const stop = vi.fn();
  const onSent = vi.fn();
  const onCancel = vi.fn();
  const rewind = vi.mocked(sessionService.rewindCommit);

  const userRow = (clientId: string, second: number) => ({
    id: clientId, clientId, role: 'user', content: 'look', createdAt: new Date(second * 1000).toISOString(),
  });
  const projection = (id: string, pendingQueue: unknown[] = []) => ({
    sessionId: id, pendingQueue, steeringQueueClientIds: [], queuePaused: false, queueExpanded: false,
    queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false, error: null, recovery: null, errorRetryText: null,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    sessionId = `edit-images-${sequence++}`;
    rows = [userRow('message', 1)];
    sent = [];
    fetched = [];
    holder = DEVICE;
    hanging = new Set();
    fetchOriginal = async () => {};
    disk.here.clear();
    dataOwnerTesting.reset();
    setDataOwnerGeneration('edit-owner', 0);
    __resetStickySessionOriginForTest();
    vi.stubGlobal('Image', class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(url: string) {
        if (hanging.has(url)) return;
        queueMicrotask(() => (disk.here.has(url) ? this.onload?.() : this.onerror?.()));
      }
    });
    const off = () => () => {};
    let copies = 0;
    window.electronAPI = {
      logToMain: () => {},
      remoteOutbox: { list: async () => [], upsert: async () => {}, remove: async () => {}, removeSession: async () => {} },
      cacheMediaForSession: async ({ url }: { url: string }) => {
        const remote = parseRemoteMediaUrl(url);
        if (remote) {
          expect(remote.origin).toEqual({ kind: 'device', deviceId: holder });
          fetched.push(remote.origUrl);
          await fetchOriginal(remote.origUrl);
        } else {
          disk.resolve(url);
        }
        const name = `${remote ? 'original' : 'private'}-${++copies}.webp`;
        const copy = `xdt-image://${sessionId}/${name}`;
        disk.here.add(copy);
        return { url: copy, name, ext: '.webp', mimeType: 'image/webp', size: 10 };
      },
      maker: {
        onEvent: off, onStatusChanged: off, onInputProjection: off, onInteractionRequest: off, onInteractionDismissed: off,
        input: { getProjection: async (id: string) => projection(id) },
      },
      localDb: { messages: { onCreated: off } },
      onUsageMessageTurnCost: off,
      deviceLink: {
        invoke: async (_device: string, channel: string, args: unknown[]) => {
          if (channel === 'maker:input:enqueue') {
            const [, item] = await rewriteOutboundMedia(channel, args);
            sent.push(item as SentItem);
            return projection(sessionId);
          }
          if (channel === 'maker:input:get-projection') return projection(sessionId);
          if (channel === 'local-db:messages:list') return rows;
          if (channel === 'local-db:messages:view') throw new Error('[CHANNEL_NOT_ALLOWED] unsupported');
          return null;
        },
        onRemotePush: (handler: typeof push) => { push = handler; return () => {}; },
        onStatusChanged: off, onPresenceChanged: off,
      },
    } as unknown as typeof window.electronAPI;
    rewind.mockImplementation(async (id) => ({
      id, model: 'model', effort: 'medium', permissionMode: 'default', workingDir: '/work',
    }) as Session);
    makerChatStore.initGlobalListeners();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    makerChatStore.__teardownGlobalListeners();
    remoteProjectsStore.clear();
    vi.unstubAllGlobals();
    dataOwnerTesting.reset();
  });

  function Box({ images, id, message = 'message' }: { images: RewindDraftImage[]; id: string; message?: string }) {
    const state = useSyncExternalStore(
      (notify) => makerChatStore.subscribe(id, notify),
      () => makerChatStore.getSnapshot(id),
    );
    const latest = state.messages.filter((message) => message.role === 'user').at(-1);
    return (
      <UserMessageEditBox
        sessionId={id} messageClientId={message} initialText="look" images={images} workingDir="/work"
        sessionRunning={state.agentStatus.isRunning}
        sendBlockedReason={latest && latest.clientId !== message ? 'newer message' : undefined}
        onRequestStop={stop} onCancel={onCancel} onSent={onSent}
      />
    );
  }

  async function open(images: RewindDraftImage[]) {
    remoteProjectsStore.setDeviceSessions(DEVICE, DEVICE, [{ id: sessionId } as Session]);
    makerChatStore.enterView(sessionId);
    makerChatStore.ensureInitialMessages(sessionId);
    await vi.waitFor(() => expect(makerChatStore.getSnapshot(sessionId).messages).toHaveLength(1));
    const view = render(<Box images={images} id={sessionId} />);
    const button = (label: string) =>
      [...view.container.querySelectorAll('button')].find((item) => item.textContent?.includes(label))!;
    fireEvent.change(view.container.querySelector('textarea')!, { target: { value: 'look again' } });
    return {
      ...view,
      send: () => fireEvent.click(button('editSend')),
      cancel: () => button('editCancel'),
      text: () => view.container.querySelector('textarea')!.value,
    };
  }

  const setRunning = (isRunning: boolean, seq?: number) => act(async () => {
    push({
      deviceId: DEVICE, channel: 'maker:event',
      payload: {
        sessionId,
        event: {
          type: 'status', data: { status: isRunning ? 'Working' : 'Done', isRunning },
          ...(seq === undefined ? {} : { hostTurn: { runtime: 'host-run', seq } }),
        },
      },
    });
    expect(makerChatStore.getSnapshot(sessionId).agentStatus.isRunning).toBe(isRunning);
  });

  const queueMessage = () => act(async () => {
    push({
      deviceId: DEVICE, channel: 'maker:input:projection',
      payload: projection(sessionId, [{ clientId: 'queued', content: 'next', createdAt: new Date().toISOString() }]),
    });
  });

  function holdFetch() {
    let release = () => {};
    let fail = () => {};
    fetchOriginal = () => new Promise<void>((resolve, reject) => {
      release = resolve;
      fail = () => reject(new Error('offline'));
    });
    return {
      release: () => act(async () => release()),
      fail: () => act(async () => fail()),
      started: () => waitFor(() => expect(fetched).toHaveLength(1)),
    };
  }

  function expectUntouched(box: { text: () => string }) {
    expect(rewind).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect(onSent).not.toHaveBeenCalled();
    expect(box.text()).toBe('look again');
    expect(readUserMessageEditDraft(sessionId, 'message')).toBe('look again');
  }

  it('uses the copy on this computer without asking the other one', async () => {
    disk.here.add(LEGACY);
    const box = await open([image(LEGACY)]);
    box.send();
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(fetched).toEqual([]);
    expect(rewind).toHaveBeenCalledTimes(1);
  });

  it.each([['legacy', LEGACY], ['media library', BLOB]])(
    'brings a %s image here before rewinding, then uploads it',
    async (_kind, url) => {
      const hold = holdFetch();
      const box = await open([image(url)]);
      box.send();
      await hold.started();
      expect(rewind).not.toHaveBeenCalled();
      await hold.release();
      await waitFor(() => expect(sent).toHaveLength(1));
      expect(fetched).toEqual([url]);
      expect(sent[0]!.files).toMatchObject([
        { name: 'shot.png', mimeType: 'image/webp', url: expect.stringMatching(/^xdt-oss-attach:/) },
      ]);
      expect(onSent).toHaveBeenCalledTimes(1);
    },
  );

  it('fetches a repeated image once and keeps the order of all images', async () => {
    disk.here.add(BASE);
    const box = await open([
      image(LEGACY, { originalName: 'one.png' }), image(BASE, { originalName: 'two.png' }),
      image(BLOB, { originalName: 'three.png' }), image(LEGACY, { originalName: 'four.png' }),
    ]);
    box.send();
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(fetched).toEqual([LEGACY, BLOB]);
    expect(sent[0]!.files!.map((file) => file.name)).toEqual(['one.png', 'two.png', 'three.png', 'four.png']);
  });

  it.each(['offline', 'image too large'])(
    'keeps the message and the running task when one image cannot be retrieved: %s',
    async (reason) => {
      fetchOriginal = async (url) => { if (url === BLOB) throw new Error(reason); };
      const box = await open([image(LEGACY), image(BLOB)]);
      await setRunning(true);
      box.send();
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNAVAILABLE));
      expect(stop).not.toHaveBeenCalled();
      expectUntouched(box);

      fetchOriginal = async () => {};
      await setRunning(false);
      box.send();
      await waitFor(() => expect(sent).toHaveLength(1));
      expect(fetched).toEqual([LEGACY, BLOB, BLOB]);
    },
  );

  it('gives up after 60 seconds for the whole message and starts no further download', async () => {
    const box = await open([image(LEGACY), image(BLOB), image(BASE)]);
    vi.useFakeTimers();
    fetchOriginal = () => new Promise((resolve) => { setTimeout(resolve, 40_000); });
    box.send();
    await act(() => vi.advanceTimersByTimeAsync(59_000));
    expect(toast.error).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(toast.error).toHaveBeenCalledWith(UNAVAILABLE);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(fetched).toEqual([LEGACY, BLOB]);
    expect(stop).not.toHaveBeenCalled();
    expectUntouched(box);
  });

  it('gives up when an image arrives after the limit even if the timer has not fired', async () => {
    const hold = holdFetch();
    const box = await open([image(LEGACY)]);
    vi.useFakeTimers({ toFake: ['Date'] });
    box.send();
    await hold.started();
    vi.setSystemTime(Date.now() + 61_000);
    await hold.release();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNAVAILABLE));
    expectUntouched(box);

    box.send();
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(fetched).toEqual([LEGACY]);
  });

  it('fetches an image whose check on this computer gets no answer within 3 seconds', async () => {
    hanging.add(LEGACY);
    const box = await open([image(LEGACY)]);
    vi.useFakeTimers();
    box.send();
    await act(() => vi.advanceTimersByTimeAsync(2_900));
    expect(fetched).toEqual([]);
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(fetched).toEqual([LEGACY]);
  });

  it('stops the turn that was already running only after the image is here', async () => {
    const hold = holdFetch();
    const box = await open([image(LEGACY)]);
    await setRunning(true);
    box.send();
    await hold.started();
    expect(stop).not.toHaveBeenCalled();
    await hold.release();
    await waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
    expect(rewind).not.toHaveBeenCalled();
    await setRunning(false);
    await waitFor(() => expect(sent).toHaveLength(1));
  });

  it.each([
    ['a turn starts', null, async () => { await setRunning(true); }],
    ['the running turn ends and another starts', 1, async () => { await setRunning(false, 1); await setRunning(true, 2); }],
    ['the next turn is reported without the end of the previous one', 1, async () => { await setRunning(true, 2); }],
    ['a turn is numbered for the first time', undefined, async () => { await setRunning(true, 2); }],
    ['a message is queued', 1, queueMessage],
    ['a newer message arrives', 1, () => act(async () => {
      rows = [...rows, userRow('newer', 2)];
      push({ deviceId: DEVICE, channel: 'local-db:messages:created', payload: { sessionId, message: rows[1] } });
      await vi.waitFor(() => expect(makerChatStore.getSnapshot(sessionId).messages).toHaveLength(2));
    })],
  ])('neither stops nor rewinds when %s during retrieval', async (_what, turnBefore, change) => {
    const hold = holdFetch();
    const box = await open([image(LEGACY)]);
    if (turnBefore !== null) await setRunning(true, turnBefore);
    box.send();
    await hold.started();
    await change();
    await hold.release();
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.error).not.toHaveBeenCalledWith(UNAVAILABLE);
    expect(stop).not.toHaveBeenCalled();
    expectUntouched(box);
  });

  it('does not stop a turn that the other computer reports only when rewinding', async () => {
    rewind.mockRejectedValue(new ApiError('SESSION_RUNNING', 409, 'running'));
    const box = await open([image(LEGACY)]);
    box.send();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('chat.userMessage.editFailed'));
    expect(rewind).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect(box.text()).toBe('look again');
  });

  async function sendWhileOnlyTheOtherComputerIsRunning() {
    rewind.mockRejectedValueOnce(new ApiError('SESSION_RUNNING', 409, 'running'));
    const box = await open([image(LEGACY)]);
    box.send();
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(fetched).toEqual([LEGACY]);
    expect(stop).not.toHaveBeenCalled();
    return box;
  }

  it('reuses the fetched image on the next click, then stops the turn and sends', async () => {
    const box = await sendWhileOnlyTheOtherComputerIsRunning();
    rewind.mockRejectedValueOnce(new ApiError('SESSION_RUNNING', 409, 'running'));
    vi.useFakeTimers();
    box.send();
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(fetched).toEqual([LEGACY]);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.files).toMatchObject([{ name: 'shot.png', url: expect.stringMatching(/^xdt-oss-attach:/) }]);
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the account changed', () => setDataOwnerGeneration('another-owner', 1)],
    ['the task moved to another computer', () => {
      holder = 'computer-y';
      remoteProjectsStore.setDeviceSessions(holder, holder, [{ id: sessionId } as Session]);
      remoteProjectsStore.setDeviceSessions(DEVICE, DEVICE, []);
    }],
    ['the box shows another message', (box: Awaited<ReturnType<typeof open>>) => {
      rows = [userRow('another', 2)];
      push({ deviceId: DEVICE, channel: 'local-db:messages:created', payload: { sessionId, message: rows[0] } });
      box.rerender(<Box images={[image(LEGACY)]} id={sessionId} message="another" />);
    }],
    ['the fetched copy is gone', () => {
      for (const url of disk.here) if (url.includes('/original-')) disk.here.delete(url);
    }],
  ])('fetches the image again on the next click when %s', async (_what, change) => {
    const box = await sendWhileOnlyTheOtherComputerIsRunning();
    await act(async () => { change(box); });
    box.send();
    await waitFor(() => expect(fetched).toEqual([LEGACY, LEGACY]));
  });

  it('retries a rewind that waits for the stopped turn without fetching again', async () => {
    rewind.mockRejectedValueOnce(new ApiError('SESSION_RUNNING', 409, 'running'));
    const box = await open([image(LEGACY)]);
    await setRunning(true);
    box.send();
    await waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
    vi.useFakeTimers();
    await setRunning(false);
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(rewind).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(1);
    expect(fetched).toEqual([LEGACY]);
  });

  it('can be cancelled while images are on their way', async () => {
    const hold = holdFetch();
    const box = await open([image(LEGACY)]);
    box.send();
    await hold.started();
    expect(box.cancel().disabled).toBe(false);
    fireEvent.click(box.cancel());
    expect(onCancel).toHaveBeenCalledTimes(1);
    await hold.release();
    expect(rewind).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('ignores an image that arrives after the box was closed and opened again', async () => {
    const hold = holdFetch();
    const box = await open([image(LEGACY)]);
    box.send();
    await hold.started();
    box.unmount();
    const reopened = render(<Box images={[image(LEGACY)]} id={sessionId} />);
    await hold.release();
    expectUntouched({ text: () => reopened.container.querySelector('textarea')!.value });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each([
    ['the account changes', () => setDataOwnerGeneration('another-owner', 1)],
    ['the task moves to another computer', () => {
      remoteProjectsStore.setDeviceSessions('computer-y', 'computer-y', [{ id: sessionId } as Session]);
      remoteProjectsStore.setDeviceSessions(DEVICE, DEVICE, []);
    }],
    ['the box shows another task', (box: Awaited<ReturnType<typeof open>>) =>
      box.rerender(<Box images={[image(LEGACY)]} id={`${sessionId}-other`} />)],
  ])('drops the edit when %s during retrieval', async (_what, change) => {
    const hold = holdFetch();
    const box = await open([image(LEGACY)]);
    box.send();
    await hold.started();
    await act(async () => { change(box); });
    await hold.release();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('chat.userMessage.editFailed'));
    expect(rewind).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  const closeBox = async (box: Awaited<ReturnType<typeof open>>) => { box.unmount(); };

  it.each([
    ['the box is closed', 'was fetched', false, closeBox],
    ['the box is closed', 'was here already', true, closeBox],
    ['a message is queued', 'was fetched', false, queueMessage],
    ['a message is queued', 'was here already', true, queueMessage],
  ])('checks once more right before rewinding when %s and the image %s', async (_what, _where, here, change) => {
    if (here) disk.here.add(LEGACY);
    const box = await open([image(LEGACY)]);
    const invoke = window.electronAPI.deviceLink.invoke;
    let answer: (() => void) | undefined;
    window.electronAPI.deviceLink.invoke = (async (device: string, channel: string, args: unknown[]) => {
      if (channel === 'local-db:messages:list') {
        await new Promise<void>((resolve) => { answer = resolve; });
      }
      return invoke(device, channel, args);
    }) as typeof invoke;
    box.send();
    await waitFor(() => expect(answer).toBeDefined());
    expect(fetched).toEqual(here ? [] : [LEGACY]);
    await change(box);
    await act(async () => answer!());
    expect(rewind).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it('keeps an annotated image editable when its original is on this computer', async () => {
    disk.here.add(BASE);
    const { editImages } = await sendAndReadImages([
      image(LEGACY, { annotationSourceUrl: BASE, annotationStrokes: STROKES }),
    ]);
    expect(fetched).toEqual([]);
    expect(editImages).toMatchObject([{ url: LEGACY, annotationSourceUrl: BASE, annotationStrokes: STROKES }]);
  });

  it('fetches only the finished picture when the annotated original is missing', async () => {
    const { editImages } = await sendAndReadImages([
      image(LEGACY, { annotationSourceUrl: BASE, annotationStrokes: STROKES }),
    ]);
    expect(fetched).toEqual([LEGACY]);
    expect(editImages).toEqual([{
      url: expect.stringMatching(/original-1/), mimeType: 'image/webp', originalName: 'shot.png', baseAnnotated: true,
    }]);
  });

  async function sendAndReadImages(images: RewindDraftImage[]) {
    const commit = vi.spyOn(editLastUserMessage, 'commitEditAndResendWithRunningRetry').mockResolvedValue(true);
    const box = await open(images);
    box.send();
    await waitFor(() => expect(commit).toHaveBeenCalledTimes(1));
    const editImages = commit.mock.calls[0]![0].images;
    commit.mockRestore();
    return { editImages };
  }

  it('leaves tasks shared by someone else and tasks on this computer as they were', () => {
    remoteProjectsStore.setDeviceSessions(sharedTaskHostPeer('shared-1', 'computer-z'), 'host', [{ id: 'shared' } as Session]);
    expect(findEditImageDevice('local-task', [image(LEGACY)])).toBeUndefined();
    expect(findEditImageDevice('shared', [image(LEGACY)])).toBeUndefined();
  });
});
