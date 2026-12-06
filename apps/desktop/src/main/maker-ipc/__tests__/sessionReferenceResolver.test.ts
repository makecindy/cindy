import { beforeEach, describe, expect, it, vi } from 'vitest';
import { serializeSessionReferencePayload } from '../../../shared/agentInputQueue.js';

const remoteInvoke = vi.hoisted(() => vi.fn());
vi.mock('../../device-link/index.js', () => ({
  remoteInvoke,
  getSelfDeviceId: () => 'self-device',
}));

import {
  estimateReferenceTokens,
  MAX_REFERENCE_TOKENS,
  MAX_SESSION_REFERENCES,
  resolveSessionReferences,
} from '../sessionReferenceResolver.js';
import {
  COMPACT_FALLBACK_REF_MAX_TOKENS,
  resolveCompactSessionReferenceFallbacksWithPorts,
  resolveSessionReferencesWithPorts,
} from '../sessionReferenceResolverCore.js';
import { attachSessionReferenceReadOrFallbackToWireMessage } from '../makerSendTransaction.js';

function anchorResponse(rows: Record<string, unknown>[]) {
  return { ok: true, result: rows };
}

describe('sessionReferenceResolver', () => {
  beforeEach(() => remoteInvoke.mockReset());

  it('skips plain session references without invoking remote history reads', async () => {
    await expect(
      resolveSessionReferences([
        { sessionId: 's-1', deviceId: 'dev-1' },
        { sessionId: 's-2' },
      ]),
    ).resolves.toEqual([]);
    expect(remoteInvoke).not.toHaveBeenCalled();
  });

  it('skips an anchor the composer already delivered verbatim in the message text', async () => {
    await expect(
      resolveSessionReferences(
        [{ sessionId: 's-1', deviceId: 'dev-1', messageClientId: 'anchor' }],
        { inlineMessageKeys: new Set(['s-1\u0000anchor']) },
      ),
    ).resolves.toEqual([]);
    expect(remoteInvoke).not.toHaveBeenCalled();
  });

  it('fetches only the targeted anchor message without surrounding history pages', async () => {
    remoteInvoke
      .mockResolvedValueOnce({ ok: true, result: { id: 's-1', title: '远端标题' } })
      .mockResolvedValueOnce(
        anchorResponse([
          {
            id: 'anchor-id',
            rowid: 42,
            clientId: 'anchor',
            sessionId: 's-1',
            role: 'assistant',
            content: 'anchor content',
            createdAt: '1970-01-01T00:00:00.100Z',
          },
        ]),
      );

    await expect(
      resolveSessionReferences([
        { sessionId: 's-1', deviceId: 'dev-1', messageClientId: 'anchor' },
      ]),
    ).resolves.toEqual([
      {
        sessionId: 's-1',
        title: '远端标题',
        source: 'device-link',
        deviceId: 'dev-1',
        messageClientId: 'anchor',
        messages: [{ role: 'assistant', content: 'anchor content', createdAt: 100 }],
        range: 'around-anchor',
        messageCount: 1,
        truncated: false,
      },
    ]);
    expect(remoteInvoke).toHaveBeenCalledTimes(2);
    expect(remoteInvoke).toHaveBeenNthCalledWith(1, 'dev-1', 'local-db:sessions:get', ['s-1']);
    expect(remoteInvoke).toHaveBeenNthCalledWith(2, 'dev-1', 'local-db:messages:around-client-id', [
      's-1',
      'anchor',
      { radius: 0, contentCharLimit: 8_000 },
    ]);
  });

  it('marks remote anchor content truncation from agentMeta without fetching neighbors', async () => {
    remoteInvoke
      .mockResolvedValueOnce({ ok: true, result: { id: 's-1' } })
      .mockResolvedValueOnce(
        anchorResponse([
          {
            id: 'anchor-id',
            clientId: 'anchor',
            sessionId: 's-1',
            role: 'assistant',
            content: 'trimmed anchor',
            agentMeta: { remoteContentTruncated: true },
            createdAt: 100,
          },
        ]),
      );

    const [context] = await resolveSessionReferences([
      { sessionId: 's-1', deviceId: 'dev-1', messageClientId: 'anchor' },
    ]);
    expect(context).toMatchObject({
      messageCount: 1,
      range: 'around-anchor',
      truncated: true,
    });
    expect(remoteInvoke).toHaveBeenCalledTimes(2);
  });

  it('rejects hidden synthetic, auto-resume, or cleared remote anchors', async () => {
    remoteInvoke
      .mockResolvedValueOnce({ ok: true, result: { id: 's-1', title: 'Session' } })
      .mockResolvedValueOnce(
        anchorResponse([
          {
            id: 'hidden-raw',
            clientId: 'anchor',
            sessionId: 's-1',
            role: 'user',
            content: '[UI_ACTION_TRIGGER] continue',
            createdAt: 100,
          },
        ]),
      );
    await expect(
      resolveSessionReferences([
        { sessionId: 's-1', deviceId: 'dev-1', messageClientId: 'anchor' },
      ]),
    ).rejects.toMatchObject({ code: 'SESSION_REFERENCE_NOT_FOUND' });

    remoteInvoke
      .mockResolvedValueOnce({
        ok: true,
        result: { id: 's-1', title: 'Session', clearedAt: '1970-01-01T00:00:00.200Z' },
      })
      .mockResolvedValueOnce(
        anchorResponse([
          {
            id: 'cleared-anchor',
            clientId: 'anchor',
            sessionId: 's-1',
            role: 'user',
            content: 'before clear',
            createdAt: 150,
          },
        ]),
      );
    await expect(
      resolveSessionReferences([
        { sessionId: 's-1', deviceId: 'dev-1', messageClientId: 'anchor' },
      ]),
    ).rejects.toMatchObject({ code: 'SESSION_REFERENCE_NOT_FOUND' });
  });

  it('fails closed when the source rejects access', async () => {
    remoteInvoke.mockResolvedValueOnce({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'revoked' } });
    await expect(
      resolveSessionReferences([
        { sessionId: 'missing', deviceId: 'dev-1', messageClientId: 'anchor' },
      ]),
    ).rejects.toMatchObject({
      code: 'SESSION_REFERENCE_ACCESS_DENIED',
    });
  });

  it.each(['NOT_CONNECTED', 'BACKPRESSURE'] as const)(
    'maps transient remote %s responses to offline instead of not-found',
    async (code) => {
      remoteInvoke.mockResolvedValueOnce({ ok: false, error: { code, message: 'retry later' } });
      await expect(
        resolveSessionReferences([
          { sessionId: 's-1', deviceId: 'dev-1', messageClientId: 'anchor' },
        ]),
      ).rejects.toMatchObject({
        code: 'SESSION_REFERENCE_OFFLINE',
      });
    },
  );

  it('rejects a missing anchor instead of silently injecting an empty quote', async () => {
    remoteInvoke
      .mockResolvedValueOnce({ ok: true, result: { id: 's-1' } })
      .mockResolvedValueOnce(
        anchorResponse([{ sessionId: 's-1', clientId: 'other', role: 'user', content: 'x', createdAt: 1 }]),
      );
    await expect(
      resolveSessionReferences([
        { sessionId: 's-1', deviceId: 'dev-1', messageClientId: 'missing' },
      ]),
    ).rejects.toMatchObject({ code: 'SESSION_REFERENCE_NOT_FOUND' });
  });

  it('truncates an oversized anchor inside the shared token budget', async () => {
    remoteInvoke
      .mockResolvedValueOnce({ ok: true, result: { id: 's-1' } })
      .mockResolvedValueOnce(
        anchorResponse([
          { id: 'm-1', clientId: 'anchor', sessionId: 's-1', role: 'user', content: '中'.repeat(20_000), createdAt: 10 },
        ]),
      );
    const [context] = await resolveSessionReferences([
      { sessionId: 's-1', deviceId: 'dev-1', messageClientId: 'anchor' },
    ]);
    expect(context.truncated).toBe(true);
    expect(context.messages[0]?.content.startsWith('…')).toBe(true);
    expect(estimateReferenceTokens(context.messages[0]?.content ?? '')).toBeLessThanOrEqual(MAX_REFERENCE_TOKENS);
  });

  it('caps the exact escaped JSON payload, including metadata overhead', async () => {
    remoteInvoke
      .mockResolvedValueOnce({ ok: true, result: { id: 's-1', title: '题'.repeat(5_000) } })
      .mockResolvedValueOnce(
        anchorResponse([
          {
            id: 'm-1',
            clientId: 'anchor',
            sessionId: 's-1',
            role: 'user',
            content: '\u0000\u0001\n'.repeat(10_000),
            createdAt: 10,
          },
        ]),
      );
    const contexts = await resolveSessionReferences([
      { sessionId: 's-1', deviceId: 'dev-1', messageClientId: 'anchor' },
    ]);
    expect(estimateReferenceTokens(serializeSessionReferencePayload(contexts)))
      .toBeLessThanOrEqual(MAX_REFERENCE_TOKENS - 128);
    expect(contexts[0]?.title?.length).toBeLessThanOrEqual(128);
    expect(contexts[0]?.truncated).toBe(true);
  });

  it('shares the serialized token budget across multiple anchor references', async () => {
    remoteInvoke
      .mockResolvedValueOnce({ ok: true, result: { id: 's-1' } })
      .mockResolvedValueOnce(
        anchorResponse([
          { id: 'm-1', clientId: 'a-1', sessionId: 's-1', role: 'user', content: '甲'.repeat(10_000), createdAt: 1 },
        ]),
      )
      .mockResolvedValueOnce({ ok: true, result: { id: 's-2' } })
      .mockResolvedValueOnce(
        anchorResponse([
          { id: 'm-2', clientId: 'a-2', sessionId: 's-2', role: 'assistant', content: '乙'.repeat(10_000), createdAt: 2 },
        ]),
      );
    const contexts = await resolveSessionReferences([
      { sessionId: 's-1', deviceId: 'dev-1', messageClientId: 'a-1' },
      { sessionId: 's-2', deviceId: 'dev-1', messageClientId: 'a-2' },
    ]);
    expect(contexts).toHaveLength(2);
    expect(contexts.every((context) => context.messageCount === 1)).toBe(true);
    expect(estimateReferenceTokens(serializeSessionReferencePayload(contexts)))
      .toBeLessThanOrEqual(MAX_REFERENCE_TOKENS - 128);
  });

  it('caps more than eight raw anchor references to eight instead of throwing', async () => {
    for (let index = 0; index < MAX_SESSION_REFERENCES; index += 1) {
      remoteInvoke
        .mockResolvedValueOnce({ ok: true, result: { id: `s-${index}` } })
        .mockResolvedValueOnce(
          anchorResponse([
            {
              id: `m-${index}`,
              clientId: `a-${index}`,
              sessionId: `s-${index}`,
              role: 'user',
              content: `anchor ${index}`,
              createdAt: index + 1,
            },
          ]),
        );
    }

    const contexts = await resolveSessionReferences(
      Array.from({ length: 10 }, (_, index) => ({
        sessionId: `s-${index}`,
        deviceId: 'dev-1',
        messageClientId: `a-${index}`,
      })),
    );
    expect(contexts).toHaveLength(MAX_SESSION_REFERENCES);
    expect(contexts.map((context) => context.sessionId)).toEqual(
      Array.from({ length: MAX_SESSION_REFERENCES }, (_, index) => `s-${index}`),
    );
    expect(remoteInvoke).toHaveBeenCalledTimes(MAX_SESSION_REFERENCES * 2);
  });
});

// The resolver body the desktop and the Node Host share reads other devices only through the
// remote ports its caller passes, not through the desktop's device-link.
describe('sessionReferenceResolver core ports', () => {
  beforeEach(() => remoteInvoke.mockReset());
  it('reads another device through the given invoke, not the desktop\'s', async () => {
    const invokeRemote = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        result: { id: 's-1', title: '远端', agentKind: 'cc', clearedAt: null },
      })
      .mockResolvedValueOnce(
        anchorResponse([
          { id: 'm-1', clientId: 'a-1', sessionId: 's-1', role: 'user', content: '问题', createdAt: 1 },
        ]),
      );
    const [context] = await resolveSessionReferencesWithPorts(
      { getSelfDeviceId: () => 'host-device', invokeRemote } as never,
      [{ sessionId: 's-1', deviceId: 'other-device', messageClientId: 'a-1' }],
    );
    expect(context.deviceId).toBe('other-device');
    expect(context.messages).toEqual([{ role: 'user', content: '问题', createdAt: 1 }]);
    expect(invokeRemote.mock.calls[0]).toEqual(['other-device', 'local-db:sessions:get', ['s-1']]);
    expect(remoteInvoke).not.toHaveBeenCalled();
  });

  it('resolves bounded compact fallback summaries for remote references and fails softly per ref', async () => {
    const invokeRemote = vi
      .fn()
      // Ref 1: valid remote task
      .mockResolvedValueOnce({
        ok: true,
        result: { id: 's-1', title: '远端任务', clearedAt: null },
      })
      .mockResolvedValueOnce({
        ok: true,
        result: {
          items: [
            { id: 'm-3', sessionId: 's-1', role: 'assistant', content: '最新回复 ' + '答'.repeat(800), createdAt: 3 },
            { id: 'm-2', sessionId: 's-1', role: 'user', content: '最新提问', createdAt: 2 },
            { id: 'm-1', sessionId: 's-1', role: 'user', content: '更早提问', createdAt: 1 },
          ],
          hasMore: true,
        },
      })
      // Ref 2: offline device -> skipped softly without failing Ref 1
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'DEVICE_OFFLINE', message: 'offline' },
      });

    const contexts = await resolveCompactSessionReferenceFallbacksWithPorts(
      { getSelfDeviceId: () => 'host-device', invokeRemote } as never,
      [
        { sessionId: 's-1', deviceId: 'dev-a' },
        { sessionId: 's-2', deviceId: 'dev-offline' },
      ],
    );
    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.sessionId).toBe('s-1');
    expect(contexts[0]?.deviceId).toBe('dev-a');
    expect(contexts[0]?.range).toBe('recent');
    expect(contexts[0]?.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(contexts[0]?.truncated).toBe(true);
    const totalMsgTokens = contexts[0]!.messages.reduce(
      (sum, msg) => sum + estimateReferenceTokens(msg.content),
      0,
    );
    expect(totalMsgTokens).toBeLessThanOrEqual(COMPACT_FALLBACK_REF_MAX_TOKENS);
  });

  it('attaches late read guidance on cold-start helper sessions and compact fallbacks on no-helper sessions', async () => {
    const resolveCompactFallbacks = vi.fn(async () => [{
      sessionId: 's-1',
      title: 'Review Target',
      source: 'local' as const,
      messages: [{ role: 'user' as const, content: 'compact summary' }],
      range: 'recent' as const,
      messageCount: 1,
      truncated: false,
    }]);

    // Cold-start session WITH cindy_helper: appends one O(1) read note without hydrating history.
    const coldWithHelper = await attachSessionReferenceReadOrFallbackToWireMessage(
      { type: 'user', content: 'check cindy://session/s-1' },
      {
        sessionReadHint: { agentKind: 'claude-code', supportsRemote: true, supportsTaskDigest: true },
        resolveCompactFallbacks,
      },
    );
    expect(resolveCompactFallbacks).not.toHaveBeenCalled();
    expect(JSON.stringify(coldWithHelper)).toContain('[Session links note]');
    expect(JSON.stringify(coldWithHelper)).toContain('get_task_digest');

    // Review / ordinary SSH session WITHOUT cindy_helper: hydrates compact fallback summary.
    const noHelper = await attachSessionReferenceReadOrFallbackToWireMessage(
      { type: 'user', content: 'check cindy://session/s-1?device=dev-a' },
      {
        sessionReadHint: undefined,
        resolveCompactFallbacks,
      },
    );
    expect(resolveCompactFallbacks).toHaveBeenCalledWith([{ sessionId: 's-1', deviceId: 'dev-a' }]);
    expect(JSON.stringify(noHelper)).toContain('SESSION_REFERENCE_DATA_V1');
    expect(JSON.stringify(noHelper)).toContain('compact summary');
  });
});
