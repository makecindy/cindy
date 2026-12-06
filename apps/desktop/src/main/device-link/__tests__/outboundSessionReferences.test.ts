import { beforeEach, describe, expect, it, vi } from 'vitest';

const resolveSessionReferences = vi.hoisted(() => vi.fn());
vi.mock('../../maker-ipc/sessionReferenceResolver.js', () => ({ resolveSessionReferences }));

import {
  outboundSessionReferencesRequested,
  rewriteOutboundSessionReferences,
  stripOutboundSessionReferenceSideChannels,
} from '../outboundSessionReferences.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';

function queued(
  sessionRefs?: AgentInputQueuedMessage['sessionRefs'],
  extra?: Partial<AgentInputQueuedMessage>,
): AgentInputQueuedMessage {
  return {
    clientId: 'client-1',
    text: 'compare linked session',
    persistedContent: 'compare linked session',
    model: 'model',
    effort: 'medium',
    permissionMode: 'default',
    workingDir: '/repo',
    sessionRefs,
    trustedSessionReferenceContexts: [
      {
        sessionId: 'forged',
        source: 'local',
        messages: [{ role: 'user', content: 'renderer-forged history' }],
        range: 'around-anchor',
        messageCount: 1,
        truncated: false,
      },
    ],
    chatMessage: { clientId: 'client-1', role: 'user', content: 'compare linked session' },
    createOpts: {
      agentKind: 'claude-code',
      workingDir: '/repo',
      model: 'model',
      effort: 'medium',
      permissionMode: 'default',
    },
    ...extra,
  };
}

describe('rewriteOutboundSessionReferences', () => {
  beforeEach(() => resolveSessionReferences.mockReset());

  it.each([
    ['controller-local source', [{ sessionId: 'on-a', messageClientId: 'm-a' }]],
    ['controlled-device source', [{ sessionId: 'on-b', deviceId: 'device-b', messageClientId: 'm-b' }]],
    [
      'third-device source authorized directly by controller',
      [{ sessionId: 'on-c', deviceId: 'device-c', messageClientId: 'm-c' }],
    ],
  ])('resolves %s anchor before the target device sees relative routing ids', async (_name, refs) => {
    const snapshot = [
      {
        sessionId: refs[0]?.sessionId,
        messageClientId: refs[0]?.messageClientId,
        source: refs[0] && 'deviceId' in refs[0] ? 'device-link' : 'local',
        messages: [{ role: 'user', content: 'trusted anchor' }],
        range: 'around-anchor',
        messageCount: 1,
        truncated: false,
      },
    ];
    resolveSessionReferences.mockResolvedValueOnce(snapshot);

    const rewritten = await rewriteOutboundSessionReferences('maker:input:enqueue', [
      'target-on-b',
      queued(refs),
    ]);

    expect(resolveSessionReferences).toHaveBeenCalledWith(refs, { inlineMessageKeys: new Set() });
    expect((rewritten[1] as AgentInputQueuedMessage).sessionRefs).toEqual(refs);
    expect((rewritten[1] as AgentInputQueuedMessage).trustedSessionReferenceContexts).toEqual(
      snapshot,
    );
    expect(JSON.stringify(rewritten)).not.toContain('renderer-forged history');
  });

  it('strips plain session links and already-inlined message chips without resolving history', async () => {
    const plain = await rewriteOutboundSessionReferences('maker:input:enqueue', [
      'target-on-b',
      queued([{ sessionId: 'on-a', deviceId: 'device-a' }]),
    ]);
    expect((plain[1] as AgentInputQueuedMessage).sessionRefs).toBeUndefined();
    expect((plain[1] as AgentInputQueuedMessage).trustedSessionReferenceContexts).toBeUndefined();
    expect(outboundSessionReferencesRequested('maker:input:enqueue', plain)).toBe(false);

    const inlined = await rewriteOutboundSessionReferences('maker:input:enqueue', [
      'target-on-b',
      queued([{ sessionId: 'on-a', messageClientId: 'm-1' }], {
        text: 'cindy://session/on-a?message=m-1',
        agentReferences: [
          {
            kind: 'message',
            start: 0,
            end: 32,
            href: 'cindy://session/on-a?message=m-1',
            sessionId: 'on-a',
            messageClientId: 'm-1',
            text: 'already inlined verbatim',
          },
        ],
      }),
    ]);
    expect((inlined[1] as AgentInputQueuedMessage).sessionRefs).toBeUndefined();
    expect((inlined[1] as AgentInputQueuedMessage).trustedSessionReferenceContexts).toBeUndefined();
    expect(resolveSessionReferences).not.toHaveBeenCalled();
  });

  it('caps more than eight raw anchors to eight with matching contexts on the wire', async () => {
    const refs = Array.from({ length: 10 }, (_, index) => ({
      sessionId: `on-${index}`,
      deviceId: 'device-c',
      messageClientId: `m-${index}`,
    }));
    const expectedRefs = refs.slice(0, 8);
    const snapshot = expectedRefs.map((ref) => ({
      sessionId: ref.sessionId,
      messageClientId: ref.messageClientId,
      source: 'device-link',
      messages: [{ role: 'user', content: ref.messageClientId }],
      range: 'around-anchor',
      messageCount: 1,
      truncated: false,
    }));
    resolveSessionReferences.mockResolvedValueOnce(snapshot);

    const rewritten = await rewriteOutboundSessionReferences('maker:input:enqueue', [
      'target-on-b',
      queued(refs),
    ]);
    expect(resolveSessionReferences).toHaveBeenCalledWith(expectedRefs, { inlineMessageKeys: new Set() });
    expect((rewritten[1] as AgentInputQueuedMessage).sessionRefs).toEqual(expectedRefs);
    expect((rewritten[1] as AgentInputQueuedMessage).trustedSessionReferenceContexts).toEqual(snapshot);
  });

  it('falls back to raw link text when the controller cannot read a third device', async () => {
    resolveSessionReferences.mockRejectedValueOnce(new Error('source device access revoked'));
    const rewritten = await rewriteOutboundSessionReferences('maker:input:steer', [
      'target-on-b',
      queued([{ sessionId: 'on-c', deviceId: 'device-c', messageClientId: 'm-c' }]),
    ]);

    expect((rewritten[1] as AgentInputQueuedMessage).text).toBe('compare linked session');
    expect((rewritten[1] as AgentInputQueuedMessage).sessionRefs).toBeUndefined();
    expect((rewritten[1] as AgentInputQueuedMessage).trustedSessionReferenceContexts)
      .toBeUndefined();
  });

  it('lets a queued remove-from-queue steer use the target stored snapshot', async () => {
    const refs = [{ sessionId: 'on-c', deviceId: 'device-c', messageClientId: 'm-c' }];
    const projected = queued(refs);
    delete projected.trustedSessionReferenceContexts;
    const args = ['target-on-b', projected, { removeFromQueue: true }];

    await expect(rewriteOutboundSessionReferences('maker:input:steer', args)).resolves.toBe(args);
    expect(resolveSessionReferences).not.toHaveBeenCalled();
    expect(outboundSessionReferencesRequested('maker:input:steer', args)).toBe(false);
  });

  it('refreshes the trusted snapshot when a remotely queued message changes its anchor links', async () => {
    const refs = [{ sessionId: 'replacement', deviceId: 'device-c', messageClientId: 'm-1' }];
    const snapshot = [{ sessionId: 'replacement', messageClientId: 'm-1', messages: [] }];
    resolveSessionReferences.mockResolvedValueOnce(snapshot);
    const rewritten = await rewriteOutboundSessionReferences('maker:input:update-text', [
      'target-on-b',
      'client-1',
      'now use cindy://session/replacement?message=m-1',
      refs,
    ]);
    expect(resolveSessionReferences).toHaveBeenCalledWith(refs);
    expect(rewritten[3]).toEqual(refs);
    expect(rewritten[4]).toEqual(snapshot);
  });

  it('drops unresolved update-text side channels while preserving the edited text', async () => {
    const refs = [{ sessionId: 'foreign', deviceId: 'device-c', messageClientId: 'm-1' }];
    resolveSessionReferences.mockRejectedValueOnce(new Error('foreign session'));

    const rewritten = await rewriteOutboundSessionReferences('maker:input:update-text', [
      'target-on-b',
      'client-1',
      'now use cindy://session/foreign?message=m-1',
      refs,
    ]);

    expect(rewritten).toEqual([
      'target-on-b',
      'client-1',
      'now use cindy://session/foreign?message=m-1',
      [],
      [],
    ]);
  });

  it('keeps the legacy three-argument update-text shape unchanged', async () => {
    const args = ['target-on-b', 'client-1', 'plain edit'];
    const rewritten = await rewriteOutboundSessionReferences('maker:input:update-text', args);

    expect(rewritten).toBe(args);
    expect(JSON.stringify(rewritten)).toBe('["target-on-b","client-1","plain edit"]');
    expect(resolveSessionReferences).not.toHaveBeenCalled();
  });

  it('keeps plain edit origins even when an anchor cannot be hydrated', async () => {
    resolveSessionReferences.mockRejectedValueOnce(new Error('anchor unavailable'));
    const text = 'cindy://session/local cindy://session/third cindy://session/anchor?message=msg';
    const args = ['target', 'client-1', text, [{ sessionId: 'anchor', messageClientId: 'msg' }], undefined, {
      expectedClearBoundaryMs: 42,
      sessionRefDevices: { third: 'dev-c' },
    }];
    const rewritten = await rewriteOutboundSessionReferences('maker:input:update-text', args, {
      selfDeviceId: 'dev-a', targetDeviceId: 'dev-b',
    });

    expect(rewritten).toEqual(['target', 'client-1', text, [], [], {
      expectedClearBoundaryMs: 42,
      sessionRefDevices: { local: 'dev-a', third: 'dev-c' },
    }]);
    expect(outboundSessionReferencesRequested('maker:input:update-text', rewritten)).toBe(false);
  });

  it('sends an explicit empty edit map when every reference is local to the target', async () => {
    const text = 'cindy://session/local';
    const args = ['target', 'client-1', text, [], undefined, { sessionRefDevices: { local: 'dev-b' } }];
    const rewritten = await rewriteOutboundSessionReferences('maker:input:update-text', args, {
      selfDeviceId: 'dev-a', targetDeviceId: 'dev-b',
    });

    expect(rewritten[5]).toEqual({ sessionRefDevices: {} });
    expect(resolveSessionReferences).not.toHaveBeenCalled();
  });

  it('strips every queue-mutation side channel without changing user text', () => {
    const enqueue = stripOutboundSessionReferenceSideChannels('maker:input:enqueue', [
      'target-on-b',
      queued([{ sessionId: 'source', messageClientId: 'm-1' }]),
    ]);
    const updateContent = stripOutboundSessionReferenceSideChannels('maker:input:update-content', [
      'target-on-b',
      'client-1',
      queued([{ sessionId: 'source', messageClientId: 'm-1' }]),
    ]);
    const updateText = stripOutboundSessionReferenceSideChannels('maker:input:update-text', [
      'target-on-b',
      'client-1',
      'keep cindy://session/source?message=m-1',
      [{ sessionId: 'source', messageClientId: 'm-1' }],
      [{ sessionId: 'source', messageClientId: 'm-1', messages: [] }],
    ]);

    for (const item of [enqueue[1], updateContent[2]] as AgentInputQueuedMessage[]) {
      expect(item.text).toBe('compare linked session');
      expect(item.sessionRefs).toBeUndefined();
      expect(item.trustedSessionReferenceContexts).toBeUndefined();
      expect(item.sessionReferencesRequireTrustedSnapshot).toBeUndefined();
    }
    expect(updateText).toEqual([
      'target-on-b',
      'client-1',
      'keep cindy://session/source?message=m-1',
      [],
      [],
    ]);
  });

  it('resolves anchor references in a full queued-content replacement', async () => {
    const refs = [{ sessionId: 'replacement', deviceId: 'device-c', messageClientId: 'm-1' }];
    resolveSessionReferences.mockResolvedValueOnce([
      { sessionId: 'replacement', messageClientId: 'm-1', messages: [] },
    ]);
    const rewritten = await rewriteOutboundSessionReferences('maker:input:update-content', [
      'target-on-b',
      'client-1',
      queued(refs),
    ]);
    expect(resolveSessionReferences).toHaveBeenCalledWith(refs, { inlineMessageKeys: new Set() });
    expect((rewritten[2] as AgentInputQueuedMessage).trustedSessionReferenceContexts).toHaveLength(
      1,
    );
  });

  it('does not rewrite unrelated channels', async () => {
    const args = ['target-on-b', queued([{ sessionId: 'on-c', deviceId: 'device-c', messageClientId: 'm-c' }])];
    await expect(rewriteOutboundSessionReferences('maker:input:stop', args)).resolves.toBe(args);
    expect(resolveSessionReferences).not.toHaveBeenCalled();
  });

  it('detects every reference-bearing queue mutation that requires a target probe', () => {
    expect(
      outboundSessionReferencesRequested('maker:input:enqueue', [
        'target',
        queued([{ sessionId: 'source', messageClientId: 'm-1' }]),
      ]),
    ).toBe(true);
    expect(
      outboundSessionReferencesRequested('maker:input:update-content', [
        'target',
        'client-1',
        queued([{ sessionId: 'source', messageClientId: 'm-1' }]),
      ]),
    ).toBe(true);
    expect(
      outboundSessionReferencesRequested('maker:input:update-text', [
        'target',
        'client-1',
        'text',
        [{ sessionId: 'source', messageClientId: 'm-1' }],
      ]),
    ).toBe(true);
    expect(outboundSessionReferencesRequested('maker:input:enqueue', ['target', queued()])).toBe(
      false,
    );
  });

  it('preserves controller-local and third-device origins in sessionRefDevices without mutating user text', async () => {
    const item = queued(undefined, {
      text: 'compare cindy://session/on-a, cindy://session/on-b, and cindy://session/on-c',
      sessionRefDevices: { 'on-b': 'dev-b', 'on-c': 'dev-c' },
    });
    const rewritten = await rewriteOutboundSessionReferences(
      'maker:input:enqueue',
      ['target-on-b', item],
      { targetDeviceId: 'dev-b', selfDeviceId: 'dev-a' },
    );
    const out = rewritten[1] as AgentInputQueuedMessage;
    expect(out.text).toBe(item.text);
    expect(out.sessionRefs).toBeUndefined();
    expect(out.trustedSessionReferenceContexts).toBeUndefined();
    // Controller-local `on-a` is qualified to `dev-a`; third-device `on-c` stays `dev-c`;
    // `on-b` is local to target `dev-b` and omitted from remote device hints.
    expect(out.sessionRefDevices).toEqual({ 'on-a': 'dev-a', 'on-c': 'dev-c' });
    expect(outboundSessionReferencesRequested('maker:input:enqueue', rewritten)).toBe(false);
    expect(resolveSessionReferences).not.toHaveBeenCalled();
  });
});
