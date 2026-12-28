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
vi.mock('@/lib/userPromptStore', () => ({ getUserPrompt: () => '' }));

import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { makerChatStore } from '@/lib/makerChatStore';
import { countPathsFromOtherDevice } from '@/lib/messageAttachmentPayload';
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
  ])('counts %s', (_name, file, target, count) => {
    expect(countPathsFromOtherDevice([file], target)).toBe(count);
  });

  it('counts only the affected files of a message', () => {
    expect(countPathsFromOtherDevice([onB, pickedHere, imageOnB], 'computer-c')).toBe(2);
    expect(countPathsFromOtherDevice(undefined, 'computer-c')).toBe(0);
  });

  describe('when a message is sent', () => {
    let sequence = 0;
    let running: boolean;
    let sent: unknown[];
    let logged: string[];

    const projection = (sessionId: string) => ({
      sessionId, pendingQueue: [], steeringQueueClientIds: [], queuePaused: false, queueExpanded: false,
      queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false, error: null, recovery: null, errorRetryText: null,
    });

    beforeEach(() => {
      running = false;
      sent = [];
      logged = [];
      dataOwnerTesting.reset();
      setDataOwnerGeneration('path-owner', 0);
      const off = () => () => {};
      vi.stubGlobal('window', {
        electronAPI: {
          logToMain: (_level: string, _scope: string, message: string) => { logged.push(message); },
          remoteOutbox: { list: async () => [], upsert: async () => {}, remove: async () => {}, removeSession: async () => {} },
          maker: {
            onEvent: off, onStatusChanged: off, onInputProjection: off, onInteractionRequest: off, onInteractionDismissed: off,
            input: { getProjection: async (sessionId: string) => projection(sessionId) },
          },
          localDb: { messages: { onCreated: off } },
          onUsageMessageTurnCost: off,
          deviceLink: {
            invoke: async (_device: string, channel: string, args: unknown[]) => {
              const sessionId = args[0] as string;
              if (channel === 'maker:input:enqueue' || channel === 'maker:input:steer') {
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
      return logged.filter((message) => message.startsWith('attachment path from another device'));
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
  });
});
