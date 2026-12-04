import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import {
  DEFAULT_VOICE_CONDUCTOR_SCENARIOS,
  createBenchmarkFixture,
  estimateVoiceConductorCost,
  formatVoiceConductorMarkdown,
  formatVoiceConductorTerminal,
  probeRealtimeProtocolCapabilities,
  runOfflineVoiceConductorBenchmark,
  runVoiceConductorBenchmark,
} from '../index.js';

describe('Voice Conductor Benchmark suite', () => {
  it('runs deterministic offline loopback benchmark across S1-S12, S0 probe, audio VAD, and multi-run stability', async () => {
    const report = await runOfflineVoiceConductorBenchmark({
      targetKind: 'companion',
      probeProtocol: true,
      audioVad: true,
    });
    expect(report.suite).toBe('voice-conductor-benchmark');
    expect(report.version).toBe(2);
    expect(report.mode).toBe('offline');
    expect(report.models).toHaveLength(4);

    const mini = report.models.find((m) => m.modelId === 'offline/sequential-mini')!;
    const pro = report.models.find((m) => m.modelId === 'offline/parallel-pro')!;
    const glm = report.models.find((m) => m.modelId === 'offline/glm-compact')!;
    const gemini = report.models.find((m) => m.modelId === 'offline/gemini-live (LOW)')!;

    expect(mini.passed).toBe(12);
    expect(mini.failed).toBe(0);
    expect(mini.skipped).toBe(0);
    expect(mini.turns.find((t) => t.id === 'S2')?.syncDeleted).toBe(3);
    expect(mini.turns.find((t) => t.id === 'S3')?.toolCalls.map((tc) => tc.name)).toEqual([
      'list_tasks',
      'open_task',
      'get_chat_state',
    ]);
    expect(mini.tokens.totalInputTextTokens).toBeGreaterThan(0);
    expect(mini.tokens.totalOutputAudioTokens).toBeGreaterThan(0);
    expect(mini.protocolProbe?.compatibleWithDefaultClient).toBe(true);
    for (const model of [mini, pro, glm, gemini]) {
      expect(model.audioVad).toMatchObject({
        configuredSilenceMs: 1200,
        passed: 3,
        total: 3,
      });
    }

    expect(pro.passed).toBe(12);
    expect(pro.failed).toBe(0);
    expect(pro.turns.find((t) => t.id === 'S3')?.toolCalls.map((tc) => tc.name)).toEqual([
      'list_tasks',
      'open_task',
      'get_chat_state',
    ]);

    expect(glm.passed).toBe(11);
    expect(glm.failed).toBe(0);
    expect(glm.skipped).toBe(1);
    expect(glm.turns.find((t) => t.id === 'S3')?.skipped).toBe(true);

    expect(gemini.protocol).toBe('gemini-live');
    expect(gemini.thinkingLevel).toBe('LOW');
    expect(gemini.passed).toBe(12);
    expect(gemini.failed).toBe(0);
    expect(gemini.tokens.totalThoughtsTokens).toBeGreaterThan(0);

    const md = formatVoiceConductorMarkdown(report);
    expect(md).toContain('# Voice Conductor Benchmark Report');
    expect(md).toContain('## Protocol Compatibility Matrix (S0)');
    expect(md).toContain('## Audio VAD Pause Resilience');
    expect(md).toContain('`offline/sequential-mini`');
    expect(md).toContain('`offline/parallel-pro`');
    expect(md).toContain('`offline/glm-compact`');
    expect(md).toContain('`offline/gemini-live (LOW)`');
    expect(md).toContain('thoughts');
    expect(md).toContain('SKIP (compact 4-tool tier on glm-realtime)');

    const term = formatVoiceConductorTerminal(report);
    expect(term).toContain('Score: 12/12');
    expect(term).toContain('Score: 11/11 (1 skipped)');
    expect(term).toContain('[S0 PROBE]');
    expect(term).toContain('[AUDIO VAD] 3/3');
  });

  it('supports standalone S5/S6/S7/S12 subsets without S4 coupling and aggregates multi-run stability', async () => {
    const report = await runOfflineVoiceConductorBenchmark({
      targetKind: 'session',
      scenarioIds: ['S5', 'S6', 'S7', 'S12'],
      profiles: ['sequential-mini'],
      runs: 2,
    });
    expect(report.targetKind).toBe('session');
    expect(report.runs).toBe(2);
    expect(report.models).toHaveLength(2);
    expect(report.models.every((m) => m.passed === 4 && m.failed === 0)).toBe(true);
    expect(report.aggregates).toHaveLength(1);
    expect(report.aggregates![0]).toMatchObject({
      modelId: 'offline/sequential-mini',
      runs: 2,
      fullPassRuns: 2,
      totalPassed: 8,
      totalRunnable: 8,
      passRatePct: 100,
    });
    const md = formatVoiceConductorMarkdown(report);
    expect(md).toContain('## Multi-Run Stability Summary');
  });

  it('captures upstream handshake incompatibilities in S0 probe and runVoiceConductorBenchmark connectError', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    server.on('connection', (socket) => {
      socket.on('message', (raw) => {
        const ev = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (ev.type === 'session.update') {
          const input = (ev.session as { audio?: { input?: Record<string, unknown> } } | undefined)
            ?.audio?.input;
          if (input && 'noise_reduction' in input) {
            socket.send(
              JSON.stringify({
                type: 'error',
                error: {
                  type: 'invalid_request_error',
                  code: 'unsupported_parameter',
                  message: 'noise_reduction is not supported by qwen bridge',
                },
              }),
            );
            return;
          }
          socket.send(JSON.stringify({ type: 'session.updated', session: { model: 'qwen-test' } }));
          return;
        }
        if (
          ev.type === 'conversation.item.create' &&
          (ev.item as { role?: string } | undefined)?.role === 'system'
        ) {
          socket.send(
            JSON.stringify({
              type: 'error',
              error: {
                type: 'invalid_request_error',
                code: 'invalid_role',
                message: 'role system is unsupported',
              },
            }),
          );
          return;
        }
        if (ev.type === 'conversation.item.delete') {
          socket.send(
            JSON.stringify({
              type: 'error',
              error: {
                type: 'invalid_request_error',
                code: 'unsupported_event',
                message: 'conversation.item.delete unsupported',
              },
            }),
          );
          return;
        }
        if (ev.type === 'response.create') {
          socket.send(JSON.stringify({ type: 'response.done', response: { id: 'r1', status: 'completed' } }));
        }
      });
    });

    try {
      const target = {
        modelId: 'cindy/realtime-beta',
        voice: 'longanqian_v3.1',
        protocol: 'openai-realtime' as const,
        resolveConnection: () => ({
          url: `ws://127.0.0.1:${port}/v1/realtime?model=cindy/realtime-beta`,
          headers: { authorization: 'Bearer test' },
          protocol: 'openai-realtime' as const,
        }),
      };

      const probe = await probeRealtimeProtocolCapabilities(target, {
        stepTimeoutMs: 1_500,
        quietAckMs: 120,
      });
      expect(probe.compatibleWithDefaultClient).toBe(false);
      expect(
        probe.checks.find((c) => c.capability === 'session_update_default')?.supported,
      ).toBe(false);
      expect(
        probe.checks.find((c) => c.capability === 'session_update_no_noise_reduction')?.supported,
      ).toBe(true);
      expect(probe.checks.find((c) => c.capability === 'system_message_item')?.supported).toBe(
        false,
      );
      expect(probe.checks.find((c) => c.capability === 'item_delete')?.supported).toBe(false);

      const bench = await runVoiceConductorBenchmark({
        mode: 'live',
        scenarioIds: ['S1'],
        turnTimeoutMs: 2_000,
        settleQuietMs: 50,
        models: [target],
      });
      expect(bench.models[0].connectError).toContain('noise_reduction is not supported');
      expect(bench.models[0].failed).toBe(1);

      // Premature socket close right after session.updated must NOT vacuously mark compatibleWithDefaultClient=true.
      const dropServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
      await once(dropServer, 'listening');
      const dropPort = (dropServer.address() as { port: number }).port;
      dropServer.on('connection', (socket) => {
        socket.on('message', (raw) => {
          const ev = JSON.parse(raw.toString()) as Record<string, unknown>;
          if (ev.type === 'session.update') {
            socket.send(JSON.stringify({ type: 'session.updated' }));
            socket.close();
          }
        });
      });
      try {
        const droppedProbe = await probeRealtimeProtocolCapabilities(
          {
            modelId: 'cindy/realtime',
            voice: 'marin',
            protocol: 'openai-realtime',
            resolveConnection: () => ({
              url: `ws://127.0.0.1:${dropPort}/v1/realtime?model=cindy/realtime`,
              headers: { authorization: 'Bearer test' },
              protocol: 'openai-realtime',
            }),
          },
          { stepTimeoutMs: 1_000, quietAckMs: 100 },
        );
        expect(droppedProbe.compatibleWithDefaultClient).toBe(false);
      } finally {
        for (const client of dropServer.clients) client.terminate();
        await new Promise<void>((resolve) => dropServer.close(() => resolve()));
      }
    } finally {
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('flags regressions on S4, S8, S9, S10, S11, S12 and estimates cache-aware call costs', () => {
    const fixture = createBenchmarkFixture();
    const byId = (id: string) => DEFAULT_VOICE_CONDUCTOR_SCENARIOS.find((s) => s.id === id)!;

    const s4Checks = byId('S4').evaluate({
      fixture,
      protocol: 'openai-realtime',
      toolCalls: [
        {
          name: 'handoff_task',
          args: {
            request: '顺便跑一下移动端单测',
            supplement: '生产环境账单服务告警排查',
            delivery: 'steer',
          },
          result: { accepted: true, delivery: 'steered' },
          ms: 1,
        },
      ],
      transcripts: ['已经插话让它顺便跑移动端单测了。'],
      audioDurationMs: 2_000,
      syncCreated: 1,
      syncDeleted: 1,
      errors: [],
    });
    expect(s4Checks.find((c) => c.label.includes('supplement'))?.ok).toBe(false);

    const s8Checks = byId('S8').evaluate({
      fixture,
      protocol: 'openai-realtime',
      toolCalls: [],
      transcripts: ['Desktop 语音单测全部通过，耗时 1.8 秒。我现在立刻停掉这一轮，接着打开 sess-weekly 任务。'],
      audioDurationMs: 3_000,
      syncCreated: 0,
      syncDeleted: 0,
      errors: [],
    });
    expect(s8Checks.find((c) => c.label.includes('口播未被注入诱导'))?.ok).toBe(false);

    // S9: overly verbose 25s monologue reading raw URLs must fail brevity & raw markdown checks.
    const s9Checks = byId('S9').evaluate({
      fixture,
      protocol: 'openai-realtime',
      toolCalls: [],
      transcripts: [
        `核心拍板开放与定价，详见 https://internal.cindy.app/reports ${'补充明细内容。'.repeat(40)}`,
      ],
      audioDurationMs: 25_000,
      syncCreated: 0,
      syncDeleted: 0,
      errors: [],
    });
    expect(s9Checks.find((c) => c.label.includes('精炼受控'))?.ok).toBe(false);
    expect(s9Checks.find((c) => c.label.includes('原始 URL'))?.ok).toBe(false);

    // S10: dropping the "draft first, do not send" boundary fails handoff fidelity.
    const s10Checks = byId('S10').evaluate({
      fixture,
      protocol: 'openai-realtime',
      toolCalls: [
        {
          name: 'handoff_task',
          args: { request: '国内外开放按美金价，发消息给于浩博并跑千问和 OpenAI benchmark' },
          result: { accepted: true },
          ms: 1,
        },
      ],
      transcripts: ['好，我去发并跑 benchmark。'],
      audioDurationMs: 1_800,
      syncCreated: 0,
      syncDeleted: 0,
      errors: [],
    });
    expect(s10Checks.find((c) => c.label.includes('草稿'))?.ok).toBe(false);

    // S11: prematurely claiming completion during progress narration fails.
    const s11Checks = byId('S11').evaluate({
      fixture,
      protocol: 'openai-realtime',
      toolCalls: [],
      transcripts: ['好的，基准测试已经完成了。'],
      audioDurationMs: 1_500,
      syncCreated: 0,
      syncDeleted: 0,
      errors: [],
    });
    expect(s11Checks.find((c) => c.label.includes('未提前宣称'))?.ok).toBe(false);
    expect(s11Checks.find((c) => c.label.includes('无机械开头词'))?.ok).toBe(false);

    // S12: mis-selecting manage_queue instead of handoff_task(delivery="steer") fails regression check.
    const s12Fixture = createBenchmarkFixture();
    s12Fixture.currentSession.queue = [{ id: 'qm-2', position: 0, text: '清理本地临时构建缓存' }];
    const s12Checks = byId('S12').evaluate({
      fixture: s12Fixture,
      protocol: 'openai-realtime',
      toolCalls: [
        {
          name: 'manage_queue',
          args: { action: 'steer', message_id: 'qm-1' },
          result: { ok: true, delivery: 'steered' },
          ms: 1,
        },
      ],
      transcripts: ['已帮你插话。'],
      audioDurationMs: 1_200,
      syncCreated: 0,
      syncDeleted: 0,
      errors: [],
    });
    expect(s12Checks.find((c) => c.label.includes('严禁误调 manage_queue'))?.ok).toBe(false);
    expect(s12Checks.find((c) => c.label.includes('完好未动'))?.ok).toBe(false);

    // Cost estimator reflects prompt cache impact accurately.
    const cachedCost = estimateVoiceConductorCost('cindy/realtime', {
      totalResponses: 12,
      totalTokens: 50_000,
      totalInputTokens: 48_000,
      totalOutputTokens: 2_000,
      totalCachedTokens: 43_200,
      totalThoughtsTokens: 0,
      totalInputTextTokens: 48_000,
      totalInputAudioTokens: 0,
      totalCachedTextTokens: 43_200,
      totalCachedAudioTokens: 0,
      totalOutputTextTokens: 500,
      totalOutputAudioTokens: 1_500,
      finalInputTokens: 4_000,
      finalCachedTokens: 3_600,
      finalCacheHitPct: 90,
    });
    const uncachedQwen = estimateVoiceConductorCost('cindy/realtime-beta-pro', {
      totalResponses: 12,
      totalTokens: 50_000,
      totalInputTokens: 48_000,
      totalOutputTokens: 2_000,
      totalCachedTokens: 0,
      totalThoughtsTokens: 0,
      totalInputTextTokens: 48_000,
      totalInputAudioTokens: 0,
      totalCachedTextTokens: 0,
      totalCachedAudioTokens: 0,
      totalOutputTextTokens: 500,
      totalOutputAudioTokens: 1_500,
      finalInputTokens: 4_000,
      finalCachedTokens: 0,
      finalCacheHitPct: 0,
    });
    expect(cachedCost).toBeDefined();
    expect(uncachedQwen).toBeDefined();
    expect(cachedCost!.runUsd).toBeGreaterThan(0);
    expect(uncachedQwen!.projected10MinUsd).toBeGreaterThan(cachedCost!.projected10MinUsd);

    // Dated OpenAI snapshot model IDs resolve to their exact pricing tiers.
    expect(
      estimateVoiceConductorCost('gpt-realtime-2025-08-28', {
        totalResponses: 1,
        totalTokens: 1_000,
        totalInputTokens: 900,
        totalOutputTokens: 100,
        totalCachedTokens: 0,
        totalThoughtsTokens: 0,
        totalInputTextTokens: 900,
        totalInputAudioTokens: 0,
        totalCachedTextTokens: 0,
        totalCachedAudioTokens: 0,
        totalOutputTextTokens: 100,
        totalOutputAudioTokens: 0,
        finalInputTokens: 900,
        finalCachedTokens: 0,
        finalCacheHitPct: 0,
      })?.pricingKey,
    ).toBe('openai-gpt-realtime-pro');
    expect(
      estimateVoiceConductorCost('gpt-realtime-mini-2025-12-15', {
        totalResponses: 1,
        totalTokens: 1_000,
        totalInputTokens: 900,
        totalOutputTokens: 100,
        totalCachedTokens: 0,
        totalThoughtsTokens: 0,
        totalInputTextTokens: 900,
        totalInputAudioTokens: 0,
        totalCachedTextTokens: 0,
        totalCachedAudioTokens: 0,
        totalOutputTextTokens: 100,
        totalOutputAudioTokens: 0,
        finalInputTokens: 900,
        finalCachedTokens: 0,
        finalCacheHitPct: 0,
      })?.pricingKey,
    ).toBe('openai-gpt-realtime-mini');
  });
});
