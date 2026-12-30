import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { __testing as dataOwnerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []), around: vi.fn(async () => []), create: vi.fn(async () => ({})), updateContent: vi.fn(async () => ({})),
}));
vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => { throw new Error('[NOT_FOUND] missing'); }),
  update: vi.fn(async () => ({})), touchUserSend: vi.fn(async () => ({})), rewindCommit: vi.fn(),
}));
vi.mock('@/lib/sessionsBus', () => ({ emitPatch: vi.fn() }));
vi.mock('@/lib/userPromptStore', () => ({ getUserPrompt: () => '' }));

import { expandGhostCommand } from '@/cindy-brain/ghostCommand';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { getDraft, plainTextToTiptapDoc, saveDraft } from '@/lib/composerDraftStore';
import { commitEditAndResend } from '@/lib/editLastUserMessage';
import { makerChatStore } from '@/lib/makerChatStore';
import * as sessionService from '@/lib/sessionService';

const FAILURES = [
  '[ATTACHMENT_SOURCE_UNAVAILABLE] report.pdf',
  '[DEVICE_LINK_MEDIA_ACCESS_DENIED] Cannot read the source attachment.',
];

describe('resending an edited message when its attachment cannot be read', () => {
  let sequence = 0;
  let sent: string[];
  let removed: ReturnType<typeof vi.fn>;
  let release: () => void;
  let releaseNext: () => void;
  let attempts: Array<Promise<void>>;

  const projection = (sessionId: string) => ({
    sessionId, pendingQueue: [], steeringQueueClientIds: [], queuePaused: false, queueExpanded: false,
    queueInteractionLocks: [], queueEditLocks: [], queueAbortPending: false, error: null, recovery: null, errorRetryText: null,
  });
  const draftText = (sessionId: string) => JSON.stringify(getDraft(sessionId)?.text ?? null);
  const failAttempt = async () => {
    await vi.waitFor(() => expect(attempts).toHaveLength(1));
    release();
    await expect(attempts[0]).rejects.toThrow();
    for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => { setImmediate(resolve); });
  };
  const settled = (sessionId: string) => vi.waitFor(() => {
    expect(removed).toHaveBeenCalled();
    expect(makerChatStore.getSnapshot(sessionId).pendingQueue).toEqual([]);
  });

  beforeEach(() => {
    sent = [];
    attempts = [];
    removed = vi.fn(async () => {});
    dataOwnerTesting.reset();
    setDataOwnerGeneration('edit-owner', 0);
  });

  afterEach(() => {
    makerChatStore.__teardownGlobalListeners();
    remoteProjectsStore.clear();
    vi.unstubAllGlobals();
    dataOwnerTesting.reset();
  });

  async function edit(failure: string, options: { quotesEncoded?: boolean; text?: string; ghosts?: unknown[] } = {}) {
    const sessionId = `edit-failure-${sequence++}`;
    const text = options.text ?? 'read this again';
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const nextGate = new Promise<void>((resolve) => { releaseNext = resolve; });
    const off = () => () => {};
    vi.stubGlobal('window', {
      electronAPI: {
        logToMain: () => {},
        ghosts: { listSync: () => ({ ghosts: options.ghosts ?? [] }) },
        remoteOutbox: { list: async () => [], upsert: async () => {}, remove: removed, removeSession: async () => {} },
        maker: {
          onEvent: off, onStatusChanged: off, onInputProjection: off, onInteractionRequest: off, onInteractionDismissed: off,
          input: { getProjection: async (id: string) => projection(id) },
        },
        localDb: { messages: { onCreated: off } },
        onUsageMessageTurnCost: off,
        deviceLink: {
          invoke: async (_device: string, channel: string, args: unknown[]) => {
            const id = args[0] as string;
            if (channel === 'maker:input:enqueue') {
              const queued = args[1] as { text: string };
              if (queued.text.includes(text)) {
                const attempt = gate.then(() => { throw new Error(failure); });
                attempts.push(attempt);
                await attempt;
              }
              await nextGate;
              sent.push(queued.text);
              return projection(id);
            }
            if (channel.startsWith('maker:input:')) return projection(id);
            if (channel === 'local-db:messages:list') {
              return [{ id: 'row', clientId: 'message', role: 'user', content: 'read this', createdAt: new Date(1).toISOString() }];
            }
            if (channel === 'local-db:messages:view') throw new Error('[CHANNEL_NOT_ALLOWED] unsupported');
            return null;
          },
          onRemotePush: off, onStatusChanged: off, onPresenceChanged: off,
        },
      },
    });
    makerChatStore.initGlobalListeners();
    remoteProjectsStore.setDeviceSessions('computer-b', 'computer-b', [{ id: sessionId } as Session]);
    makerChatStore.enterView(sessionId);
    makerChatStore.ensureInitialMessages(sessionId);
    await vi.waitFor(() => expect(makerChatStore.getSnapshot(sessionId).messages).toHaveLength(1));
    vi.mocked(sessionService.rewindCommit).mockResolvedValue({
      id: sessionId, model: 'model', effort: 'medium', permissionMode: 'default', workingDir: '/work',
    } as Session);
    await expect(commitEditAndResend({
      sessionId, clientId: 'message', text, fallbackWorkingDir: '/work',
      files: [{ name: 'report.pdf', path: '/gone/report.pdf' }],
      ...(options.quotesEncoded ? { quotesEncoded: true } : {}),
    })).resolves.toBe(true);
    return sessionId;
  }

  it.each(FAILURES)('returns the edited text and file to the input box and keeps sending the queue: %s', async (failure) => {
    const sessionId = await edit(failure);
    const next = makerChatStore.sendMessage(sessionId, 'next message', 'model', 'medium', 'default', '/work');
    release();
    await expect(next).resolves.toBe(true);
    await vi.waitFor(() => expect(makerChatStore.getSnapshot(sessionId).error).toContain(failure));
    releaseNext();
    await vi.waitFor(() => expect(sent).toEqual(['next message']));
    expect(draftText(sessionId)).toContain('read this again');
    expect(getDraft(sessionId)?.attachments).toMatchObject([{ name: 'report.pdf', path: '/gone/report.pdf' }]);
  });

  it('keeps what was typed while the edited message was being sent, and restores only once', async () => {
    const sessionId = await edit(FAILURES[0]!);
    saveDraft(sessionId, { text: plainTextToTiptapDoc('typed meanwhile'), attachments: [] });
    release();
    await settled(sessionId);
    const text = draftText(sessionId);
    expect(text).toContain('typed meanwhile');
    expect(text.split('read this again')).toHaveLength(2);
    expect(getDraft(sessionId)?.attachments).toHaveLength(1);
  });

  it('puts quotes back as quotes', async () => {
    const quote = '> <!-- cindy-composer-quote -->\n> quoted words\n\nmy answer';
    const sessionId = await edit(FAILURES[0]!, { quotesEncoded: true, text: quote });
    release();
    await settled(sessionId);
    expect(draftText(sessionId)).toContain('quoted words');
    expect(draftText(sessionId)).toContain('my answer');
    expect(draftText(sessionId)).not.toContain('cindy-composer-quote');
  });

  it('leaves the plugin instructions added for sending out of the input box', async () => {
    const typed = '$demo draw this';
    const ghosts = [{ enabled: true, manifest: { id: 'demo', name: 'Demo', command: 'demo' } }];
    expect(expandGhostCommand(typed, ghosts)).not.toBe(typed);
    const sessionId = await edit(FAILURES[0]!, { text: typed, ghosts });
    release();
    await settled(sessionId);
    expect(getDraft(sessionId)?.text?.content?.[0]).toEqual(plainTextToTiptapDoc(typed).content?.[0]);
    expect(draftText(sessionId)).not.toContain('ghost_call');
  });

  it('does not restore into another account', async () => {
    const sessionId = await edit(FAILURES[0]!);
    await vi.waitFor(() => expect(attempts).toHaveLength(1));
    setDataOwnerGeneration('next-owner', 1);
    await failAttempt();
    expect(getDraft(sessionId)).toBeUndefined();
  });

  it.each([
    ['deleted', (sessionId: string) => { makerChatStore.purgeSession(sessionId); }],
    ['cleared', (sessionId: string) => { void makerChatStore.clearSession(sessionId); }],
  ])('does not restore after the task was %s', async (_change, change) => {
    const sessionId = await edit(FAILURES[0]!);
    await vi.waitFor(() => expect(attempts).toHaveLength(1));
    change(sessionId);
    await failAttempt();
    expect(getDraft(sessionId)).toBeUndefined();
  });
});
