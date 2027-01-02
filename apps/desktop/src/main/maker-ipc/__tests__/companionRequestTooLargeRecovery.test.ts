import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createAnthropicCompatProxy } from '@cindy/anthropic-compat-proxy';
import { stream } from '@earendil-works/pi-ai/api/openai-codex-responses';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  COMPACT_RECOVERY_FAILED_MARKER,
  COMPACT_STILL_TOO_LARGE_MARKER,
  compactOversizedCompanionSession,
  tryCompactOversizedCompanionWithPorts,
  type CompanionRequestTooLargeRecoveryDeps,
} from '../companionRequestTooLargeRecovery';

import { UI_ACTION_TRIGGER_PREFIX } from '../../../shared/interruptedTurn';
import { readPiRequestBodyRejectionError, type OverflowSourceMessage } from '../contextOverflowRollover';

const recoveredBodyTooLarge =
  '413 {"error":{"type":"proxy_error","reason":"recovered_body_too_large","message":"request body too large: >40000000 bytes exceeds proxy limit of 33554432 bytes"}}';

function makeHarness(overrides: Partial<CompanionRequestTooLargeRecoveryDeps> = {}) {
  const queue = [{ clientId: 'queued-1', text: 'Continue after compaction' }];
  const sent: string[] = [];
  let clearedError = false;
  const sessionId = 'companion-session-1';
  const row = {
    status: 'active',
    source: 'bot',
    botRole: 'canonical',
    agentKind: 'pi',
    remoteHostId: null,
    agentDeviceId: null,
    providerId: 'xd',
    contextTokens: 120_000,
  };
  const drainQueueOnce = () => {
    if (clearedError && queue.length > 0 && sent.length === 0) {
      const head = queue.shift()!;
      sent.push(head.text);
    }
  };
  const deps: CompanionRequestTooLargeRecoveryDeps = {
    sessionId,
    row,
    latestError: {
      sdkError: '413 {"error":{"type":"request_too_large","message":"request body exceeds limit"}}',
      createdAt: 200,
      rowid: 20,
    },
    latestRebuildMeta: null,
    history: [],
    findLatestUser: vi.fn(async () => null),
    hasLiveSession: vi.fn(() => true),
    tryCompactLive: vi.fn(async () => ({ tokensBefore: 120_000, estimatedTokensAfter: 25_000 })),
    rebuildSession: vi.fn(async () => {
      clearedError = true;
      drainQueueOnce();
      return true;
    }),
    persistCompactRecovery: vi.fn(async () => undefined),
    onCompactRecovered: vi.fn(() => {
      clearedError = true;
      drainQueueOnce();
    }),
    log: { info: vi.fn(), warn: vi.fn() },
    ...overrides,
  };
  return { deps, sent, queue, isErrorCleared: () => clearedError };
}

describe('compactOversizedCompanionSession', () => {
  it.each([
    ['local', /^request body too large: >?\d+ bytes exceeds proxy limit of 4096 bytes$/],
    ['partial', 'Upstream rejected this request as too large.'],
    ['json', 'Request body too large'],
    ['text', 'Payload Too Large'],
  ] as const)('recognizes a %s proxy rejection after Pi Codex extracts only its message', async (mode, expected) => {
    const upstream = createServer(async (req, res) => {
      for await (const chunk of req) void chunk;
      res.writeHead(413, { 'content-type': mode === 'text' ? 'text/plain' : 'application/json' });
      if (mode === 'partial') res.write('{"error":');
      else res.end(mode === 'text' ? 'Payload Too Large' : JSON.stringify({ error: { message: 'Request body too large' } }));
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    onTestFinished(async () => {
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
    });
    const address = upstream.address();
    if (!address || typeof address === 'string') throw new Error('Expected a loopback port');
    const proxy = await createAnthropicCompatProxy({
      upstream: `http://127.0.0.1:${address.port}`, transformRequest: [],
      ...(mode === 'local' ? { maxRequestBodyBytes: 4096 } : {
        requestSizeController: {
          format: () => 'responses' as const,
          control: async () => null,
        },
      }),
    });
    try {
      const account = btoa(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } }));
      const statuses: number[] = [];
      const message = await stream({
        id: 'gpt-6.3-astra', name: 'Fixture', provider: 'openai-codex', api: 'openai-codex-responses',
        baseUrl: proxy.url, reasoning: true, input: ['text', 'image'], contextWindow: 436000, maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }, { messages: [{ role: 'user', content: randomBytes(9000).toString('hex'), timestamp: 1 }] }, {
        apiKey: `test.${account}.test`, transport: 'sse', maxRetries: 0,
        onResponse: response => { statuses.push(response.status); },
      }).result();
      expect(statuses).toEqual([413]);
      expect(message.stopReason).toBe('error');
      expect(message.errorMessage).toMatch(expected);
      const history: OverflowSourceMessage[] = [
        { role: 'error', clientId: 'failed', content: { sdkError: message.errorMessage }, createdAt: 200 },
      ];
      const latestError = readPiRequestBodyRejectionError(history, undefined, 'openai', true);
      expect(latestError?.sdkError).toBe(message.errorMessage);
      const h = makeHarness({ history, latestError });
      await compactOversizedCompanionSession(h.deps);
      expect(h.deps.onCompactRecovered).toHaveBeenCalledExactlyOnceWith(h.deps.sessionId);
      expect(h.sent).toEqual(['Continue after compaction']);
    } finally {
      await proxy.dispose();
    }
  });

  it('compacts a live companion session, clears the error once, and dispatches queued work once', async () => {
    const h = makeHarness();
    const result = await compactOversizedCompanionSession(h.deps);
    expect(result).toEqual({ tokensBefore: 120_000, estimatedTokensAfter: 25_000 });
    expect(h.deps.tryCompactLive).toHaveBeenCalledTimes(1);
    expect(h.deps.rebuildSession).not.toHaveBeenCalled();
    expect(h.deps.onCompactRecovered).toHaveBeenCalledExactlyOnceWith('companion-session-1');
    expect(h.isErrorCleared()).toBe(true);
    expect(h.sent).toEqual(['Continue after compaction']);
  });

  it('waits for persisted error recovery before dispatching queued work', async () => {
    let resolvePersistence!: () => void;
    const persistence = new Promise<void>(resolve => { resolvePersistence = resolve; });
    let startPersistence!: () => void;
    const persistenceStarted = new Promise<void>(resolve => { startPersistence = resolve; });
    const h = makeHarness({
      persistCompactRecovery: vi.fn(() => {
        startPersistence();
        return persistence;
      }),
    });
    const recovery = compactOversizedCompanionSession(h.deps);
    await persistenceStarted;
    expect(h.sent).toEqual([]);
    resolvePersistence();
    await recovery;
    expect(h.deps.persistCompactRecovery).toHaveBeenCalledOnce();
    expect(h.sent).toEqual(['Continue after compaction']);
  });

  it('leaves queued work untouched when recording successful compaction fails', async () => {
    const h = makeHarness({
      persistCompactRecovery: vi.fn(async () => { throw new Error('write failed'); }),
    });
    await expect(compactOversizedCompanionSession(h.deps)).rejects.toThrow('write failed');
    expect(h.deps.rebuildSession).not.toHaveBeenCalled();
    expect(h.sent).toEqual([]);
    expect(h.queue).toHaveLength(1);
  });

  it.each([
    ['noop', async () => ({ noop: true })],
    ['ineffective', async () => ({ tokensBefore: 120_000, estimatedTokensAfter: 120_000 })],
    ['413-throw', async () => { throw new Error('pi compact failed: 413 {"error":{"type":"request_too_large"}}'); }],
    ['timeout-throw', async () => { throw new Error('pi rpc timeout after 1000ms: compact'); }],
  ])('falls back to text handoff rebuild when live compact is %s', async (_mode, tryCompactLive) => {
    const h = makeHarness({ tryCompactLive: vi.fn(tryCompactLive) });
    const result = await compactOversizedCompanionSession(h.deps);
    expect(result).toEqual({ tokensBefore: 120_000, estimatedTokensAfter: 0 });
    expect(h.deps.tryCompactLive).toHaveBeenCalledTimes(1);
    expect(h.deps.rebuildSession).toHaveBeenCalledTimes(1);
    expect(h.deps.persistCompactRecovery).toHaveBeenCalledTimes(1);
    expect(h.deps.onCompactRecovered).not.toHaveBeenCalled();
    expect(h.isErrorCleared()).toBe(true);
    expect(h.sent).toEqual(['Continue after compaction']);
  });

  it('rebuilds a cold companion session directly without trying to resume a bloated runtime', async () => {
    const h = makeHarness({ hasLiveSession: vi.fn(() => false) });
    const result = await compactOversizedCompanionSession(h.deps);
    expect(result).toEqual({ tokensBefore: 120_000, estimatedTokensAfter: 0 });
    expect(h.deps.tryCompactLive).not.toHaveBeenCalled();
    expect(h.deps.rebuildSession).toHaveBeenCalledTimes(1);
    expect(h.deps.persistCompactRecovery).toHaveBeenCalledTimes(1);
    expect(h.isErrorCleared()).toBe(true);
    expect(h.sent).toEqual(['Continue after compaction']);
  });

  it('persists diagnosticOnly via rebuild callback before onRebuilt clears error and dispatches queue', async () => {
    const order: string[] = [];
    const h = makeHarness({
      hasLiveSession: vi.fn(() => false),
      persistCompactRecovery: vi.fn(async () => { order.push('persist'); }),
      rebuildSession: vi.fn(async (onCommitted?: () => Promise<void>) => {
        order.push('commitRebuild');
        await onCommitted?.();
        order.push('onRebuilt');
        return true;
      }),
    });
    const result = await compactOversizedCompanionSession(h.deps);
    expect(result).toEqual({ tokensBefore: 120_000, estimatedTokensAfter: 0 });
    expect(h.deps.persistCompactRecovery).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['commitRebuild', 'persist', 'onRebuilt']);
  });

  it('rethrows persistence error from rebuild callback without masking it or dispatching queue', async () => {
    const h = makeHarness({
      hasLiveSession: vi.fn(() => false),
      persistCompactRecovery: vi.fn(async () => { throw new Error('rebuild persist failed'); }),
      rebuildSession: vi.fn(async (onCommitted?: () => Promise<void>) => {
        await onCommitted?.();
        return true;
      }),
    });
    await expect(compactOversizedCompanionSession(h.deps)).rejects.toThrow('rebuild persist failed');
    expect(h.deps.onCompactRecovered).not.toHaveBeenCalled();
    expect(h.isErrorCleared()).toBe(false);
    expect(h.sent).toEqual([]);
  });

  it('does not persist recovery when rebuild returns false', async () => {
    const h = makeHarness({
      hasLiveSession: vi.fn(() => false),
      rebuildSession: vi.fn(async () => false),
    });
    await expect(compactOversizedCompanionSession(h.deps)).rejects.toThrow(COMPACT_RECOVERY_FAILED_MARKER);
    expect(h.deps.persistCompactRecovery).not.toHaveBeenCalled();
    expect(h.isErrorCleared()).toBe(false);
  });

  it('fails explicitly without clearing the error or resending when compact and rebuild both fail', async () => {
    const h = makeHarness({
      tryCompactLive: vi.fn(async () => {
        throw new Error('pi compact failed: 413 {"error":{"type":"request_too_large"}}');
      }),
      rebuildSession: vi.fn(async () => false),
    });
    await expect(compactOversizedCompanionSession(h.deps)).rejects.toThrow(COMPACT_STILL_TOO_LARGE_MARKER);
    expect(h.deps.onCompactRecovered).not.toHaveBeenCalled();
    expect(h.isErrorCleared()).toBe(false);
    expect(h.sent).toEqual([]);
    expect(h.queue).toHaveLength(1);
  });

  it('classifies a 413 carried only on the cause of a wrapped native compact error as still too large', async () => {
    const h = makeHarness({
      latestError: { sdkError: '413 Payload Too Large', createdAt: 200, rowid: 20 },
      tryCompactLive: vi.fn(async () => {
        throw new Error('Pi native context compaction failed', {
          cause: new Error('413 {"error":{"type":"request_too_large"}}'),
        });
      }),
      rebuildSession: vi.fn(async () => false),
    });
    await expect(compactOversizedCompanionSession(h.deps)).rejects.toThrow(COMPACT_STILL_TOO_LARGE_MARKER);
    expect(h.deps.onCompactRecovered).not.toHaveBeenCalled();
  });

  it('fails with recovery error when non-413 compact fails and rebuild throws', async () => {
    const h = makeHarness({
      latestError: { sdkError: '413 Payload Too Large', createdAt: 200, rowid: 20 },
      tryCompactLive: vi.fn(async () => { throw new Error('disk full'); }),
      rebuildSession: vi.fn(async () => { throw new Error('db locked'); }),
    });
    await expect(compactOversizedCompanionSession(h.deps)).rejects.toThrow(COMPACT_RECOVERY_FAILED_MARKER);
    expect(h.deps.onCompactRecovered).not.toHaveBeenCalled();
    expect(h.isErrorCleared()).toBe(false);
    expect(h.sent).toEqual([]);
  });

  it.each([
    '413 {"error":{"type":"request_too_large","message":"Request text exceeds the local 32 MiB request budget after image recovery."}}',
    recoveredBodyTooLarge,
    'Upstream rejected this request as too large.',
    'Request body too large',
    'Payload Too Large',
    'request body too large: >73170665 bytes exceeds proxy limit of 33554432 bytes',
  ])('blocks repeated recovery immediately after a prior rebuild: %s', async sdkError => {
    const history: OverflowSourceMessage[] = [
      { role: 'user', clientId: 'request-a', content: 'First request', createdAt: 200, rowid: 20 },
      { role: 'error', clientId: 'first-error', content: { sdkError, diagnosticOnly: true }, createdAt: 240, rowid: 24 },
      { role: 'user', clientId: 'continue', content: `${UI_ACTION_TRIGGER_PREFIX} continue`, createdAt: 250, rowid: 26 },
      { role: 'error', clientId: 'retry-error', content: { sdkError }, createdAt: 250, rowid: 27 },
    ];
    const h = makeHarness({
      history,
      latestError: readPiRequestBodyRejectionError(history, undefined, 'xd', true),
      latestRebuildMeta: { createdAt: 250, rowid: 25, sourceUserClientId: 'request-a' },
    });
    await expect(compactOversizedCompanionSession(h.deps)).rejects.toThrow(COMPACT_STILL_TOO_LARGE_MARKER);
    expect(h.deps.tryCompactLive).not.toHaveBeenCalled();
    expect(h.deps.rebuildSession).not.toHaveBeenCalled();
    expect(h.deps.persistCompactRecovery).not.toHaveBeenCalled();
    expect(h.deps.onCompactRecovered).not.toHaveBeenCalled();
    expect(h.isErrorCleared()).toBe(false);
    expect(h.sent).toEqual([]);
    expect(h.queue).toEqual([{ clientId: 'queued-1', text: 'Continue after compaction' }]);
  });

  it.each([250, 300])('recovers the first 413 of a new request after a prior rebuild at %i', async createdAt => {
    const history: OverflowSourceMessage[] = [
      { role: 'user', clientId: 'request-a', content: 'First request', createdAt: 200, rowid: 20 },
      { role: 'error', clientId: 'first-error', content: { sdkError: recoveredBodyTooLarge, diagnosticOnly: true }, createdAt: 240, rowid: 24 },
      { role: 'assistant', clientId: 'answer-a', content: 'Finished the first request', createdAt: 250, rowid: 26 },
      { role: 'user', clientId: 'request-b', content: 'Independent request', createdAt, rowid: 27 },
      { role: 'error', clientId: 'error-b', content: { sdkError: recoveredBodyTooLarge }, createdAt, rowid: 28 },
    ];
    const h = makeHarness({
      history,
      latestError: readPiRequestBodyRejectionError(history, undefined, 'xd', true),
      latestRebuildMeta: { createdAt: 250, rowid: 25, sourceUserClientId: 'request-a' },
    });
    await expect(compactOversizedCompanionSession(h.deps)).resolves.toEqual({
      tokensBefore: 120_000,
      estimatedTokensAfter: 25_000,
    });
    expect(h.deps.persistCompactRecovery).toHaveBeenCalledOnce();
    expect(h.sent).toEqual(['Continue after compaction']);
  });

  it.each([
    { sdkError: recoveredBodyTooLarge, latestRebuildMeta: null },
    {
      sdkError: '413 {"error":{"type":"proxy_error","reason":"request_body_too_large","message":"request body too large: 40000000 bytes exceeds proxy limit of 33554432 bytes"}}',
      latestRebuildMeta: { createdAt: 250, rowid: 25 },
    },
  ])('allows recovery for a recoverable 413: %j', async ({ sdkError, latestRebuildMeta }) => {
    const h = makeHarness({
      latestError: { sdkError, createdAt: 300, rowid: 30 },
      latestRebuildMeta,
    });
    await expect(compactOversizedCompanionSession(h.deps)).resolves.toEqual({
      tokensBefore: 120_000,
      estimatedTokensAfter: 25_000,
    });
    expect(h.deps.persistCompactRecovery).toHaveBeenCalledOnce();
    expect(h.sent).toEqual(['Continue after compaction']);
  });

  it('rethrows guard errors from beforeDelivery without falling back to rebuild', async () => {
    const h = makeHarness({
      tryCompactLive: vi.fn(async (_instructions, _beforeMutation, beforeDelivery) => {
        await beforeDelivery?.();
        return { noop: true };
      }),
      beforeDelivery: vi.fn(async () => { throw new Error('OWNER_CHANGED'); }),
    });
    await expect(compactOversizedCompanionSession(h.deps)).rejects.toThrow('OWNER_CHANGED');
    expect(h.deps.rebuildSession).not.toHaveBeenCalled();
    expect(h.deps.onCompactRecovered).not.toHaveBeenCalled();
    expect(h.isErrorCleared()).toBe(false);
    expect(h.sent).toEqual([]);
  });

  it('enforces assertCurrent at native compact delivery even when beforeDelivery port is omitted', async () => {
    let ownerCurrent = true;
    const rebuildSession = vi.fn(async () => true);
    const markErrorDiagnosticOnly = vi.fn(async () => {});
    const onCompactRecovered = vi.fn();
    let receivedDeliveryGuard: (() => Promise<void>) | undefined;
    const live = {
      isTurnRunning: () => false,
      getUsageSnapshot: () => ({ needsRollover: false }),
      capabilities: { manualCompact: { supported: true } },
      compactSession: vi.fn(async (_instructions?: string, beforeDelivery?: () => Promise<void>) => {
        receivedDeliveryGuard = beforeDelivery;
        ownerCurrent = false;
        await beforeDelivery?.();
        return { tokensBefore: 120_000, estimatedTokensAfter: 25_000 };
      }),
    };
    const history: OverflowSourceMessage[] = [
      {
        role: 'error',
        clientId: 'err-413',
        content: { sdkError: '413 {"error":{"type":"request_too_large","message":"request body exceeds limit"}}' },
        createdAt: 200,
        rowid: 20,
      },
    ];
    await expect(tryCompactOversizedCompanionWithPorts({
      sessionId: 'companion-session-1',
      assertCurrent: () => {
        if (!ownerCurrent) throw new Error('OWNER_CHANGED_AT_DELIVERY');
      },
      readSession: async () => ({
        status: 'active',
        source: 'bot',
        botRole: 'canonical',
        agentKind: 'pi',
        remoteHostId: null,
        agentDeviceId: null,
        providerId: 'xd',
        contextTokens: 120_000,
      }),
      drainPersistQueue: async () => {},
      listHistory: async () => history,
      findLatestRebuildMeta: async () => null,
      findLatestUser: async () => null,
      getLiveSession: () => live,
      rebuildSession,
      markErrorDiagnosticOnly,
      onCompactRecovered,
      log: { info: vi.fn(), warn: vi.fn() },
    })).rejects.toThrow('OWNER_CHANGED_AT_DELIVERY');
    expect(receivedDeliveryGuard).toBeTypeOf('function');
    expect(rebuildSession).not.toHaveBeenCalled();
    expect(markErrorDiagnosticOnly).not.toHaveBeenCalled();
    expect(onCompactRecovered).not.toHaveBeenCalled();
  });
});
