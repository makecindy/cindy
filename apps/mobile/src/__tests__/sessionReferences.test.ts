import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DeviceLinkError,
  DL_SESSION_REFERENCE_CAPABILITY_CHANNEL,
  sharedTaskHostPeer,
} from '@cindy/device-link';
import { i18n } from '@/i18n';
import { buildMobileSessionDeepLink } from '@/session/sessionLinks';
import { buildOutboxItem } from '@/session/sessionOutbox';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import {
  estimateMobileReferenceTokens,
  extractMobileSessionReferences,
  MAX_MOBILE_SESSION_REFERENCES,
  MobileSessionReferenceError,
  canFallbackToStoredMobileSessionReferenceSnapshot,
  prepareMobileQueuedSessionReferencesForSteer,
  prepareMobileQueuedSessionReferences,
  resolveMobileSessionReferences,
  selectMobileSessionRefsForHydration,
  serializeMobileSessionReferencePayload,
  type MobileSessionReference,
  type MobileSessionReferenceContext,
} from '@/session/sessionReferences';

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

function message(
  sessionId: string,
  id: string,
  clientId: string,
  content: string,
  role: 'user' | 'assistant' | 'tool_use' = 'user',
  createdAt = 1_000,
): Record<string, unknown> {
  return { sessionId, id, clientId, content, role, createdAt };
}

function asInvoke(
  implementation: (deviceId: string, channel: string, args: unknown[]) => Promise<unknown>,
): RemoteInvoke {
  return (deviceId, channel, args = []) => implementation(deviceId, channel, args) as Promise<never>;
}

function hasIsolatedSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe('mobile session-reference links', () => {
  it.each([prepareMobileQueuedSessionReferences, prepareMobileQueuedSessionReferencesForSteer])(
    'reconciles stored device hints with edited text before preparing queue input (%#)',
    async (prepare) => {
      const text = [
        'cindy://session/offline', 'cindy://session/local', 'cindy://session/unknown',
        'cindy://session/explicit?device=dev-current',
      ].join(' ');
      const item = {
        text,
        sessionRefDevices: { offline: 'dev-source', local: 'dev-stale', explicit: 'dev-stale', removed: 'dev-old' },
      };
      const invoke = vi.fn();
      await expect(prepare(item, invoke, (id) => id === 'local' ? 'dev-target' : undefined, 'dev-target'))
        .resolves.toEqual({ text, sessionRefDevices: { offline: 'dev-source', explicit: 'dev-current' } });
      expect(invoke).not.toHaveBeenCalled();
    },
  );

  it('replays plain outbox links after losing the live mirror without requesting history', async () => {
    const text = 'cindy://session/local cindy://session/remote cindy://session/unknown';
    const devices: Record<string, string> = { local: 'dev-target', remote: 'dev-source' };
    const item = buildOutboxItem({
      clientId: 'client', sessionId: 'target', text, permissionModeAtSend: 'default',
      sessionRefs: extractMobileSessionReferences(text, (id) => devices[id]), readyAttachments: [], claimedUploads: [],
    });
    const restored = JSON.parse(JSON.stringify(item)) as typeof item;
    const invoke = vi.fn();
    await expect(prepareMobileQueuedSessionReferences(
      { text: restored.text, sessionRefs: restored.sessionRefs }, invoke, () => undefined, 'dev-target',
    )).resolves.toEqual({ text, sessionRefDevices: { remote: 'dev-source' } });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('only permits stored-snapshot fallback for transient source outages', () => {
    expect(canFallbackToStoredMobileSessionReferenceSnapshot(
      new MobileSessionReferenceError('SESSION_REFERENCE_OFFLINE', 'offline'),
    )).toBe(true);
    expect(canFallbackToStoredMobileSessionReferenceSnapshot(
      new MobileSessionReferenceError('SESSION_REFERENCE_ACCESS_DENIED', 'revoked'),
    )).toBe(true);
    expect(canFallbackToStoredMobileSessionReferenceSnapshot(
      new MobileSessionReferenceError('SESSION_REFERENCE_NOT_FOUND', 'missing'),
    )).toBe(false);
  });

  it('retains a queued steer projection when a raw anchor source is unavailable', async () => {
    const item = {
      text: 'continue cindy://session/source?message=anchor',
      sessionRefs: [{ sessionId: 'source', messageClientId: 'anchor', deviceId: 'dev-source' }],
    };
    const invoke = asInvoke(async (_deviceId, channel) => {
      if (channel === DL_SESSION_REFERENCE_CAPABILITY_CHANNEL) {
        return { supported: true, version: 1 };
      }
      throw new DeviceLinkError('DEVICE_OFFLINE', 'source offline');
    });

    await expect(prepareMobileQueuedSessionReferencesForSteer(
      item,
      invoke,
      () => 'dev-source',
      'dev-target',
    )).resolves.toBe(item);
    expect(console.warn).toHaveBeenCalledWith(
      '[session-references] trusted history unavailable; preserving raw link text',
      expect.objectContaining({ phase: 'stored-snapshot' }),
    );
  });

  it('does not reuse a stored steer projection when the target itself is unavailable', async () => {
    const item = {
      text: 'continue cindy://session/source?message=anchor',
      sessionRefs: [{ sessionId: 'source', messageClientId: 'anchor', deviceId: 'dev-source' }],
    };
    const invoke = asInvoke(async (_deviceId, channel) => {
      expect(channel).toBe(DL_SESSION_REFERENCE_CAPABILITY_CHANNEL);
      throw new DeviceLinkError('DEVICE_OFFLINE', 'target offline');
    });

    await expect(prepareMobileQueuedSessionReferencesForSteer(
      item,
      invoke,
      () => 'dev-source',
      'dev-target',
    )).rejects.toMatchObject({ code: 'SESSION_REFERENCE_OFFLINE' });
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('extracts both schemes, anchors, source devices, and removes exact duplicates', () => {
    const deviceBySession: Record<string, string> = { 'session-a': 'dev-a', 'session b': 'dev-b' };
    const refs = extractMobileSessionReferences(
      [
        'cindy://session/session-a',
        'xdt-maker://session/session%20b?foo=1&message=client%2F2',
        'cindy://session/session-a',
        'cindy://session/session-a?message=anchor',
      ].join(' '),
      (sessionId) => deviceBySession[sessionId],
    );

    expect(refs).toEqual([
      { sessionId: 'session-a', deviceId: 'dev-a' },
      { sessionId: 'session b', messageClientId: 'client/2', deviceId: 'dev-b' },
      { sessionId: 'session-a', messageClientId: 'anchor', deviceId: 'dev-a' },
    ]);
  });

  it('ignores malformed encodings without losing valid links', () => {
    expect(extractMobileSessionReferences(
      'cindy://session/%ZZ xdt-maker://session/ok?message=%ZZ',
      () => 'dev-a',
    )).toEqual([{ sessionId: 'ok', deviceId: 'dev-a' }]);
  });

  it('preserves a source device hint when only the link anchor changes', () => {
    expect(extractMobileSessionReferences(
      'cindy://session/source',
      () => undefined,
      [{ sessionId: 'source', messageClientId: 'anchor', deviceId: 'source-device' }],
    )).toEqual([{ sessionId: 'source', deviceId: 'source-device' }]);
  });

  it('refreshes a restored draft device from the store and retains frozen devices for unlisted tasks', () => {
    expect(extractMobileSessionReferences(
      'cindy://session/source?device=dev-frozen',
      () => 'dev-live',
      [{ sessionId: 'source', deviceId: 'dev-hint' }],
    )).toEqual([{ sessionId: 'source', deviceId: 'dev-live' }]);
    expect(extractMobileSessionReferences(
      'cindy://session/source?message=anchor&device=dev-frozen',
      () => undefined,
    )).toEqual([{ sessionId: 'source', messageClientId: 'anchor', deviceId: 'dev-frozen' }]);
  });

  it('uses the local shared-task route when a portable link identifies its physical host', () => {
    const peer = sharedTaskHostPeer('shared-task', 'host-device');
    expect(extractMobileSessionReferences(
      'cindy://session/source?message=anchor&device=host-device',
      () => peer,
    )).toEqual([{ sessionId: 'source', messageClientId: 'anchor', deviceId: peer }]);
  });

  it('selects only raw un-inlined message anchors and caps them at MAX_MOBILE_SESSION_REFERENCES', () => {
    const refs: MobileSessionReference[] = [
      { sessionId: 'plain', deviceId: 'dev-a' },
      { sessionId: 'inlined', messageClientId: 'm-inline', deviceId: 'dev-a' },
      ...Array.from({ length: 10 }, (_, index) => ({
        sessionId: `s-${index}`,
        messageClientId: `m-${index}`,
        deviceId: 'dev-b',
      })),
    ];

    expect(selectMobileSessionRefsForHydration(refs, new Set(['inlined\u0000m-inline']))).toEqual(
      Array.from({ length: MAX_MOBILE_SESSION_REFERENCES }, (_, index) => ({
        sessionId: `s-${index}`,
        messageClientId: `m-${index}`,
        deviceId: 'dev-b',
      })),
    );
  });

  it('sends the copied guest link intact for a fresh progress read without fetching same-account history', async () => {
    const peer = sharedTaskHostPeer('shared-task', "host (QA)");
    const text = buildMobileSessionDeepLink('task.1', { deviceId: peer });
    const invoke = vi.fn();
    expect(await prepareMobileQueuedSessionReferences({ text }, invoke, () => 'other-device', 'mine')).toEqual({ text });
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([true, false])('keeps a bare link on its own device beside an explicit link with the same session id (explicit first: %s)', async (explicitFirst) => {
    const bare = 'cindy://session/same-id';
    const explicit = `${bare}?device=other`;
    const text = (explicitFirst ? [explicit, bare] : [bare, explicit]).join('\n');
    const invoke = vi.fn();
    expect(extractMobileSessionReferences(text, () => undefined)).toEqual([{ sessionId: 'same-id' }]);
    await expect(
      prepareMobileQueuedSessionReferences({ text }, asInvoke(invoke), () => undefined, 'target'),
    ).resolves.toEqual({ text });
    await expect(
      prepareMobileQueuedSessionReferences({ text }, asInvoke(invoke), () => 'known', 'target'),
    ).resolves.toEqual({ text, sessionRefDevices: { 'same-id': 'known' } });
  });

  it('skips capability probe and history reads for plain session links and inlined message chips while preserving remote device origins', async () => {
    const invoke = vi.fn();
    const plainText = Array.from({ length: 10 }, (_, i) => `cindy://session/s-${i}`).join(' ');
    const expectedDevices = Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [`s-${i}`, 'dev-source']),
    );
    await expect(
      prepareMobileQueuedSessionReferences({ text: plainText }, asInvoke(invoke), () => 'dev-source', 'target'),
    ).resolves.toEqual({ text: plainText, sessionRefDevices: expectedDevices });
    await expect(
      prepareMobileQueuedSessionReferences({ text: 'cindy://session/local-on-target' }, asInvoke(invoke), () => 'target', 'target'),
    ).resolves.toEqual({ text: 'cindy://session/local-on-target' });

    const chipHref = 'cindy://session/s-1?message=anchor';
    const inlinedItem = {
      text: chipHref,
      agentReferences: [
        {
          kind: 'message' as const,
          start: 0,
          end: chipHref.length,
          href: chipHref,
          sessionId: 's-1',
          messageClientId: 'anchor',
          text: 'verbatim message already inline',
        },
      ],
    };
    await expect(
      prepareMobileQueuedSessionReferences(inlinedItem, asInvoke(invoke), () => 'dev-source', 'target'),
    ).resolves.toEqual(inlinedItem);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('clears stale refs and trusted snapshots when an edit removes the link', async () => {
    const invoke = vi.fn();
    const prepared = await prepareMobileQueuedSessionReferences({
      text: 'plain text after editing',
      sessionRefs: [{ sessionId: 'old', messageClientId: 'm-1', deviceId: 'dev-old' }],
      trustedSessionReferenceContexts: [{
        sessionId: 'old',
        messageClientId: 'm-1',
        source: 'device-link',
        deviceId: 'dev-old',
        messages: [{ role: 'user', content: 'old secret' }],
        range: 'around-anchor',
        messageCount: 1,
        truncated: false,
      }],
      sessionReferencesRequireTrustedSnapshot: true,
    }, asInvoke(invoke), () => undefined, 'target-device');

    expect(prepared).toEqual({ text: 'plain text after editing' });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('falls back to raw link text when the target does not support references', async () => {
    const invoke = vi.fn(async (deviceId: string, channel: string) => {
      expect(deviceId).toBe('target-old');
      expect(channel).toBe(DL_SESSION_REFERENCE_CAPABILITY_CHANNEL);
      throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'old target');
    });

    await expect(prepareMobileQueuedSessionReferences(
      { text: 'compare cindy://session/source?message=anchor' },
      asInvoke(invoke),
      () => 'source-device',
      'target-old',
    )).resolves.toEqual({ text: 'compare cindy://session/source?message=anchor' });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(
      '[session-references] trusted history unavailable; preserving raw link text',
      expect.objectContaining({
        phase: 'target-capability',
        code: 'SESSION_REFERENCE_UNSUPPORTED',
      }),
    );
  });

  it('preserves target availability errors instead of treating them as source fallback', async () => {
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      expect(channel).toBe(DL_SESSION_REFERENCE_CAPABILITY_CHANNEL);
      throw new DeviceLinkError('DEVICE_OFFLINE', 'target offline');
    });

    await expect(prepareMobileQueuedSessionReferences(
      { text: 'compare cindy://session/source?message=anchor' },
      asInvoke(invoke),
      () => 'source-device',
      'target-offline',
    )).rejects.toMatchObject({ code: 'SESSION_REFERENCE_OFFLINE' });
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('falls back to raw link text when the source session is foreign', async () => {
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === DL_SESSION_REFERENCE_CAPABILITY_CHANNEL) {
        return { supported: true, version: 1 };
      }
      if (channel === 'local-db:sessions:get') return null;
      throw new Error(`unexpected channel ${channel}`);
    });

    await expect(prepareMobileQueuedSessionReferences(
      {
        text: 'compare cindy://session/foreign?message=anchor',
        sessionRefs: [{ sessionId: 'stale', messageClientId: 'old', deviceId: 'old-device' }],
        sessionReferencesRequireTrustedSnapshot: true,
      },
      asInvoke(invoke),
      () => 'source-device',
      'target-new',
    )).resolves.toEqual({ text: 'compare cindy://session/foreign?message=anchor' });
    expect(invoke.mock.calls.map((call) => call[1])).toEqual([
      DL_SESSION_REFERENCE_CAPABILITY_CHANNEL,
      'local-db:sessions:get',
    ]);
    expect(console.warn).toHaveBeenCalledWith(
      '[session-references] trusted history unavailable; preserving raw link text',
      expect.objectContaining({ phase: 'source-resolution' }),
    );
  });

  it('falls back to the raw link when the source device is offline', async () => {
    const invoke = vi.fn(async (deviceId: string, channel: string) => {
      if (channel === DL_SESSION_REFERENCE_CAPABILITY_CHANNEL) {
        expect(deviceId).toBe('target-device');
        return { supported: true, version: 1 };
      }
      expect(deviceId).toBe('source-device');
      throw new DeviceLinkError('DEVICE_OFFLINE', 'source offline');
    });

    await expect(prepareMobileQueuedSessionReferences(
      {
        text: 'compare cindy://session/source?message=anchor',
        sessionRefs: [{ sessionId: 'source', messageClientId: 'anchor', deviceId: 'source-device' }],
      },
      asInvoke(invoke),
      () => undefined,
      'target-device',
    )).resolves.toEqual({ text: 'compare cindy://session/source?message=anchor' });
    expect(console.warn).toHaveBeenCalledWith(
      '[session-references] trusted history unavailable; preserving raw link text',
      expect.objectContaining({ phase: 'source-resolution', code: 'SESSION_REFERENCE_OFFLINE' }),
    );
  });

  it.each([
    ['a'.repeat(127) + '🍊后续', 'a'.repeat(127)],
    ['中'.repeat(127) + '𠮷后续', '中'.repeat(127)],
    ['a'.repeat(126) + '🍊后续', 'a'.repeat(126) + '🍊'],
    ['中'.repeat(127) + '字尾', '中'.repeat(127) + '字'],
    ['  已核对 🍊  ', '已核对 🍊'],
    ['   ', undefined],
  ])('keeps anchored task reference titles within the UTF-16 limit without splitting a character (%#)', async (title, expected) => {
    const invoke = asInvoke(async (_deviceId, channel) => {
      if (channel === DL_SESSION_REFERENCE_CAPABILITY_CHANNEL) return { supported: true, version: 1 };
      if (channel === 'local-db:sessions:get') return { id: 'source', title };
      if (channel === 'local-db:messages:around-client-id') return [message('source', '1', 'anchor', '正文')];
      throw new Error(`unexpected channel ${channel}`);
    });
    const prepared = await prepareMobileQueuedSessionReferences<{
      text: string;
      trustedSessionReferenceContexts?: MobileSessionReferenceContext[];
    }>({ text: 'cindy://session/source?message=anchor' }, invoke, () => 'source-device', 'target-device');
    const contexts = prepared.trustedSessionReferenceContexts;
    expect(contexts).toHaveLength(1);
    expect(contexts?.[0]?.title).toBe(expected);
    expect(contexts?.[0]?.messages[0]?.content).toBe('正文');
  });

  it('probes a new target before resolving a raw anchor message without fetching neighbors', async () => {
    const channels: string[] = [];
    const invoke = asInvoke(async (_deviceId, channel, args) => {
      channels.push(channel);
      if (channel === DL_SESSION_REFERENCE_CAPABILITY_CHANNEL) {
        return { supported: true, version: 1 };
      }
      if (channel === 'local-db:sessions:get') return { id: args[0], title: 'Source' };
      if (channel === 'local-db:messages:around-client-id') {
        return [message('source', '1', 'anchor', 'trusted anchor body')];
      }
      throw new Error(`unexpected channel ${channel}`);
    });

    const prepared = await prepareMobileQueuedSessionReferences<{
      text: string;
      trustedSessionReferenceContexts?: MobileSessionReferenceContext[];
    }>(
      { text: 'compare cindy://session/source?message=anchor' },
      invoke,
      () => 'source-device',
      'target-new',
    );

    expect(channels).toEqual([
      DL_SESSION_REFERENCE_CAPABILITY_CHANNEL,
      'local-db:sessions:get',
      'local-db:messages:around-client-id',
    ]);
    expect(prepared.trustedSessionReferenceContexts?.[0]?.messages).toEqual([
      { role: 'user', content: 'trusted anchor body', createdAt: 1_000 },
    ]);
  });

  it('preserves queued source device hints when the live mirror is unavailable', async () => {
    const invoke = asInvoke(async (_deviceId, channel, args) => {
      if (channel === DL_SESSION_REFERENCE_CAPABILITY_CHANNEL) {
        return { supported: true, version: 1 };
      }
      if (channel === 'local-db:sessions:get') return { id: args[0], title: 'Source' };
      if (channel === 'local-db:messages:around-client-id') {
        return [message('source', '1', 'anchor', 'trusted body')];
      }
      throw new Error(`unexpected channel ${channel}`);
    });

    const prepared = await prepareMobileQueuedSessionReferences<{
      text: string;
      sessionRefs: MobileSessionReference[];
      trustedSessionReferenceContexts?: MobileSessionReferenceContext[];
    }>(
      {
        text: 'compare cindy://session/source?message=anchor',
        sessionRefs: [{ sessionId: 'source', messageClientId: 'anchor', deviceId: 'source-device' }],
      },
      invoke,
      () => undefined,
      'target-device',
    );

    expect(prepared.sessionRefs).toEqual([
      { sessionId: 'source', messageClientId: 'anchor', deviceId: 'source-device' },
    ]);
    expect(prepared.trustedSessionReferenceContexts?.[0]?.deviceId)
      .toBe('source-device');
  });

  it('accepts newer compatible capability versions', async () => {
    const invoke = asInvoke(async (_deviceId, channel, args) => {
      if (channel === DL_SESSION_REFERENCE_CAPABILITY_CHANNEL) {
        return { supported: true, version: 2 };
      }
      if (channel === 'local-db:sessions:get') return { id: args[0], title: 'Source' };
      if (channel === 'local-db:messages:around-client-id') {
        return [message('source', '1', 'anchor', 'trusted body')];
      }
      throw new Error(`unexpected channel ${channel}`);
    });

    const prepared = await prepareMobileQueuedSessionReferences<{
      text: string;
      trustedSessionReferenceContexts?: MobileSessionReferenceContext[];
    }>(
      { text: 'compare cindy://session/source?message=anchor' },
      invoke,
      () => 'source-device',
      'target-new',
    );

    expect(prepared.trustedSessionReferenceContexts?.[0]?.messages[0]?.content)
      .toBe('trusted body');
  });
});

describe('resolveMobileSessionReferences', () => {
  it('skips plain session references and inlined message anchors without remote calls', async () => {
    const invokeMock = vi.fn();
    await expect(
      resolveMobileSessionReferences(
        [
          { sessionId: 'session-c', deviceId: 'dev-c' },
          { sessionId: 's1', messageClientId: 'anchor', deviceId: 'dev-b' },
        ],
        asInvoke(invokeMock),
        { inlineMessageKeys: new Set(['s1\u0000anchor']) },
      ),
    ).resolves.toEqual([]);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('loads only the targeted anchor message without surrounding history pages', async () => {
    const invokeMock = vi.fn(async (deviceId: string, channel: string, args: unknown[]) => {
      expect(deviceId).toBe('dev-b');
      if (channel === 'local-db:sessions:get') return { id: 's1', title: ' Anchored ' };
      if (channel === 'local-db:messages:around-client-id') {
        expect(args).toEqual(['s1', 'anchor', { radius: 0, contentCharLimit: 8_000 }]);
        return [{ ...message('s1', '5', 'anchor', 'anchor body', 'assistant', 5_000), rowid: 42 }];
      }
      throw new Error(`unexpected channel ${channel}`);
    });

    const [context] = await resolveMobileSessionReferences([
      { sessionId: 's1', messageClientId: 'anchor', deviceId: 'dev-b' },
    ], asInvoke(invokeMock));

    expect(context).toEqual({
      sessionId: 's1',
      title: 'Anchored',
      source: 'device-link',
      deviceId: 'dev-b',
      messageClientId: 'anchor',
      messages: [{ role: 'assistant', content: 'anchor body', createdAt: 5_000 }],
      range: 'around-anchor',
      messageCount: 1,
      truncated: false,
    });
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it('rejects hidden synthetic, auto-resume, or cleared anchors', async () => {
    const invokeSynthetic = asInvoke(async (_deviceId, channel) => {
      if (channel === 'local-db:sessions:get') return { id: 's1', title: 'Session' };
      return [message('s1', '1', 'anchor', '[UI_ACTION_TRIGGER] continue', 'user', 2_000)];
    });
    await expect(
      resolveMobileSessionReferences(
        [{ sessionId: 's1', messageClientId: 'anchor', deviceId: 'dev-a' }],
        invokeSynthetic,
      ),
    ).rejects.toMatchObject({ code: 'SESSION_REFERENCE_NOT_FOUND' });

    const invokeCleared = asInvoke(async (_deviceId, channel) => {
      if (channel === 'local-db:sessions:get') {
        return { id: 's1', title: 'Session', clearedAt: '2026-07-22T00:00:00.000Z' };
      }
      return [message('s1', '1', 'anchor', 'before clear', 'user', Date.parse('2026-07-21T00:00:00.000Z'))];
    });
    await expect(
      resolveMobileSessionReferences(
        [{ sessionId: 's1', messageClientId: 'anchor', deviceId: 'dev-a' }],
        invokeCleared,
      ),
    ).rejects.toMatchObject({ code: 'SESSION_REFERENCE_NOT_FOUND' });
  });

  it.each([
    { layout: 'emoji before quote', payloadBody: '😀"' },
    { layout: 'quote before emoji', payloadBody: '"😀' },
  ])('keeps emoji whole when the serialized payload cut trims $layout content', async ({ payloadBody }) => {
    const invoke = asInvoke(async (_deviceId, channel, args) => {
      if (channel === 'local-db:sessions:get') return { id: args[0] };
      const sessionId = args[0] as string;
      const clientId = args[1] as string;
      const content = sessionId === 's-tail'
        ? '😀'.repeat(5_000)
        : payloadBody.repeat(3_000);
      return [message(sessionId, '1', clientId, content)];
    });

    const contexts = await resolveMobileSessionReferences([
      { sessionId: 's-tail', messageClientId: 'a-1', deviceId: 'dev-a' },
      { sessionId: 's-payload', messageClientId: 'a-2', deviceId: 'dev-a' },
    ], invoke);

    const contents = contexts.flatMap((context) =>
      context.messages.map((item) => item.content));
    expect(contents.map(hasIsolatedSurrogate)).toEqual([false, false]);
    expect(contents.every((content) => content.startsWith('…'))).toBe(true);
    expect(estimateMobileReferenceTokens(serializeMobileSessionReferencePayload(contexts)))
      .toBeLessThanOrEqual(8_000 - 128);
  });

  it('routes each anchor reference to its own authorized source device', async () => {
    const calls: Array<{ deviceId: string; sessionId: string; clientId: string }> = [];
    const invoke = asInvoke(async (deviceId, channel, args) => {
      if (channel === 'local-db:sessions:get') return { id: args[0], title: deviceId };
      const sessionId = args[0] as string;
      const clientId = args[1] as string;
      calls.push({ deviceId, sessionId, clientId });
      return [message(sessionId, '1', clientId, `${deviceId}-${clientId}`, 'user', 1_000)];
    });
    const refs: MobileSessionReference[] = [
      { sessionId: 'on-b', messageClientId: 'm-b', deviceId: 'dev-b' },
      { sessionId: 'on-c', messageClientId: 'm-c', deviceId: 'dev-c' },
    ];

    const contexts = await resolveMobileSessionReferences(refs, invoke);

    expect(calls).toEqual([
      { deviceId: 'dev-b', sessionId: 'on-b', clientId: 'm-b' },
      { deviceId: 'dev-c', sessionId: 'on-c', clientId: 'm-c' },
    ]);
    expect(contexts.map((context) => context.deviceId)).toEqual(['dev-b', 'dev-c']);
    expect(contexts.every((context) => context.messageCount === 1)).toBe(true);
  });

  it('always retains an oversized anchor and fits the exact serialized payload budget', async () => {
    const anchorBody = '\u4e2d'.repeat(20_000);
    const invoke = asInvoke(async (_deviceId, channel) => {
      if (channel === 'local-db:sessions:get') return { id: 's1', title: 'T'.repeat(128) };
      if (channel === 'local-db:messages:around-client-id') {
        return [message('s1', '1', 'anchor', anchorBody, 'user', 1_000)];
      }
      throw new Error(`unexpected channel ${channel}`);
    });

    const [context] = await resolveMobileSessionReferences([
      { sessionId: 's1', messageClientId: 'anchor', deviceId: 'dev-a' },
    ], invoke);

    expect(context.messages).toHaveLength(1);
    expect(context.messages[0]?.content.endsWith('\u4e2d'.repeat(100))).toBe(true);
    expect(context.truncated).toBe(true);
    expect(estimateMobileReferenceTokens(serializeMobileSessionReferencePayload([context])))
      .toBeLessThanOrEqual(8_000 - 128);
  });

  it.each([
    ['ACCESS_REVOKED', 'SESSION_REFERENCE_ACCESS_DENIED'],
    ['LINK_NOT_OPEN', 'SESSION_REFERENCE_OFFLINE'],
    ['BACKPRESSURE', 'SESSION_REFERENCE_OFFLINE'],
    ['CHANNEL_NOT_ALLOWED', 'SESSION_REFERENCE_UNSUPPORTED'],
  ] as const)('maps %s source failures to %s', async (deviceCode, referenceCode) => {
    const invoke = asInvoke(async () => {
      throw new DeviceLinkError(deviceCode, 'source failure');
    });

    await expect(resolveMobileSessionReferences([
      { sessionId: 's1', messageClientId: 'anchor', deviceId: 'dev-a' },
    ], invoke)).rejects.toMatchObject({ code: referenceCode });
  });

  it('fails closed when the store cannot identify a source device', async () => {
    const invoke = asInvoke(async () => ({ id: 'should-not-run' }));
    const error = await resolveMobileSessionReferences(
      [{ sessionId: 'unknown', messageClientId: 'anchor' }],
      invoke,
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(MobileSessionReferenceError);
    expect(error).toMatchObject({ code: 'SESSION_REFERENCE_NOT_FOUND' });
  });

  it('allows mirrored SSH anchor history and caps more than eight anchors to eight without throwing', async () => {
    const sshContext = await resolveMobileSessionReferences([
      { sessionId: 'ssh', messageClientId: 'm-ssh', deviceId: 'dev-a' },
    ], asInvoke(async (_deviceId, channel) => {
      if (channel === 'local-db:sessions:get') return { id: 'ssh', remoteHostId: 'host-1' };
      return [message('ssh', '1', 'm-ssh', 'ssh history', 'user', 1_000)];
    }));
    expect(sshContext[0]?.messages).toEqual([{ role: 'user', content: 'ssh history', createdAt: 1_000 }]);

    const invokeCount = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === 'local-db:sessions:get') return { id: args[0] };
      return [message(args[0] as string, '1', args[1] as string, `body-${args[0]}`, 'user', 1_000)];
    });
    const contexts = await resolveMobileSessionReferences(
      Array.from({ length: 10 }, (_, index) => ({
        sessionId: `s${index}`,
        messageClientId: `m${index}`,
        deviceId: 'dev-a',
      })),
      asInvoke(invokeCount),
    );
    expect(contexts).toHaveLength(MAX_MOBILE_SESSION_REFERENCES);
    expect(invokeCount).toHaveBeenCalledTimes(MAX_MOBILE_SESSION_REFERENCES * 2);
  });
});
