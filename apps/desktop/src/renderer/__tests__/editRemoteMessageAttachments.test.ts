import { promises as fsp } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { __testing as dataOwnerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const HOST_FILE = 'C:\\Users\\sam\\AppData\\cindy-host-only\\report.pdf';
const HOST_IMAGE = `cindy-media://blobs/${'c'.repeat(64)}.png`;

vi.mock('../../main/device-link/mediaTransfer.desktop', () => ({
  uploadLocalFile: vi.fn(async (file: string) => {
    await fsp.stat(file);
    throw new Error('expected the file to be missing here');
  }),
  uploadBuffer: vi.fn(), removeRemote: vi.fn(async () => {}), mimeOf: () => 'application/pdf',
}));
vi.mock('../../main/imageCacheStore.desktop', () => ({ resolveSafe: vi.fn() }));
vi.mock('../../main/cindy-media/blobStore.desktop', () => ({
  resolveSafe: () => ({ absPath: '/cindy-host-only/blob.png', mimeType: 'image/png' }),
}));
vi.mock('../../main/maker-ipc/reviewOutboundInput', () => ({ withPreparedOutboundReview: vi.fn() }));
vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []), around: vi.fn(async () => []), create: vi.fn(async () => ({})), updateContent: vi.fn(async () => ({})),
}));
vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => { throw new Error('[NOT_FOUND] missing'); }),
  update: vi.fn(async () => ({})), touchUserSend: vi.fn(async () => ({})), rewindCommit: vi.fn(),
}));
vi.mock('@/lib/sessionsBus', () => ({ emitPatch: vi.fn() }));
vi.mock('@/lib/userPromptStore', () => ({ getUserPrompt: () => '' }));

import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { mergeIncomingAttachments } from '@/lib/composerDraftStore';
import { fromOutboxAttachments, toOutboxAttachments } from '@/lib/desktopRemoteOutbox';
import { commitEditAndResend } from '@/lib/editLastUserMessage';
import { makerChatStore } from '@/lib/makerChatStore';
import { serializeAttachedFiles } from '@/lib/messageAttachmentPayload';
import { buildRewindDraftAttachments } from '@/lib/rewindDraftAttachments';
import * as sessionService from '@/lib/sessionService';
import { rewriteOutboundMedia } from '../../main/device-link/outboundMedia';
import { setStructuredDiagnosticRecorder } from '../../main/log-upload/diagnosticSink';
import { parseDesktopRemoteOutboxRecord } from '../../main/maker-host/remoteOutboxStoreCore';

describe('editing a sent message of a task on another computer', () => {
  let sequence = 0;
  let sent: Array<{ files?: Array<Record<string, unknown>>; persistedContent?: string }>;
  let diagnostics: Array<{ code?: string; meta?: Record<string, unknown> }>;

  const projection = (sessionId: string) => ({
    sessionId, pendingQueue: [], steeringQueueClientIds: [], queuePaused: false, queueExpanded: false,
    queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false, error: null, recovery: null, errorRetryText: null,
  });

  beforeEach(() => {
    sent = [];
    diagnostics = [];
    setStructuredDiagnosticRecorder((input) => { diagnostics.push(input as typeof diagnostics[number]); });
    dataOwnerTesting.reset();
    setDataOwnerGeneration('edit-owner', 0);
    const off = () => () => {};
    vi.stubGlobal('window', {
      electronAPI: {
        logToMain: () => {},
        remoteOutbox: { list: async () => [], upsert: async () => {}, remove: async () => {}, removeSession: async () => {} },
        cacheMediaForSession: async () => { throw new Error('not on this computer'); },
        maker: {
          onEvent: off, onStatusChanged: off, onInputProjection: off, onInteractionRequest: off, onInteractionDismissed: off,
          input: { getProjection: async (sessionId: string) => projection(sessionId) },
        },
        localDb: { messages: { onCreated: off } },
        onUsageMessageTurnCost: off,
        deviceLink: {
          invoke: async (_device: string, channel: string, args: unknown[]) => {
            const sessionId = args[0] as string;
            if (channel === 'maker:input:enqueue') {
              const [, item] = await rewriteOutboundMedia(channel, args);
              sent.push(item as typeof sent[number]);
              return projection(sessionId);
            }
            if (channel === 'maker:input:get-projection') return projection(sessionId);
            if (channel === 'local-db:messages:list') {
              return [{ id: 'row', clientId: 'message', role: 'user', content: 'read this', createdAt: 1 }];
            }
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
    setStructuredDiagnosticRecorder(null);
    vi.unstubAllGlobals();
    dataOwnerTesting.reset();
  });

  async function edit(message: Pick<Parameters<typeof commitEditAndResend>[0], 'files' | 'images'>) {
    const sessionId = `edit-task-${sequence++}`;
    remoteProjectsStore.setDeviceSessions('computer-b', 'computer-b', [{ id: sessionId } as Session]);
    makerChatStore.enterView(sessionId);
    vi.mocked(sessionService.rewindCommit).mockResolvedValue({
      id: sessionId, model: 'model', effort: 'medium', permissionMode: 'default', workingDir: 'C:\\work',
    } as Session);
    await commitEditAndResend({ sessionId, clientId: 'message', text: 'read this again', fallbackWorkingDir: 'C:\\work', ...message });
    await vi.waitFor(() => expect(sent.length + diagnostics.length).toBeGreaterThan(0));
  }

  it('sends the file the other computer already has instead of reading its path here', async () => {
    await edit({ files: [{ name: 'report.pdf', path: HOST_FILE }] });
    expect(diagnostics).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.files).toMatchObject([{ name: 'report.pdf', path: HOST_FILE, stagedPathShared: true }]);
    expect(sent[0]!.files![0]).not.toHaveProperty('remoteMaterializedOnTarget');
    expect(JSON.parse(sent[0]!.persistedContent!)).toMatchObject({ files: [{ name: 'report.pdf', path: HOST_FILE }] });
  });

  it('sends the image the other computer already has when there is no copy here', async () => {
    await edit({ images: [{ url: HOST_IMAGE, mimeType: 'image/png', originalName: 'shot.png' }] });
    expect(diagnostics).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.files).toMatchObject([{ url: HOST_IMAGE, path: HOST_IMAGE }]);
    expect(JSON.parse(sent[0]!.persistedContent!)).toMatchObject({ images: [{ url: HOST_IMAGE }] });
  });

  describe('attachments put back into the input box', () => {
    const restored = () => buildRewindDraftAttachments({
      files: [{ name: 'report.pdf', path: HOST_FILE }],
      images: [{ url: HOST_IMAGE, mimeType: 'image/png', originalName: 'shot.png' }],
      deviceId: 'computer-b',
    });
    const onTarget = (files: ReturnType<typeof restored>, device: string | null) =>
      serializeAttachedFiles(files, device)!.map((file) => file.remoteMaterializedOnTarget === true);

    it('stay when the other computer reports a draft without them', () => {
      const files = restored();
      expect(mergeIncomingAttachments(files, [], 'computer-b').map((file) => file.id)).toEqual(files.map((file) => file.id));
    });

    it('are only treated as present on the computer that holds them', () => {
      expect(onTarget(restored(), 'computer-b')).toEqual([true, true]);
      expect(onTarget(restored(), 'computer-c')).toEqual([false, false]);
      expect(onTarget(restored(), null)).toEqual([false, false]);
    });

    it('are uploaded again once an image has new marks to draw', () => {
      const [image] = restored();
      expect(onTarget([{ ...image!, annotationStrokes: [{ points: [{ x: 0.1, y: 0.2 }] }] }], 'computer-b')).toEqual([false]);
    });

    it('keep their computer in the saved outbox', () => {
      const record = parseDesktopRemoteOutboxRecord(JSON.parse(JSON.stringify({
        kind: 'message', id: 'message:one', deviceId: 'computer-b', deviceName: 'computer-b', sessionId: 'task', clientId: 'one',
        createdAt: 1, updatedAt: 1, localSeq: 1, state: 'failed', deliveryMode: 'queue',
        queued: { clientId: 'one', content: 'read this', createdAt: '2026-01-01T00:00:00.000Z', attachments: toOutboxAttachments(restored()) },
      })));
      expect(record?.kind).toBe('message');
      const saved = record?.kind === 'message' ? fromOutboxAttachments(record.queued.attachments)! : [];
      expect(onTarget(saved, 'computer-b')).toEqual([true, true]);
    });
  });
});
