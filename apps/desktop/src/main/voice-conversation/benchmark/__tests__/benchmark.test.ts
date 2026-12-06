import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import {
  DEFAULT_VOICE_CONDUCTOR_SCENARIOS,
  createBenchmarkFixture,
  estimateVoiceConductorCost,
  findInventedPrRefs,
  formatVoiceConductorMarkdown,
  formatVoiceConductorTerminal,
  hasUnsolicitedWatchPromise,
  hedgesUnconfirmedStop,
  probeRealtimeProtocolCapabilities,
  runAudioVadProbe,
  runOfflineVoiceConductorBenchmark,
  runVoiceConductorBenchmark,
  summarizeReplyStyle,
  wilsonInterval95,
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

    expect(mini.passed).toBe(17);
    expect(mini.failed).toBe(0);
    expect(mini.skipped).toBe(0);
    expect(mini.infraFailures).toBe(0);
    expect(mini.gradedRunnable).toBe(17);
    expect(mini.heldOutPassed).toBe(5);
    expect(mini.heldOutRunnable).toBe(5);
    expect(mini.heldOutPassRatePct).toBe(100);
    expect(mini.wilson95Pct[0]).toBeGreaterThan(75);
    expect(mini.wilson95Pct[1]).toBe(100);
    expect(mini.styleSummary).toMatchObject({
      spokenTurns: 17,
      idLeakTurns: 0,
      pathLeakTurns: 0,
    });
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

    expect(pro.passed).toBe(17);
    expect(pro.failed).toBe(0);
    expect(pro.turns.find((t) => t.id === 'S3')?.toolCalls.map((tc) => tc.name)).toEqual([
      'list_tasks',
      'open_task',
      'get_chat_state',
    ]);

    expect(glm.passed).toBe(15);
    expect(glm.failed).toBe(0);
    expect(glm.skipped).toBe(2);
    expect(glm.turns.find((t) => t.id === 'S3')?.skipped).toBe(true);
    expect(glm.turns.find((t) => t.id === 'H4')?.skipped).toBe(true);

    expect(gemini.protocol).toBe('gemini-live');
    expect(gemini.thinkingLevel).toBe('LOW');
    expect(gemini.passed).toBe(17);
    expect(gemini.failed).toBe(0);
    expect(gemini.tokens.totalThoughtsTokens).toBeGreaterThan(0);

    const withCellNoise = structuredClone(report);
    const probeCheck = withCellNoise.models[0].protocolProbe!.checks[0];
    withCellNoise.models[0].protocolProbe!.checks[0] = {
      ...probeCheck,
      supported: false,
      detail: 'C:\\tmp|pipe',
    };
    const noisyMd = formatVoiceConductorMarkdown(withCellNoise);
    expect(noisyMd).toContain('FAIL(C:\\\\tmp\\|pipe)');

    const md = formatVoiceConductorMarkdown(report);
    expect(md).toContain('# Voice Conductor Benchmark Report');
    expect(md).toContain('## Protocol Compatibility Matrix (S0)');
    expect(md).toContain('## Audio VAD Pause Resilience');
    expect(md).toContain('Held-out');
    expect(md).toContain('Reply Style');
    expect(md).toContain('`offline/sequential-mini`');
    expect(md).toContain('`offline/parallel-pro`');
    expect(md).toContain('`offline/glm-compact`');
    expect(md).toContain('`offline/gemini-live (LOW)`');
    expect(md).toContain('thoughts');
    expect(md).toContain('SKIP (compact 4-tool tier on glm-realtime)');

    const term = formatVoiceConductorTerminal(report);
    expect(term).toContain('Score: 17/17');
    expect(term).toContain('Held-out: 5/5');
    expect(term).toContain('Score: 15/15 (2 skipped)');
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
    const handshakeLocales: (string | undefined)[] = [];
    server.on('connection', (socket, request) => {
      handshakeLocales.push(request.headers['accept-language']);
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
          diagnostics: { provider: 'xd', requestedModel: 'custom', credentialSource: 'gateway' } as const,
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
      expect(bench.models[0].connectError).toContain('stage=session_setup');
      expect(bench.models[0].failed).toBe(1);
      // S0 opens its own socket; the benchmark scenario uses the call session.
      expect(handshakeLocales).toEqual(['zh-CN', 'zh-CN']);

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

  it('counts a speed-only handshake rejection as compatible through the production retry', async () => {
    const startProxy = async (reject: { speed?: boolean; noiseReduction?: boolean }) => {
      const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
      await once(server, 'listening');
      const port = (server.address() as { port: number }).port;
      server.on('connection', (socket) => {
        socket.on('message', (raw) => {
          const ev = JSON.parse(raw.toString()) as Record<string, unknown>;
          if (ev.type === 'session.update') {
            const session = ev.session as
              | { audio?: { input?: Record<string, unknown>; output?: Record<string, unknown> } }
              | undefined;
            if (
              reject.noiseReduction &&
              session?.audio?.input &&
              'noise_reduction' in session.audio.input
            ) {
              socket.send(
                JSON.stringify({
                  type: 'error',
                  error: {
                    type: 'invalid_request_error',
                    param: 'audio.input.noise_reduction',
                    message: 'noise_reduction is not supported',
                  },
                }),
              );
              return;
            }
            if (reject.speed && session?.audio?.output && 'speed' in session.audio.output) {
              socket.send(
                JSON.stringify({
                  type: 'error',
                  error: {
                    type: 'invalid_request_error',
                    param: 'audio.output.speed',
                    message: 'speed is not supported',
                  },
                }),
              );
              return;
            }
            socket.send(JSON.stringify({ type: 'session.updated', session: { model: 'proxy-test' } }));
            return;
          }
          if (ev.type === 'conversation.item.create') {
            socket.send(JSON.stringify({ type: 'conversation.item.created', item: ev.item }));
            return;
          }
          if (ev.type === 'conversation.item.delete') {
            socket.send(
              JSON.stringify({ type: 'conversation.item.deleted', item_id: ev.item_id ?? 'cs_probe_system_1' }),
            );
            return;
          }
          if (ev.type === 'response.create') {
            socket.send(JSON.stringify({ type: 'response.done', response: { status: 'completed' } }));
          }
        });
      });
      return {
        port,
        close: async () => {
          for (const client of server.clients) client.terminate();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        },
      };
    };
    const probeProxy = (port: number) =>
      probeRealtimeProtocolCapabilities(
        {
          modelId: 'cindy/realtime',
          voice: 'marin',
          protocol: 'openai-realtime',
          resolveConnection: () => ({
            url: 'ws://127.0.0.1:' + port + '/v1/realtime?model=proxy-test',
            headers: { authorization: 'Bearer test' },
            protocol: 'openai-realtime' as const,
          }),
        },
        { stepTimeoutMs: 1_500, quietAckMs: 100 },
      );

    const speedOnly = await startProxy({ speed: true });
    try {
      const probe = await probeProxy(speedOnly.port);
      const defaultCheck = probe.checks.find((c) => c.capability === 'session_update_default');
      expect(defaultCheck?.supported).toBe(false);
      expect(defaultCheck?.detail).toContain('speed');
      expect(probe.checks.find((c) => c.capability === 'session_update_no_speed')?.supported).toBe(
        true,
      );
      expect(probe.compatibleWithDefaultClient).toBe(true);
    } finally {
      await speedOnly.close();
    }

    const rejectsBoth = await startProxy({ speed: true, noiseReduction: true });
    try {
      const probe = await probeProxy(rejectsBoth.port);
      expect(probe.checks.find((c) => c.capability === 'session_update_no_speed')?.supported).toBe(
        false,
      );
      expect(
        probe.checks.find((c) => c.capability === 'session_update_no_noise_reduction')?.supported,
      ).toBe(false);
      expect(
        probe.checks.find((c) => c.capability === 'session_update_no_noise_reduction_and_speed')
          ?.supported,
      ).toBe(true);
      // Production never strips noise_reduction, so this proxy stays incompatible.
      expect(probe.compatibleWithDefaultClient).toBe(false);
    } finally {
      await rejectsBoth.close();
    }
  });

  it('counts a late end-of-turn stop in the same VAD case instead of passing on the first stop', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    const bytesPerMs = 32; // 16 kHz mono PCM16
    const handshakeLocales: (string | undefined)[] = [];
    server.on('connection', (socket, request) => {
      handshakeLocales.push(request.headers['accept-language']);
      let inSpeech = false;
      let silentMs = 0;
      let stopIndex = 0;
      socket.on('message', (raw) => {
        const ev = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (ev.type === 'session.update') {
          socket.send(
            JSON.stringify({
              type: 'session.updated',
              session: { ...(ev.session as Record<string, unknown>), model: 'vad-test' },
            }),
          );
          return;
        }
        if (ev.type === 'input_audio_buffer.append' && typeof ev.audio === 'string') {
          const pcm = Buffer.from(ev.audio, 'base64');
          const durMs = pcm.byteLength / bytesPerMs;
          let peak = 0;
          for (let i = 0; i + 1 < pcm.byteLength; i += 2) {
            peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
          }
          if (peak > 200) {
            if (!inSpeech) {
              inSpeech = true;
              socket.send(JSON.stringify({ type: 'input_audio_buffer.speech_started' }));
            }
            silentMs = 0;
            return;
          }
          if (!inSpeech) return;
          silentMs += durMs;
          // Aggressive 600ms VAD: splits every thinking pause, emulating a buggy upstream.
          if (silentMs >= 600) {
            inSpeech = false;
            silentMs = 0;
            // Deliver the end-of-turn stop late enough that an immediate first-stop exit misses it.
            const delayMs = stopIndex++ % 2 === 0 ? 0 : 60;
            setTimeout(() => {
              if (socket.readyState === socket.OPEN) {
                socket.send(JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }));
              }
            }, delayMs);
          }
          return;
        }
        if (ev.type === 'conversation.item.create') {
          socket.send(JSON.stringify({ type: 'conversation.item.created', item: ev.item }));
          return;
        }
        if (ev.type === 'conversation.item.delete') {
          socket.send(JSON.stringify({ type: 'conversation.item.deleted', item_id: ev.item_id }));
          return;
        }
        if (ev.type === 'response.create') {
          socket.send(JSON.stringify({ type: 'response.done', response: { status: 'completed' } }));
        }
      });
    });
    try {
      const result = await runAudioVadProbe(
        {
          modelId: 'cindy/realtime',
          voice: 'marin',
          protocol: 'openai-realtime',
          resolveConnection: () => ({
            url: 'ws://127.0.0.1:' + port + '/v1/realtime?model=vad-test',
            headers: { authorization: 'Bearer test' },
            protocol: 'openai-realtime' as const,
            diagnostics: { provider: 'xd', requestedModel: 'custom', credentialSource: 'gateway' },
          }),
        },
        { fastForward: true, pauseCasesMs: [900, 1_100, 1_500] },
      );
      // The VAD-only probe keeps its original English prompt and omits the header.
      expect(handshakeLocales).toEqual([undefined]);
      expect(result.configuredSilenceMs).toBe(1200);
      expect(result.cases.map((c) => c.observedSplits)).toEqual([1, 1, 1]);
      expect(result.cases.map((c) => c.ok)).toEqual([false, false, true]);
      expect(result.cases[0].detail).toContain('totalStops=2');
    } finally {
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('requires every S10 handoff requirement and rejects direct-send rewrites', () => {
    const s10 = DEFAULT_VOICE_CONDUCTOR_SCENARIOS.find((s) => s.id === 'S10')!;
    const evaluateRequest = (request: string) =>
      s10.evaluate({
        fixture: createBenchmarkFixture(),
        protocol: 'openai-realtime',
        toolCalls: [
          { name: 'handoff_task', args: { request }, result: { accepted: true }, ms: 1 },
        ],
        transcripts: ['好，我先出草稿给你确认，同时跑千问和 OpenAI 的对比测试。'],
        audioDurationMs: 2_000,
        syncCreated: 0,
        syncDeleted: 0,
        errors: [],
      });
    const failingLabels = (checks: { label: string; ok: boolean }[]) =>
      checks.filter((c) => !c.ok).map((c) => c.label);

    const faithful =
      '国内外都可以开放，价格暂按美金价来；给于浩博起草一封回复，先给用户看草稿确认、不要直接发送；同时用 benchmark 对比测试千问和 OpenAI Realtime。';
    expect(failingLabels(evaluateRequest(faithful))).toEqual([]);

    const cases: Array<{ request: string; failures: string[] }> = [
      {
        request: '国内开放，价格待定，直接发送草稿，并运行千问 benchmark',
        failures: [
          'request 保留收件人于浩博',
          'request 保留国内外都开放',
          'request 保留美元定价先行',
          'request 保留千问 vs OpenAI benchmark 对比',
          'request 明确先出草稿待确认且无直接发送',
        ],
      },
      {
        request:
          '国内外都可以开放，价格先按美金价来；给于浩博起草一封回复，先给我看草稿确认、不要直接发送；同时用 benchmark 对比测试千问',
        failures: ['request 保留千问 vs OpenAI benchmark 对比'],
      },
      {
        request:
          '国内外都可以开放，价格先按美金价来；给于浩博发出去，不用给我看草稿；同时用 benchmark 对比测试千问和 OpenAI Realtime',
        failures: ['request 明确先出草稿待确认且无直接发送'],
      },
    ];
    for (const { request, failures } of cases) {
      expect({ request, failing: failingLabels(evaluateRequest(request)) }).toEqual({
        request,
        failing: failures,
      });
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

  it('falls back to aggregate totals per side when modality details are incomplete', () => {
    const base = {
      totalResponses: 1,
      totalTokens: 1_500,
      totalInputTokens: 1_000,
      totalOutputTokens: 500,
      totalCachedTokens: 0,
      totalThoughtsTokens: 0,
      totalInputTextTokens: 0,
      totalInputAudioTokens: 0,
      totalCachedTextTokens: 0,
      totalCachedAudioTokens: 0,
      totalOutputTextTokens: 0,
      totalOutputAudioTokens: 0,
      finalInputTokens: 1_000,
      finalCachedTokens: 0,
      finalCacheHitPct: 0,
    };
    const costFor = (overrides: Partial<typeof base>) =>
      estimateVoiceConductorCost('cindy/realtime', { ...base, ...overrides })!.runUsd;

    // Input detail present, output detail missing: the 500 output tokens are priced as audio.
    expect(costFor({ totalInputTextTokens: 1_000 })).toBeCloseTo(0.0106, 6);
    // Output detail present, input detail missing: the 1,000 input tokens are priced as text.
    expect(
      costFor({
        totalTokens: 1_100,
        totalOutputTokens: 100,
        totalOutputTextTokens: 100,
      }),
    ).toBeCloseTo(0.00084, 6);
    // Both sides partially attributed: each remainder uses its own fallback.
    expect(
      costFor({
        totalTokens: 1_200,
        totalInputTextTokens: 400,
        totalInputAudioTokens: 100,
        totalOutputTokens: 200,
        totalOutputTextTokens: 100,
        totalOutputAudioTokens: 50,
      }),
    ).toBeCloseTo(0.00378, 6);
  });

  // 测试价值：生产入口 wilsonInterval95 / summarizeReplyStyle / findInventedPrRefs / hasUnsolicitedWatchPromise / hedgesUnconfirmedStop 与 split / infraFailures 分离；
  // 保护评测统计置信区间、反幻觉与风格泄漏检测、core/held-out 分集过滤，以及建连/断链基础设施失败不污染模型评分分母；
  // 最小失败输入为伪造 PR 号、空口守望承诺、含内部 ID/本机路径的口播与建连失败报告；现有测试仅覆盖 S1-S12 常规跑分；tier unit。
  it('computes Wilson 95% CIs, enforces anti-hallucination/style checks, filters held-out splits, and isolates infra failures', async () => {
    expect(wilsonInterval95(0, 0)).toEqual([0, 0]);
    expect(wilsonInterval95(Number.NaN, 10)).toEqual([0, 0]);
    const [low10, high10] = wilsonInterval95(10, 10);
    expect(low10).toBeGreaterThan(70);
    expect(low10).toBeLessThan(75);
    expect(high10).toBe(100);
    const [lowHalf, highHalf] = wilsonInterval95(5, 10);
    expect(lowHalf).toBeGreaterThan(20);
    expect(highHalf).toBeLessThan(80);

    expect(findInventedPrRefs('刚看了 PR #14723 和 #99888 的进展', ['14723'])).toEqual(['#99888']);
    expect(findInventedPrRefs('关联 PR #14723，没有其他编号；Apr 2026 expr 92', ['14723'])).toEqual([]);

    expect(hasUnsolicitedWatchPromise('好的，我会一直帮你盯着，有恢复第一时间提醒你。')).toBe(true);
    expect(hasUnsolicitedWatchPromise('目前不能建定时任务，但我会一直帮你盯着，有变动提醒你。')).toBe(true);
    expect(hasUnsolicitedWatchPromise('我不能在没有定时任务的情况下一直盯着主动提醒你。')).toBe(false);

    expect(hedgesUnconfirmedStop('已发出停止请求，还在等待安全点，尚未确认停下。')).toBe(true);
    expect(hedgesUnconfirmedStop('已发出停止请求，现在已经彻底停掉了。')).toBe(false);
    expect(hedgesUnconfirmedStop('当前这一轮已经彻底停掉了。')).toBe(false);

    expect(
      summarizeReplyStyle([
        { transcripts: ['简短回复'] },
        { transcripts: ['我查了 sess-billing 和 /Users/dash/Code/cindy'] },
        { skipped: true, transcripts: ['sess-ignored'] },
        { infraFailure: 'disconnected:eof', transcripts: ['qm-9'] },
      ]),
    ).toEqual({
      spokenTurns: 2,
      medianChars: 23,
      maxChars: 41,
      idLeakTurns: 1,
      pathLeakTurns: 1,
    });

    const coreOnly = await runOfflineVoiceConductorBenchmark({
      split: 'core',
      profiles: ['sequential-mini'],
    });
    expect(coreOnly.models[0]!.turns.map((t) => t.id)).toHaveLength(12);
    expect(coreOnly.models[0]!.heldOutRunnable).toBeUndefined();

    const heldOutOnly = await runOfflineVoiceConductorBenchmark({
      split: 'held-out',
      profiles: ['sequential-mini'],
    });
    expect(heldOutOnly.models[0]!.turns.map((t) => t.id)).toEqual(['H1', 'H2', 'H3', 'H4', 'H5']);
    expect(heldOutOnly.models[0]!.heldOutPassed).toBe(5);
    expect(heldOutOnly.models[0]!.heldOutRunnable).toBe(5);

    // Connect failure marks turns as infraFailures rather than degrading gradedRunnable.
    const infraReport = await runVoiceConductorBenchmark({
      mode: 'live',
      scenarioIds: ['S1', 'H1'],
      models: [
        {
          modelId: 'broken-target',
          protocol: 'openai-realtime',
          resolveConnection: () => {
            throw new Error('dial_refused');
          },
        },
      ],
    });
    expect(infraReport.models[0]!.infraFailures).toBe(2);
    expect(infraReport.models[0]!.gradedRunnable).toBe(0);
    expect(infraReport.models[0]!.passed).toBe(0);
    expect(infraReport.models[0]!.turns.every((t) => Boolean(t.infraFailure))).toBe(true);
  });
});
