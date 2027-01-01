import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import type { AttachedFile } from '@/lib/fileTypes';
import { __testing as dataOwnerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []), around: vi.fn(async () => []), create: vi.fn(async () => ({})), updateContent: vi.fn(async () => ({})),
}));
vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => { throw new Error('[NOT_FOUND] missing'); }), update: vi.fn(async () => ({})), touchUserSend: vi.fn(async () => ({})),
}));
vi.mock('@/lib/sessionsBus', () => ({ emitPatch: vi.fn() }));
vi.mock('@/lib/userPromptStore', () => ({ getUserPrompt: () => '', getUserPromptRevision: () => undefined }));

import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { makerChatStore } from '@/lib/makerChatStore';
import * as sessionService from '@/lib/sessionService';
import { countPathsFromOtherDevice, serializeAttachedFiles } from '@/lib/messageAttachmentPayload';
import { createAttachmentNormalizer } from '../../main/maker-ipc/normalizeAttachments';
import { rewriteToRemoteMedia } from '../../shared/remoteMediaUrl';

const onB: AttachedFile = {
  id: 'pdf', name: 'private-name.pdf', path: '/stored-on-b/private-name.pdf', ext: '.pdf', size: 512, category: 'pdf', mimeType: 'application/pdf',
  remoteTargetDeviceId: 'computer-b', remoteStagedPath: '/stored-on-b/private-name.pdf', remoteMaterializedSourcePath: '/stored-on-b/private-name.pdf',
};
const pickedHere: AttachedFile = {
  ...onB, id: 'picked', path: '/picked/private-name.pdf', remoteMaterializedSourcePath: '/picked/private-name.pdf',
};
const blob = `cindy-media://blobs/${'b'.repeat(64)}.png`;
const imageOnB: AttachedFile = {
  ...onB, id: 'image', name: 'shot.png', path: '/stored-on-b/shot.png', ext: '.png', category: 'image', mimeType: 'image/png',
  remoteStagedPath: '/stored-on-b/shot.png', remoteMaterializedSourcePath: '/stored-on-b/shot.png',
};

const count = (files: AttachedFile[] | undefined, target: string | null) =>
  countPathsFromOtherDevice(serializeAttachedFiles(files, target), files, target ? 'device' : 'local');

describe('attachments whose path belongs to another computer', () => {
  it.each<[string, AttachedFile, string | null, number]>([
    ['a file after the task moved to another computer', onB, 'computer-c', 1],
    ['a file after the task came back here', onB, null, 1],
    ['a file while the task stays on its computer', onB, 'computer-b', 0],
    ['a file picked here and uploaded to the previous computer', pickedHere, 'computer-c', 0],
    ['a file that was never uploaded', { ...pickedHere, remoteTargetDeviceId: undefined, remoteStagedPath: undefined }, 'computer-c', 0],
    ['an image without a media address', imageOnB, 'computer-c', 1],
    ['an image with media stored here', { ...imageOnB, url: blob }, 'computer-c', 0],
    ['an image with inline bytes', { ...imageOnB, base64: 'aGk=' }, 'computer-c', 0],
    ['an image whose media is on the other computer, sent to a third one', { ...imageOnB, url: rewriteToRemoteMedia(blob, 'computer-b') }, 'computer-c', 0],
    ['an image whose media is on the other computer, sent here', { ...imageOnB, url: rewriteToRemoteMedia(blob, 'computer-b') }, null, 1],
  ])('counts %s', (_name, file, target, expected) => {
    expect(count([file], target)).toBe(expected);
  });

  it('counts only the affected files of a message', () => {
    expect(count([onB, pickedHere, imageOnB], 'computer-c')).toBe(2);
    expect(count(undefined, 'computer-c')).toBe(0);
  });

  describe('when a message is sent', () => {
    let sequence = 0;
    let running: boolean;
    let sent: unknown[];
    let logged: string[];
    let enqueueHere: (sessionId: string, item: unknown) => Promise<void>;
    let failNextSend: boolean;
    const recorded = () => logged.filter((message) => message.startsWith('attachment path from another device'));

    const projection = (sessionId: string) => ({
      sessionId, pendingQueue: [], steeringQueueClientIds: [], queuePaused: false, queueExpanded: false,
      queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false, error: null, recovery: null, errorRetryText: null,
    });

    beforeEach(() => {
      running = false;
      sent = [];
      logged = [];
      failNextSend = false;
      enqueueHere = async (_sessionId, item) => { sent.push(item); };
      dataOwnerTesting.reset();
      setDataOwnerGeneration('path-owner', 0);
      const off = () => () => {};
      vi.stubGlobal('window', {
        electronAPI: {
          logToMain: (_level: string, _scope: string, message: string) => { logged.push(message); },
          remoteOutbox: { list: async () => [], upsert: async () => {}, remove: async () => {}, removeSession: async () => {} },
          maker: {
            onEvent: off, onStatusChanged: off, onInputProjection: off, onInteractionRequest: off, onInteractionDismissed: off,
            input: {
              getProjection: async (sessionId: string) => projection(sessionId),
              enqueue: async (sessionId: string, item: unknown) => {
                await enqueueHere(sessionId, item);
                return projection(sessionId);
              },
            },
          },
          localDb: { messages: { onCreated: off } },
          onUsageMessageTurnCost: off,
          deviceLink: {
            invoke: async (_device: string, channel: string, args: unknown[]) => {
              const sessionId = args[0] as string;
              if (channel === 'maker:input:enqueue' || channel === 'maker:input:steer') {
                if (failNextSend) {
                  failNextSend = false;
                  throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] offline');
                }
                sent.push(args[1]);
                return channel === 'maker:input:steer' ? true : { ...projection(sessionId), pendingQueue: running ? [args[1]] : [] };
              }
              if (channel === 'maker:input:get-projection') return projection(sessionId);
              if (channel === 'local-db:messages:list') return [];
              if (channel === 'local-db:messages:view') throw new Error('[CHANNEL_NOT_ALLOWED] unsupported');
              return null;
            },
            onRemotePush: off, onStatusChanged: off, onPresenceChanged: off,
          },
        },
      });
      makerChatStore.initGlobalListeners();
    });

    afterEach(() => {
      makerChatStore.__teardownGlobalListeners();
      remoteProjectsStore.clear();
      vi.unstubAllGlobals();
      dataOwnerTesting.reset();
    });

    async function send(entry: 'sendMessage' | 'steerMessage', busy: boolean, file: AttachedFile) {
      const sessionId = `path-task-${sequence++}`;
      remoteProjectsStore.setDeviceSessions('computer-c', 'computer-c', [{ id: sessionId } as Session]);
      makerChatStore.enterView(sessionId);
      running = busy;
      if (busy) makerChatStore.__activeViewTest.setStreamingForTest(sessionId, true);
      const accepted = await makerChatStore[entry](sessionId, 'please read', 'model', 'medium', 'default', '/work', [file]);
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(accepted).toBe(true);
      return recorded();
    }

    it.each([
      ['send', 'sendMessage', false],
      ['queue', 'sendMessage', true],
      ['steer', 'steerMessage', true],
    ] as const)('records only the entry and count on %s and still sends the message', async (name, entry, busy) => {
      expect(await send(entry, busy, onB)).toEqual([
        `attachment path from another device {"entry":"${name}","count":1}`,
      ]);
      expect(sent[0]).toMatchObject({ files: [{ id: 'pdf', path: onB.path }] });
    });

    it.each([
      ['sendMessage', false], ['sendMessage', true], ['steerMessage', true],
    ] as const)('records nothing for a file picked here (%s, busy: %s)', async (entry, busy) => {
      expect(await send(entry, busy, pickedHere)).toEqual([]);
    });

    it.each<[string, Partial<AttachedFile>, 'local' | 'ssh', number]>([
      ['media on the other computer', { url: rewriteToRemoteMedia(blob, 'computer-b') }, 'local', 1],
      ['an upper-case media address that was not rewritten', { url: blob.replace('cindy-media', 'CINDY-MEDIA') }, 'local', 1],
      ['no media address', {}, 'local', 1],
      ['media stored here', { url: blob }, 'local', 0],
      ['the GIF format', { url: rewriteToRemoteMedia(blob, 'computer-b'), ext: '.gif' }, 'local', 0],
      ['a path without an image extension', { url: rewriteToRemoteMedia(blob, 'computer-b'), path: 'shot.dat' }, 'local', 0],
      ['a task on an SSH host', { url: rewriteToRemoteMedia(blob, 'computer-b') }, 'ssh', 0],
    ])('records an image exactly when sending reads the file at that path here: %s', async (_name, change, location, reads) => {
      const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'path-owner-'));
      try {
        const samePath = path.join(dir, path.basename(change.path ?? `shot${change.ext ?? '.png'}`));
        await fsp.writeFile(samePath, 'another file on this computer');
        const ingested: string[] = [];
        const normalizer = createAttachmentNormalizer({
          getTaskLocation: async () => location,
          isRemoteAttachmentRef: () => false,
          parseRemoteAttachmentRef: () => null,
          cindyMediaBlobStore: { mimeForExt: () => 'image/png', resolveSafe: () => ({ absPath: samePath, mimeType: 'image/png' }) },
          ingestMedia: async ({ buffer }: { buffer: Buffer }) => {
            ingested.push(buffer.toString());
            return { url: blob, refIds: [] };
          },
        } as unknown as Parameters<typeof createAttachmentNormalizer>[0]);
        enqueueHere = async (sessionId, item) => {
          sent.push(item);
          await normalizer.materializeQueuedOssAttachmentsDeferred(sessionId, item);
        };
        const file = { ...imageOnB, ...change, path: samePath, remoteStagedPath: samePath, remoteMaterializedSourcePath: samePath };
        const sessionId = `path-task-${sequence++}`;
        if (location === 'ssh') {
          vi.mocked(sessionService.get).mockResolvedValueOnce({
            id: sessionId, agentKind: 'cc', remoteHostId: 'ssh-host', sdkSessionId: null,
          } as unknown as Session);
        }
        makerChatStore.enterView(sessionId);
        makerChatStore.ensureInitialMessages(sessionId);
        if (location === 'ssh') {
          await vi.waitFor(() => expect(makerChatStore.getSnapshot(sessionId).remoteHostId).toBe('ssh-host'));
        }
        expect(await makerChatStore.sendMessage(sessionId, 'look', 'model', 'medium', 'default', '/work', [file])).toBe(true);
        expect(ingested).toEqual(reads ? ['another file on this computer'] : []);
        expect(recorded()).toHaveLength(reads);
      } finally {
        await fsp.rm(dir, { recursive: true, force: true });
      }
    });

    it('records nothing when the message is rejected before it is handed over', async () => {
      const sessionId = `path-task-${sequence++}`;
      makerChatStore.enterView(sessionId);
      expect(await makerChatStore.sendMessage(
        sessionId, 'please read', 'model', 'medium', 'default', '/work', [onB], undefined, { beforeEnqueue: async () => false },
      )).toBe(false);
      expect(sent).toEqual([]);
      expect(recorded()).toEqual([]);
    });

    it('does not bring back the state of a task cleared while the message waits', async () => {
      const sessionId = `path-task-${sequence++}`;
      makerChatStore.enterView(sessionId);
      const present: boolean[] = [];
      enqueueHere = async (id, item) => {
        present.push(makerChatStore.__hasSessionForTest(id));
        sent.push(item);
      };
      await makerChatStore.sendMessage(
        sessionId, 'please read', 'model', 'medium', 'default', '/work', [onB], undefined,
        { beforeEnqueue: async () => { makerChatStore.purgeSession(sessionId); return true; } },
      );
      expect(sent).toHaveLength(1);
      expect(recorded()).toHaveLength(1);
      expect(present).toEqual([false]);
    });

    it.each(['sendMessage', 'steerMessage'] as const)('checks the files left after annotating an image (%s)', async (entry) => {
      const sessionId = `path-task-${sequence++}`;
      remoteProjectsStore.setDeviceSessions('computer-b', 'computer-b', [{ id: sessionId } as Session]);
      makerChatStore.enterView(sessionId);
      if (entry === 'steerMessage') makerChatStore.__activeViewTest.setStreamingForTest(sessionId, true);
      const drawing = Promise.withResolvers<void>();
      const readCachedImageAsBase64 = vi.fn(async () => { await drawing.promise; throw new Error('cannot draw'); });
      Object.assign(window.electronAPI!, { readCachedImageAsBase64 });
      const annotated = {
        ...imageOnB, path: '/picked/new.png', url: blob, remoteStagedPath: undefined, remoteTargetDeviceId: undefined,
        annotationStrokes: [{ points: [{ x: 0.3, y: 0.2 }] }],
      } as AttachedFile;
      expect(await makerChatStore[entry](sessionId, 'look', 'model', 'medium', 'default', '/work', [onB, annotated])).toBe(true);
      await vi.waitFor(() => expect(readCachedImageAsBase64).toHaveBeenCalled());
      expect(recorded()).toEqual([]);
      remoteProjectsStore.setDeviceSessions('computer-b', 'computer-b', []);
      drawing.resolve();
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(recorded()).toHaveLength(1);
    });

    it('records a message once when handing it over is retried', async () => {
      vi.useFakeTimers();
      try {
        failNextSend = true;
        const sending = send('steerMessage', true, onB);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(await sending).toHaveLength(1);
        expect(failNextSend).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
