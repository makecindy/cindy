import { Console } from 'node:console';
import path from 'node:path';
import { Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { closeSessionWithDeadline, classifyFailure, isHeadlessTerminalEvent, codexMcpArgs, deriveTurnStallMs, extractProviderUsage, jsonLogger, modelCapabilityAdditions, normalizeTraceEvents, piProjectSkillsEvidence } from './host.js';
import { HeadlessRemoteMcpProvider } from './headless-integrations.js';
import type { HeadlessProfile } from './profile.js';

describe('headless JSON logger on shared stderr', () => {
  const failure = (code: string) => Object.assign(new Error(`write ${code}`), { code });

  function writers() {
    let finish!: (error?: Error | null) => void;
    const stream = new Writable({
      autoDestroy: false,
      write(_chunk, _encoding, callback) { finish = callback; },
    });
    const logger = jsonLogger(stream);
    const console = new Console(stream, stream);
    return { stream, logger, console, complete: (code?: string) => finish(code ? failure(code) : null) };
  }

  it.each(['EPIPE', 'EOF'])('stops all loggers on this stream after %s', code => {
    const { stream, logger, complete } = writers();
    const second = jsonLogger(stream);
    const write = vi.spyOn(stream, 'write');
    logger.info('first');
    complete(code);
    second.warn('second');
    logger.child('child').error('third');
    expect(write).toHaveBeenCalledTimes(1);
    expect(stream.listenerCount('error')).toBe(0);
  });

  it.each(['EIO', 'EACCES'])('preserves Console error handling for %s after a log', code => {
    const { stream, logger, console, complete } = writers();
    logger.info('first');
    complete();
    console.error('second');
    expect(() => complete(code)).not.toThrow();
    expect(stream.listenerCount('error')).toBe(0);
  });

  it.each(['EIO', 'EACCES'])('keeps a logger %s visible after console.error', code => {
    const { logger, console, complete } = writers();
    console.error('first');
    complete();
    logger.info('second');
    expect(() => complete(code)).toThrow(`write ${code}`);
  });

  it('does not intercept an unrelated broken pipe', () => {
    const { stream } = writers();
    expect(() => stream.emit('error', failure('EPIPE'))).toThrow('write EPIPE');
  });

  it('stops on synchronous EOF but propagates synchronous EIO', () => {
    const { stream, logger } = writers();
    const write = vi.spyOn(stream, 'write')
      .mockImplementationOnce(() => { throw failure('EIO'); })
      .mockImplementationOnce(() => { throw failure('EOF'); });
    expect(() => logger.info('first')).toThrow('write EIO');
    logger.warn('second');
    logger.info('third');
    expect(write).toHaveBeenCalledTimes(2);
  });
});

describe('session close deadline', () => {
  it.each(['resolved', 'rejected', 'stalled'])('releases the timer when close is %s', async (outcome) => {
    vi.useFakeTimers();
    try {
      const closed = vi.fn();
      const closing = closeSessionWithDeadline({
        async close() {
          if (outcome === 'rejected') throw new Error('close failed');
          if (outcome === 'stalled') await new Promise<void>(() => {});
        },
      }).then(closed);
      if (outcome === 'stalled') {
        await vi.advanceTimersByTimeAsync(4_999);
        expect(closed).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
      }
      await closing;
      expect(closed).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Headless result classification', () => {
  it('derives a watchdog below the outer deadline', () => {
    expect(deriveTurnStallMs(5_000_000)).toBe(4_000_000);
    expect(deriveTurnStallMs(1_800_000)).toBe(1_440_000);
    expect(deriveTurnStallMs(5_000)).toBe(1_000);
  });

  it('normalizes final snapshots without double-counting deltas', () => {
    const events = normalizeTraceEvents([
      { type: 'text', data: { text: 'hel', isFinal: false }, turnAttemptToken: 1 },
      { type: 'text', data: { text: 'hello', isFinal: true }, turnAttemptToken: 1 },
      { type: 'done', data: {}, turnAttemptToken: 1 },
    ]);
    expect(events).toHaveLength(2);
    expect(events[0].data).toMatchObject({ text: 'hello', isFinal: true });
  });

  it('classifies a terminal-free successful turn as completed', () => {
    expect(classifyFailure(undefined, undefined, false)).toBe('valid-completed');
  });

  it('keeps deadline and authentication failures distinct', () => {
    expect(classifyFailure('HEADLESS_DEADLINE_EXCEEDED', undefined, true)).toBe('valid-deadline-killed');
    expect(classifyFailure('401 unauthorized', undefined, false)).toBe('infra-invalid-auth');
    expect(classifyFailure('stream disconnected before completion', undefined, false)).toBe('infra-invalid-provider');
    expect(classifyFailure('Claude Code native binary not found at /opt/cindy-headless/bin/claude', undefined, false)).toBe('infra-agent-setup');
    expect(classifyFailure("Input tag 'document' does not match expected tags", undefined, false)).toBe('infra-invalid-request');
    expect(classifyFailure('Connection closed mid-response', undefined, false)).toBe('infra-invalid-provider');
    expect(classifyFailure('sdk_stream_crashed: upstream ended', undefined, false)).toBe('infra-invalid-provider');
    expect(classifyFailure('HTTP 502 from gateway', undefined, false)).toBe('infra-invalid-provider');
    expect(classifyFailure('killed by signal SIGKILL', undefined, false)).toBe('infra-invalid-provider');
    expect(classifyFailure('HEADLESS_TERMINATED_SIGTERM', undefined, false)).toBe('infra-terminated-signal');
  });

  it('normalizes provider usage without double-counting cache tokens', () => {
    const usage = extractProviderUsage([{ type: 'done', data: { usage: { input_tokens: 3, cache_read_input_tokens: 10, cache_creation_input_tokens: 5, output_tokens: 7 }, total_cost_usd: 0.25, modelUsageCumulativeStartsAtZero: true } }]);
    expect(usage.normalizedUsage).toEqual({ inputTokens: 3, cacheReadTokens: 10, cacheCreationTokens: 5, outputTokens: 7, costUsd: 0.25 });
  });

  it('derives and aggregates Claude multi-turn usage from cumulative snapshots', () => {
    const usage = extractProviderUsage([
      { type: 'done', turnAttemptToken: 1, data: { usage: { input_tokens: 3, cache_read_input_tokens: 10, cache_creation_input_tokens: 5, output_tokens: 7 }, total_cost_usd: 0.25, modelUsageCumulativeStartsAtZero: true } },
      { type: 'done', turnAttemptToken: 2, data: { usage: { input_tokens: 8, cache_read_input_tokens: 21, cache_creation_input_tokens: 7, output_tokens: 16 }, total_cost_usd: 0.6, modelUsageCumulativeStartsAtZero: true } },
    ]);
    expect(usage.normalizedUsage).toEqual({ inputTokens: 8, cacheReadTokens: 21, cacheCreationTokens: 7, outputTokens: 16, costUsd: 0.6 });
    expect(usage.rawProviderUsage).toMatchObject({ aggregation: 'cumulative-delta', turns: [{ turnAttemptToken: 1 }, { turnAttemptToken: 2 }] });
    expect(usage.usageComplete).toBe(true);
  });

  it('prefers complete Claude request segments when a resumed cumulative baseline is unknown', () => {
    const usage = extractProviderUsage([{ type: 'done', data: {
      usage: { input_tokens: 1003, cache_read_input_tokens: 2010, cache_creation_input_tokens: 305, output_tokens: 407 },
      usageSegments: [{ inputTokens: 3, cacheReadTokens: 10, cacheCreateTokens: 5, outputTokens: 7 }],
      usageSegmentsComplete: true,
      modelUsageCumulativeStartsAtZero: false,
      total_cost_usd: 1.25,
    } }]);
    expect(usage.normalizedUsage).toEqual({ inputTokens: 3, cacheReadTokens: 10, cacheCreationTokens: 5, outputTokens: 7, costUsd: 0 });
    expect(usage.usageComplete).toBe(false);
  });

  it('reconstructs current Claude usage from request metadata and terminal status', () => {
    const usage = extractProviderUsage([
      { type: 'thinking', data: {}, agentMeta: { requestId: 'request-1', usage: { inputTokens: 2, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 33054 } } },
      { type: 'text', data: {}, agentMeta: { requestId: 'request-1', usage: { inputTokens: 2, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 33054 } } },
      { type: 'text', data: {}, agentMeta: { requestId: 'request-2', usage: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 33054, cacheCreationInputTokens: 163 } } },
      { type: 'status', data: { status: 'Done', tokenUsage: 151, contextTokens: 33218, contextWindow: 1_000_000, costUsd: 0.138, isRunning: false } },
    ]);
    expect(usage.normalizedUsage).toEqual({ inputTokens: 3, cacheReadTokens: 33054, cacheCreationTokens: 33217, outputTokens: 148, costUsd: 0.138 });
    expect(usage.rawProviderUsage).toMatchObject({ reconstructed_from: 'agentMeta+terminalStatus' });
  });

  it.each(['codex', 'pi'] as const)('marks %s totals incomplete only for separate subagent usage', backend => {
    const root = backend === 'codex'
      ? { promptTokens: 11, cachedTokens: 2, completionTokens: 3 }
      : { inputTokens: 11, cacheReadTokens: 2, outputTokens: 3 };
    const done = { type: 'done', source: backend, data: { usage: root } } as const;
    const regular = backend === 'codex'
      ? { type: 'codex/usage_receipt', usage: root }
      : { type: 'pi/request_usage', usage: { ...root, settlementId: 'pi-turn:1' } };
    const separate = backend === 'codex'
      ? { type: 'codex/usage_receipt', isSubagent: true, usage: { promptTokens: 20, completionTokens: 5 } }
      : { type: 'pi/request_usage', usage: { settlementId: 'pi-subagent:child', inputTokens: 20, outputTokens: 5 } };
    const receipt = { type: 'account_usage', source: backend, data: regular } as const;
    const complete = extractProviderUsage([receipt, done], backend);
    expect(complete.usageComplete).toBe(true);
    const detached = { ...receipt, turnScope: 'background', data: separate } as const;
    const partial = extractProviderUsage(backend === 'codex' ? [detached, done] : [done, detached], backend);
    expect(partial.normalizedUsage).toEqual(complete.normalizedUsage);
    expect(partial.usageComplete).toBe(false);
  });

  it('normalizes Codex per-turn usage', () => {
    const usage = extractProviderUsage([{ type: 'done', data: { usage: { promptTokens: 11, cachedTokens: 13, completionTokens: 17, reasoningTokens: 5 } } }], 'codex');
    expect(usage.normalizedUsage).toEqual({ inputTokens: 11, cacheReadTokens: 13, cacheCreationTokens: 0, outputTokens: 17, costUsd: 0 });
  });

  it('aggregates Codex multi-turn usage including cache tokens', () => {
    const usage = extractProviderUsage([
      { type: 'done', turnAttemptToken: 1, data: { usage: { promptTokens: 11, cachedTokens: 13, completionTokens: 17, reasoningTokens: 5 } } },
      { type: 'done', turnAttemptToken: 2, data: { usage: { promptTokens: 19, cachedTokens: 23, completionTokens: 29, reasoningTokens: 7 } } },
    ], 'codex');
    expect(usage.normalizedUsage).toEqual({ inputTokens: 30, cacheReadTokens: 36, cacheCreationTokens: 0, outputTokens: 46, costUsd: 0 });
    expect(usage.rawProviderUsage).toMatchObject({ aggregation: 'per-turn', turns: [{ turnAttemptToken: 1 }, { turnAttemptToken: 2 }] });
  });

  it('counts Codex cache writes once alongside uncached input and cache reads', () => {
    const usage = extractProviderUsage([
      { type: 'done', data: { usage: { promptTokens: 80_000, cachedTokens: 15_000, cacheCreationTokens: 20_000, completionTokens: 11 } } },
      { type: 'done', data: { usage: { promptTokens: 3, cachedTokens: 2, cacheCreationTokens: 0, completionTokens: 1 } } },
    ], 'codex');
    const totals = usage.normalizedUsage;
    expect(totals).toEqual({ inputTokens: 80_003, cacheReadTokens: 15_002, cacheCreationTokens: 20_000, outputTokens: 12, costUsd: 0 });
    expect(totals.inputTokens + totals.cacheReadTokens + totals.cacheCreationTokens).toBe(115_005);
    expect(usage.rawProviderUsage).toMatchObject({ totals });
  });

  it('normalizes Pi per-turn usage and cost', () => {
    const usage = extractProviderUsage([{ type: 'done', data: { usage: { inputTokens: 11, cacheReadTokens: 13, cacheCreationTokens: 2, outputTokens: 17 }, totalCostUsd: 0.42 } }], 'pi');
    expect(usage.normalizedUsage).toEqual({ inputTokens: 11, cacheReadTokens: 13, cacheCreationTokens: 2, outputTokens: 17, costUsd: 0.42 });
  });

  it('aggregates Pi multi-turn usage, cache, and cost', () => {
    const usage = extractProviderUsage([
      { type: 'done', turnAttemptToken: 1, data: { usage: { inputTokens: 11, cacheReadTokens: 13, cacheCreationTokens: 2, outputTokens: 17, segments: [{ costUsd: 0.42 }] } } },
      { type: 'done', turnAttemptToken: 2, data: { usage: { inputTokens: 19, cacheReadTokens: 23, cacheCreationTokens: 3, outputTokens: 29, segments: [{ costUsd: 0.58 }] } } },
    ], 'pi');
    expect(usage.normalizedUsage).toEqual({ inputTokens: 30, cacheReadTokens: 36, cacheCreationTokens: 5, outputTokens: 46, costUsd: 1 });
    expect(usage.rawProviderUsage).toMatchObject({ aggregation: 'per-turn', turns: [{ turnAttemptToken: 1 }, { turnAttemptToken: 2 }] });
  });

  it('injects an explicit context limit and preserves the agent default when omitted', () => {
    const profile = {
      model: { provider: 'moonshot', requestedId: 'moonshot/kimi-k3', contextLimit: 1_048_576, effort: 'high' },
    } as HeadlessProfile;
    expect(modelCapabilityAdditions(profile)?.availableModels[0]).toMatchObject({
      id: 'moonshot/kimi-k3',
      contextWindow: 1_048_576,
      efforts: ['high'],
      defaultEffort: 'high',
    });
    expect(modelCapabilityAdditions({ ...profile, model: { ...profile.model, contextLimit: undefined } })).toBeUndefined();
  });

  it('projects deterministic Pi project Skills evidence into artifacts', () => {
    expect(piProjectSkillsEvidence(null)).toEqual({ revision: null, count: 0, discoveredSkills: [] });
    const repo = path.resolve('fixture-repo');
    expect(piProjectSkillsEvidence({
      identity: { canonicalRepoRoot: repo },
      approval: { revision: 'headless-profile:abc123' },
      discovered: { skills: [path.join(repo, '.pi', 'skills', 'review'), path.join(repo, '.agents', 'skills', 'test.md')] },
    } as never)).toEqual({
      revision: 'headless-profile:abc123',
      count: 2,
      discoveredSkills: ['.pi/skills/review', '.agents/skills/test.md'],
    });
  });

  it('serializes custom Codex MCP headers as secret environment references', () => {
    process.env.TEST_MCP_TOKEN = 'secret';
    process.env.TEST_MCP_HEADER = 'header-secret';
    try {
      const provider = new HeadlessRemoteMcpProvider({ id: 'docs', transport: 'http', url: 'https://mcp.example.test', bearerTokenEnvVar: 'TEST_MCP_TOKEN', headerEnvVars: { 'X-Api.Key': 'TEST_MCP_HEADER' } });
      const config = codexMcpArgs([provider], '/workspace');
      expect(config.extraArgs).toContain('mcp_servers.docs.env_http_headers."X-Api.Key"="TEST_MCP_HEADER"');
      expect(config.extraArgs.join(' ')).not.toContain('secret');
      expect(config.extraEnv).toMatchObject({ TEST_MCP_TOKEN: 'secret', TEST_MCP_HEADER: 'header-secret' });
    } finally {
      delete process.env.TEST_MCP_TOKEN;
      delete process.env.TEST_MCP_HEADER;
    }
  });
});


describe('Headless product-turn completion', () => {
  it('waits across SDK done, idle and cancelled claims until the product terminal', () => {
    let kind: 'none' | 'done' | 'error' = 'none';
    const session = { getObservedCurrentTurnTerminal: () => ({ kind }) };
    const event = { type: 'done' as const, data: {}, turnAttemptToken: 1, turnContinuationId: 7 };
    expect(isHeadlessTerminalEvent(event, session, 1)).toBe(false);
    expect(isHeadlessTerminalEvent({ type: 'status', data: { isRunning: false }, turnAttemptToken: 1 }, session, 1)).toBe(false);
    expect(isHeadlessTerminalEvent(event, session, 1)).toBe(false);
    kind = 'done';
    expect(isHeadlessTerminalEvent({ type: 'done', data: {}, turnAttemptToken: 1 }, session, 1)).toBe(true);
  });
  it('ignores background and old-turn terminals, and distinguishes retrying errors', () => {
    const done = { getObservedCurrentTurnTerminal: () => ({ kind: 'done' as const }) };
    expect(isHeadlessTerminalEvent({ type: 'done', data: {}, turnScope: 'background' }, done, 2)).toBe(false);
    expect(isHeadlessTerminalEvent({ type: 'done', data: {}, turnAttemptToken: 1 }, done, 2)).toBe(false);
    expect(isHeadlessTerminalEvent({ type: 'status', data: { isRunning: false } }, done, 2)).toBe(false);
    expect(isHeadlessTerminalEvent({ type: 'done', data: {} }, done, undefined)).toBe(false);
    const error = { getObservedCurrentTurnTerminal: () => ({ kind: 'error' as const }) };
    expect(isHeadlessTerminalEvent({ type: 'error', data: { willRetry: true }, turnAttemptToken: 2 }, error, 2)).toBe(false);
    expect(isHeadlessTerminalEvent({ type: 'error', data: { isTerminal: true }, turnAttemptToken: 2 }, error, 2)).toBe(true);
  });
});
