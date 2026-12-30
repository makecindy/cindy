// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JSONContent } from '@tiptap/core';
import { __testing as dataOwnerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { Session } from '@/lib/ccAgent.types';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []), around: vi.fn(async () => []), create: vi.fn(async () => ({})), updateContent: vi.fn(async () => ({})),
}));
vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => ({ model: 'model', workingDir: '/work', effort: 'medium', permissionMode: 'default' })),
  update: vi.fn(async () => ({})), touchUserSend: vi.fn(async () => ({})), rewindCommit: vi.fn(),
}));
vi.mock('@/lib/sessionsBus', async (original) => ({ ...await original<typeof import('@/lib/sessionsBus')>(), emitPatch: vi.fn() }));
vi.mock('@/lib/userPromptStore', () => ({ getUserPrompt: () => '' }));

import { expandGhostCommand } from '@/cindy-brain/ghostCommand';
import type { DeviceLinkCreateArgs } from '@/features/cc-agent/deviceLinkCreateArgs';
import { previewRemoteCreation, resumePersistedRemoteCreation } from '@/features/cc-agent/remoteSessionHandoff';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import type { BrowserCommentDraftItem } from '@/lib/browserComments';
import { getDraft, plainTextToTiptapDoc, saveDraft, setComposerDraftOwner } from '@/lib/composerDraftStore';
import type { ComposerSource } from '@/lib/composerSource';
import {
  hydrateDesktopRemoteOutbox, registerDesktopRemoteOutboxHandlers, resetDesktopRemoteOutboxForTest,
} from '@/lib/desktopRemoteOutbox';
import type { AttachedFile } from '@/lib/fileTypes';
import { makerChatStore } from '@/lib/makerChatStore';
import { dispatchRecoveredRemoteCreationFirstMessage } from '@/state/useComposerDraftHost';
import {
  parseDesktopRemoteOutboxRecord, type DesktopRemoteOutboxCreationRecord, type DesktopRemoteOutboxRecord,
} from '../../main/maker-host/remoteOutboxStoreCore';

const MISSING = '[ATTACHMENT_SOURCE_UNAVAILABLE] report.pdf';
const OWNER = 'source-owner';
const intent = { name: 'demo-skill', commandName: 'demo-skill' };
const typed: JSONContent = {
  type: 'doc',
  content: [
    { type: 'paragraph', content: [{ type: 'text', text: '/demo-skill private wording' }] },
    { type: 'paragraph', content: [{ type: 'composerQuote', attrs: { text: 'quoted words', sourcePath: null, startLine: null, endLine: null } }] },
  ],
};
const file = (id: string): AttachedFile => ({
  id, name: `${id}.pdf`, path: `/gone/${id}.pdf`, ext: '.pdf', size: 1, category: 'pdf', mimeType: 'application/pdf',
});
const comment = {
  id: 'comment', markerNumber: 1, pageUrl: 'https://example.test', comment: 'look here', target: { kind: 'page' }, screenshot: file('shot'),
} as unknown as BrowserCommentDraftItem;
const source: ComposerSource = { text: typed, builtInSkillIntent: intent, browserComments: [comment], voiceDictation: true };
const files = [file('report'), file('shot')];
const wire = `${expandGhostCommand('$demo draw this', [{ enabled: true, manifest: { id: 'demo', name: 'Demo', command: 'demo' } }])}\n> <!-- cindy-composer-quote -->`;

describe('returning what the user typed when a message for another computer fails', () => {
  let sequence = 0;
  let sessionId: string;
  let disk: string[];
  let failure: string | undefined;
  let calls: Array<{ channel: string; args: unknown[] }>;
  let blocked: (event: unknown) => void;

  const records = () => disk.map((row) => JSON.parse(row) as DesktopRemoteOutboxRecord);
  const enqueued = () => calls.filter((call) => call.channel === 'maker:input:enqueue');
  const pending = () => makerChatStore.getSnapshot(sessionId).pendingQueue;
  const draftText = (id = sessionId) => JSON.stringify(getDraft(id)?.text ?? null);
  const typedBlocks = (id = sessionId) => {
    const blocks = [...(getDraft(id)?.text?.content ?? [])];
    while (blocks.length && !blocks.at(-1)!.content) blocks.pop();
    return blocks;
  };
  const projection = (id: string) => ({
    sessionId: id, pendingQueue: [], steeringQueueClientIds: [], queuePaused: false, queueExpanded: false,
    queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false, error: null, recovery: null, errorRetryText: null,
  });
  const drain = async () => { for (let turn = 0; turn < 12; turn++) await new Promise((resolve) => { setImmediate(resolve); }); };
  const editDisk = (change: (payload: Record<string, unknown>, row: DesktopRemoteOutboxRecord) => void) => {
    disk = records().map((row) => {
      change((row.kind === 'message' ? row.queued : row.firstMessage) as unknown as Record<string, unknown>, row);
      return JSON.stringify(row);
    });
  };
  const send = (opts: Parameters<typeof makerChatStore.sendMessage>[8] = {}) => makerChatStore.sendMessage(
    sessionId, wire, 'model', 'medium', 'default', '/work', files, undefined, { quotesEncoded: true, ...opts },
  );
  const quit = () => {
    makerChatStore.__teardownGlobalListeners();
    resetDesktopRemoteOutboxForTest();
    makerChatStore.purgeSession(sessionId);
    remoteProjectsStore.clear();
  };
  const quitBeforeSending = async (change: Parameters<typeof editDisk>[0] = () => {}) => {
    failure = '[DEVICE_LINK_NOT_CONNECTED] offline';
    await expect(send({ composerSource: source })).resolves.toBe(true);
    await drain();
    expect(records()).toHaveLength(1);
    quit();
    editDisk((payload, row) => {
      Object.assign(row, { state: 'queued', needsDeliveryProof: false });
      change(payload, row);
    });
    calls = [];
    failure = MISSING;
  };
  const start = async (clearedAt?: string) => {
    makerChatStore.initGlobalListeners();
    remoteProjectsStore.setDeviceSessions('computer-b', 'computer-b', [{ id: sessionId, clearedAt } as Session]);
    let resumed: Promise<void> | undefined;
    registerDesktopRemoteOutboxHandlers({
      onRehydrateMessage: makerChatStore.rehydratePersistedRemoteOptimisticSend,
      onRehydrateCreation: (record) => { resumed = resumePersistedRemoteCreation(record, dispatchRecoveredRemoteCreationFirstMessage); },
    });
    await hydrateDesktopRemoteOutbox(OWNER);
    await resumed;
    await drain();
  };
  const expectOriginal = (id = sessionId) => {
    const draft = getDraft(id);
    expect(typedBlocks(id)).toEqual(typed.content);
    expect(draft?.builtInSkillIntent).toEqual(intent);
    expect(draft?.attachments.map((item) => item.id)).toEqual(['report']);
    expect(draft?.browserComments).toMatchObject([{ id: 'comment', comment: 'look here', screenshot: { id: 'shot' } }]);
  };
  const expectKept = async () => {
    await vi.waitFor(() => expect(pending()).toMatchObject([{ text: wire, remoteDelivery: { state: 'failed' } }]));
    expect(getDraft(sessionId)).toBeUndefined();
    expect(records()).toMatchObject([{ kind: 'message', queued: { content: wire, attachments: [{ id: 'report' }, { id: 'shot' }] } }]);
  };

  beforeEach(async () => {
    dataOwnerTesting.reset();
    setDataOwnerGeneration(OWNER, 0);
    setComposerDraftOwner(OWNER);
    resetDesktopRemoteOutboxForTest();
    sessionId = `source-${sequence++}`;
    disk = [];
    calls = [];
    failure = MISSING;
    const off = () => () => {};
    const same = (row: DesktopRemoteOutboxRecord, id: string, clientId: string, kind?: string) =>
      row.sessionId === id && row.clientId === clientId && (!kind || row.kind === kind);
    vi.stubGlobal('electronAPI', {
      logToMain: () => {},
      ghosts: { onUserMessageBlocked: (listener: (event: unknown) => void) => { blocked = listener; return () => {}; } },
      remoteOutbox: {
        list: async () => records().map((row) => parseDesktopRemoteOutboxRecord(row)),
        upsert: async (row: DesktopRemoteOutboxRecord) => {
          disk = [...records().filter((item) => !same(item, row.sessionId, row.clientId, row.kind)).map((item) => JSON.stringify(item)),
            JSON.stringify(parseDesktopRemoteOutboxRecord(row))];
          return row;
        },
        remove: async ({ sessionId: id, clientId, kind }: { sessionId: string; clientId: string; kind?: string }) => {
          disk = records().filter((item) => !same(item, id, clientId, kind)).map((item) => JSON.stringify(item));
          return true;
        },
        removeSession: async () => 0,
      },
      maker: {
        onEvent: off, onStatusChanged: off, onInputProjection: off, onInteractionRequest: off, onInteractionDismissed: off,
        input: { getProjection: async (id: string) => projection(id) },
      },
      localDb: { messages: { onCreated: off } },
      onUsageMessageTurnCost: off,
      deviceLink: {
        invoke: async (_device: string, channel: string, args: unknown[]) => {
          calls.push({ channel, args: structuredClone(args) });
          if (channel === 'maker:input:enqueue' && failure) throw new Error(failure);
          if (channel === 'maker:create-session') return { sessionId, workDir: '/work' };
          if (channel.startsWith('maker:input:')) return projection(args[0] as string);
          if (channel === 'local-db:messages:list') return [];
          if (channel === 'local-db:messages:around-client-id') throw new Error('[NOT_FOUND] missing');
          if (channel.startsWith('local-db:messages:')) throw new Error('[CHANNEL_NOT_ALLOWED] unsupported');
          return null;
        },
        onRemotePush: off, onStatusChanged: off, onPresenceChanged: off,
      },
    });
    await start();
  });

  afterEach(() => {
    quit();
    vi.unstubAllGlobals();
    dataOwnerTesting.reset();
  });

  it('returns the original after a restart and only then removes the saved copy', async () => {
    await quitBeforeSending();
    await start();
    await vi.waitFor(() => expectOriginal());
    await vi.waitFor(() => expect(records()).toEqual([]));
    expect(pending()).toEqual([]);
  });

  it.each([
    'REMOTE_OPTIMISTIC_INPUT_SUPERSEDED', 'REMOTE_OPTIMISTIC_INPUT_CLEARED', 'NOT_FOUND', 'REMOTE_OPTIMISTIC_SESSION_PURGED',
  ])('does not lose the message when a missing file is named after %s', async (word) => {
    failure = `[ATTACHMENT_SOURCE_UNAVAILABLE] ${word}.pdf`;
    await send({ composerSource: source });
    await vi.waitFor(() => expectOriginal());
    expect(makerChatStore.getSnapshot(sessionId).error).toContain(`${word}.pdf`);
  });

  it('keeps a skill chosen in the draft typed later and puts the returned text after it', async () => {
    failure = undefined;
    const later = { name: 'later-skill', commandName: 'later-skill' };
    saveDraft(sessionId, { text: plainTextToTiptapDoc('/later-skill newer'), attachments: [], builtInSkillIntent: later });
    failure = MISSING;
    await send({ composerSource: source });
    await vi.waitFor(() => expect(draftText()).toContain('private wording'));
    expect(getDraft(sessionId)?.builtInSkillIntent).toEqual(later);
    expect(draftText().indexOf('newer')).toBeLessThan(draftText().indexOf('private wording'));
  });

  it('returns text shaped like plugin instructions exactly as the user pasted it', async () => {
    const pasted = expandGhostCommand('$demo pasted', [{ enabled: true, manifest: { id: 'demo', name: 'Demo', command: 'demo' } }]);
    await makerChatStore.sendMessage(sessionId, pasted, 'model', 'medium', 'default', '/work', files, undefined,
      { composerSource: { text: plainTextToTiptapDoc(pasted) } });
    await vi.waitFor(() => expect(typedBlocks()).toEqual(plainTextToTiptapDoc(pasted).content));
  });

  it('returns the corrected text of a message a plugin had blocked', async () => {
    failure = undefined;
    await send({ composerSource: source });
    await vi.waitFor(() => expect(records()).toEqual([]));
    const { clientId } = enqueued()[0]!.args[1] as { clientId: string };
    blocked({ sessionId, clientId, text: wire, reason: 'fixture', ghostId: 'demo', ghostName: 'Demo' });
    failure = MISSING;
    await makerChatStore.resendBlockedMessage(sessionId, clientId, 'corrected text');
    await vi.waitFor(() => expect(typedBlocks()).toEqual(plainTextToTiptapDoc('corrected text').content));
    expect(getDraft(sessionId)?.attachments.map((item) => item.id)).toEqual(['report', 'shot']);
  });

  it('never sends or logs the saved original, on first send, retry or after a restart', async () => {
    const logged = vi.spyOn(console, 'warn');
    await quitBeforeSending();
    failure = '[REMOTE_DISABLED] control is closed';
    await start();
    await vi.waitFor(() => expect(pending()).toMatchObject([{ remoteDelivery: { state: 'failed' } }]));
    failure = undefined;
    await makerChatStore.retryRemotePendingMessage(sessionId, pending()[0]!.clientId);
    await vi.waitFor(() => expect(records()).toEqual([]));
    await send({ composerSource: source });
    await vi.waitFor(() => expect(enqueued()).toHaveLength(3));
    for (const text of [JSON.stringify(calls), JSON.stringify(logged.mock.calls)]) {
      expect(text).not.toContain('composerSource');
      expect(text).not.toContain('private wording');
    }
    logged.mockRestore();
  });

  describe('a message saved before originals were kept', () => {
    const restartOld = async (change: Parameters<typeof editDisk>[0] = (payload) => { delete payload.composerSource; }) => {
      await quitBeforeSending(change);
      await start();
    };

    it.each([
      ['has no original', (payload: Record<string, unknown>) => { delete payload.composerSource; }],
      ['has a broken original', (payload: Record<string, unknown>) => { payload.composerSource = { text: { type: 'doc', content: 'x' } }; }],
    ])('stays unsent with its files when it %s', async (_name, change) => {
      await restartOld(change);
      await expectKept();
    });

    it('stops there: no automatic retry, not even after another restart, and the user can retry or delete it', async () => {
      await restartOld();
      await expectKept();
      const attempts = enqueued().length;
      makerChatStore.resumeRemoteOptimisticSends(sessionId);
      await drain();
      expect(enqueued()).toHaveLength(attempts);
      quit();
      await start();
      await expectKept();
      expect(enqueued()).toHaveLength(attempts);
      await makerChatStore.retryRemotePendingMessage(sessionId, pending()[0]!.clientId);
      expect(enqueued()).toHaveLength(attempts + 1);
      await expectKept();
      const [entry] = pending();
      makerChatStore.discardRemotePendingMessage(sessionId, entry!.clientId, entry!.remoteDelivery as { state: 'failed' });
      await drain();
      expect(pending()).toEqual([]);
      expect(records()).toEqual([]);
    });

    it.each([
      ['while Cindy was closed', true], ['while Cindy was closed', false], ['while the task was open', true], ['while the task was open', false],
    ])('is never deleted unless it was returned, when the task was cleared %s (original saved: %s)', async (when, saved) => {
      await quitBeforeSending((payload, row) => {
        if (!saved) delete payload.composerSource;
        Object.assign(row, { state: 'confirming', needsDeliveryProof: true, expectedClearBoundaryMs: 1 });
      });
      const clearedAt = new Date(5_000).toISOString();
      if (when === 'while Cindy was closed') {
        await start(clearedAt);
      } else {
        await start();
        expect(pending()).toMatchObject([{ remoteDelivery: { state: 'unconfirmed' } }]);
        remoteProjectsStore.setDeviceSessions('computer-b', 'computer-b', [{ id: sessionId, clearedAt } as Session]);
        await drain();
      }
      if (!saved) return expectKept();
      expectOriginal();
      expect(records()).toEqual([]);
    });
  });

  describe('the first message of a new task on another computer', () => {
    const createArgs = (): DeviceLinkCreateArgs => ({
      id: sessionId, agentKind: 'claude-code', workingDir: '/work', workspaceKind: 'project', model: 'model',
      effort: 'medium', fastMode: false, permissionMode: 'default',
    });
    const create = async (composerSource?: ComposerSource) => {
      remoteProjectsStore.clear();
      await previewRemoteCreation({
        deviceId: 'computer-b', deviceName: 'computer-b', remoteSessionId: sessionId, workDir: '/work',
        createArgs: createArgs(), nowIso: '2026-12-09T00:00:00.000Z', logTag: 'test', composerSource,
      }, 'Task', { clientId: 'first', role: 'user', content: wire, quotesEncoded: true, createdAt: '2026-12-09T00:00:00.000Z' }, files);
    };
    const saved = () => parseDesktopRemoteOutboxRecord(records()[0]) as DesktopRemoteOutboxCreationRecord;

    it('returns the original when sending it fails after a restart', async () => {
      await create(source);
      quit();
      await start();
      await vi.waitFor(() => expectOriginal());
      expect(JSON.stringify(calls)).not.toContain('composerSource');
      expect(calls.some((call) => call.channel === 'maker:create-session')).toBe(true);
    });

    it('returns the original when the new task does not take it', async () => {
      await create(source);
      await resumePersistedRemoteCreation(saved(), async () => false);
      expectOriginal();
      expect(records()).toEqual([]);
    });

    it('returns the original through Edit when the task cannot be created', async () => {
      await create(source);
      const record = { ...saved(), state: 'failed' as const };
      await resumePersistedRemoteCreation(record, async () => true);
      const preview = remoteProjectsStore.getCreationPreview(sessionId);
      expect(preview?.editUnavailable).toBeFalsy();
      preview!.editAfterFailure!();
      expectOriginal(`remote-create-draft-${sessionId}`);
    });

    it.each(['not taken', 'not created'])('keeps the failed task and its text when no original was saved: %s', async (reason) => {
      await create();
      await resumePersistedRemoteCreation(reason === 'not created' ? { ...saved(), state: 'failed' } : saved(), async () => false);
      const preview = remoteProjectsStore.getCreationPreview(sessionId);
      expect(preview).toMatchObject({ editUnavailable: true, message: { content: wire } });
      preview!.editAfterFailure!();
      await drain();
      expect(remoteProjectsStore.getCreationPreview(sessionId)).toBe(preview);
      expect(getDraft(sessionId)).toBeUndefined();
      expect(getDraft(`remote-create-draft-${sessionId}`)).toBeUndefined();
      expect(records()).toMatchObject([{ kind: 'creation', firstMessage: { content: wire } }]);
    });

    it('keeps the message unsent when no original was saved and sending fails', async () => {
      await create();
      quit();
      await start();
      await expectKept();
    });
  });
});
