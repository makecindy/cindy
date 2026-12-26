import { beforeAll, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import {
  buildQueuePanelSummary,
  buildQueueRowPresentation,
  buildQueuedTextMessage,
  buildQueuedMessageForEngine,
  createQueueEditTextState,
  isOrcaQueueItem,
  normalizeInputProjection,
  queuedMessageHasEncodedQuotes,
  queuedMessageReplyQuote,
  queueMoveTargetIndex,
  resolveQueueEditTextSubmission,
  stopOptionsForProjection,
} from '@/session/inputProjection';
import { buildMobileUploadedAttachment } from '@/session/attachments';
import { parseAttachmentOssRef } from '@/session/attachmentOssRef';
import { composerSlashInvocationName, filterSlashCommands } from '@/session/composerPalette';
import { serializeComposerDocument, slashCommandTextNode, textComposerDocument } from '@/session/composerDocument';
import { localizeAgentError } from '@/session/agentErrorI18n';
import type { RemoteMessage, RemoteSession } from '@/session/types';
import { normalizeRemoteMessages } from '@/session/messageNormalize';
import { buildOutboxItem } from '@/session/sessionOutbox';
import { buildMobileMessageRenderItems } from '@/session/messageRenderModel';
import { CONTINUE_AFTER_ERROR_PROMPT, CONTINUE_AFTER_APP_EXIT_PROMPT } from '@cindy/maker-shared/synthetic-trigger';

const ATTACHMENT_SHA256 = 'a'.repeat(64);

function session(patch: Partial<RemoteSession> = {}): RemoteSession {
  return {
    id: 's1',
    userId: 'u1',
    title: 'Session',
    workingDir: '/repo',
    workspaceKind: 'project',
    model: 'claude-sonnet-4-6',
    effort: 'medium',
    permissionMode: 'ask',
    fastMode: true,
    status: 'active',
    agentKind: 'cc',
    userSendAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  };
}

describe('inputProjection', () => {
  it('presents an exhausted nested overload without a retry-in-progress claim', () => {
    const projection = normalizeInputProjection({ sessionId: 's1',
      error: 'stream disconnected before completion', errorReason: 'UPSTREAM_OVERLOADED' });
    expect(localizeAgentError(projection.errorReason, null, projection.error ?? '')).toBe(
      i18n.t('interaction.contextSheet.goalStatus.capacityLimited'),
    );
  });

  it('queues the selected Pi package skill with its invocation and marked range', () => {
    const [selected] = filterSlashCommands([{
      kind: 'agent-skill', name: 'poteto-mode', source: 'skill', runtimeCommandName: 'skill:poteto-mode',
      runtimeStatus: 'loaded',
    }], 'skill:poteto');
    const serialized = serializeComposerDocument({ version: 1, nodes: [
      slashCommandTextNode(composerSlashInvocationName(selected)), { type: 'text', text: ' review' },
    ] });
    const queued = buildQueuedTextMessage(session({ agentKind: 'pi' }), serialized.text, new Date(), 'q-pi', serialized);
    expect(queued.text).toBe('/skill:poteto-mode review');
    expect(JSON.parse(queued.persistedContent).slashCommandRanges).toEqual([{ start: 0, end: '/skill:poteto-mode'.length }]);
  });

  it('delivers a confirmed Pi skill to the pending target engine with rebased ranges', async () => {
    const maker = { listAgentSkills: vi.fn().mockResolvedValue({ success: true, skills: [
      { kind: 'agent-skill', name: 'foo', runtimeCommandName: 'toolkit:foo' },
    ] }) };
    const switched = session({ agentKind: 'pi', agentSwitchIntent: {
      targetAgentKind: 'claude-code', model: 'm', providerId: null,
    } });
    const text = '/skill:foo body';
    const plain = await buildQueuedMessageForEngine(maker, switched, text);
    expect(plain.text).toBe(text);
    expect(maker.listAgentSkills).not.toHaveBeenCalled();
    const queued = await buildQueuedMessageForEngine(maker, switched, text, undefined, 'same-id', {
      slashCommandRanges: [{ start: 0, end: 10 }],
      pastedTextRanges: [{ start: 11, end: 15, display: 'body' }],
    });
    expect(queued.text).toBe('/toolkit:foo body');
    expect(maker.listAgentSkills).toHaveBeenCalledWith('claude-code', { workingDir: '/repo' });
    expect(JSON.parse(queued.persistedContent)).toMatchObject({
      text: queued.text, slashCommandRanges: [{ start: 0, end: 12 }],
      pastedTextRanges: [{ start: 13, end: 17, display: 'body' }],
    });
  });

  it.each([CONTINUE_AFTER_ERROR_PROMPT, CONTINUE_AFTER_APP_EXIT_PROMPT])('folds interrupted work using the actual queued continuation envelope: %s', (prompt) => {
    const queued = buildQueuedTextMessage(session(), prompt, new Date('2026-01-01T00:00:03Z'), 'resume');
    for (const content of [queued.chatMessage.content, queued.persistedContent]) {
      const rows = [
        { id: 'user', role: 'user' as const, content: 'Work' },
        { id: 'progress', role: 'assistant' as const, content: 'Checking' },
        { id: 'error', role: 'error' as const, content: 'Interrupted' },
        { id: 'resume', role: 'user' as const, content },
      ].map((row, index) => ({ ...row, clientId: row.id, sessionId: 's1', toolUseId: null, agentMeta: null,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString() }));
      const items = buildMobileMessageRenderItems(rows, { isSessionStreaming: true });
      expect(items.map(item => item.type)).toEqual(['message', 'work_group', 'message']);
      expect(items[1]).toMatchObject({ isStreaming: false, children: [
        { type: 'message', message: { body: 'Checking' } },
      ] });
    }
  });

  it.each([true, false, undefined])('keeps the stored Plan snapshot %s across a later host toggle and serialization', (planModeAtSend) => {
    const original = buildOutboxItem({ clientId: 'plan-id', sessionId: 's1', text: 'plan snapshot',
      permissionModeAtSend: 'ask', planModeAtSend, readyAttachments: [], claimedUploads: [] });
    const recovered = JSON.parse(JSON.stringify(original));
    const queued = buildQueuedTextMessage(session({ planModeEnabled: !planModeAtSend }), recovered.text,
      new Date(), recovered.clientId, { planMode: recovered.planModeAtSend });
    expect(queued.createOpts.planMode).toBe(planModeAtSend);
    expect(queued.permissionMode).toBe('ask');
    if (planModeAtSend === undefined) expect(queued.createOpts).not.toHaveProperty('planMode');
  });

  beforeAll(async () => {
    await i18n.changeLanguage('zh-CN');
  });

  it('normalizes explicit continuation eligibility without inferring legacy errors', () => {
    for (const flag of [undefined, false, 'true', 1, true]) {
      const projection = normalizeInputProjection({ error: 'capacity', errorCanContinue: flag });
      expect(projection.errorCanContinue).toBe(flag === true);
    }
  });

  it('reads single-message pause support only from an explicit host flag', () => {
    expect(normalizeInputProjection({ queueHoldPerMessage: true }).queueHoldPerMessage).toBe(true);
    expect(normalizeInputProjection({ queueHoldPerMessage: 'true' })).not.toHaveProperty('queueHoldPerMessage');
    expect(normalizeInputProjection({})).not.toHaveProperty('queueHoldPerMessage');
  });

  it('keeps the host tail recovery only when it is well formed', () => {
    expect(normalizeInputProjection({ error: 'x', tailRecovery: { id: 't1', action: 'retry', targetClientId: 'c1' } }).tailRecovery)
      .toEqual({ id: 't1', action: 'retry', targetClientId: 'c1' });
    expect(normalizeInputProjection({ error: 'x', tailRecovery: { id: 't1', action: 'later' } }).tailRecovery).toBeNull();
    expect(normalizeInputProjection({ error: 'x' }).tailRecovery).toBeNull();
  });

  it('preserves host errorInstanceId and errorPersistId when present', () => {
    const withIds = normalizeInputProjection({ error: 'x', errorInstanceId: 'inst-1', errorPersistId: 'msg-1' });
    expect(withIds.errorInstanceId).toBe('inst-1');
    expect(withIds.errorPersistId).toBe('msg-1');
    const withoutIds = normalizeInputProjection({ error: 'x' });
    expect(withoutIds.errorInstanceId).toBeUndefined();
    expect(withoutIds.errorPersistId).toBeUndefined();
  });

  it('builds a text-only queued message that matches the desktop coordinator payload shape', () => {
    vi.setSystemTime(new Date('2026-01-01T00:00:03.000Z'));
    const queued = buildQueuedTextMessage(session(), '  hello mobile  ', new Date(), 'q-1');

    expect(queued).toMatchObject({
      clientId: 'q-1',
      text: 'hello mobile',
      persistedContent: JSON.stringify({ text: 'hello mobile', images: [], files: [] }),
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permissionMode: 'ask',
      workingDir: '/repo',
      chatMessage: {
        clientId: 'q-1',
        role: 'user',
        content: 'hello mobile',
        isStreaming: false,
      },
      createOpts: {
        agentKind: 'claude-code',
        workingDir: '/repo',
        model: 'claude-sonnet-4-6',
        effort: 'medium',
        permissionMode: 'ask',
        fastMode: true,
        displayReasoning: 'summarized',
      },
    });
    expect('resumeSessionId' in queued.createOpts).toBe(false);
    expect('providerId' in queued.createOpts).toBe(false);
    expect('remoteHostId' in queued.createOpts).toBe(false);
  });

  it.each([undefined, '', 'future-mode'])('fails closed to ask for invalid permission mode %j', (permissionMode) => {
    const queued = buildQueuedTextMessage(
      session({ permissionMode: permissionMode as RemoteSession['permissionMode'] }),
      'hello',
    );

    expect(queued.permissionMode).toBe('ask');
    expect(queued.createOpts.permissionMode).toBe('ask');
  });

  it('carries resume / provider / remote-host identity into createOpts for lazy-create', () => {
    const queued = buildQueuedTextMessage(session({
      sdkSessionId: 'sdk-abc',
      providerId: 'prov-1',
      remoteHostId: 'host-9',
    }), 'continue please', new Date('2026-01-01T00:00:05.000Z'), 'q-resume');

    expect(queued.createOpts).toMatchObject({
      resumeSessionId: 'sdk-abc',
      providerId: 'prov-1',
      remoteHostId: 'host-9',
    });
  });

  it('persists the quote encoding flag for desktop and keeps it on the optimistic chat row', () => {
    const queued = buildQueuedTextMessage(
      session(),
      '> <!-- cindy-composer-quote -->\n> selected\n\nreply',
      new Date('2026-01-01T00:00:05.000Z'),
      'q-quote',
      { quotesEncoded: true },
    );

    expect(JSON.parse(queued.persistedContent)).toEqual({
      text: '> <!-- cindy-composer-quote -->\n> selected\n\nreply',
      images: [],
      files: [],
      quotesEncoded: true,
    });
    expect(queued.chatMessage.quotesEncoded).toBe(true);
    expect(queuedMessageHasEncodedQuotes(queued)).toBe(true);
    expect(queuedMessageHasEncodedQuotes({ persistedContent: '{broken' })).toBe(false);
  });

  it('marks only dictated messages; typed queue items and outbox records stay byte-identical', () => {
    const at = new Date('2026-12-07T00:00:00.000Z');
    const typed = buildQueuedTextMessage(session(), 'same words', at, 'q-voice');
    const typedFalse = buildQueuedTextMessage(session(), 'same words', at, 'q-voice', { voiceDictation: false });
    const dictated = buildQueuedTextMessage(session(), 'same words', at, 'q-voice', { voiceDictation: true });

    expect('voiceDictation' in typed).toBe(false);
    expect(JSON.stringify(typedFalse)).toBe(JSON.stringify(typed));
    expect(dictated.voiceDictation).toBe(true);
    const { voiceDictation: _marker, ...dictatedWithoutMarker } = dictated;
    expect(dictatedWithoutMarker).toEqual(typed);
    expect(dictated.persistedContent).toBe(typed.persistedContent);
    expect(JSON.stringify(dictated.chatMessage)).not.toContain('voiceDictation');

    const outbox = (voiceDictation?: boolean) => buildOutboxItem({
      clientId: 'q-voice', sessionId: 's1', text: 'same words', permissionModeAtSend: 'ask',
      readyAttachments: [], claimedUploads: [], ...(voiceDictation === undefined ? {} : { voiceDictation }),
    });
    expect(JSON.stringify(outbox(false))).toBe(JSON.stringify(outbox()));
    expect('voiceDictation' in outbox()).toBe(false);
    expect(outbox(true).voiceDictation).toBe(true);
  });

  it('carries a companion reply quote from the queued envelope to the rendered message', () => {
    const replyQuote = { clientId: 'reply-1', role: 'assistant' as const, excerpt: 'Ship it on Friday.' };
    const queued = buildQueuedTextMessage(session(), 'Why Friday?', new Date('2026-01-01T00:00:05.000Z'), 'q-reply', { replyQuote });

    expect(JSON.parse(queued.persistedContent).replyQuote).toEqual(replyQuote);
    expect(queuedMessageReplyQuote(queued)).toEqual(replyQuote);
    expect(queuedMessageReplyQuote({ persistedContent: '{broken' })).toBeUndefined();
    const [rendered] = normalizeRemoteMessages([{ id: 'm-1', clientId: 'q-reply', sessionId: 'session-1', role: 'user',
      content: queued.persistedContent, createdAt: '2026-01-01T00:00:05.000Z' } as RemoteMessage]);
    expect(rendered.replyQuote).toEqual(replyQuote);
    const [malformed] = normalizeRemoteMessages([{ id: 'm-2', clientId: 'q-bad', sessionId: 'session-1', role: 'user',
      content: JSON.stringify({ text: 'x', images: [], files: [], replyQuote: { clientId: 'reply-1', role: 'system', excerpt: '' } }),
      createdAt: '2026-01-01T00:00:06.000Z' } as RemoteMessage]);
    expect(malformed.replyQuote).toBeUndefined();
  });

  it('hides private markers in queue edits and only preserves encoding while text is unchanged', () => {
    const encoded = '> <!-- cindy-composer-quote -->\n> selected\n\nreply';
    const queued = buildQueuedTextMessage(
      session(),
      encoded,
      new Date('2026-01-01T00:00:05.000Z'),
      'q-edit-quote',
      { quotesEncoded: true },
    );
    const state = createQueueEditTextState(queued);

    expect(state.visibleText).toBe('reply');
    expect(state.document.nodes.map((node) => node.type)).toEqual(['quote', 'text']);
    expect(resolveQueueEditTextSubmission(state, state.document)).toEqual({
      text: encoded,
      quotesEncoded: true,
      agentReferences: [],
    });
    expect(resolveQueueEditTextSubmission(state, {
      nodes: state.document.nodes.map((node) => ({ ...node })),
      version: 1,
    })).toEqual({
      text: encoded,
      quotesEncoded: true,
      agentReferences: [],
    });
    expect(resolveQueueEditTextSubmission(state, {
      version: 1,
      nodes: [state.document.nodes[0], { type: 'text', text: 'edited' }],
    })).toEqual({
      text: '> <!-- cindy-composer-quote -->\n> selected\n\nedited',
      quotesEncoded: true,
      agentReferences: [],
      slashCommandRanges: [],
    });
  });

  it('persists structured references through queue creation and queue editing', () => {
    const href = 'cindy://session/session-a?message=message-a';
    const text = `inspect ${href}`;
    const reference = {
      kind: 'message' as const,
      start: text.indexOf(href),
      end: text.length,
      href,
      sessionId: 'session-a',
      messageClientId: 'message-a',
      text: 'Complete target message body',
    };
    const queued = buildQueuedTextMessage(
      session(),
      text,
      new Date('2026-01-01T00:00:05.000Z'),
      'q-reference',
      { agentReferences: [reference] },
    );

    expect(queued.agentReferences).toEqual([reference]);
    expect(JSON.parse(queued.persistedContent).agentReferences).toEqual([reference]);
    const state = createQueueEditTextState(queued);
    expect(state.agentReferences).toEqual([reference]);
    expect(resolveQueueEditTextSubmission(state, state.document).agentReferences)
      .toEqual([reference]);

    expect(resolveQueueEditTextSubmission(state, textComposerDocument('plain edit')))
      .toMatchObject({
        text: 'plain edit',
        agentReferences: [],
      });
  });

  it('builds queued messages with desktop-compatible remote file attachments', () => {
    const queued = buildQueuedTextMessage(session(), 'see attached', new Date('2026-01-01T00:00:04.000Z'), 'q-file', {
      attachments: [{
        id: 'file-1',
        name: 'spec.pdf',
        path: '/repo/spec.pdf',
        ext: '.pdf',
        size: 2048,
        category: 'pdf',
        mimeType: 'application/pdf',
      }],
    });

    expect(queued.persistedContent).toBe(JSON.stringify({
      text: 'see attached',
      images: [],
      files: [{ name: 'spec.pdf', path: '/repo/spec.pdf' }],
    }));
    expect(queued.files).toEqual([{
      id: 'file-1',
      name: 'spec.pdf',
      path: '/repo/spec.pdf',
      ext: '.pdf',
      size: 2048,
      category: 'pdf',
      mimeType: 'application/pdf',
    }]);
    expect(queued.chatMessage.files).toEqual([{ name: 'spec.pdf', path: '/repo/spec.pdf' }]);
  });

  it('allows attachment-only queued messages', () => {
    const queued = buildQueuedTextMessage(session(), '   ', new Date('2026-01-01T00:00:04.000Z'), 'q-file-only', {
      attachments: [{
        id: 'file-1',
        name: 'notes.md',
        path: '/repo/notes.md',
        ext: '.md',
        size: 0,
        category: 'text',
        mimeType: 'text/plain',
      }],
    });

    expect(queued.text).toBe('');
    expect(queued.chatMessage.content).toBe('');
    expect(JSON.parse(queued.persistedContent)).toEqual({
      text: '',
      images: [],
      files: [{ name: 'notes.md', path: '/repo/notes.md' }],
    });
    expect(queued.files?.[0]).toMatchObject({ path: '/repo/notes.md', category: 'text' });
  });

  it('keeps uploaded mobile OSS refs in every desktop materialization slot', () => {
    const attachment = buildMobileUploadedAttachment({
      id: 'mobile-upload-1',
      ossKey: 'cindy/device-link/user-1/spec.pdf',
      name: 'spec.pdf',
      size: 2048,
      sha256: ATTACHMENT_SHA256,
      mimeType: 'application/pdf',
    });
    expect(attachment).not.toBeNull();

    const queued = buildQueuedTextMessage(session(), 'use this file', new Date('2026-01-01T00:00:04.000Z'), 'q-upload', {
      attachments: [attachment!],
    });
    const persisted = JSON.parse(queued.persistedContent) as { files: Array<{ name: string; path: string }> };

    expect(parseAttachmentOssRef(queued.files?.[0]?.path ?? '')).toMatchObject({
      ossKey: 'cindy/device-link/user-1/spec.pdf',
    });
    expect(persisted.files).toEqual([
      {
        name: 'spec.pdf',
        path: attachment!.path,
        size: 2048,
        sha256: ATTACHMENT_SHA256,
      },
    ]);
    expect(queued.chatMessage.files).toEqual(persisted.files);
  });

  it('persists image attachments in images[] while keeping files[] for desktop materialization', () => {
    const attachment = buildMobileUploadedAttachment({
      id: 'mobile-upload-image',
      ossKey: 'cindy/device-link/user-1/photo.png',
      name: 'photo.png',
      size: 1024,
      sha256: ATTACHMENT_SHA256,
      mimeType: 'image/png',
    });
    expect(attachment).not.toBeNull();

    const queued = buildQueuedTextMessage(session(), 'see image', new Date('2026-01-01T00:00:04.000Z'), 'q-image', {
      attachments: [attachment!],
    });
    const persisted = JSON.parse(queued.persistedContent) as {
      images: Array<{ url: string; originalName?: string; mimeType?: string }>;
      files: Array<{ name: string; path: string }>;
    };

    expect(parseAttachmentOssRef(queued.files?.[0]?.url ?? '')).toMatchObject({
      ossKey: 'cindy/device-link/user-1/photo.png',
    });
    expect(persisted.images).toEqual([
      {
        url: attachment!.url,
        originalName: 'photo.png',
        mimeType: 'image/png',
        size: 1024,
        sha256: ATTACHMENT_SHA256,
      },
    ]);
    expect(persisted.files).toEqual([]);
    expect(queued.chatMessage.images).toEqual(persisted.images);
    expect(queued.chatMessage.files).toBeUndefined();
  });

  it('persists remote-path images as image refs instead of file refs', () => {
    const queued = buildQueuedTextMessage(session(), '', new Date('2026-01-01T00:00:04.000Z'), 'q-remote-image', {
      attachments: [{
        id: 'remote-image',
        name: 'screen.png',
        path: '/repo/screen.png',
        ext: '.png',
        size: 0,
        category: 'image',
        mimeType: 'image/png',
      }],
    });
    const persisted = JSON.parse(queued.persistedContent) as {
      images: Array<{ url: string; originalName?: string; mimeType?: string }>;
      files: Array<{ name: string; path: string }>;
    };

    expect(persisted.images).toEqual([{
      url: '/repo/screen.png',
      originalName: 'screen.png',
      mimeType: 'image/png',
    }]);
    expect(persisted.files).toEqual([]);
    expect(queued.files?.[0]).toMatchObject({ path: '/repo/screen.png', category: 'image' });
    expect(queued.chatMessage.images).toEqual(persisted.images);
  });

  it('normalizes input projection payloads and drops malformed queue rows', () => {
    const queued = buildQueuedTextMessage(session({ agentKind: 'codex' }), 'run tests', new Date(), 'q-1');
    const projection = normalizeInputProjection({
      sessionId: 's1',
      pendingQueue: [queued, { clientId: 'broken' }],
      steeringQueueClientIds: ['q-2', 3],
      queuePaused: true,
      queueExpanded: true,
      queueInteractionLocks: ['drag'],
      queueEditLocks: ['q-1'],
      queueAbortPending: true,
      error: 'failed',
      errorRetryText: 'retry',
      autoResumePending: { error: 'socket hang up', attempt: 2, maxAttempts: 5, sessionTotal: 3 },
    });

    expect(projection).toMatchObject({
      sessionId: 's1',
      pendingQueue: [queued],
      steeringQueueClientIds: ['q-2'],
      queuePaused: true,
      queueExpanded: true,
      queueInteractionLocks: ['drag'],
      queueEditLocks: ['q-1'],
      queueAbortPending: true,
      error: 'failed',
      errorRetryText: 'retry',
      autoResumePending: { error: 'socket hang up', attempt: 2, maxAttempts: 5, sessionTotal: 3 },
    });
  });

  it('keeps bounded live tool-loop details and rejects malformed projection data', () => {
    expect(normalizeInputProjection({
      sessionId: 'tool-loop',
      error: '模型内部错误',
      errorReason: 'tool_use_loop_detected',
      toolLoop: { kind: 'contract', count: 3 },
    })).toMatchObject({
      error: '模型内部错误',
      errorReason: 'tool_use_loop_detected',
      toolLoop: { kind: 'contract', count: 3 },
    });

    expect(normalizeInputProjection({
      sessionId: 'tool-loop-invalid',
      error: '模型内部错误',
      errorReason: 'tool_use_loop_detected',
      toolLoop: { kind: 'contract', count: 0 },
    }).toolLoop).toBeNull();
  });

  it('carries reasoning usage from the controlled host into localized live guidance', () => {
    const projection = normalizeInputProjection({ sessionId: 'limited', error: 'limit',
      errorReason: 'output-limit', outputLimit: { outputTokens: 131072, reasoningTokens: 131064, raw: 'discard' } });
    expect(projection.outputLimit).toEqual({ outputTokens: 131072, reasoningTokens: 131064 });
    const text = localizeAgentError(projection.errorReason, null, '', projection.outputLimit);
    expect(text).toContain('131064');
    expect(text).toContain('131072');
    expect(text).toContain(i18n.t('session.tail.outputLimitReasoning'));
    expect(text).toContain('先完成第一步');
    expect(text).not.toMatch(/降低推理强度|压缩对话记录/);
    expect(normalizeInputProjection({ error: 'other error' }).outputLimit).toBeNull();
  });

  it('localizes the output-limit reason carried by the live projection', () => {
    const projection = normalizeInputProjection({
      sessionId: 'output-limit', error: 'Pi reached the model output limit.', errorReason: 'output-limit',
    });
    const text = localizeAgentError(projection.errorReason, projection.toolLoop ?? null);
    expect(text).toBe(i18n.t('session.tail.outputLimit'));
    expect(text).toContain('分段回答');
    expect(text).not.toMatch(/降低推理强度|压缩对话记录/);
  });

  it('localizes incomplete execution without exposing the host cell diagnostic', () => {
    expect(localizeAgentError('yield-continuation-incomplete', null)).toBe(
      i18n.t('session.tail.executionResultUnavailable'),
    );
  });

  it('keeps text-only tool calls as a localized failure in the remote projection', () => {
    const projection = normalizeInputProjection({
      sessionId: 'markup', error: 'fallback', errorReason: 'unexecuted-tool-markup',
    });
    expect(localizeAgentError(projection.errorReason, null)).toBe(i18n.t('session.tail.unexecutedToolMarkup'));
  });

  it('localizes compact ciphertext rejection even when only its reason survives projection', () => {
    const projection = normalizeInputProjection({
      sessionId: 'compact', error: 'Error running remote compact task',
      errorReason: 'remote-compact-encrypted-content',
    });
    expect(localizeAgentError(projection.errorReason, null)).toBe(
      i18n.t('session.tail.remoteCompactEncryptedContent'),
    );
  });

  it('localizes live tool-loop errors instead of rendering the host message', () => {
    const localized = localizeAgentError(
      'tool_use_loop_detected',
      { kind: 'contract', count: 3 },
    );
    expect(localized).toBe(i18n.t('session.tail.toolUseLoopDetectedWithCount', { count: 3 }));
    expect(localized).not.toContain('模型内部错误');
  });

  it('distinguishes supported, legacy, and not-yet-received continuation ownership', () => {
    expect(normalizeInputProjection(undefined)).toMatchObject({
      continuationTurnClientId: null,
      continuationInFlightProjectionCapability: 'unknown',
    });
    expect(normalizeInputProjection({ sessionId: 'legacy' })).toMatchObject({
      continuationTurnClientId: null,
      continuationInFlightProjectionCapability: 'legacy',
    });
    expect(normalizeInputProjection({
      sessionId: 'supported-null',
      continuationTurnClientId: null,
    })).toMatchObject({
      continuationTurnClientId: null,
      continuationInFlightProjectionCapability: 'supported',
    });
    expect(normalizeInputProjection({
      sessionId: 'supported-owner',
      continuationTurnClientId: 'resume-1',
    })).toMatchObject({
      continuationTurnClientId: 'resume-1',
      continuationInFlightProjectionCapability: 'supported',
    });
  });

  it('preserves and pauses queue only when Stop sees queued rows', () => {
    const queued = buildQueuedTextMessage(session(), 'later', new Date(), 'q-1');

    expect(stopOptionsForProjection({ pendingQueue: [] })).toBeUndefined();
    expect(stopOptionsForProjection({ pendingQueue: [queued] })).toEqual({
      keepQueue: true,
      pauseQueue: true,
    });
  });

  it('summarizes mobile queue panel state for paused, stopped, errored, and collapsed queues', () => {
    const rows = [
      buildQueuedTextMessage(session(), 'one', new Date(), 'q-1'),
      buildQueuedTextMessage(session(), 'two', new Date(), 'q-2'),
      buildQueuedTextMessage(session(), 'three', new Date(), 'q-3'),
      buildQueuedTextMessage(session(), 'four', new Date(), 'q-4'),
    ];

    expect(buildQueuePanelSummary({
      error: null,
      errorRetryText: null,
      pendingQueue: rows,
      queueAbortPending: false,
      queueExpanded: false,
      queuePaused: false,
    })).toMatchObject({
      detail: '4 条消息 · 按电脑端顺序发送',
      hiddenCount: 1,
      hint: '可调整顺序、插话、编辑或删除普通队列消息。',
      title: '待发送队列',
      visibleCount: 3,
    });

    expect(buildQueuePanelSummary({
      error: null,
      errorRetryText: null,
      pendingQueue: rows.slice(0, 2),
      queueAbortPending: false,
      queueExpanded: false,
      queuePaused: true,
    })).toMatchObject({
      detail: '2 条消息等待恢复',
      hint: '点「继续」后会按当前顺序继续发送到电脑端。',
      title: '队列已暂停',
    });

    expect(buildQueuePanelSummary({
      error: null,
      errorRetryText: null,
      pendingQueue: [],
      queueAbortPending: true,
      queueExpanded: false,
      queuePaused: false,
    })).toMatchObject({
      detail: '等待电脑端确认停止',
      title: '停止处理中',
      visibleCount: 0,
    });

    expect(buildQueuePanelSummary({
      error: 'send failed',
      errorRetryText: 'retry',
      pendingQueue: rows,
      queueAbortPending: false,
      queueExpanded: true,
      queuePaused: false,
    }, '协作模式手机版第一版为只读安全降级。')).toMatchObject({
      detail: '发送失败 · 可重试',
      hint: '协作模式手机版第一版为只读安全降级。',
      hiddenCount: 0,
      title: '队列需要处理',
      visibleCount: 4,
    });
  });

  it('matches the desktop pending queue insertion-index contract for up/down moves', () => {
    expect(queueMoveTargetIndex(0, 3, 'up')).toBeNull();
    expect(queueMoveTargetIndex(1, 3, 'up')).toBe(0);
    expect(queueMoveTargetIndex(1, 3, 'down')).toBe(3);
    expect(queueMoveTargetIndex(2, 3, 'down')).toBeNull();
    expect(queueMoveTargetIndex(-1, 3, 'up')).toBeNull();
    expect(queueMoveTargetIndex(3, 3, 'down')).toBeNull();
  });

  it('detects Orca queue origins so mobile can keep collaboration rows read-only', () => {
    expect(isOrcaQueueItem({ origin: { kind: 'orca', leadSessionId: 'lead-1' } })).toBe(true);
    expect(isOrcaQueueItem({ origin: { kind: 'user' } })).toBe(false);
    expect(isOrcaQueueItem({ origin: undefined })).toBe(false);
  });

  it('projects mobile queue row action state from the shared queue model', () => {
    const first = buildQueuedTextMessage(session(), 'first', new Date(), 'q-1');
    const second = buildQueuedTextMessage(session(), 'second', new Date(), 'q-2');
    const projection = normalizeInputProjection({
      sessionId: 's1',
      pendingQueue: [first, second],
      steeringQueueClientIds: [],
      queuePaused: false,
      queueExpanded: false,
      queueInteractionLocks: [],
      queueEditLocks: [],
      queueAbortPending: false,
      error: null,
      errorRetryText: null,
    });

    const firstRow = buildQueueRowPresentation({
      item: first,
      originalIndex: 0,
      projection,
      queueLength: projection.pendingQueue.length,
    });
    expect(firstRow.title).toBe('队列 1');
    expect(firstRow.actions.moveUp).toMatchObject({
      disabled: true,
      disabledReason: '已经是队列第一条。',
      targetIndex: null,
    });
    expect(firstRow.actions.moveDown).toMatchObject({
      disabled: false,
      targetIndex: 2,
    });

    const locked = buildQueueRowPresentation({
      item: second,
      originalIndex: 1,
      projection: {
        ...projection,
        queueEditLocks: ['q-2'],
      },
      queueLength: projection.pendingQueue.length,
    });
    expect(locked.hint).toBe('这条消息正在编辑中，电脑端会暂停自动发送。');
    expect(locked.actions.edit.disabledReason).toBe('这条队列消息正在编辑中，完成后再操作。');

    expect(projection.steerUnsupported).toBe(false);
    const unsupported = normalizeInputProjection({
      sessionId: 's1',
      pendingQueue: [first],
      steerUnsupported: true,
    });
    expect(unsupported.steerUnsupported).toBe(true);
    const unsupportedRow = buildQueueRowPresentation({
      item: first,
      originalIndex: 0,
      projection: unsupported,
      queueLength: unsupported.pendingQueue.length,
    });
    expect(unsupportedRow.actions.steer.disabled).toBe(true);
    expect(unsupportedRow.actions.edit.disabled).toBe(false);
    expect(unsupportedRow.actions.remove.disabled).toBe(false);
  });

  it('strips trusted session-reference bodies from every mobile projection', () => {
    const queued = buildQueuedTextMessage(session(), 'cindy://session/source', new Date(), 'q-ref');
    queued.sessionRefs = [{ sessionId: 'source', deviceId: 'dev-source' }];
    queued.trustedSessionReferenceContexts = [{
      sessionId: 'source',
      source: 'device-link',
      deviceId: 'dev-source',
      messages: [{ role: 'user', content: 'trusted body' }],
      range: 'recent',
      messageCount: 1,
      truncated: false,
    }];
    queued.sessionReferencesRequireTrustedSnapshot = true;

    const [projected] = normalizeInputProjection({
      sessionId: 's1',
      pendingQueue: [queued],
    }).pendingQueue;

    expect(projected.sessionRefs).toEqual([{ sessionId: 'source', deviceId: 'dev-source' }]);
    expect(projected.trustedSessionReferenceContexts).toBeUndefined();
    expect(projected.sessionReferencesRequireTrustedSnapshot).toBeUndefined();
  });
});

describe('normalizeInputProjection — credentialSwitchWait', () => {
  it('passes through the desktop credential-switch wait state', () => {
    const projection = normalizeInputProjection({
      sessionId: 's1',
      pendingQueue: [],
      credentialSwitchWait: { clientId: 'c1', blockedBySessionIds: ['a', 'b'] },
    });
    expect(projection.credentialSwitchWait).toEqual({ clientId: 'c1', blockedBySessionIds: ['a', 'b'] });
  });

  it('defaults credentialSwitchWait to null when absent or malformed', () => {
    expect(normalizeInputProjection({ sessionId: 's1' }).credentialSwitchWait).toBeNull();
    expect(normalizeInputProjection({ sessionId: 's1', credentialSwitchWait: 'nope' }).credentialSwitchWait).toBeNull();
  });

  it('treats an empty or missing blockedBySessionIds list as no wait', () => {
    expect(
      normalizeInputProjection({ sessionId: 's1', credentialSwitchWait: { clientId: 'c1' } }).credentialSwitchWait,
    ).toBeNull();
    expect(
      normalizeInputProjection({
        sessionId: 's1',
        credentialSwitchWait: { clientId: 'c1', blockedBySessionIds: [] },
      }).credentialSwitchWait,
    ).toBeNull();
  });
});

describe('normalizeInputProjection usageLimitWait', () => {
  it('reads the wait and treats legacy or malformed values as no wait', () => {
    expect(normalizeInputProjection({ sessionId: 's1', usageLimitWait: { resumeAt: 123 } }).usageLimitWait)
      .toEqual({ resumeAt: 123 });
    expect(normalizeInputProjection({ sessionId: 's1' }).usageLimitWait).toBeNull();
    expect(normalizeInputProjection({ sessionId: 's1', usageLimitWait: { resumeAt: 'soon' } }).usageLimitWait)
      .toBeNull();
  });
});

describe('normalizeInputProjection networkRecoveryWait', () => {
  it('reads the wait with optional reason and treats legacy or malformed values as no wait', () => {
    expect(normalizeInputProjection({
      sessionId: 's1',
      networkRecoveryWait: { expiresAt: 456, reason: 'network' },
    }).networkRecoveryWait).toEqual({ expiresAt: 456, reason: 'network' });
    expect(normalizeInputProjection({
      sessionId: 's1',
      networkRecoveryWait: { expiresAt: 789, reason: 'remote-device' },
    }).networkRecoveryWait).toEqual({ expiresAt: 789, reason: 'remote-device' });
    expect(normalizeInputProjection({
      sessionId: 's1',
      networkRecoveryWait: { expiresAt: 999, reason: 'unknown' },
    }).networkRecoveryWait).toEqual({ expiresAt: 999 });
    expect(normalizeInputProjection({ sessionId: 's1' }).networkRecoveryWait).toBeNull();
    expect(normalizeInputProjection({
      sessionId: 's1',
      networkRecoveryWait: { expiresAt: 0 },
    }).networkRecoveryWait).toBeNull();
  });
});

describe('plugin engine steerUnsupported and acp skill queue handling', () => {
  it('preserves steerUnsupported in projection and disables the queue row steer action', () => {
    const queued = buildQueuedTextMessage(session({ agentKind: 'acp', providerId: 'acp-plugin:dsh:dsh' }), 'follow up', new Date(), 'q-acp');
    const projection = normalizeInputProjection({
      sessionId: 's-acp',
      pendingQueue: [queued],
      steerUnsupported: true,
    });
    expect(projection.steerUnsupported).toBe(true);
    expect(normalizeInputProjection({ sessionId: 's-legacy' }).steerUnsupported).toBe(false);

    const row = buildQueueRowPresentation({
      item: queued,
      originalIndex: 0,
      projection,
      queueLength: 1,
    });
    expect(row.actions.steer.disabled).toBe(true);
    expect(row.actions.steer.disabledReason).toBe(i18n.t('message.queue.steerUnsupportedNotice'));
  });

  it('resolves acp skills on local plugin engines and degrades gracefully on older hosts or remote engines', async () => {
    const acpSession = session({ agentKind: 'acp', providerId: 'acp-plugin:dsh:dsh' });
    const maker = {
      listAgentSkills: vi.fn().mockResolvedValue({
        success: true,
        skills: [{ kind: 'agent-skill', name: 'review', runtimeCommandName: 'review' }],
      }),
    };
    const queued = await buildQueuedMessageForEngine(maker, acpSession, '/skill:review check', undefined, 'q-skill', {
      slashCommandRanges: [{ start: 0, end: 13 }],
    });
    expect(maker.listAgentSkills).toHaveBeenCalledWith('acp', { workingDir: '/repo' });
    expect(queued.text).toBe('/review check');

    const oldHostMaker = {
      listAgentSkills: vi.fn().mockRejectedValue(new Error('[INVALID_PARAMS] unsupported agentKind')),
    };
    const degraded = await buildQueuedMessageForEngine(oldHostMaker, acpSession, '/skill:review check', undefined, 'q-old', {
      slashCommandRanges: [{ start: 0, end: 13 }],
    });
    expect(degraded.text).toBe('/review check');

    const remoteMaker = { listAgentSkills: vi.fn() };
    const remoteQueued = await buildQueuedMessageForEngine(
      remoteMaker,
      session({ agentKind: 'acp', providerId: 'acp-plugin:dsh:dsh', agentDeviceId: 'studio' }),
      '/skill:review check',
      undefined,
      'q-remote',
      { slashCommandRanges: [{ start: 0, end: 13 }] },
    );
    expect(remoteMaker.listAgentSkills).not.toHaveBeenCalled();
    expect(remoteQueued.text).toBe('/review check');
  });
});
