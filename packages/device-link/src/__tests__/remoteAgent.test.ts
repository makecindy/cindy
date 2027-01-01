import { isBestEffortTeardownInvoke } from '../invokePolicy.js';
import { describe, expect, it } from 'vitest';
import {
  bypassInvokeScheduling,
  PROVIDER_GROUP_REMOTE_CHANNEL,
  REMOTE_AGENT_CHANNEL,
  REMOTE_AGENT_MAX_INLINE_PAYLOAD_CHARS,
  REMOTE_AGENT_UPLOAD_CHUNK_BYTES,
  REMOTE_INVOKE_ALLOWLIST,
  isPeerResetRetryableInvoke,
  isRemoteAgentReadInvoke,
  parseRemoteAgentCaps,
  parseRemoteAgentForkResult,
  parseRemoteAgentPollResult,
  parseRemoteAgentReadResult,
  parseRemoteAgentReply,
  parseRemoteAgentRequest,
  parseRemoteAgentReshareResult,
  parseRemoteAgentStreamItem,
  remoteAgentErrorCode,
} from '../index';

const runId = '0f9c4a2e-6d1b-4c3a-9e8f-1a2b3c4d5e6f';
const otherId = '1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d';

it.each([true, false, undefined, 'false'])('parses the optional live capacity hint (%s)', value => {
  const caps = { version: 1, maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 8192 };
  expect(parseRemoteAgentCaps({ ...caps, runCapacityAvailable: value }).runCapacityAvailable)
    .toBe(typeof value === 'boolean' ? value : undefined);
});

it.each([true, false, undefined, 'true', 1])('accepts shared workspace support only for literal true (%s)', value => {
  const caps = { version: 1, maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 8192 };
  expect(parseRemoteAgentCaps({ ...caps, deviceShareWorkspace: value }).deviceShareWorkspace)
    .toBe(value === true ? true : undefined);
});

describe('shared image request', () => {
  const request = {
    op: 'shared-image', action: 'start', requestId: runId, providerId: 'openai',
    model: 'openai/gpt-image-2', prompt: 'A blue square', size: '1024x1024',
  };

  it('preserves native options without forwarding host-owned fields', () => {
    const nativeParameters = { rendering: { seed: 7 }, n: 1 };
    expect(parseRemoteAgentRequest({ ...request, imagePaths: ['/owner/private.png'], nativeParameters }))
      .toEqual({ ...request, nativeParameters });
    expect(() => parseRemoteAgentRequest({ ...request, nativeParameters: { value: 'x'.repeat(65_537) } })).toThrow('REMOTE_AGENT_INVALID');
    expect(() => parseRemoteAgentRequest({ ...request, prompt: 'a'.repeat(32769) })).toThrow('REMOTE_AGENT_INVALID');
    expect(() => parseRemoteAgentRequest({ ...request, reshareKey: 'a'.repeat(32) })).toThrow('REMOTE_AGENT_INVALID');
  });

  it('requires a request id and a nonnegative offset to read image bytes', () => {
    const read = { op: 'shared-image', action: 'read', requestId: runId, offset: 0 };
    expect(parseRemoteAgentRequest(read)).toEqual(read);
    expect(() => parseRemoteAgentRequest({ ...read, offset: -1 })).toThrow('REMOTE_AGENT_INVALID');
    expect(() => parseRemoteAgentRequest({ ...read, requestId: '../owner' })).toThrow('REMOTE_AGENT_INVALID');
  });
});

describe('remote utility text request', () => {
  const start = {
    op: 'utility-text', action: 'start', requestId: runId, providerId: 'openai', agentKind: 'codex',
    model: 'gpt-6-luna', prompt: 'Name this chat',
  };
  const relay = 'a'.repeat(32);

  it('round-trips every action and drops unknown fields', () => {
    const full = {
      ...start, systemPrompt: 'Be brief', responseInstructions: 'One line', maxTokens: 32, timeoutMs: 12_000,
      reasoningEffort: 'minimal', disableReasoning: true, relay, reshareKey: 'b'.repeat(32),
    };
    expect(parseRemoteAgentRequest({ ...start, extraField: 'ignored' })).toEqual(start);
    expect(parseRemoteAgentRequest(full)).toEqual(full);
    for (const request of [
      { op: 'utility-text', action: 'list' },
      { op: 'utility-text', action: 'list', relay, reshareKey: 'b'.repeat(32) },
      { op: 'utility-text', action: 'read', requestId: runId },
      { op: 'utility-text', action: 'release', requestId: runId, relay },
    ]) expect(parseRemoteAgentRequest(request)).toEqual(request);
  });

  it.each([
    ['an unknown agent', { agentKind: 'other' }],
    ['an empty prompt', { prompt: '' }],
    ['an oversized prompt', { prompt: 'x'.repeat(200_001) }],
    ['oversized instructions', { systemPrompt: 'x'.repeat(32_769) }],
    ['a zero token limit', { maxTokens: 0 }],
    ['an excessive timeout', { timeoutMs: 60_001 }],
    ['an unknown effort', { reasoningEffort: 'xhigh' }],
    ['a non-boolean reasoning flag', { disableReasoning: 'yes' }],
    ['a malformed relay', { relay: '../bad' }],
    ['a reshare key without a relay', { reshareKey: relay }],
  ])('rejects %s', (_label, change) => {
    expect(() => parseRemoteAgentRequest({ ...start, ...change })).toThrow('REMOTE_AGENT_INVALID');
  });

  it('parses the optional capability', () => {
    const caps = { version: 1, maxRuns: 10, uploadChunkBytes: 1024, maxPayloadBytes: 8192 };
    expect(parseRemoteAgentCaps(caps).utilityText).toBeUndefined();
    expect(parseRemoteAgentCaps({ ...caps, utilityText: true }).utilityText).toBe(true);
    expect(parseRemoteAgentCaps({ ...caps, utilityText: 'true' }).utilityText).toBeUndefined();
  });
});

describe('remote decisions request', () => {
  const start = {
    op: 'decisions', action: 'start', requestId: runId, providerId: 'openai',
    model: 'gpt-6-luna', questions: { q: { type: 'noul', instructions: 'Check' } }, state: { text: 'hello' },
  };

  it('parses list, start, read, release requests and bounds sizes', () => {
    expect(parseRemoteAgentRequest({ op: 'decisions', action: 'list' })).toEqual({ op: 'decisions', action: 'list' });
    expect(parseRemoteAgentRequest({ ...start, extraField: 'ignored' })).toEqual(start);
    expect(parseRemoteAgentRequest({ op: 'decisions', action: 'read', requestId: runId })).toEqual({ op: 'decisions', action: 'read', requestId: runId });
    expect(parseRemoteAgentRequest({ op: 'decisions', action: 'read', requestId: runId, relay: 'a'.repeat(32) }))
      .toEqual({ op: 'decisions', action: 'read', requestId: runId, relay: 'a'.repeat(32) });
    expect(parseRemoteAgentRequest({ op: 'decisions', action: 'release', requestId: runId })).toEqual({ op: 'decisions', action: 'release', requestId: runId });
    expect(parseRemoteAgentRequest({ op: 'decisions', action: 'release', requestId: runId, relay: 'b'.repeat(32) }))
      .toEqual({ op: 'decisions', action: 'release', requestId: runId, relay: 'b'.repeat(32) });
    expect(() => parseRemoteAgentRequest({ op: 'decisions', action: 'read', requestId: runId, relay: '../bad' })).toThrow('REMOTE_AGENT_INVALID');
    expect(() => parseRemoteAgentRequest({ op: 'decisions', action: 'release', requestId: runId, relay: 'short' })).toThrow('REMOTE_AGENT_INVALID');
    expect(() => parseRemoteAgentRequest({ ...start, questions: {} })).toThrow('REMOTE_AGENT_INVALID');
    expect(() => parseRemoteAgentRequest({ ...start, state: null })).toThrow('REMOTE_AGENT_INVALID');
    expect(() => parseRemoteAgentRequest({ ...start, state: 'x'.repeat(98_305) })).toThrow('REMOTE_AGENT_INVALID');
    expect(() => parseRemoteAgentRequest({ ...start, reshareKey: 'a'.repeat(32) })).toThrow('REMOTE_AGENT_INVALID');
  });

  it('parses optional decisions capability on caps', () => {
    const caps = { version: 1, maxRuns: 10, uploadChunkBytes: 1024, maxPayloadBytes: 8192 };
    expect(parseRemoteAgentCaps(caps).decisions).toBeUndefined();
    expect(parseRemoteAgentCaps({ ...caps, decisions: true }).decisions).toBe(true);
    expect(parseRemoteAgentCaps({ ...caps, decisions: 'true' }).decisions).toBeUndefined();
  });

  it('preserves the optional native request flag with 400 questions and bounded image material', () => {
    const questions = Object.fromEntries(Array.from({ length: 400 }, (_, index) => [`q${index}`, { type: 'noul', instructions: 'Check' }]));
    const state = [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(100_000) } }];
    expect(parseRemoteAgentRequest({ ...start, executionMode: 'native', questions, state }))
      .toEqual({ ...start, executionMode: 'native', questions, state });
    expect(() => parseRemoteAgentRequest({ ...start, questions })).toThrow('REMOTE_AGENT_INVALID');
    expect(() => parseRemoteAgentRequest({ ...start, executionMode: 'native', questions: { ...questions, extra: start.questions.q } }))
      .toThrow('REMOTE_AGENT_INVALID');
    expect(() => parseRemoteAgentRequest({ ...start, executionMode: 'native', state: '图'.repeat(300_000) }))
      .toThrow('REMOTE_AGENT_INVALID');
  });
});

it('preserves optional direct-switch generations and accepts legacy requests', () => {
  const request = { op: 'direct-switch', sessionId: 'task' };
  expect(parseRemoteAgentRequest(request)).toEqual(request);
  expect(parseRemoteAgentRequest({ ...request, generation: runId })).toEqual({ ...request, generation: runId });
  expect(() => parseRemoteAgentRequest({ ...request, generation: 'invalid' })).toThrow();
});

it('negotiates optional reporting on capable peers and bounds authorization messages', () => {
  const caps = { version: 1, maxRuns: 10, uploadChunkBytes: 1024, maxPayloadBytes: 8192 };
  expect(parseRemoteAgentCaps(caps).companyTokenReporting).toBeUndefined();
  expect(parseRemoteAgentCaps({ ...caps, companyTokenReporting: true }).companyTokenReporting).toBe(true);
  const grant = { op: 'company-reporting-grant', runId, grant: 'test' };
  expect(parseRemoteAgentRequest(grant)).toEqual(grant);
  expect(() => parseRemoteAgentRequest({ ...grant, grant: 'x'.repeat(8193) })).toThrow();
});

describe('subscription Fast policy wire compatibility', () => {
  it('advertises support only with an explicit capability', () => {
    const caps = { version: 1, maxRuns: 10, uploadChunkBytes: 1024, maxPayloadBytes: 8192 };
    expect(parseRemoteAgentCaps(caps).subscriptionFastPolicy).toBeUndefined();
    expect(parseRemoteAgentCaps({ ...caps, subscriptionFastPolicy: true }).subscriptionFastPolicy).toBe(true);
    expect(parseRemoteAgentCaps({ ...caps, subscriptionFastPolicy: 'true' }).subscriptionFastPolicy).toBeUndefined();
    expect(parseRemoteAgentCaps(caps).subscriptionFastPolicyCache).toBeUndefined();
    expect(parseRemoteAgentCaps({ ...caps, subscriptionFastPolicyCache: true }).subscriptionFastPolicyCache).toBe(true);
    expect(parseRemoteAgentCaps({ ...caps, subscriptionFastPolicyCache: 'true' }).subscriptionFastPolicyCache).toBeUndefined();
    expect(parseRemoteAgentCaps(caps).groupContinuity).toBeUndefined();
    expect(parseRemoteAgentCaps({ ...caps, groupContinuity: true }).groupContinuity).toBe(true);
    expect(parseRemoteAgentCaps({ ...caps, groupContinuity: 'true' }).groupContinuity).toBeUndefined();
    expect(parseRemoteAgentCaps(caps).linkedShareExecutor).toBeUndefined();
    expect(parseRemoteAgentCaps({ ...caps, linkedShareExecutor: true }).linkedShareExecutor).toBe(true);
    expect(parseRemoteAgentCaps({ ...caps, linkedShareExecutor: 'true' }).linkedShareExecutor).toBeUndefined();
    expect(parseRemoteAgentRequest({ op: 'allocate', agentKind: 'codex', model: 'gpt-5', sessionId: runId, linkedShareExecutor: true }))
      .toEqual({ op: 'allocate', agentKind: 'codex', model: 'gpt-5', sessionId: runId, linkedShareExecutor: true });
    expect(parseRemoteAgentRequest({ op: 'allocate', agentKind: 'codex', model: 'gpt-5', sessionId: runId, linkedShareExecutor: 'true' }))
      .toEqual({ op: 'allocate', agentKind: 'codex', model: 'gpt-5', sessionId: runId });
    const delegateGrant = { op: 'delegate', action: 'grant', shareId: 'share', memberId: 'member', guestDeviceId: 'laptop',
      providerId: 'openai', model: 'gpt-5', sessionId: runId, generation: runId, linkedShareAgentNet: true };
    expect(parseRemoteAgentRequest(delegateGrant)).toEqual(delegateGrant);
    expect(() => parseRemoteAgentRequest({ ...delegateGrant, action: 'revoke' })).toThrow('REMOTE_AGENT_INVALID');
    expect(() => parseRemoteAgentRequest({ ...delegateGrant, linkedShareAgentNet: false })).toThrow('REMOTE_AGENT_INVALID');
  });
  it('parses a narrow registration without trusting arbitrary execution options', () => {
    const command = { op: 'fast-policy', group: 'openai-account', revision: 2, allowFast: false,
      binding: { sessionId: runId, controllerDeviceId: 'computer', relay: 'abcdefghijklmnop' } };
    expect(parseRemoteAgentRequest({ ...command, providerId: 'some-other-account' })).toEqual(command);
    for (const patch of [{ allowFast: 'false' }, { revision: -1 }, { group: '../owner' },
      { binding: { sessionId: '../task' } }, { binding: { sessionId: runId, controllerDeviceId: '{}' } }]) {
      expect(() => parseRemoteAgentRequest({ ...command, ...patch })).toThrow();
    }
  });
  it('preserves only the bounded direct guest task binding', () => {
    const guest = { shareId: 'share', memberId: 'member', guestDeviceId: 'laptop' };
    const command = { op: 'fast-policy', group: 'openai', revision: 1, allowFast: false,
      binding: { sessionId: runId, providerShareGuest: guest } };
    expect(parseRemoteAgentRequest(command)).toEqual(command);
    expect(() => parseRemoteAgentRequest({ ...command,
      binding: { ...command.binding, controllerDeviceId: 'owner' } })).toThrow();
    expect(() => parseRemoteAgentRequest({ ...command,
      binding: { ...command.binding, providerShareGuest: { ...guest, shareId: '../share' } } })).toThrow();
  });
});

describe('remote agent channel', () => {
  it('parses only the bounded direct-location task and preserves legacy requests', () => {
    expect(parseRemoteAgentRequest({ op: 'direct-locate', sessionId: runId, memberId: 'other', deviceId: 'other' }))
      .toEqual({ op: 'direct-locate', sessionId: runId });
    for (const sessionId of ['', '../task', 'x'.repeat(129)]) {
      expect(() => parseRemoteAgentRequest({ op: 'direct-locate', sessionId })).toThrow('REMOTE_AGENT_INVALID');
    }
    const legacy = { op: 'allocate', agentKind: 'pi', model: 'model', sessionId: runId };
    expect(parseRemoteAgentRequest(legacy)).toEqual(legacy);
    expect(() => parseRemoteAgentRequest({ op: 'future-direct-op', sessionId: runId })).toThrow('REMOTE_AGENT_INVALID');
  });

  it('preserves the current executor when parsing a direct-task renewal', () => {
    const request = { op: 'allocate', agentKind: 'pi', model: 'model-b',
      sessionId: runId, preferredExecutorDeviceId: 'executor-1' };
    expect(parseRemoteAgentRequest(request)).toEqual(request);
    expect(() => parseRemoteAgentRequest({ ...request, preferredExecutorDeviceId: '' })).toThrow('REMOTE_AGENT_INVALID');
  });

  it('binds a failed direct-open release to one allocation generation', () => {
    const release = { op: 'direct-release', sessionId: runId,
      generation: '11111111-1111-4111-8111-111111111111' };
    expect(parseRemoteAgentRequest(release)).toEqual(release);
    expect(() => parseRemoteAgentRequest({ ...release, generation: '../newer' })).toThrow('REMOTE_AGENT_INVALID');
    expect(() => parseRemoteAgentRequest({ ...release, sessionId: '../other' })).toThrow('REMOTE_AGENT_INVALID');
    expect(isRemoteAgentReadInvoke(REMOTE_AGENT_CHANNEL, [release])).toBe(false);
  });

  it('carries the Worker archive reason opt-in only as an explicit true', () => {
    const probe = { op: 'worker-archive', sessionId: 'task-1' };
    const stop = { ...probe, runId: otherId };
    expect(parseRemoteAgentRequest(probe)).toEqual(probe);
    expect(parseRemoteAgentRequest({ ...probe, acceptsArchiveReasons: true })).toEqual({ ...probe, acceptsArchiveReasons: true });
    expect(parseRemoteAgentRequest({ ...stop, acceptsArchiveReasons: true })).toEqual({ ...stop, acceptsArchiveReasons: true });
    expect(parseRemoteAgentRequest({ ...stop, acceptsArchiveReasons: 'yes' })).toEqual(stop);
    expect(() => parseRemoteAgentRequest({ ...probe, sessionId: '../other', acceptsArchiveReasons: true })).toThrow('REMOTE_AGENT_INVALID');
    expect(remoteAgentErrorCode('[REMOTE_AGENT_WORKER_UNCLOSED] kept')).toBe('REMOTE_AGENT_WORKER_UNCLOSED');
  });

  it('validates native fork boundaries and never retries a fork as a read', () => {
    const request = { op: 'fork', sourceSessionId: 'g123', newSessionId: otherId,
      agentKind: 'pi', sourceSdkSessionId: '/guest/pi-sessions/source.jsonl', model: 'model' };
    expect(parseRemoteAgentRequest({ ...request, hostedGuestHome: '/owner', workingDir: '/owner' })).toEqual(request);
    expect(parseRemoteAgentRequest({ ...request, acceptsForkFailed: true })).toEqual({ ...request, acceptsForkFailed: true });
    expect(parseRemoteAgentRequest({ ...request, acceptsForkFailed: 'yes' })).toEqual(request);
    expect(() => parseRemoteAgentRequest({ ...request, sourceSessionId: '../owner' })).toThrow();
    expect(() => parseRemoteAgentRequest({ ...request, tailTurnsToDrop: -1 })).toThrow();
    expect(isRemoteAgentReadInvoke(REMOTE_AGENT_CHANNEL, [request])).toBe(false);
    expect(isPeerResetRetryableInvoke(REMOTE_AGENT_CHANNEL, [request])).toBe(false);
    expect(parseRemoteAgentForkResult({ newSdkSessionId: 'child', uuidMap: [['a', 'b']] })).toEqual({
      newSdkSessionId: 'child', uuidMap: [['a', 'b']],
    });
    expect(() => parseRemoteAgentForkResult({ newSdkSessionId: 'child', uuidMap: [['a', 1]] })).toThrow();
    const caps = { version: 1, agents: [], maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 2048 };
    expect(parseRemoteAgentCaps(caps).nativeFork).toBeUndefined();
    expect(parseRemoteAgentCaps({ ...caps, nativeFork: true }).nativeFork).toBe(true);
  });
  it('is registered on the same-account allowlist', () => {
    expect(REMOTE_INVOKE_ALLOWLIST.has(REMOTE_AGENT_CHANNEL)).toBe(true);
    expect(REMOTE_INVOKE_ALLOWLIST.has(PROVIDER_GROUP_REMOTE_CHANNEL)).toBe(true);
  });

  it('parses the provider group forget op and the guest relay capability', () => {
    const relay = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    expect(parseRemoteAgentRequest({ op: 'forget', relay, extra: 1 })).toEqual({ op: 'forget', relay });
    expect(() => parseRemoteAgentRequest({ op: 'forget', relay: 'short' })).toThrow('REMOTE_AGENT_INVALID');
    expect(() => parseRemoteAgentRequest({ op: 'forget' })).toThrow('REMOTE_AGENT_INVALID');
    const directGuest = { shareId: 'share', memberId: 'member', guestDeviceId: 'laptop',
      forgetId: runId, cleanupEpoch: 1 };
    expect(parseRemoteAgentRequest({ op: 'forget', directGuest })).toEqual({ op: 'forget', directGuest });
    expect(() => parseRemoteAgentRequest({ op: 'forget', relay, directGuest })).toThrow('REMOTE_AGENT_INVALID');
    expect(() => parseRemoteAgentRequest({ op: 'forget', directGuest: { ...directGuest, forgetId: 'short' } }))
      .toThrow('REMOTE_AGENT_INVALID');
    expect(() => parseRemoteAgentRequest({ op: 'forget', directGuest: { ...directGuest, cleanupEpoch: -1 } }))
      .toThrow('REMOTE_AGENT_INVALID');
    const caps = { version: 1, agents: [], maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 2048 };
    expect(parseRemoteAgentCaps({ ...caps, guestRelay: true }).guestRelay).toBe(true);
    expect(parseRemoteAgentCaps({ ...caps, guestRelay: 'yes' })).not.toHaveProperty('guestRelay');
    expect(parseRemoteAgentCaps(caps)).not.toHaveProperty('relayModelAccess');
    expect(parseRemoteAgentCaps({ ...caps, relayModelAccess: true }).relayModelAccess).toBe(true);
    expect(parseRemoteAgentCaps({ ...caps, relayModelAccess: 'yes' })).not.toHaveProperty('relayModelAccess');
    const request = { t: 'request', requestId: otherId, request: { type: 'model-access', model: 'opus' } };
    expect(parseRemoteAgentStreamItem(JSON.stringify(request))).toEqual(request);
    expect(parseRemoteAgentStreamItem(JSON.stringify({ ...request, request: { type: 'model-access' } }))).toMatchObject({ request: { type: 'model-access' } });
    for (const model of ['', 1, 'a'.repeat(513)]) {
      expect(() => parseRemoteAgentStreamItem(JSON.stringify({ ...request, request: { type: 'model-access', model } }))).toThrow('REMOTE_AGENT_INVALID');
    }
  });

  it('parses idle reclaim minutes, the poll hold flag and the reclaimed close marker', () => {
    const caps = { version: 1, agents: [], maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 2048 };
    for (const minutes of [0, 30, 1440]) {
      expect(parseRemoteAgentCaps({ ...caps, idleReclaimMinutes: minutes }).idleReclaimMinutes).toBe(minutes);
    }
    for (const minutes of [-1, 1441, 2.5, '30', null]) {
      expect(parseRemoteAgentCaps({ ...caps, idleReclaimMinutes: minutes })).not.toHaveProperty('idleReclaimMinutes');
    }
    expect(parseRemoteAgentRequest({ op: 'poll', runs: [{ runId, cursor: 3, hold: true }, { runId: otherId, cursor: 0, hold: 'yes' }] }))
      .toEqual({ op: 'poll', runs: [{ runId, cursor: 3, hold: true }, { runId: otherId, cursor: 0 }] });
    expect(parseRemoteAgentStreamItem(JSON.stringify({ t: 'closed', reason: 'ended', idleReclaimed: true })))
      .toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
    expect(parseRemoteAgentStreamItem(JSON.stringify({ t: 'closed', reason: 'ended', idleReclaimed: 'yes' })))
      .toEqual({ t: 'closed', reason: 'ended' });
  });

  it('parses the reshare op, its result and the consent capability', () => {
    const key = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const other = 'b1b2c3d4e5f60718293a4b5c6d7e8f90';
    expect(parseRemoteAgentRequest({
      op: 'reshare',
      entries: [
        { key, name: '  Bob ', avatar: 'https://cdn.example.com/a.png', extra: 1 },
        { key: other, name: 'Carol', avatar: 'http://insecure.example.com/a.png' },
      ],
    })).toEqual({
      op: 'reshare',
      entries: [
        { key, name: 'Bob', avatar: 'https://cdn.example.com/a.png' },
        { key: other, name: 'Carol' },
      ],
    });
    expect(parseRemoteAgentRequest({ op: 'reshare', entries: [] })).toEqual({ op: 'reshare', entries: [] });
    for (const bad of [
      { op: 'reshare' },
      { op: 'reshare', entries: [{ key: 'short', name: 'Bob' }] },
      { op: 'reshare', entries: [{ key, name: '' }] },
      { op: 'reshare', entries: [{ key, name: 'a\u0000b' }] },
      { op: 'reshare', entries: [{ key, name: 'x'.repeat(129) }] },
      { op: 'reshare', entries: [{ key, name: 'Bob' }, { key, name: 'Bob again' }] },
      { op: 'reshare', entries: Array.from({ length: 257 }, (_, i) => ({ key: `${String(i).padStart(3, '0')}${key.slice(3)}`, name: 'x' })) },
    ]) {
      expect(() => parseRemoteAgentRequest(bad)).toThrow('REMOTE_AGENT_INVALID');
    }
    expect(parseRemoteAgentReshareResult({
      entries: [
        { key, state: 'approved' },
        { key: other, state: 'maybe' },
        { key: 'c1b2c3d4e5f60718293a4b5c6d7e8f90', state: 'pending' },
      ],
    }, new Set([key, other]))).toEqual({ entries: [{ key, state: 'approved' }] });
    expect(() => parseRemoteAgentReshareResult({
      entries: [{ key, state: 'pending' }, { key, state: 'approved' }],
    })).toThrow('REMOTE_AGENT_INVALID');
    expect(() => parseRemoteAgentReshareResult({
      entries: Array.from({ length: 257 }, (_, index) => ({
        key: String(index).padStart(3, '0') + key.slice(3),
        state: 'pending',
      })),
    })).toThrow('REMOTE_AGENT_INVALID');
    expect(() => parseRemoteAgentReshareResult({})).toThrow('REMOTE_AGENT_INVALID');
    const caps = { version: 1, agents: [], maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 2048 };
    expect(parseRemoteAgentCaps({ ...caps, reshareConsent: true }).reshareConsent).toBe(true);
    expect(parseRemoteAgentCaps({ ...caps, reshareConsent: 1 })).not.toHaveProperty('reshareConsent');
    expect(remoteAgentErrorCode('[REMOTE_AGENT_RESHARE_NOT_ALLOWED] no')).toBe('REMOTE_AGENT_RESHARE_NOT_ALLOWED');
  });

  it('parses reshare batches and rejects malformed batch metadata', () => {
    const key = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const batchId = 'batch-a1b2c3d4e5f6';
    expect(parseRemoteAgentRequest({
      op: 'reshare',
      entries: [{ key, name: 'Bob' }],
      batch: { id: batchId, index: 1, count: 2 },
    })).toEqual({
      op: 'reshare',
      entries: [{ key, name: 'Bob' }],
      batch: { id: batchId, index: 1, count: 2 },
    });
    expect(parseRemoteAgentRequest({
      op: 'reshare',
      entries: [{ key, name: 'Bob' }],
      batch: { id: batchId, index: 4096, count: 4097 },
    })).toMatchObject({ batch: { index: 4096, count: 4097 } });
    expect(parseRemoteAgentReshareResult({
      entries: [{ key, state: 'approved' }],
      batch: { id: batchId, index: 1, count: 2, complete: true },
    }, new Set([key]))).toEqual({
      entries: [{ key, state: 'approved' }],
      batch: { id: batchId, index: 1, count: 2, complete: true },
    });
    for (const batch of [
      { id: 'short', index: 0, count: 1 },
      { id: 123, index: 0, count: 1 },
      { id: batchId, index: -1, count: 2 },
      { id: batchId, index: 2, count: 2 },
      { id: batchId, index: 0, count: 0 },
      { id: batchId, index: 0, count: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      expect(() => parseRemoteAgentRequest({ op: 'reshare', entries: [{ key, name: 'Bob' }], batch }))
        .toThrow('REMOTE_AGENT_INVALID');
    }
    const caps = { version: 1, agents: [], maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 2048 };
    expect(parseRemoteAgentCaps({ ...caps, reshareConsent: true, reshareBatch: true })).toMatchObject({
      reshareConsent: true,
      reshareBatch: true,
    });
    expect(parseRemoteAgentCaps({ ...caps, reshareBatch: 'yes' })).not.toHaveProperty('reshareBatch');
  });

  it('accepts the plugin engine kind on open only and reads the capability that announces it', () => {
    expect(parseRemoteAgentRequest({ op: 'open', runId, agentKind: 'acp', payload: { json: {} } }))
      .toEqual({ op: 'open', runId, agentKind: 'acp', payload: { json: {} } });
    for (const request of [
      { op: 'allocate', agentKind: 'acp', model: 'model', sessionId: runId },
      { op: 'standby-prepare', agentKind: 'acp', model: 'model', sessionId: runId },
      { op: 'fork', request: { sourceSessionId: runId, newSessionId: otherId, agentKind: 'acp', sourceSdkSessionId: 's', model: 'model' } },
    ]) expect(() => parseRemoteAgentRequest(request)).toThrow('REMOTE_AGENT_INVALID');
    const caps = { version: 1, agents: [{ kind: 'pi', available: true }, { kind: 'acp', available: true }], maxRuns: 4, uploadChunkBytes: 1024, maxPayloadBytes: 4096 };
    expect(parseRemoteAgentCaps(caps)).not.toHaveProperty('pluginEngines');
    expect(parseRemoteAgentCaps({ ...caps, pluginEngines: 'yes' })).not.toHaveProperty('pluginEngines');
    expect(parseRemoteAgentCaps(caps)).not.toHaveProperty('pluginEngineLocalApplication');
    expect(parseRemoteAgentCaps({ ...caps, pluginEngineLocalApplication: 'yes' })).not.toHaveProperty('pluginEngineLocalApplication');
    expect(parseRemoteAgentCaps({ ...caps, pluginEngines: true, pluginEngineLocalApplication: true }))
      .toMatchObject({ pluginEngineLocalApplication: true });
    expect(parseRemoteAgentCaps(caps)).not.toHaveProperty('pluginEngineHostedSkills');
    expect(parseRemoteAgentCaps({ ...caps, pluginEngineHostedSkills: 'yes' })).not.toHaveProperty('pluginEngineHostedSkills');
    expect(parseRemoteAgentCaps({ ...caps, pluginEngines: true, pluginEngineHostedSkills: true }))
      .toMatchObject({ pluginEngineHostedSkills: true });
    expect(parseRemoteAgentCaps(caps)).not.toHaveProperty('pluginEngineGroupAssigned');
    for (const value of [false, 'yes', 1, null]) {
      expect(parseRemoteAgentCaps({ ...caps, pluginEngineGroupAssigned: value })).not.toHaveProperty('pluginEngineGroupAssigned');
    }
    expect(parseRemoteAgentCaps({ ...caps, pluginEngines: true, pluginEngineGroupAssigned: true }))
      .toMatchObject({ pluginEngines: true, pluginEngineGroupAssigned: true });
    expect(parseRemoteAgentCaps({ ...caps, pluginEngines: true })).toMatchObject({ pluginEngines: true, agents: [{ kind: 'pi', available: true }] });
  });

  it('parses optional personalFileDeltaCache capabilities and cache-miss error code', () => {
    const caps = { version: 1, agents: [], maxRuns: 4, uploadChunkBytes: 1024, maxPayloadBytes: 4096 };
    expect(parseRemoteAgentCaps(caps)).not.toHaveProperty('personalFileDeltaCache');
    expect(parseRemoteAgentCaps({ ...caps, personalFileDeltaCache: { version: 1, maxBytes: 1024 * 1024 } }).personalFileDeltaCache)
      .toEqual({ version: 1, maxBytes: 1024 * 1024 });
    expect(parseRemoteAgentCaps({
      ...caps,
      personalFileDeltaCache: { version: 1, bucketId: runId, evictionSeq: 3, maxBytes: 2048 },
    }).personalFileDeltaCache).toEqual({ version: 1, bucketId: runId, evictionSeq: 3, maxBytes: 2048 });
    for (const invalid of [
      null,
      'v1',
      { version: 2, maxBytes: 1024 },
      { version: 1, maxBytes: 0 },
      { version: 1, maxBytes: -1 },
      { version: 1, bucketId: runId, maxBytes: 1024 },
      { version: 1, evictionSeq: 0, maxBytes: 1024 },
      { version: 1, bucketId: '../bad', evictionSeq: 0, maxBytes: 1024 },
      { version: 1, bucketId: runId, evictionSeq: -1, maxBytes: 1024 },
    ]) {
      expect(parseRemoteAgentCaps({ ...caps, personalFileDeltaCache: invalid })).not.toHaveProperty('personalFileDeltaCache');
    }
    expect(remoteAgentErrorCode('[REMOTE_AGENT_PERSONAL_CACHE_MISS] cache evicted')).toBe('REMOTE_AGENT_PERSONAL_CACHE_MISS');
  });

  it('parses every op and drops unknown fields', () => {
    expect(parseRemoteAgentRequest({ op: 'caps', x: 1 })).toEqual({ op: 'caps' });
    expect(parseRemoteAgentRequest({ op: 'open', runId, agentKind: 'pi', payload: { json: { a: 1 } }, extra: 1 }))
      .toEqual({ op: 'open', runId, agentKind: 'pi', payload: { json: { a: 1 } } });
    expect(parseRemoteAgentRequest({ op: 'call', runId, callId: otherId, method: 'send', payload: { json: [1] } }))
      .toEqual({ op: 'call', runId, callId: otherId, method: 'send', payload: { json: [1] } });
    expect(parseRemoteAgentRequest({ op: 'poll', runs: [{ runId, cursor: 0 }], maxBytes: 128 * 1024 }))
      .toEqual({ op: 'poll', runs: [{ runId, cursor: 0 }], maxBytes: 128 * 1024 });
    expect(parseRemoteAgentRequest({ op: 'poll', runs: [{ runId, cursor: 0 }], maxBytes: 1 }))
      .toEqual({ op: 'poll', runs: [{ runId, cursor: 0 }], maxBytes: 64 * 1024 });
    expect(parseRemoteAgentRequest({ op: 'poll', runs: [{ runId, cursor: 0 }], maxBytes: 64 * 1024 * 1024 }))
      .toEqual({ op: 'poll', runs: [{ runId, cursor: 0 }], maxBytes: 1536 * 1024 });
    expect(parseRemoteAgentRequest({ op: 'poll', runs: [{ runId, cursor: 7 }, { runId: otherId, cursor: 0 }] }))
      .toEqual({ op: 'poll', runs: [{ runId, cursor: 7 }, { runId: otherId, cursor: 0 }] });
    expect(parseRemoteAgentRequest({ op: 'reply', runId, requestId: otherId, payload: { uploadId: otherId, chunks: 2, bytes: 10 } }))
      .toEqual({ op: 'reply', runId, requestId: otherId, payload: { uploadId: otherId, chunks: 2, bytes: 10 } });
    expect(parseRemoteAgentRequest({ op: 'push', runId, seq: 3, frames: [{ connId: 'c1', kind: 'message', data: '{}' }] }))
      .toEqual({ op: 'push', runId, seq: 3, frames: [{ connId: 'c1', kind: 'message', data: '{}' }] });
    for (const hold of [true, false, 'true']) {
      expect(parseRemoteAgentRequest({ op: 'push', runId, seq: 3, hold, frames: [{ connId: 'c1', kind: 'message', data: '{}' }] }))
        .toEqual({ op: 'push', runId, seq: 3, ...(hold === true ? { hold: true } : {}), frames: [{ connId: 'c1', kind: 'message', data: '{}' }] });
    }
    expect(parseRemoteAgentRequest({ op: 'close', runId, mode: 'detach', reason: 'navigation' })).toEqual({ op: 'close', runId, mode: 'detach', reason: 'navigation' });
    expect(parseRemoteAgentRequest({ op: 'upload', uploadId: otherId, index: 0, data: 'AAAA' }))
      .toEqual({ op: 'upload', uploadId: otherId, index: 0, data: 'AAAA' });
  });

  it('requires a grant generation on delegated usage and grant installation', () => {
    const generation = '11111111-1111-4111-8111-111111111111';
    const identity = { shareId: 'share-1', memberId: 'member-1', guestDeviceId: 'guest-pc', sessionId: 'task-1' };
    const grant = { op: 'delegate', action: 'grant', ...identity, providerId: 'openai', model: 'gpt', generation };
    expect(parseRemoteAgentRequest(grant)).toMatchObject(grant);
    const fastPolicy = { group: 'group', revision: 3, allowFast: false };
    expect(parseRemoteAgentRequest({ ...grant, fastPolicy })).toMatchObject({ fastPolicy });
    expect(parseRemoteAgentRequest({ ...grant, fastPolicy: { ...fastPolicy,
      local: true, confirmedAt: Number.MAX_SAFE_INTEGER, binding: { sessionId: 'other-task' } } }))
      .toEqual({ ...grant, fastPolicy });
    expect(() => parseRemoteAgentRequest({ ...grant, fastPolicy: { ...fastPolicy, allowFast: 'false' } }))
      .toThrow('REMOTE_AGENT_INVALID');
    expect(() => parseRemoteAgentRequest({ ...grant, fastPolicy: { ...fastPolicy, revision: -1 } }))
      .toThrow('REMOTE_AGENT_INVALID');
    expect(() => parseRemoteAgentRequest({ ...grant, generation: undefined })).toThrow('REMOTE_AGENT_INVALID');
    const usage = { op: 'direct-usage', ...identity, agentKind: 'codex', generation,
      usageId: '22222222-2222-4222-8222-222222222222', samples: [{ model: 'gpt', turns: 1,
        inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheCreateTokens: 0, sdkCostUsd: 0 }] };
    expect(parseRemoteAgentRequest(usage)).toMatchObject(usage);
    expect(() => parseRemoteAgentRequest({ ...usage, generation: undefined })).toThrow('REMOTE_AGENT_INVALID');
  });

  it('rejects malformed identities, unknown methods and oversize payloads', () => {
    const bad: unknown[] = [
      null,
      { op: 'nope' },
      { op: 'open', runId: 'x', agentKind: 'pi', payload: { json: 1 } },
      { op: 'open', runId, agentKind: 'gemini', payload: { json: 1 } },
      { op: 'call', runId, callId: otherId, method: 'dispose', payload: { json: [] } },
      { op: 'call', runId, callId: otherId, method: 'send', payload: { json: 'x'.repeat(REMOTE_AGENT_MAX_INLINE_PAYLOAD_CHARS + 1) } },
      { op: 'reply', runId, requestId: otherId, payload: { uploadId: otherId, chunks: 0, bytes: 0 } },
      { op: 'reply', runId, requestId: otherId, payload: { uploadId: otherId, chunks: 1, bytes: REMOTE_AGENT_UPLOAD_CHUNK_BYTES + 1 } },
      { op: 'poll', runs: [{ runId, cursor: -1 }] },
      { op: 'poll', runs: [] },
      { op: 'poll', runs: [{ runId, cursor: 1 }, { runId, cursor: 2 }] },
      { op: 'push', runId, seq: 1, frames: [] },
      { op: 'push', runId, seq: 1, frames: [{ connId: 'bad id!', kind: 'message', data: '' }] },
      { op: 'push', runId, seq: 1, frames: [{ connId: 'c1', kind: 'message' }] },
      { op: 'close', runId, mode: 'kill', reason: 'navigation' },
      { op: 'close', runId, mode: 'close', reason: 'whatever' },
      { op: 'upload', uploadId: otherId, index: 0, data: 'not base64!' },
    ];
    for (const value of bad) expect(() => parseRemoteAgentRequest(value)).toThrow('REMOTE_AGENT_INVALID');
  });

  it('retries only cursor polls after a peer reset', () => {
    expect(isRemoteAgentReadInvoke(REMOTE_AGENT_CHANNEL, [{ op: 'poll', runs: [{ runId, cursor: 0 }] }])).toBe(true);
    expect(isPeerResetRetryableInvoke(REMOTE_AGENT_CHANNEL, [{ op: 'poll', runs: [{ runId, cursor: 0 }] }])).toBe(true);
    for (const op of ['open', 'call', 'reply', 'push', 'close', 'upload', 'caps', 'read']) {
      expect(isPeerResetRetryableInvoke(REMOTE_AGENT_CHANNEL, [{ op }])).toBe(false);
    }
    expect(isPeerResetRetryableInvoke('local-db:sessions:list')).toBe(true);
  });

  it('parses stream items defensively and skips unknown kinds from newer hosts', () => {
    expect(parseRemoteAgentStreamItem(JSON.stringify({ t: 'event', event: { type: 'text', text: 'hi' } })))
      .toEqual({ t: 'event', event: { type: 'text', text: 'hi' } });
    expect(parseRemoteAgentStreamItem(JSON.stringify({ t: 'future-kind' }))).toBeNull();
    expect(parseRemoteAgentStreamItem(JSON.stringify({
      t: 'request', requestId: otherId,
      request: { type: 'http', method: 'POST', path: '/exec/read', headers: [['content-type', 'application/json']], body: 'e30=' },
    }))).toMatchObject({ t: 'request', request: { type: 'http', path: '/exec/read' } });
    expect(parseRemoteAgentStreamItem(JSON.stringify({ t: 'result', callId: otherId, ok: false, error: { code: 'X', message: 'm'.repeat(5000), name: 'AgentNotAuthenticatedError' } })))
      .toMatchObject({ ok: false, error: { code: 'X', name: 'AgentNotAuthenticatedError' } });
    expect(() => parseRemoteAgentStreamItem('{not json')).toThrow('REMOTE_AGENT_INVALID');
    expect(() => parseRemoteAgentStreamItem(JSON.stringify({ t: 'request', requestId: otherId, request: { type: 'http', method: 'POST', path: 'no-slash', headers: [] } })))
      .toThrow('REMOTE_AGENT_INVALID');
  });

  it('keeps only bounded cooling details for model failures from newer hosts', () => {
    const code = 'REMOTE_AGENT_MODEL_UNAVAILABLE';
    const model = 'test/model';
    const message = 'model temporarily unavailable';
    const resetAtMs = 1_900_000_000_000;
    const read = (providerGroupCooling: unknown, failureCode = code) => {
      const error = { code: failureCode, message, providerGroupCooling };
      const result = parseRemoteAgentStreamItem(JSON.stringify({ t: 'start-failed', error }));
      if (result?.t !== 'start-failed') throw new Error('expected a startup failure');
      return result.error;
    };
    expect(read({ model, resetAtMs, extra: 'discard' })).toEqual({ code, message, providerGroupCooling: { model, resetAtMs } });
    for (const invalid of [
      undefined, null, [], { model: {}, resetAtMs }, { model: '   ', resetAtMs },
      { model: 'x'.repeat(513), resetAtMs }, { model: 'x\nmodel=y', resetAtMs },
      { model, resetAtMs: '12' }, { model, resetAtMs: 0 }, { model, resetAtMs: 1.1 },
      { model, resetAtMs: Number.MAX_SAFE_INTEGER },
    ]) expect(read(invalid)).toEqual({ code, message });
    expect(read({ model, resetAtMs }, 'OTHER')).toEqual({ code: 'OTHER', message });
  });

  it('keeps only allowlisted dispatch diagnostics for call rejections', () => {
    const parse = (t: 'result' | 'start-failed', error: Record<string, unknown>) => parseRemoteAgentStreamItem(JSON.stringify(
      t === 'result' ? { t, callId: otherId, ok: false, error } : { t, error },
    ));
    expect(parse('result', {
      code: 'TURN_DISPATCH_REJECTED',
      message: 'test refusal',
      dispatchDiagnostic: 'acp-image-prompt-too-large',
      upstreamStatus: 418,
      privateDetail: 'example',
    })).toEqual({
      t: 'result',
      callId: otherId,
      ok: false,
      error: { code: 'TURN_DISPATCH_REJECTED', message: 'test refusal', dispatchDiagnostic: 'acp-image-prompt-too-large' },
    });
    for (const [frameType, code, dispatchDiagnostic] of [
      ['result', 'TURN_DISPATCH_REJECTED', undefined],
      ['result', 'TURN_DISPATCH_REJECTED', 'future-diagnostic'],
      ['result', 'TURN_DISPATCH_REJECTED', 'arbitrary peer text'],
      ['result', 'AGENT_ERROR', 'acp-image-prompt-too-large'],
      ['start-failed', 'TURN_DISPATCH_REJECTED', 'acp-image-prompt-too-large'],
    ] as const) {
      expect(parse(frameType, {
        code, message: 'test refusal', dispatchDiagnostic, upstreamStatus: 418, privateDetail: 'example',
      })).toEqual(frameType === 'result'
        ? { t: 'result', callId: otherId, ok: false, error: { code, message: 'test refusal' } }
        : { t: 'start-failed', error: { code, message: 'test refusal' } });
    }
  });

  it('validates host replies and read results', () => {
    expect(parseRemoteAgentReply({ type: 'http', status: 200, headers: [], body: 'YQ==' })).toEqual({ type: 'http', status: 200, headers: [], body: 'YQ==' });
    expect(() => parseRemoteAgentReply({ type: 'http', status: 42, headers: [] })).toThrow();
    expect(parseRemoteAgentReadResult({ cursor: 3, data: 'YWJj', done: true })).toEqual({ cursor: 3, data: 'YWJj', done: true });
    expect(parseRemoteAgentPollResult({ runs: [{ runId, cursor: 3, data: 'YWJj' }, { runId: otherId, cursor: 0, missing: true }] }))
      .toEqual({ runs: [{ runId, cursor: 3, data: 'YWJj' }, { runId: otherId, cursor: 0, missing: true }] });
    expect(parseRemoteAgentCaps({ version: 1, agents: [{ kind: 'pi', available: true }, { kind: 'x' }], maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 10 }))
      .toEqual({ version: 1, agents: [{ kind: 'pi', available: true }], maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 10 });
    expect(remoteAgentErrorCode('[REMOTE_AGENT_BUSY] x')).toBe('REMOTE_AGENT_BUSY');
    expect(remoteAgentErrorCode('[REMOTE_AGENT_CACHE_MISS] expired')).toBe('REMOTE_AGENT_CACHE_MISS');
    const validSha = 'a'.repeat(64);
    expect(parseRemoteAgentCaps({
      version: 1,
      agents: [],
      maxRuns: 16,
      uploadChunkBytes: 1024,
      maxPayloadBytes: 2048,
      personalFileCache: {
        digests: {
          '.agents/skills/alpha': validSha,
          '../escape/alpha': validSha,
          '.agents/skills/too/deep': validSha,
          '.agents/skills/badhash': 'short',
        },
        managedDigests: {
          'cindy:pr': validSha,
          'invalid': validSha,
        },
      },
    }).personalFileCache).toEqual({
      digests: { '.agents/skills/alpha': validSha },
      managedDigests: { 'cindy:pr': validSha },
    });
    expect(remoteAgentErrorCode('[REMOTE_AGENT_PEER_TOO_OLD] update')).toBe('REMOTE_AGENT_PEER_TOO_OLD');
    expect(remoteAgentErrorCode('[REMOTE_AGENT_SOMETHING] x')).toBeNull();
  });
});

it('negotiates native image recovery and validates scoped chunk requests', () => {
  const caps = { version: 1, agents: [], maxRuns: 1, uploadChunkBytes: 1024, maxPayloadBytes: 2048 };
  expect(parseRemoteAgentCaps(caps).imageRecovery).toBeUndefined();
  expect(parseRemoteAgentCaps(caps).imageRecoveryRelay).toBeUndefined();
  expect(parseRemoteAgentCaps({ ...caps, imageRecoveryRelay: true }).imageRecoveryRelay).toBe(true);
  expect(parseRemoteAgentRequest({ op: 'images', sessionId: 'task', relay: 'r'.repeat(16), action: 'release', imageId: 'a'.repeat(64) }))
    .toMatchObject({ relay: 'r'.repeat(16), sessionId: 'task' });
  expect(parseRemoteAgentRequest({ op: 'images', sessionId: 'internal-task', action: 'list' })).toEqual({ op: 'images', sessionId: 'internal-task', action: 'list', offset: 0 });
  expect(parseRemoteAgentCaps({ ...caps, imageRecovery: true }).imageRecovery).toBe(true);
  expect(parseRemoteAgentRequest({ op: 'images', sessionId: runId, action: 'read', imageId: 'a'.repeat(64), offset: 512, path: '/private/image.png' }))
    .toEqual({ op: 'images', sessionId: runId, action: 'read', imageId: 'a'.repeat(64), offset: 512 });
  for (const patch of [{ offset: -1 }, { offset: 0.5 }, { imageId: '../image.png' }, { sessionId: '' }, { relay: '../unsafe' }]) {
    expect(() => parseRemoteAgentRequest({ op: 'images', sessionId: runId, action: 'read', imageId: 'a'.repeat(64), offset: 0, ...patch })).toThrow('REMOTE_AGENT_INVALID');
  }
});


it('negotiates native-history transfer without making mutations retryable on old peers', () => {
  const caps = { version: 1, agents: [], maxRuns: 1, uploadChunkBytes: 1024, maxPayloadBytes: 2048 };
  expect(parseRemoteAgentCaps(caps).nativeHistoryTransfer).toBeUndefined();
  expect(parseRemoteAgentCaps({ ...caps, nativeHistoryTransfer: true }).nativeHistoryTransfer).toBe(true);
  expect(parseRemoteAgentCaps({ ...caps, nativeHistoryTransfer: 'yes' }).nativeHistoryTransfer).toBeUndefined();
  expect(parseRemoteAgentCaps({ ...caps, nativeHistoryTransfer: true }).nativeHistoryBackup).toBeUndefined();
  expect(parseRemoteAgentCaps({ ...caps, nativeHistoryBackup: true }).nativeHistoryBackup).toBe(true);
  expect(parseRemoteAgentCaps({ ...caps, nativeHistoryBackup: 'yes' }).nativeHistoryBackup).toBeUndefined();
  expect(parseRemoteAgentCaps({ ...caps, nativeHistoryTransfer: true }).nativeHistoryClaudeAccountCheck).toBeUndefined();
  expect(parseRemoteAgentCaps({ ...caps, nativeHistoryClaudeAccountCheck: true }).nativeHistoryClaudeAccountCheck).toBe(true);
  expect(parseRemoteAgentCaps({ ...caps, nativeHistoryClaudeAccountCheck: 'yes' }).nativeHistoryClaudeAccountCheck).toBeUndefined();
  const request = { op: 'native-history', sessionId: 'task', command: { action: 'export', kind: 'codex', nativeId: runId } };
  expect(parseRemoteAgentRequest({ ...request, workingDir: '/owner' })).toEqual(request);
  expect(() => parseRemoteAgentRequest({ ...request, sessionId: '../task' })).toThrow('REMOTE_AGENT_INVALID');
  expect(() => parseRemoteAgentRequest({ ...request, command: null })).toThrow('REMOTE_AGENT_INVALID');
  expect(isRemoteAgentReadInvoke(REMOTE_AGENT_CHANNEL, [request])).toBe(false);
  expect(isPeerResetRetryableInvoke(REMOTE_AGENT_CHANNEL, [request])).toBe(false);
});

describe('single-turn remote text', () => {
  const start = {
    op: 'text', action: 'start', requestId: runId, providerId: 'local-model', model: 'sample',
    agentKind: 'pi', prompt: '你好', systemPrompt: '简短回答', maxTokens: 4096, disableReasoning: true,
  };

  it('allows only text release to bypass a saturated foreground queue', () => {
    const release = { op: 'text', action: 'release', requestId: runId };
    for (const request of [
      { op: 'text' }, start, { op: 'text', action: 'read', requestId: runId, offset: 0 },
      { op: 'decisions', action: 'release', requestId: runId }, { op: 'release', requestId: runId },
    ]) {
      expect(bypassInvokeScheduling({ channel: REMOTE_AGENT_CHANNEL, args: [request] })).toBe(false);
      expect(isBestEffortTeardownInvoke(REMOTE_AGENT_CHANNEL, [request])).toBe(false);
    }
    expect(bypassInvokeScheduling({ channel: PROVIDER_GROUP_REMOTE_CHANNEL, args: [release] })).toBe(false);
    expect(bypassInvokeScheduling({ channel: REMOTE_AGENT_CHANNEL, args: [release] })).toBe(true);
    expect(isBestEffortTeardownInvoke(PROVIDER_GROUP_REMOTE_CHANNEL, [release])).toBe(false);
    expect(isBestEffortTeardownInvoke(REMOTE_AGENT_CHANNEL, [release])).toBe(true);
  });

  it('negotiates explicit support and keeps only generation fields', () => {
    const caps = { version: 1, maxRuns: 16, uploadChunkBytes: 1024, maxPayloadBytes: 8192 };
    expect(parseRemoteAgentCaps({ ...caps, text: true }).text).toBe(true);
    expect(parseRemoteAgentCaps({ ...caps, text: 'true' }).text).toBeUndefined();
    expect(parseRemoteAgentRequest({ ...start, extra: 'ignored' })).toEqual(start);
    for (const request of [
      { op: 'text', action: 'read', requestId: runId, offset: 0 },
      { op: 'text', action: 'release', requestId: runId },
    ]) expect(parseRemoteAgentRequest(request)).toEqual(request);
  });

  it('rejects excessive prompts, invalid offsets and indirect routes', () => {
    for (const fields of [
      { prompt: 'x'.repeat(131073) }, { systemPrompt: 'x'.repeat(131073) }, { maxTokens: 16385 },
      { maxTokens: 0 }, { agentKind: 'other' }, { disableReasoning: 1 }, { providerId: 'share:foreign' },
      { action: 'read', offset: -1 }, { action: 'read', offset: 262145 }, { relay: '' },
      { action: 'release', reshareKey: null },
    ]) expect(() => parseRemoteAgentRequest({ ...start, ...fields })).toThrow('REMOTE_AGENT_INVALID');
  });
});
