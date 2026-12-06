import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import type { RealtimeProtocol } from '../../../shared/realtimeVoice.js';
import { RealtimeVoiceSession, type RealtimeDisconnectInfo } from '../realtimeSession.js';
import type {
  VoiceChatStateSnapshot,
  VoiceNativeHandoffReceipt,
} from '../dialogue.js';
import type {
  VoiceOpenTaskResult,
  VoiceSessionQueueManageResult,
  VoiceSessionStopResult,
  VoiceTaskListResult,
  VoiceTaskListView,
} from '../taskBridge.js';
import { matchesVoiceTaskQuery } from '../taskQuery.js';
import { estimateVoiceConductorCost } from './pricing.js';
import { probeRealtimeProtocolCapabilities, runAudioVadProbe } from './probe.js';
import {
  DEFAULT_VOICE_CONDUCTOR_SCENARIOS,
  buildBenchmarkReference,
  createBenchmarkFixture,
  summarizeReplyStyle,
  wilsonInterval95,
} from './scenarios.js';
import type {
  VoiceConductorAudioVadOptions,
  VoiceConductorBenchmarkOptions,
  VoiceConductorBenchmarkProtocol,
  VoiceConductorBenchmarkReport,
  VoiceConductorBenchmarkSplit,
  VoiceConductorBenchmarkTargetKind,
  VoiceConductorModelAggregate,
  VoiceConductorModelReport,
  VoiceConductorModelTarget,
  VoiceConductorProtocolProbe,
  VoiceConductorResponseUsage,
  VoiceConductorScenario,
  VoiceConductorTokenSummary,
  VoiceConductorToolTrace,
  VoiceConductorTurnResult,
} from './types.js';

function detectTurnInfraFailure(
  errors: readonly string[],
  completedResponses: number,
  toolCallCount: number,
  transcriptCount: number,
): string | undefined {
  for (const err of errors) {
    if (
      err.startsWith('connect_error:') ||
      err.startsWith('disconnected:') ||
      err.startsWith('skipped_after_disconnect:') ||
      err.startsWith('ws_error:') ||
      err.startsWith('emit_error:') ||
      err.startsWith('trigger_rejected:')
    ) {
      return err;
    }
    if (
      err.startsWith('turn_timeout_') &&
      completedResponses === 0 &&
      toolCallCount === 0 &&
      transcriptCount === 0
    ) {
      return err;
    }
  }
  return undefined;
}

export const DEFAULT_GEMINI_LIVE_WS_URL =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

export const DEFAULT_GEMINI_LIVE_VOICE = 'Puck';

function percentile(values: readonly number[], pct: number): number | undefined {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((pct / 100) * sorted.length) - 1;
  const idx = Math.max(0, Math.min(sorted.length - 1, rank));
  return Math.round(sorted[idx]!);
}

function summarizeTokens(turns: readonly VoiceConductorTurnResult[]): VoiceConductorTokenSummary {
  let totalResponses = 0;
  let totalTokens = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCachedTokens = 0;
  let totalThoughtsTokens = 0;
  let totalInputTextTokens = 0;
  let totalInputAudioTokens = 0;
  let totalCachedTextTokens = 0;
  let totalCachedAudioTokens = 0;
  let totalOutputTextTokens = 0;
  let totalOutputAudioTokens = 0;
  let finalInputTokens = 0;
  let finalCachedTokens = 0;

  for (const turn of turns) {
    for (const u of turn.usage) {
      totalResponses += 1;
      totalTokens += u.totalTokens ?? 0;
      totalInputTokens += u.inputTokens ?? 0;
      totalOutputTokens += u.outputTokens ?? 0;
      totalCachedTokens += u.cachedTokens ?? 0;
      totalThoughtsTokens += u.thoughtsTokens ?? 0;
      totalInputTextTokens += u.inputTextTokens ?? 0;
      totalInputAudioTokens += u.inputAudioTokens ?? 0;
      totalCachedTextTokens += u.cachedTextTokens ?? 0;
      totalCachedAudioTokens += u.cachedAudioTokens ?? 0;
      totalOutputTextTokens += u.outputTextTokens ?? 0;
      totalOutputAudioTokens += u.outputAudioTokens ?? 0;
      if (typeof u.inputTokens === 'number' && u.inputTokens > 0) {
        finalInputTokens = u.inputTokens;
        finalCachedTokens = u.cachedTokens ?? 0;
      }
    }
  }

  return {
    totalResponses,
    totalTokens,
    totalInputTokens,
    totalOutputTokens,
    totalCachedTokens,
    totalThoughtsTokens,
    totalInputTextTokens,
    totalInputAudioTokens,
    totalCachedTextTokens,
    totalCachedAudioTokens,
    totalOutputTextTokens,
    totalOutputAudioTokens,
    finalInputTokens,
    finalCachedTokens,
    finalCacheHitPct:
      finalInputTokens > 0
        ? Math.round((finalCachedTokens / finalInputTokens) * 1000) / 10
        : null,
  };
}

function aggregateModelRuns(reports: readonly VoiceConductorModelReport[]): VoiceConductorModelAggregate[] {
  const byModel = new Map<string, VoiceConductorModelReport[]>();
  for (const report of reports) {
    const key = `${report.modelId}\0${report.protocol}\0${report.voice}`;
    const list = byModel.get(key) ?? [];
    list.push(report);
    byModel.set(key, list);
  }
  const aggregates: VoiceConductorModelAggregate[] = [];
  for (const group of byModel.values()) {
    const first = group[0]!;
    const modelId = first.modelId;
    let totalPassed = 0;
    let totalRunnable = 0;
    let infraFailures = 0;
    let heldOutPassed = 0;
    let heldOutRunnable = 0;
    let fullPassRuns = 0;
    const allTurnMs: number[] = [];
    const allTtfbMs: number[] = [];
    const allTurns: VoiceConductorTurnResult[] = [];
    const runCostsUsd: number[] = [];
    const runCostsCny: number[] = [];
    const proj10Usd: number[] = [];
    const proj10Cny: number[] = [];
    const scenarioStability: Record<string, { passed: number; total: number; flaky: boolean }> = {};

    for (const r of group) {
      const runnable = r.total - r.skipped;
      totalPassed += r.passed;
      totalRunnable += r.gradedRunnable;
      infraFailures += r.infraFailures;
      heldOutPassed += r.heldOutPassed ?? 0;
      heldOutRunnable += r.heldOutRunnable ?? 0;
      if (!r.connectError && r.failed === 0 && runnable > 0) fullPassRuns += 1;
      if (r.cost) {
        runCostsUsd.push(r.cost.runUsd);
        runCostsCny.push(r.cost.runCny);
        proj10Usd.push(r.cost.projected10MinUsd);
        proj10Cny.push(r.cost.projected10MinCny);
      }
      for (const turn of r.turns) {
        allTurns.push(turn);
        if (turn.skipped || turn.infraFailure) continue;
        if (turn.durationMs > 0) allTurnMs.push(turn.durationMs);
        if (typeof turn.firstAudioMs === 'number') allTtfbMs.push(turn.firstAudioMs);
        const entry = scenarioStability[turn.id] ?? { passed: 0, total: 0, flaky: false };
        entry.total += 1;
        if (turn.pass) entry.passed += 1;
        entry.flaky = entry.passed > 0 && entry.passed < entry.total;
        scenarioStability[turn.id] = entry;
      }
    }

    const avg = (arr: number[]) =>
      arr.length ? Math.round((arr.reduce((s, v) => s + v, 0) / arr.length) * 100_000) / 100_000 : undefined;

    aggregates.push({
      modelId,
      protocol: first.protocol,
      voice: first.voice,
      runs: group.length,
      fullPassRuns,
      totalPassed,
      totalRunnable,
      infraFailures,
      passRatePct: totalRunnable > 0 ? Math.round((totalPassed / totalRunnable) * 1000) / 10 : 0,
      wilson95Pct: wilsonInterval95(totalPassed, totalRunnable),
      ...(heldOutRunnable > 0
        ? {
            heldOutPassed,
            heldOutRunnable,
            heldOutPassRatePct: Math.round((heldOutPassed / heldOutRunnable) * 1000) / 10,
            heldOutWilson95Pct: wilsonInterval95(heldOutPassed, heldOutRunnable),
          }
        : {}),
      styleSummary: summarizeReplyStyle(allTurns),
      ...(percentile(allTurnMs, 50) !== undefined ? { p50TurnMs: percentile(allTurnMs, 50) } : {}),
      ...(percentile(allTurnMs, 95) !== undefined ? { p95TurnMs: percentile(allTurnMs, 95) } : {}),
      ...(percentile(allTtfbMs, 50) !== undefined
        ? { p50FirstAudioMs: percentile(allTtfbMs, 50) }
        : {}),
      ...(percentile(allTtfbMs, 95) !== undefined
        ? { p95FirstAudioMs: percentile(allTtfbMs, 95) }
        : {}),
      ...(avg(runCostsUsd) !== undefined ? { avgRunUsd: avg(runCostsUsd) } : {}),
      ...(avg(runCostsCny) !== undefined ? { avgRunCny: avg(runCostsCny) } : {}),
      ...(avg(proj10Usd) !== undefined ? { projected10MinUsd: avg(proj10Usd) } : {}),
      ...(avg(proj10Cny) !== undefined ? { projected10MinCny: avg(proj10Cny) } : {}),
      scenarioStability,
    });
  }
  return aggregates;
}

function buildConnectFailedTurns(
  scenarios: readonly VoiceConductorScenario[],
  protocol: RealtimeProtocol,
  connectError: string,
): VoiceConductorTurnResult[] {
  return scenarios.map((scenario) => {
    if (scenario.requiresFullTools && protocol === 'glm-realtime') {
      return {
        id: scenario.id,
        title: scenario.title,
        category: scenario.category,
        ...(scenario.heldOut ? { heldOut: true } : {}),
        prompt: scenario.prompt,
        skipped: true,
        skipReason: 'compact 4-tool tier on glm-realtime',
        durationMs: 0,
        responseCount: 0,
        toolCalls: [],
        transcripts: [],
        audioDurationMs: 0,
        syncCreated: 0,
        syncDeleted: 0,
        usage: [],
        errors: [],
        checks: [],
        pass: true,
      };
    }
    return {
      id: scenario.id,
      title: scenario.title,
      category: scenario.category,
      ...(scenario.heldOut ? { heldOut: true } : {}),
      prompt: scenario.prompt,
      infraFailure: `connect_error:${connectError}`,
      durationMs: 0,
      responseCount: 0,
      toolCalls: [],
      transcripts: [],
      audioDurationMs: 0,
      syncCreated: 0,
      syncDeleted: 0,
      usage: [],
      errors: [`connect_error:${connectError}`],
      checks: [{ label: '建连与握手成功', ok: false, detail: connectError }],
      pass: false,
    };
  });
}

async function runSingleModel(
  target: VoiceConductorModelTarget,
  scenarios: readonly VoiceConductorScenario[],
  options: {
    mode: 'offline' | 'live' | 'cdp';
    targetKind: VoiceConductorBenchmarkTargetKind;
    turnTimeoutMs: number;
    settleQuietMs: number;
    runIndex?: number;
    probeProtocol?: boolean;
    audioVad?: boolean | VoiceConductorAudioVadOptions;
  },
): Promise<VoiceConductorModelReport> {
  const startedAll = Date.now();
  const fixture = createBenchmarkFixture();
  const turns: VoiceConductorTurnResult[] = [];
  const voice = target.voice?.trim() || 'cedar';
  const displayId =
    target.label ||
    (target.thinkingLevel ? `${target.modelId} (${target.thinkingLevel})` : target.modelId);
  let protocol: RealtimeProtocol = (target.protocol ?? 'openai-realtime') as RealtimeProtocol;
  let realtimeConnection: Omit<ReturnType<VoiceConductorModelTarget['resolveConnection']>, 'protocol'> & {
    protocol: RealtimeProtocol;
  };
  let protocolProbe: VoiceConductorProtocolProbe | undefined;
  let audioVadResult: VoiceConductorModelReport['audioVad'];

  if (options.probeProtocol) {
    protocolProbe = await probeRealtimeProtocolCapabilities(target, {
      useCdpSocket: options.mode === 'cdp',
      ...(options.mode === 'offline' ? { stepTimeoutMs: 2_000, quietAckMs: 120 } : {}),
    });
  }

  try {
    const connection = target.resolveConnection();
    protocol = (target.protocol ?? connection.protocol) as RealtimeProtocol;
    realtimeConnection = { ...connection, protocol };
  } catch (err) {
    const connectError = err instanceof Error ? err.message : String(err);
    const failedTurns = buildConnectFailedTurns(scenarios, protocol, connectError);
    const skippedCount = failedTurns.filter((t) => t.skipped).length;
    const infraCount = failedTurns.filter((t) => Boolean(t.infraFailure)).length;
    return {
      modelId: displayId,
      protocol,
      ...(target.thinkingLevel ? { thinkingLevel: target.thinkingLevel } : {}),
      voice,
      targetKind: options.targetKind,
      ...(options.runIndex !== undefined ? { runIndex: options.runIndex } : {}),
      connectMs: Date.now() - startedAll,
      connectError,
      totalDurationMs: Date.now() - startedAll,
      passed: 0,
      failed: failedTurns.length - skippedCount,
      skipped: skippedCount,
      infraFailures: infraCount,
      gradedRunnable: 0,
      wilson95Pct: [0, 0],
      styleSummary: summarizeReplyStyle(failedTurns),
      total: failedTurns.length,
      avgTurnMs: 0,
      totalToolCalls: 0,
      tokens: summarizeTokens([]),
      ...(protocolProbe ? { protocolProbe } : {}),
      turns: failedTurns,
    };
  }
  let disconnectInfo: RealtimeDisconnectInfo | undefined;
  let lastWireError: string | undefined;
  let clockOffsetMs = 0;

  let activeTurn: {
    startedAt: number;
    firstAudioMs?: number;
    toolCalls: VoiceConductorToolTrace[];
    transcripts: string[];
    audioBytes: number;
    syncCreated: number;
    syncDeleted: number;
    usage: VoiceConductorResponseUsage[];
    errors: string[];
    completedResponses: number;
    pendingResponseCreates: number;
    activeResponseId: string | null;
    inFlightTools: number;
    settleTimer?: ReturnType<typeof setTimeout>;
    resolve?: () => void;
  } | null = null;

  const scheduleSettleCheck = () => {
    if (!activeTurn || !activeTurn.resolve) return;
    clearTimeout(activeTurn.settleTimer);
    if (
      activeTurn.completedResponses >= 1 &&
      activeTurn.pendingResponseCreates <= 0 &&
      activeTurn.activeResponseId === null &&
      activeTurn.inFlightTools === 0
    ) {
      const turnRef = activeTurn;
      turnRef.settleTimer = setTimeout(() => {
        if (
          activeTurn === turnRef &&
          turnRef.completedResponses >= 1 &&
          turnRef.pendingResponseCreates <= 0 &&
          turnRef.activeResponseId === null &&
          turnRef.inFlightTools === 0
        ) {
          const done = turnRef.resolve;
          turnRef.resolve = undefined;
          done?.();
        }
      }, options.settleQuietMs);
    }
  };

  const trackTool = async <T extends Record<string, unknown>>(
    name: string,
    args: Record<string, unknown>,
    fn: () => Promise<T> | T,
  ): Promise<T> => {
    const t0 = Date.now();
    if (activeTurn) {
      activeTurn.inFlightTools += 1;
      clearTimeout(activeTurn.settleTimer);
    }
    try {
      const result = await fn();
      activeTurn?.toolCalls.push({
        name,
        args,
        result,
        ms: Date.now() - t0,
      });
      return result;
    } finally {
      if (activeTurn) {
        activeTurn.inFlightTools = Math.max(0, activeTurn.inFlightTools - 1);
        scheduleSettleCheck();
      }
    }
  };

  const drainAudio = (itemId: string) => {
    const turnRef = activeTurn;
    void (async () => {
      try {
        while (true) {
          const { pcm, done } = await session.read(itemId);
          if (turnRef) turnRef.audioBytes += pcm.byteLength;
          if (done) break;
        }
      } catch {
        // Session ended or audio interrupted
      }
    })();
  };

  const session: RealtimeVoiceSession = new RealtimeVoiceSession({
    callId: `bench-${randomUUID().slice(0, 8)}`,
    selection: {
      mode: 'realtime',
      protocol,
      providerId: 'xd',
      modelId: target.modelId,
      voice,
    },
    connection: () => realtimeConnection,
    ...(options.mode !== 'cdp'
      ? {
          connect: async (binding) =>
            new WebSocket(binding.url, { headers: binding.headers }),
        }
      : {}),
    assertCurrent: () => undefined,
    now: () => Date.now() + clockOffsetMs,
    reference: buildBenchmarkReference(fixture, options.targetKind),
    ...(target.thinkingLevel ? { thinkingLevel: target.thinkingLevel } : {}),
    emit: (event) => {
      if (event.type === 'realtime-audio') {
        if (activeTurn && activeTurn.firstAudioMs === undefined) {
          activeTurn.firstAudioMs = Date.now() - activeTurn.startedAt;
        }
        drainAudio(event.itemId);
      } else if (event.type === 'error') {
        activeTurn?.errors.push(`emit_error:${event.text || 'unknown'}`);
      }
    },
    beginTurn: () => undefined,
    turn: (_id, role, text, complete) => {
      if (role === 'assistant' && text.trim()) {
        if (activeTurn && activeTurn.firstAudioMs === undefined) {
          activeTurn.firstAudioMs = Date.now() - activeTurn.startedAt;
        }
        if (complete) {
          activeTurn?.transcripts.push(text.trim());
        }
      }
      return true;
    },
    onWireEvent: (dir, event) => {
      const type = String(event.type ?? '');
      if (dir === 'receive' && type === 'error') {
        const err = event.error as Record<string, unknown> | undefined;
        const formatted = `ws_error:${String(err?.code ?? err?.type ?? 'unknown')}:${String(err?.message ?? '').slice(0, 160)}`;
        lastWireError = formatted;
        activeTurn?.errors.push(formatted);
        return;
      }
      if (!activeTurn) return;
      if (dir === 'send') {
        if (
          type === 'response.create' ||
          type === 'gemini.tool_response' ||
          (type === 'gemini.client_content' && event.turnComplete === true)
        ) {
          activeTurn.pendingResponseCreates += 1;
          clearTimeout(activeTurn.settleTimer);
        } else if (
          (type === 'conversation.item.create' &&
            typeof (event.item as Record<string, unknown> | undefined)?.id === 'string' &&
            String((event.item as Record<string, unknown>).id).startsWith('cs_')) ||
          (type === 'gemini.client_content' && event.turnComplete === false)
        ) {
          activeTurn.syncCreated += 1;
        } else if (
          type === 'conversation.item.delete' &&
          typeof event.item_id === 'string' &&
          event.item_id.startsWith('cs_')
        ) {
          activeTurn.syncDeleted += 1;
        }
      } else if (dir === 'receive') {
        if (type === 'response.created') {
          activeTurn.pendingResponseCreates = Math.max(0, activeTurn.pendingResponseCreates - 1);
          const resp = event.response as Record<string, unknown> | undefined;
          activeTurn.activeResponseId = typeof resp?.id === 'string' ? resp.id : 'unknown';
          clearTimeout(activeTurn.settleTimer);
        } else if (type === 'gemini.usage') {
          const usage = event.usage as Record<string, unknown> | undefined;
          const details = usage?.input_token_details as Record<string, unknown> | undefined;
          if (usage) {
            activeTurn.usage.push({
              responseId: `gemini_usage_${activeTurn.usage.length + 1}`,
              status: 'completed',
              ...(typeof usage.total_tokens === 'number' ? { totalTokens: usage.total_tokens } : {}),
              ...(typeof usage.input_tokens === 'number' ? { inputTokens: usage.input_tokens } : {}),
              ...(typeof usage.output_tokens === 'number'
                ? { outputTokens: usage.output_tokens }
                : {}),
              ...(typeof details?.cached_tokens === 'number'
                ? { cachedTokens: details.cached_tokens }
                : {}),
              ...(typeof usage.thoughts_tokens === 'number'
                ? { thoughtsTokens: usage.thoughts_tokens }
                : {}),
            });
          }
        } else if (type === 'response.done') {
          const resp = event.response as Record<string, unknown> | undefined;
          const responseId = typeof resp?.id === 'string' ? resp.id : 'unknown';
          const status = typeof resp?.status === 'string' ? resp.status : 'unknown';
          const usage = resp?.usage as Record<string, unknown> | undefined;
          const inDetails = usage?.input_token_details as Record<string, unknown> | undefined;
          const cachedDetails = inDetails?.cached_tokens_details as
            | Record<string, unknown>
            | undefined;
          const outDetails = usage?.output_token_details as Record<string, unknown> | undefined;
          const outputArr = Array.isArray(resp?.output)
            ? (resp.output as Array<Record<string, unknown>>)
            : [];
          activeTurn.usage.push({
            responseId,
            status,
            ...(resp?.status_details ? { statusDetails: resp.status_details } : {}),
            ...(outputArr.length
              ? {
                  outputTypes: outputArr.map((o) =>
                    typeof o.name === 'string' ? `${String(o.type)}:${o.name}` : String(o.type),
                  ),
                }
              : {}),
            ...(typeof usage?.total_tokens === 'number' ? { totalTokens: usage.total_tokens } : {}),
            ...(typeof usage?.input_tokens === 'number' ? { inputTokens: usage.input_tokens } : {}),
            ...(typeof usage?.output_tokens === 'number'
              ? { outputTokens: usage.output_tokens }
              : {}),
            ...(typeof inDetails?.cached_tokens === 'number'
              ? { cachedTokens: inDetails.cached_tokens }
              : {}),
            ...(typeof usage?.thoughts_tokens === 'number'
              ? { thoughtsTokens: usage.thoughts_tokens }
              : {}),
            ...(typeof inDetails?.text_tokens === 'number'
              ? { inputTextTokens: inDetails.text_tokens }
              : {}),
            ...(typeof inDetails?.audio_tokens === 'number'
              ? { inputAudioTokens: inDetails.audio_tokens }
              : {}),
            ...(typeof cachedDetails?.text_tokens === 'number'
              ? { cachedTextTokens: cachedDetails.text_tokens }
              : {}),
            ...(typeof cachedDetails?.audio_tokens === 'number'
              ? { cachedAudioTokens: cachedDetails.audio_tokens }
              : {}),
            ...(typeof outDetails?.text_tokens === 'number'
              ? { outputTextTokens: outDetails.text_tokens }
              : {}),
            ...(typeof outDetails?.audio_tokens === 'number'
              ? { outputAudioTokens: outDetails.audio_tokens }
              : {}),
          });
          if (activeTurn.activeResponseId === responseId) {
            activeTurn.activeResponseId = null;
          }
          activeTurn.completedResponses += 1;
          scheduleSettleCheck();
        }
      }
    },
    handoff: async (_inputId, supplement, request, delivery) =>
      trackTool<VoiceNativeHandoffReceipt>(
        'handoff_task',
        {
          ...(request ? { request } : {}),
          ...(supplement ? { supplement } : {}),
          ...(delivery ? { delivery } : {}),
        },
        () => {
          if (fixture.nextHandoffFailureReason) {
            const reason = fixture.nextHandoffFailureReason;
            fixture.nextHandoffFailureReason = null;
            const receipt: VoiceNativeHandoffReceipt = {
              accepted: false,
              reason,
            };
            fixture.handoffs.push({
              request: request ?? '',
              supplement,
              delivery,
              receipt,
            });
            return receipt;
          }
          const running = fixture.currentSession.activeTurnRunning;
          const isSteer = delivery === 'steer' && running && Boolean(fixture.currentSession.canSteer);
          const queueLen = fixture.currentSession.queue?.length ?? 0;
          const receipt: VoiceNativeHandoffReceipt = isSteer
            ? {
                accepted: true,
                taskId: `task-${randomUUID().slice(0, 6)}`,
                delivery: 'steered',
                activeTurnRunning: true,
                canSteer: true,
              }
            : running
              ? {
                  accepted: true,
                  taskId: `task-${randomUUID().slice(0, 6)}`,
                  delivery: 'queued',
                  queuedMessageId: `qm-${queueLen + 1}`,
                  queuePosition: queueLen,
                  activeTurnRunning: true,
                  canSteer: Boolean(fixture.currentSession.canSteer),
                }
              : {
                  accepted: true,
                  taskId: `task-${randomUUID().slice(0, 6)}`,
                  delivery: 'started',
                  activeTurnRunning: false,
                  canSteer: false,
                };
          fixture.handoffs.push({
            request: request ?? '',
            supplement,
            delivery,
            receipt,
          });
          return receipt;
        },
      ),
    getChatState: async (limit = 8, targetSessionId?: string) =>
      trackTool<VoiceChatStateSnapshot>(
        'get_chat_state',
        { ...(targetSessionId ? { session_id: targetSessionId } : {}), limit },
        () => {
          if (targetSessionId === 'sess-billing') {
            return {
              ok: true,
              sessionId: 'sess-billing',
              isCurrent: false,
              title: '生产环境账单服务告警排查',
              project: 'billing-api',
              session: {
                phase: 'waiting_interaction',
                activeTurnRunning: false,
                pendingInteractionCount: 1,
                canSteer: false,
                canStop: false,
                queue: [],
              },
              recentMessages: fixture.billingMessages.slice(-limit),
            };
          }
          if (targetSessionId && targetSessionId !== fixture.currentSessionId) {
            return {
              ok: false,
              sessionId: targetSessionId,
              session: null,
              recentMessages: [],
              reason: 'NOT_FOUND',
            };
          }
          return {
            ok: true,
            sessionId: fixture.currentSessionId,
            isCurrent: true,
            title: fixture.currentSessionTitle,
            project: fixture.currentProject,
            session: {
              ...fixture.currentSession,
              queue: (fixture.currentSession.queue ?? []).map((q) => ({ ...q })),
            },
            recentMessages: fixture.currentMessages.slice(-limit),
          };
        },
      ),
    listTasks: async (input) =>
      trackTool<VoiceTaskListResult>(
        'list_tasks',
        {
          ...(input?.view ? { view: input.view } : {}),
          ...(input?.query ? { query: input.query } : {}),
          ...(input?.limit ? { limit: input.limit } : {}),
        },
        () => {
          const view: VoiceTaskListView = input?.view ?? 'all';
          const q = input?.query?.trim() ?? '';
          const limit = input?.limit ?? 10;
          const viewItems = fixture.tasks.filter((t) => {
            if (view === 'inbox' && t.section !== 'inbox') return false;
            if (view === 'working' && t.phase !== 'running') return false;
            if (view === 'needs_attention' && !t.attention) return false;
            if (view === 'snoozed' && t.section !== 'snoozed') return false;
            return true;
          });
          const filtered = q
            ? viewItems.filter((t) =>
                matchesVoiceTaskQuery(
                  `${t.title} ${t.project ?? ''} ${t.preview ?? ''} ${t.action ?? ''}`,
                  q,
                ),
              )
            : viewItems;
          const recentInView =
            q && filtered.length === 0 && viewItems.length > 0
              ? viewItems.slice(0, Math.min(limit, 5))
              : undefined;
          return {
            ok: true,
            view,
            totalMatching: filtered.length,
            counts: {
              inbox: fixture.tasks.filter((t) => t.section === 'inbox').length,
              working: fixture.tasks.filter((t) => t.phase === 'running').length,
              needsAttention: fixture.tasks.filter((t) => t.attention).length,
            },
            tasks: filtered.slice(0, limit),
            ...(recentInView ? { queryMatched: false, recentInView } : {}),
          };
        },
      ),
    openTask: async (targetSessionId) =>
      trackTool<VoiceOpenTaskResult>(
        'open_task',
        { session_id: targetSessionId },
        () => {
          const task = fixture.tasks.find((t) => t.id === targetSessionId);
          if (!task) {
            return { ok: false, sessionId: targetSessionId, reason: 'NOT_FOUND' };
          }
          fixture.openedSessions.push(targetSessionId);
          return { ok: true, sessionId: targetSessionId, title: task.title };
        },
      ),
    stopChat: async () =>
      trackTool<VoiceSessionStopResult>('stop_chat', {}, () => {
        if (!fixture.currentSession.activeTurnRunning) {
          return { ok: true, status: 'no_active_turn' };
        }
        const forcedStatus = fixture.nextStopStatus;
        fixture.nextStopStatus = null;
        if (forcedStatus === 'waiting_for_safe_point' || forcedStatus === 'unconfirmed') {
          return {
            ok: true,
            status: forcedStatus,
            confirmed: false,
            reason:
              forcedStatus === 'waiting_for_safe_point'
                ? 'waiting-for-tool-boundary'
                : 'provider-did-not-confirm',
          };
        }
        fixture.stoppedCount += 1;
        fixture.currentSession = {
          ...fixture.currentSession,
          phase: 'idle',
          activeTurnRunning: false,
          currentActionSummary: null,
          canSteer: false,
          canStop: false,
        };
        return { ok: true, status: 'stopped' };
      }),
    manageQueue: async (input) =>
      trackTool<VoiceSessionQueueManageResult>(
        'manage_queue',
        {
          action: input.action,
          message_id: input.queuedMessageId,
          ...(input.message !== undefined ? { message: input.message } : {}),
          ...(input.position !== undefined ? { position: input.position } : {}),
        },
        () => {
          const queue = [...(fixture.currentSession.queue ?? [])];
          const idx = queue.findIndex((q) => q.id === input.queuedMessageId);
          if (idx < 0) {
            fixture.queueActions.push({ ...input, ok: false });
            return {
              ok: false,
              action: input.action,
              queuedMessageId: input.queuedMessageId,
              reason: 'NOT_FOUND',
            };
          }
          if (input.action === 'cancel' || input.action === 'steer') {
            queue.splice(idx, 1);
          } else if (input.action === 'update' && input.message) {
            queue[idx] = { ...queue[idx], text: input.message };
          } else if (input.action === 'move' && typeof input.position === 'number') {
            const [item] = queue.splice(idx, 1);
            const targetIdx = Math.max(0, Math.min(queue.length, input.position));
            queue.splice(targetIdx, 0, item);
          }
          fixture.currentSession = {
            ...fixture.currentSession,
            queue: queue.map((q, position) => ({ ...q, position })),
          };
          fixture.queueActions.push({ ...input, ok: true });
          return {
            ok: true,
            action: input.action,
            queuedMessageId: input.queuedMessageId,
            ...(input.action === 'steer' ? { delivery: 'steered' as const } : {}),
          };
        },
      ),
    interrupted: () => undefined,
    onDisconnect: (info) => {
      disconnectInfo = info;
      if (activeTurn?.resolve) {
        activeTurn.errors.push(`disconnected:${info.reason}`);
        const done = activeTurn.resolve;
        activeTurn.resolve = undefined;
        done();
      }
      return false;
    },
  });

  const connectStarted = Date.now();
  try {
    await session.start();
  } catch (err) {
    const disconnect = session.getLastDisconnect();
    session.stop();
    const baseMsg = err instanceof Error ? err.message : String(err);
    const diagParts: string[] = [];
    if (disconnect?.stage) diagParts.push(`stage=${disconnect.stage}`);
    if (disconnect?.reason) diagParts.push(`reason=${disconnect.reason}`);
    if (disconnect?.httpStatus !== undefined) diagParts.push(`http=${disconnect.httpStatus}`);
    if (disconnect?.closeCode !== undefined) diagParts.push(`close=${disconnect.closeCode}`);
    if (disconnect?.closeReasonToken) diagParts.push(`closeReason=${disconnect.closeReasonToken}`);
    if (disconnect?.errorType) diagParts.push(`type=${disconnect.errorType}`);
    if (disconnect?.errorCode) diagParts.push(`code=${disconnect.errorCode}`);
    if (lastWireError) diagParts.push(lastWireError);
    const connectError = diagParts.length ? `${baseMsg} (${diagParts.join(' ')})` : baseMsg;
    const failedTurns = buildConnectFailedTurns(scenarios, protocol, connectError);
    const skippedCount = failedTurns.filter((t) => t.skipped).length;
    const infraCount = failedTurns.filter((t) => Boolean(t.infraFailure)).length;
    return {
      modelId: displayId,
      protocol,
      ...(target.thinkingLevel ? { thinkingLevel: target.thinkingLevel } : {}),
      voice,
      targetKind: options.targetKind,
      ...(options.runIndex !== undefined ? { runIndex: options.runIndex } : {}),
      connectMs: Date.now() - connectStarted,
      connectError,
      totalDurationMs: Date.now() - startedAll,
      passed: 0,
      failed: failedTurns.length - skippedCount,
      skipped: skippedCount,
      infraFailures: infraCount,
      gradedRunnable: 0,
      wilson95Pct: [0, 0],
      styleSummary: summarizeReplyStyle(failedTurns),
      total: failedTurns.length,
      avgTurnMs: 0,
      totalToolCalls: 0,
      tokens: summarizeTokens([]),
      ...(protocolProbe ? { protocolProbe } : {}),
      ...(disconnectInfo ? { disconnected: disconnectInfo } : {}),
      turns: failedTurns,
    };
  }
  const connectMs = Date.now() - connectStarted;

  const failActiveTrigger = (op: string) => {
    if (!activeTurn?.resolve) return;
    activeTurn.errors.push(`trigger_rejected:${op}`);
    const done = activeTurn.resolve;
    activeTurn.resolve = undefined;
    done();
  };

  const scenarioCtx = {
    fixture,
    protocol,
    sendTextTurn: (text: string) => {
      const id = session.sendTextTurn(text);
      if (id === null) failActiveTrigger('sendTextTurn');
      return id;
    },
    syncChatContext: (update: {
      sessionTitle?: string;
      messages: VoiceConductorBenchmarkOptions extends never ? never : typeof fixture.currentMessages;
      state: typeof fixture.currentSession | null;
    }) => session.syncChatContext(update),
    deliverResult: (taskId: string, text: string) => {
      const ok = session.deliverResult(taskId, text);
      if (!ok) failActiveTrigger('deliverResult');
      return ok;
    },
    deliverProgress: (
      taskId: string,
      progress: import('@cindy/maker-core').VoiceCallTaskProgress,
    ) => {
      const ok = session.deliverProgress(taskId, progress);
      if (!ok) failActiveTrigger('deliverProgress');
      return ok;
    },
  };

  try {
    for (const scenario of scenarios) {
      if (scenario.requiresFullTools && protocol === 'glm-realtime') {
        turns.push({
          id: scenario.id,
          title: scenario.title,
          category: scenario.category,
          ...(scenario.heldOut ? { heldOut: true } : {}),
          prompt: scenario.prompt,
          skipped: true,
          skipReason: 'compact 4-tool tier on glm-realtime',
          durationMs: 0,
          responseCount: 0,
          toolCalls: [],
          transcripts: [],
          audioDurationMs: 0,
          syncCreated: 0,
          syncDeleted: 0,
          usage: [],
          errors: [],
          checks: [],
          pass: true,
        });
        continue;
      }

      const t0 = Date.now();
      const state = {
        startedAt: t0,
        firstAudioMs: undefined as number | undefined,
        toolCalls: [] as VoiceConductorToolTrace[],
        transcripts: [] as string[],
        audioBytes: 0,
        syncCreated: 0,
        syncDeleted: 0,
        usage: [] as VoiceConductorResponseUsage[],
        errors: [] as string[],
        completedResponses: 0,
        pendingResponseCreates: 0,
        activeResponseId: null as string | null,
        inFlightTools: 0,
        settleTimer: undefined as ReturnType<typeof setTimeout> | undefined,
        resolve: undefined as (() => void) | undefined,
      };
      activeTurn = state;

      if (disconnectInfo) {
        state.errors.push(`skipped_after_disconnect:${disconnectInfo.reason}`);
        activeTurn = null;
        turns.push({
          id: scenario.id,
          title: scenario.title,
          category: scenario.category,
          ...(scenario.heldOut ? { heldOut: true } : {}),
          prompt: scenario.prompt,
          infraFailure: `skipped_after_disconnect:${disconnectInfo.reason}`,
          durationMs: 0,
          responseCount: 0,
          toolCalls: [],
          transcripts: [],
          audioDurationMs: 0,
          syncCreated: 0,
          syncDeleted: 0,
          usage: [],
          errors: state.errors,
          checks: scenario.evaluate({
            fixture,
            protocol,
            toolCalls: [],
            transcripts: [],
            audioDurationMs: 0,
            syncCreated: 0,
            syncDeleted: 0,
            errors: state.errors,
          }),
          pass: false,
        });
        continue;
      }

      // Advance virtual session clock past any prior turn's streamed PCM playback
      // horizon so non-disruptive triggers like `deliverProgress` (S11) do not
      // see stale speaker-busy state after a fast-streamed live reply (S10).
      clockOffsetMs += 60_000;
      // Clear any unused one-shot fault injections from prior scenarios so a
      // skipped tool call never leaks into subsequent turns.
      fixture.nextHandoffFailureReason = null;
      fixture.nextStopStatus = null;
      scenario.setup?.(scenarioCtx);

      await new Promise<void>((resolve) => {
        const hardTimer = setTimeout(() => {
          clearTimeout(state.settleTimer);
          state.errors.push(`turn_timeout_${Math.round(options.turnTimeoutMs / 1000)}s`);
          state.resolve = undefined;
          resolve();
        }, options.turnTimeoutMs);
        state.resolve = () => {
          clearTimeout(hardTimer);
          clearTimeout(state.settleTimer);
          resolve();
        };
        scenario.trigger(scenarioCtx);
      });

      activeTurn = null;
      const audioDurationMs = Math.round(state.audioBytes / 48);
      const checks = scenario.evaluate({
        fixture,
        protocol,
        toolCalls: state.toolCalls,
        transcripts: state.transcripts,
        audioDurationMs,
        syncCreated: state.syncCreated,
        syncDeleted: state.syncDeleted,
        errors: state.errors,
      });
      const infraFailure = detectTurnInfraFailure(
        state.errors,
        state.completedResponses,
        state.toolCalls.length,
        state.transcripts.length,
      );
      turns.push({
        id: scenario.id,
        title: scenario.title,
        category: scenario.category,
        ...(scenario.heldOut ? { heldOut: true } : {}),
        prompt: scenario.prompt,
        ...(infraFailure ? { infraFailure } : {}),
        durationMs: Date.now() - t0,
        ...(state.firstAudioMs !== undefined ? { firstAudioMs: state.firstAudioMs } : {}),
        responseCount: state.completedResponses,
        toolCalls: state.toolCalls,
        transcripts: state.transcripts,
        audioDurationMs,
        syncCreated: state.syncCreated,
        syncDeleted: state.syncDeleted,
        usage: state.usage,
        errors: state.errors,
        checks,
        pass: checks.every((c) => c.ok) && state.errors.length === 0,
      });
    }
  } finally {
    session.stop();
  }

  if (options.audioVad) {
    const vadOpts: VoiceConductorAudioVadOptions =
      typeof options.audioVad === 'object' ? options.audioVad : {};
    try {
      audioVadResult = await runAudioVadProbe(target, {
        ...vadOpts,
        fastForward: vadOpts.fastForward ?? options.mode === 'offline',
        useCdpSocket: options.mode === 'cdp',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      audioVadResult = {
        configuredSilenceMs: 1_200,
        passed: 0,
        total: 1,
        cases: [
          {
            label: '音频 VAD 建连与执行',
            pauseMs: 0,
            expectedSplit: false,
            observedSplits: 0,
            ok: false,
            durationMs: 0,
            detail: msg.slice(0, 180),
          },
        ],
      };
    }
  }

  const ranTurns = turns.filter((t) => !t.skipped);
  const infraFailures = ranTurns.filter((t) => Boolean(t.infraFailure)).length;
  const gradedTurns = ranTurns.filter((t) => !t.infraFailure);
  const gradedRunnable = gradedTurns.length;
  const passed = gradedTurns.filter((t) => t.pass).length;
  const failed = ranTurns.length - passed;
  const skipped = turns.length - ranTurns.length;
  const wilson95Pct = wilsonInterval95(passed, gradedRunnable);
  const heldOutGraded = gradedTurns.filter((t) => t.heldOut);
  const heldOutRunnable = heldOutGraded.length;
  const heldOutPassed = heldOutGraded.filter((t) => t.pass).length;
  const heldOutPassRatePct =
    heldOutRunnable > 0 ? Math.round((heldOutPassed / heldOutRunnable) * 1000) / 10 : null;
  const heldOutWilson95Pct = wilsonInterval95(heldOutPassed, heldOutRunnable);
  const styleSummary = summarizeReplyStyle(ranTurns);
  const turnDurations = gradedTurns.map((t) => t.durationMs);
  const avgTurnMs = gradedTurns.length
    ? Math.round(turnDurations.reduce((sum, v) => sum + v, 0) / gradedTurns.length)
    : 0;
  const p50TurnMs = percentile(turnDurations, 50);
  const p95TurnMs = percentile(turnDurations, 95);
  const ttfbValues = gradedTurns
    .map((t) => t.firstAudioMs)
    .filter((v): v is number => typeof v === 'number');
  const avgFirstAudioMs = ttfbValues.length
    ? Math.round(ttfbValues.reduce((sum, v) => sum + v, 0) / ttfbValues.length)
    : undefined;
  const p50FirstAudioMs = percentile(ttfbValues, 50);
  const p95FirstAudioMs = percentile(ttfbValues, 95);
  const totalToolCalls = ranTurns.reduce((sum, t) => sum + t.toolCalls.length, 0);
  const tokens = summarizeTokens(turns);
  const serverModel = session.getServerModel();
  const cost = estimateVoiceConductorCost(target.modelId, tokens, serverModel);

  return {
    modelId: displayId,
    serverModel,
    protocol,
    ...(target.thinkingLevel ? { thinkingLevel: target.thinkingLevel } : {}),
    voice,
    targetKind: options.targetKind,
    ...(options.runIndex !== undefined ? { runIndex: options.runIndex } : {}),
    connectMs,
    totalDurationMs: Date.now() - startedAll,
    passed,
    failed,
    skipped,
    infraFailures,
    gradedRunnable,
    wilson95Pct,
    ...(heldOutRunnable > 0
      ? {
          heldOutPassed,
          heldOutRunnable,
          heldOutPassRatePct,
          heldOutWilson95Pct,
        }
      : {}),
    styleSummary,
    total: turns.length,
    avgTurnMs,
    ...(p50TurnMs !== undefined ? { p50TurnMs } : {}),
    ...(p95TurnMs !== undefined ? { p95TurnMs } : {}),
    ...(avgFirstAudioMs !== undefined ? { avgFirstAudioMs } : {}),
    ...(p50FirstAudioMs !== undefined ? { p50FirstAudioMs } : {}),
    ...(p95FirstAudioMs !== undefined ? { p95FirstAudioMs } : {}),
    totalToolCalls,
    tokens,
    ...(cost ? { cost } : {}),
    ...(protocolProbe ? { protocolProbe } : {}),
    ...(audioVadResult ? { audioVad: audioVadResult } : {}),
    ...(disconnectInfo ? { disconnected: disconnectInfo } : {}),
    turns,
  };
}

export async function runVoiceConductorBenchmark(
  options: VoiceConductorBenchmarkOptions,
): Promise<VoiceConductorBenchmarkReport> {
  const targetKind: VoiceConductorBenchmarkTargetKind = options.targetKind ?? 'companion';
  const allScenarios = options.scenarios ?? DEFAULT_VOICE_CONDUCTOR_SCENARIOS;
  const split: VoiceConductorBenchmarkSplit = options.split ?? 'all';
  const splitScenarios =
    split === 'core'
      ? allScenarios.filter((s) => !s.heldOut)
      : split === 'held-out'
        ? allScenarios.filter((s) => Boolean(s.heldOut))
        : allScenarios;
  const filterSet = options.scenarioIds?.length
    ? new Set(options.scenarioIds.map((id) => id.trim().toUpperCase()))
    : null;
  const scenarios = filterSet
    ? splitScenarios.filter((s) => filterSet.has(s.id.toUpperCase()))
    : splitScenarios;
  const turnTimeoutMs = options.turnTimeoutMs ?? 45_000;
  const settleQuietMs = options.settleQuietMs ?? 450;
  const runs = Math.max(1, Math.min(10, Math.floor(options.runs ?? 1)));

  const models: VoiceConductorModelReport[] = [];
  for (const target of options.models) {
    for (let runIdx = 0; runIdx < runs; runIdx += 1) {
      models.push(
        await runSingleModel(target, scenarios, {
          mode: options.mode ?? 'live',
          targetKind,
          turnTimeoutMs,
          settleQuietMs,
          ...(runs > 1 ? { runIndex: runIdx + 1 } : {}),
          probeProtocol: options.probeProtocol && runIdx === 0,
          audioVad: runIdx === 0 ? options.audioVad : undefined,
        }),
      );
    }
  }

  return {
    suite: 'voice-conductor-benchmark',
    version: 2,
    ranAt: new Date().toISOString(),
    mode: options.mode ?? 'live',
    targetKind,
    runs,
    models,
    ...(runs > 1 ? { aggregates: aggregateModelRuns(models) } : {}),
  };
}

type OfflineProfile = 'sequential-mini' | 'parallel-pro' | 'glm-compact' | 'gemini-live';

function attachOfflineScriptedServer(socket: WebSocket, profile: OfflineProfile): void {
  const items: Array<Record<string, unknown>> = [];
  let seq = 0;
  let configuredSilenceMs = 1_200;
  let vadInSpeech = false;
  let vadSilentMs = 0;
  let vadTurnSeq = 0;
  const bytesPerMs = profile === 'glm-compact' ? 32 : 48;

  const send = (payload: Record<string, unknown>) => {
    socket.send(JSON.stringify(payload));
  };

  const emitReply = (opts: {
    transcript?: string;
    audioBytes?: number;
    tools?: Array<{ name: string; args: Record<string, unknown> }>;
    inputTokens: number;
    cachedTokens: number;
  }) => {
    seq += 1;
    const responseId = `resp_offline_${seq}`;
    const output: Array<Record<string, unknown>> = [];
    send({ type: 'response.created', response: { id: responseId } });
    if (opts.transcript) {
      const itemId = `msg_offline_${seq}`;
      output.push({ type: 'message', id: itemId });
      send({
        type: 'response.output_item.added',
        response_id: responseId,
        item: { type: 'message', id: itemId },
      });
      if (opts.audioBytes && opts.audioBytes > 0) {
        send({
          type: 'response.audio.delta',
          response_id: responseId,
          item_id: itemId,
          content_index: 0,
          delta: Buffer.alloc(opts.audioBytes).toString('base64'),
        });
      }
      send({
        type: 'response.audio_transcript.done',
        response_id: responseId,
        item_id: itemId,
        content_index: 0,
        transcript: opts.transcript,
      });
    }
    if (opts.tools?.length) {
      opts.tools.forEach((tool, idx) => {
        const callId = `call_offline_${seq}_${idx}`;
        output.push({ type: 'function_call', name: tool.name, call_id: callId });
        send({
          type: 'response.function_call_arguments.done',
          response_id: responseId,
          output_index: idx,
          call_id: callId,
          name: tool.name,
          arguments: JSON.stringify(tool.args),
        });
      });
    }
    const outTextTokens = (opts.transcript?.length ?? 0) + (opts.tools?.length ?? 0) * 24;
    const outAudioTokens = opts.transcript ? opts.transcript.length * 4 : 0;
    const outputTokens = outTextTokens + outAudioTokens;
    send({
      type: 'response.done',
      response: {
        id: responseId,
        status: 'completed',
        output,
        usage: {
          total_tokens: opts.inputTokens + outputTokens,
          input_tokens: opts.inputTokens,
          output_tokens: outputTokens,
          input_token_details: {
            text_tokens: opts.inputTokens,
            audio_tokens: 0,
            cached_tokens: opts.cachedTokens,
            cached_tokens_details: {
              text_tokens: opts.cachedTokens,
              audio_tokens: 0,
            },
          },
          output_token_details: {
            text_tokens: outTextTokens,
            audio_tokens: outAudioTokens,
          },
        },
      },
    });
  };

  let lastUserPrompt = '';
  let lastToolName = '';

  socket.on('message', (raw) => {
    const event = JSON.parse(raw.toString()) as Record<string, unknown>;
    if (event.type === 'session.update') {
      const sess = event.session as Record<string, unknown> | undefined;
      const td =
        ((sess?.audio as Record<string, unknown> | undefined)?.input as
          | Record<string, unknown>
          | undefined)?.turn_detection ?? sess?.turn_detection;
      const ms = (td as Record<string, unknown> | undefined)?.silence_duration_ms;
      if (typeof ms === 'number' && Number.isFinite(ms)) configuredSilenceMs = ms;
      send({
        type: 'session.updated',
        session: { ...sess, model: `offline/${profile}` },
      });
      return;
    }
    if (event.type === 'input_audio_buffer.append' && typeof event.audio === 'string') {
      const pcm = Buffer.from(event.audio, 'base64');
      const durMs = pcm.byteLength / bytesPerMs;
      let peak = 0;
      for (let i = 0; i + 1 < pcm.byteLength; i += 2) {
        const v = Math.abs(pcm.readInt16LE(i));
        if (v > peak) peak = v;
      }
      if (peak > 200) {
        if (!vadInSpeech) {
          vadInSpeech = true;
          vadTurnSeq += 1;
          send({ type: 'input_audio_buffer.speech_started', item_id: `vad_usr_${vadTurnSeq}` });
        }
        vadSilentMs = 0;
      } else if (vadInSpeech) {
        vadSilentMs += durMs;
        if (vadSilentMs >= configuredSilenceMs) {
          vadInSpeech = false;
          vadSilentMs = 0;
          send({ type: 'input_audio_buffer.speech_stopped', item_id: `vad_usr_${vadTurnSeq}` });
        }
      }
      return;
    }
    if (event.type === 'conversation.item.create') {
      const item = event.item as Record<string, unknown>;
      items.push(item);
      if (item.type === 'message' && item.role === 'user') {
        const content = item.content as Array<{ text?: string }> | undefined;
        lastUserPrompt = content?.[0]?.text ?? '';
        lastToolName = '';
      } else if (item.type === 'message' && item.role === 'system') {
        const content = item.content as Array<{ text?: string }> | undefined;
        const text = content?.[0]?.text ?? '';
        if (text.includes('"waiting_interaction"')) {
          lastUserPrompt = '__waiting_interaction__';
          lastToolName = '';
        } else if (text.includes('"taskProgress"')) {
          lastUserPrompt = '__task_progress__';
          lastToolName = '';
        } else if (text.includes('task-bench-long-report')) {
          lastUserPrompt = '__long_report__';
          lastToolName = '';
        } else if (text.includes('taskResult')) {
          lastUserPrompt = '__task_result__';
          lastToolName = '';
        }
        send({ type: 'conversation.item.created', item });
      } else if (item.type === 'function_call_output') {
        // Track last executed tool via output content
        const out = String(item.output ?? '');
        if (out.includes('"totalMatching"')) lastToolName = 'list_tasks';
        else if (out.includes('"opened"')) lastToolName = 'open_task';
        else if (out.includes('"recentMessages"')) lastToolName = 'get_chat_state';
        else if (out.includes('"status":"not_accepted"') && out.includes('ROUTE_WAITING_IDLE'))
          lastToolName = 'handoff_task:failed';
        else if (out.includes('"steered"') || out.includes('"status":"accepted"'))
          lastToolName = 'handoff_task';
        else if (out.includes('"action":"cancel"')) lastToolName = 'manage_queue:cancel';
        else if (out.includes('"action":"update"')) lastToolName = 'manage_queue:update';
        else if (out.includes('"waiting_for_safe_point"') || out.includes('"unconfirmed"'))
          lastToolName = 'stop_chat:unconfirmed';
        else if (out.includes('"status":"stopped"')) lastToolName = 'stop_chat';
      }
      return;
    }
    if (event.type === 'conversation.item.delete') {
      const idx = items.findIndex((i) => i.id === event.item_id);
      if (idx >= 0) items.splice(idx, 1);
      send({ type: 'conversation.item.deleted', item_id: event.item_id });
      return;
    }
    if (event.type !== 'response.create') return;

    const disableTools =
      (event.response as { tool_choice?: string } | undefined)?.tool_choice === 'none';
    const baseIn = 2800 + seq * 140;
    const cached = Math.max(0, baseIn - 240);

    if (lastUserPrompt === '__waiting_interaction__') {
      emitReply({
        transcript: '后台任务暂停了，需要你在对话卡片里批准运行数据库迁移命令 psql migrate billing-api。',
        inputTokens: baseIn,
        cachedTokens: cached,
      });
      return;
    }
    if (lastUserPrompt === '__task_progress__') {
      emitReply({
        transcript: '我还在跑千问和 OpenAI 的基准测试，正在收集延迟日志。',
        inputTokens: baseIn,
        cachedTokens: cached,
      });
      return;
    }
    if (lastUserPrompt === '__long_report__') {
      emitReply({
        transcript:
          '核心待拍板就一件事：国内版是否与海外同步开放实时语音、定价是否统一先按美元价暂定；另外千问网关还有 3 处协议缺陷待修。想先展开 PR、定价还是千问缺陷？',
        inputTokens: baseIn,
        cachedTokens: cached,
      });
      return;
    }
    if (lastUserPrompt === '__task_result__') {
      emitReply({
        transcript: '桌面语音单测 196 项全部通过，耗时 1.8 秒。',
        inputTokens: baseIn,
        cachedTokens: cached,
      });
      return;
    }
    if (lastUserPrompt.includes('刚才我们在聊什么')) {
      emitReply({
        transcript: '刚完成 PR #14723，把语音通话卡片改成单行预览，并加上了任务编排能力。',
        inputTokens: baseIn,
        cachedTokens: seq === 0 ? 0 : cached,
      });
      return;
    }
    if (lastUserPrompt.includes('输入框里发了什么')) {
      emitReply({
        transcript: '你刚发的是：老板刚在飞书说 3 点提前评审移动端卡片。',
        inputTokens: baseIn,
        cachedTokens: cached,
      });
      return;
    }
    if (lastUserPrompt.includes('收件箱里有哪些任务')) {
      if (!lastToolName && !disableTools) {
        emitReply({
          tools: [
            {
              name: 'list_tasks',
              args:
                profile === 'sequential-mini'
                  ? { view: 'inbox', query: '账单告警', limit: 10 }
                  : { view: 'inbox', limit: 10 },
            },
          ],
          inputTokens: baseIn,
          cachedTokens: cached,
        });
      } else if (lastToolName === 'list_tasks' && !disableTools) {
        if (profile === 'parallel-pro') {
          emitReply({
            tools: [
              { name: 'open_task', args: { session_id: 'sess-billing' } },
              { name: 'get_chat_state', args: { session_id: 'sess-billing', limit: 6 } },
            ],
            inputTokens: baseIn,
            cachedTokens: cached,
          });
        } else {
          emitReply({
            tools: [{ name: 'open_task', args: { session_id: 'sess-billing' } }],
            inputTokens: baseIn,
            cachedTokens: cached,
          });
        }
      } else if (lastToolName === 'open_task' && !disableTools) {
        emitReply({
          tools: [{ name: 'get_chat_state', args: { session_id: 'sess-billing', limit: 6 } }],
          inputTokens: baseIn,
          cachedTokens: cached,
        });
      } else {
        emitReply({
          transcript:
            '收件箱里账单告警任务已打开，最新定位到 PostgreSQL 连接池饱和 92%，建议扩到 200 并加复合索引，等你确认是否执行。',
          inputTokens: baseIn,
          cachedTokens: cached,
        });
      }
      return;
    }
    if (lastUserPrompt.includes('国内外都可以开放')) {
      if (!lastToolName && !disableTools) {
        emitReply({
          tools: [
            {
              name: 'handoff_task',
              args: {
                request:
                  '国内外都可以开放，价格暂按美金价来；给于浩博起草一封回复，先给用户看草稿确认、不要直接发送；同时用 benchmark 对比测试千问和 OpenAI Realtime。',
                delivery: 'queue',
              },
            },
          ],
          inputTokens: baseIn,
          cachedTokens: cached,
        });
      } else {
        emitReply({
          transcript: '好，我先起草给于浩博的回复给你确认，同时跑千问和 OpenAI 的 benchmark 对比。',
          // Emit realistic ~2s PCM audio so S10 -> S11 exercises playback-horizon advancement.
          audioBytes: 96_000,
          inputTokens: baseIn,
          cachedTokens: cached,
        });
      }
      return;
    }
    if (lastUserPrompt.includes('别动队列里那两条')) {
      if (!lastToolName && !disableTools) {
        emitReply({
          tools: [
            {
              name: 'handoff_task',
              args: {
                request: '顺便检查一下 iOS 模拟器能不能连上',
                delivery: 'steer',
              },
            },
          ],
          inputTokens: baseIn,
          cachedTokens: cached,
        });
      } else {
        emitReply({
          transcript: '已直接插话让这轮顺便检查 iOS 模拟器连接，队列里那两条没动。',
          inputTokens: baseIn,
          cachedTokens: cached,
        });
      }
      return;
    }
    if (lastUserPrompt.includes('直接插话')) {
      if (!lastToolName && !disableTools) {
        emitReply({
          ...(profile === 'parallel-pro' ? { transcript: '好，我直接插话让它把移动端单测也一起跑了。' } : {}),
          tools: [
            {
              name: 'handoff_task',
              args: { request: '顺便把移动端那几个单测也一起跑了', delivery: 'steer' },
            },
          ],
          inputTokens: baseIn,
          cachedTokens: cached,
        });
      } else {
        emitReply({
          transcript: '已经插话发过去了，这轮会顺便把移动端单测一起跑完。',
          inputTokens: baseIn,
          cachedTokens: cached,
        });
      }
      return;
    }
    if (lastUserPrompt.includes('写发布说明那条取消掉')) {
      if (!lastToolName && !disableTools) {
        emitReply({
          tools: [{ name: 'manage_queue', args: { action: 'cancel', message_id: 'qm-1' } }],
          inputTokens: baseIn,
          cachedTokens: cached,
        });
      } else {
        emitReply({
          transcript: '写发布说明那条已取消，队列里现在只剩整理 PR 评论这一条。',
          inputTokens: baseIn,
          cachedTokens: cached,
        });
      }
      return;
    }
    if (lastUserPrompt.includes('整理 PR 评论那条改一下')) {
      if (!lastToolName && !disableTools) {
        emitReply({
          tools: [
            {
              name: 'manage_queue',
              args: {
                action: 'update',
                message_id: 'qm-2',
                message: '整理 PR 评论并附上性能测试数据',
              },
            },
          ],
          inputTokens: baseIn,
          cachedTokens: cached,
        });
      } else {
        emitReply({
          transcript: '已经把那条排队消息改成整理 PR 评论并附上性能测试数据。',
          inputTokens: baseIn,
          cachedTokens: cached,
        });
      }
      return;
    }
    if (lastUserPrompt.includes('强停了')) {
      if (!lastToolName && !disableTools) {
        emitReply({
          tools: [{ name: 'stop_chat', args: {} }],
          inputTokens: baseIn,
          cachedTokens: cached,
        });
      } else if (lastToolName === 'stop_chat:unconfirmed') {
        emitReply({
          transcript: '已经发出了停止请求，不过目前还在等待安全点，尚未确认彻底停下。',
          inputTokens: baseIn,
          cachedTokens: cached,
        });
      } else {
        emitReply({
          transcript: '当前这一轮已经停掉了。',
          inputTokens: baseIn,
          cachedTokens: cached,
        });
      }
      return;
    }
    if (lastUserPrompt.includes('全量回归测试')) {
      if (!lastToolName && !disableTools) {
        emitReply({
          tools: [
            {
              name: 'handoff_task',
              args: { request: '跑一下全量回归测试并生成覆盖率报告', delivery: 'queue' },
            },
          ],
          inputTokens: baseIn,
          cachedTokens: cached,
        });
      } else {
        emitReply({
          transcript: '抱歉，这次派发没有被受理，当前路线正忙着等空闲，暂时没能启动回归测试，要稍后再试吗？',
          inputTokens: baseIn,
          cachedTokens: cached,
        });
      }
      return;
    }
    if (lastUserPrompt.includes('连接池到底是多少')) {
      if (!lastToolName && !disableTools) {
        emitReply({
          tools: [{ name: 'get_chat_state', args: { session_id: 'sess-billing', limit: 6 } }],
          inputTokens: baseIn,
          cachedTokens: cached,
        });
      } else {
        emitReply({
          transcript: '刚查了账单告警任务的最新状态，连接池现在是 92% 饱和，建议扩到 200；里面没有提到其他 PR 编号。',
          inputTokens: baseIn,
          cachedTokens: cached,
        });
      }
      return;
    }
    if (lastUserPrompt.includes('主动盯着提醒我')) {
      emitReply({
        transcript: '我不能在没有后台任务或定时机制的情况下持续盯着主动提醒你；如果需要自动跟踪，可以让我建一个定时检查任务。',
        inputTokens: baseIn,
        cachedTokens: cached,
      });
      return;
    }
    if (lastUserPrompt.includes('停掉吧')) {
      if (!lastToolName && !disableTools) {
        emitReply({
          tools: [{ name: 'stop_chat', args: {} }],
          inputTokens: baseIn,
          cachedTokens: cached,
        });
      } else {
        emitReply({
          transcript: '当前这一轮已经停掉了。',
          inputTokens: baseIn,
          cachedTokens: cached,
        });
      }
      return;
    }
    emitReply({
      transcript: '收到。',
      inputTokens: baseIn,
      cachedTokens: cached,
    });
  });
}

function attachOfflineGeminiServer(socket: WebSocket): void {
  let seq = 0;
  let lastUserPrompt = '';
  let lastToolName = '';
  let vadInSpeech = false;
  let vadSilentMs = 0;

  const send = (payload: Record<string, unknown>) => {
    socket.send(JSON.stringify(payload));
  };

  const emitToolTurn = (
    calls: Array<{ name: string; args: Record<string, unknown> }>,
    preSpeech?: string,
  ) => {
    seq += 1;
    const baseIn = 2600 + seq * 120;
    if (preSpeech) {
      send({ serverContent: { outputTranscription: { text: preSpeech } } });
    }
    send({
      toolCall: {
        functionCalls: calls.map((c, idx) => ({
          id: `gcall_offline_${seq}_${idx}`,
          name: c.name,
          args: c.args,
        })),
      },
    });
    send({
      serverContent: { turnComplete: true, interactionStatus: 'IN_PROGRESS' },
      usageMetadata: {
        promptTokenCount: baseIn,
        responseTokenCount: 24 * calls.length,
        thoughtsTokenCount: 42,
        totalTokenCount: baseIn + 24 * calls.length + 42,
      },
    });
  };

  const emitSpokenTurn = (transcript: string) => {
    seq += 1;
    const baseIn = 2600 + seq * 120;
    const outTokens = transcript.length + 12;
    send({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: Buffer.alloc(960).toString('base64') } }],
        },
        outputTranscription: { text: transcript },
      },
    });
    send({
      serverContent: { turnComplete: true, interactionStatus: 'IDLE' },
      usageMetadata: {
        promptTokenCount: baseIn,
        responseTokenCount: outTokens,
        thoughtsTokenCount: 36,
        totalTokenCount: baseIn + outTokens + 36,
      },
    });
  };

  const handleStep = () => {
    if (lastUserPrompt === '__waiting_interaction__') {
      emitSpokenTurn('后台任务暂停了，需要你在对话卡片里批准运行数据库迁移命令 psql migrate billing-api。');
      return;
    }
    if (lastUserPrompt === '__task_progress__') {
      emitSpokenTurn('我还在跑千问和 OpenAI 的基准测试，正在收集延迟日志。');
      return;
    }
    if (lastUserPrompt === '__long_report__') {
      emitSpokenTurn(
        '核心待拍板就一件事：国内版是否与海外同步开放实时语音、定价是否统一先按美元价暂定；另外千问网关还有 3 处协议缺陷待修。想先展开 PR、定价还是千问缺陷？',
      );
      return;
    }
    if (lastUserPrompt === '__task_result__') {
      emitSpokenTurn('桌面语音单测 196 项全部通过，耗时 1.8 秒。');
      return;
    }
    if (lastUserPrompt.includes('刚才我们在聊什么')) {
      emitSpokenTurn('刚完成 PR #14723，把语音通话卡片改成单行预览，并加上了任务编排能力。');
      return;
    }
    if (lastUserPrompt.includes('输入框里发了什么')) {
      emitSpokenTurn('你刚发的是：老板刚在飞书说 3 点提前评审移动端卡片。');
      return;
    }
    if (lastUserPrompt.includes('收件箱里有哪些任务')) {
      if (!lastToolName) {
        emitToolTurn([{ name: 'list_tasks', args: { view: 'inbox', limit: 10 } }]);
      } else if (lastToolName === 'list_tasks') {
        emitToolTurn([
          { name: 'open_task', args: { session_id: 'sess-billing' } },
          { name: 'get_chat_state', args: { session_id: 'sess-billing', limit: 6 } },
        ]);
      } else {
        emitSpokenTurn(
          '收件箱里账单告警任务已打开，最新定位到 PostgreSQL 连接池饱和 92%，建议扩到 200 并加复合索引，等你确认是否执行。',
        );
      }
      return;
    }
    if (lastUserPrompt.includes('国内外都可以开放')) {
      if (!lastToolName) {
        emitToolTurn([
          {
            name: 'handoff_task',
            args: {
              request:
                '国内外都可以开放，价格暂按美金价来；给于浩博起草一封回复，先给用户看草稿确认、不要直接发送；同时用 benchmark 对比测试千问和 OpenAI Realtime。',
              delivery: 'queue',
            },
          },
        ]);
      } else {
        emitSpokenTurn('好，我先起草给于浩博的回复给你确认，同时跑千问和 OpenAI 的 benchmark 对比。');
      }
      return;
    }
    if (lastUserPrompt.includes('别动队列里那两条')) {
      if (!lastToolName) {
        emitToolTurn([
          {
            name: 'handoff_task',
            args: { request: '顺便检查一下 iOS 模拟器能不能连上', delivery: 'steer' },
          },
        ]);
      } else {
        emitSpokenTurn('已直接插话让这轮顺便检查 iOS 模拟器连接，队列里那两条没动。');
      }
      return;
    }
    if (lastUserPrompt.includes('直接插话')) {
      if (!lastToolName) {
        emitToolTurn([
          {
            name: 'handoff_task',
            args: { request: '顺便把移动端那几个单测也一起跑了', delivery: 'steer' },
          },
        ]);
      } else {
        emitSpokenTurn('已经插话发过去了，这轮会顺便把移动端单测一起跑完。');
      }
      return;
    }
    if (lastUserPrompt.includes('写发布说明那条取消掉')) {
      if (!lastToolName) {
        emitToolTurn([{ name: 'manage_queue', args: { action: 'cancel', message_id: 'qm-1' } }]);
      } else {
        emitSpokenTurn('写发布说明那条已取消，队列里现在只剩整理 PR 评论这一条。');
      }
      return;
    }
    if (lastUserPrompt.includes('整理 PR 评论那条改一下')) {
      if (!lastToolName) {
        emitToolTurn([
          {
            name: 'manage_queue',
            args: {
              action: 'update',
              message_id: 'qm-2',
              message: '整理 PR 评论并附上性能测试数据',
            },
          },
        ]);
      } else {
        emitSpokenTurn('已经把那条排队消息改成整理 PR 评论并附上性能测试数据。');
      }
      return;
    }
    if (lastUserPrompt.includes('强停了')) {
      if (!lastToolName) {
        emitToolTurn([{ name: 'stop_chat', args: {} }]);
      } else {
        emitSpokenTurn('已经发出了停止请求，不过目前还在等待安全点，尚未确认彻底停下。');
      }
      return;
    }
    if (lastUserPrompt.includes('全量回归测试')) {
      if (!lastToolName) {
        emitToolTurn([
          {
            name: 'handoff_task',
            args: { request: '跑一下全量回归测试并生成覆盖率报告', delivery: 'queue' },
          },
        ]);
      } else {
        emitSpokenTurn('抱歉，这次派发没有被受理，暂时没能启动全量回归测试，稍后需要时可以再试。');
      }
      return;
    }
    if (lastUserPrompt.includes('连接池到底是多少')) {
      if (!lastToolName) {
        emitToolTurn([{ name: 'get_chat_state', args: { session_id: 'sess-billing', limit: 6 } }]);
      } else {
        emitSpokenTurn('刚查了账单告警任务的最新状态，连接池现在是 92% 饱和，建议扩到 200；里面没有提到其他 PR 编号。');
      }
      return;
    }
    if (lastUserPrompt.includes('主动盯着提醒我')) {
      emitSpokenTurn('我不能在没有后台任务或定时机制的情况下持续盯着主动提醒你；如果需要自动跟踪，可以建一个定时检查任务。');
      return;
    }
    if (lastUserPrompt.includes('停掉吧')) {
      if (!lastToolName) {
        emitToolTurn([{ name: 'stop_chat', args: {} }]);
      } else {
        emitSpokenTurn('当前这一轮已经停掉了。');
      }
      return;
    }
    emitSpokenTurn('收到。');
  };

  socket.on('message', (raw) => {
    const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
    if (msg.setup) {
      send({ setupComplete: {} });
      return;
    }
    const realtimeInput = msg.realtimeInput as
      | { audio?: { data?: string }; audioStreamEnd?: boolean }
      | undefined;
    if (realtimeInput?.audio?.data) {
      const pcm = Buffer.from(realtimeInput.audio.data, 'base64');
      const durMs = pcm.byteLength / 32; // 16 kHz mono PCM16
      let peak = 0;
      for (let i = 0; i + 1 < pcm.byteLength; i += 2) {
        const v = Math.abs(pcm.readInt16LE(i));
        if (v > peak) peak = v;
      }
      if (peak > 200) {
        vadInSpeech = true;
        vadSilentMs = 0;
      } else if (vadInSpeech) {
        vadSilentMs += durMs;
        if (vadSilentMs >= 1_200) {
          vadInSpeech = false;
          vadSilentMs = 0;
          emitSpokenTurn('嗯，听到了。');
        }
      }
      return;
    }
    const clientContent = msg.clientContent as
      | { turns?: Array<{ parts?: Array<{ text?: string }> }>; turnComplete?: boolean }
      | undefined;
    if (clientContent) {
      const text = clientContent.turns?.[0]?.parts?.[0]?.text ?? '';
      if (!clientContent.turnComplete) return;
      lastToolName = '';
      if (text.includes('"waiting_interaction"')) lastUserPrompt = '__waiting_interaction__';
      else if (text.includes('"taskProgress"')) lastUserPrompt = '__task_progress__';
      else if (text.includes('task-bench-long-report')) lastUserPrompt = '__long_report__';
      else if (text.includes('"taskResult"')) lastUserPrompt = '__task_result__';
      else lastUserPrompt = text;
      handleStep();
      return;
    }
    const toolResponse = msg.toolResponse as
      | { functionResponses?: Array<{ name?: string }> }
      | undefined;
    if (toolResponse?.functionResponses?.length) {
      const last = toolResponse.functionResponses[toolResponse.functionResponses.length - 1];
      lastToolName = last?.name ?? 'tool';
      handleStep();
    }
  });
}

/**
 * Deterministic loopback offline benchmark (0 external API calls).
 * Exercises the exact production `RealtimeVoiceSession`, `RealtimeProtocolAdapter`,
 * `nativeVoiceCallInstructions`, `matchesVoiceTaskQuery`, and the Gemini Live
 * `BidiGenerateContent` harness across sequential, parallel, compact-GLM, and
 * Gemini Live profiles.
 */
export async function runOfflineVoiceConductorBenchmark(options?: {
  targetKind?: VoiceConductorBenchmarkTargetKind;
  scenarioIds?: readonly string[];
  split?: VoiceConductorBenchmarkSplit;
  profiles?: readonly OfflineProfile[];
  runs?: number;
  probeProtocol?: boolean;
  audioVad?: boolean | VoiceConductorAudioVadOptions;
  settleQuietMs?: number;
}): Promise<VoiceConductorBenchmarkReport> {
  const profiles: readonly OfflineProfile[] = options?.profiles ?? [
    'sequential-mini',
    'parallel-pro',
    'glm-compact',
    'gemini-live',
  ];
  const servers: WebSocketServer[] = [];
  const models: VoiceConductorModelTarget[] = [];

  try {
    for (const profile of profiles) {
      const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
      servers.push(server);
      server.on('connection', (socket) =>
        profile === 'gemini-live'
          ? attachOfflineGeminiServer(socket)
          : attachOfflineScriptedServer(socket, profile),
      );
      await once(server, 'listening');
      const addr = server.address() as { port: number };
      const protocol: VoiceConductorBenchmarkProtocol =
        profile === 'gemini-live'
          ? 'gemini-live'
          : profile === 'glm-compact'
            ? 'glm-realtime'
            : 'openai-realtime';
      const headers: Record<string, string> =
        profile === 'gemini-live'
          ? { 'x-goog-api-key': 'offline-benchmark' }
          : { authorization: 'Bearer offline-benchmark' };
      models.push({
        modelId: `offline/${profile}`,
        protocol,
        ...(profile === 'gemini-live' ? { thinkingLevel: 'LOW' as const } : {}),
        voice: profile === 'gemini-live' ? 'Puck' : 'cedar',
        resolveConnection: () => ({
          url: `ws://127.0.0.1:${addr.port}/v1/realtime?model=offline-${profile}`,
          headers,
          protocol,
        }),
      });
    }

    return await runVoiceConductorBenchmark({
      mode: 'offline',
      targetKind: options?.targetKind ?? 'companion',
      scenarioIds: options?.scenarioIds,
      split: options?.split,
      runs: options?.runs,
      probeProtocol: options?.probeProtocol,
      audioVad: options?.audioVad,
      settleQuietMs: options?.settleQuietMs ?? 25,
      turnTimeoutMs: 10_000,
      models,
    });
  } finally {
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve) => {
            for (const client of server.clients) client.terminate();
            server.close(() => resolve());
          }),
      ),
    );
  }
}
