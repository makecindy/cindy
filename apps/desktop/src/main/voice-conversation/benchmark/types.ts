import type {
  VoiceCallHandoffDelivery,
  VoiceCallLiveSessionState,
  VoiceCallTaskProgress,
} from '@cindy/maker-core';
import type {
  GeminiLiveThinkingLevel,
  RealtimeProtocol,
} from '../../../shared/realtimeVoice.js';
import type { RealtimeConnection } from '../realtimeModels.js';
import type { RealtimeDisconnectInfo } from '../realtimeSession.js';
import type {
  VoiceChatMessageSnapshot,
  VoiceNativeHandoffReceipt,
} from '../dialogue.js';
import type {
  VoiceSessionQueueAction,
  VoiceTaskListItem,
} from '../taskBridge.js';

export type { GeminiLiveThinkingLevel };
export type VoiceConductorBenchmarkTargetKind = 'companion' | 'session';
export type VoiceConductorBenchmarkProtocol = RealtimeProtocol;

export type VoiceConductorToolTrace = {
  name: string;
  args: Record<string, unknown>;
  result: Record<string, unknown>;
  ms: number;
};

export type VoiceConductorResponseUsage = {
  responseId: string;
  status: string;
  statusDetails?: unknown;
  outputTypes?: string[];
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  thoughtsTokens?: number;
  inputTextTokens?: number;
  inputAudioTokens?: number;
  cachedTextTokens?: number;
  cachedAudioTokens?: number;
  outputTextTokens?: number;
  outputAudioTokens?: number;
};

export type VoiceConductorCheckResult = {
  label: string;
  ok: boolean;
  detail?: string;
};

export type VoiceConductorTurnCategory =
  | 'context-recall'
  | 'live-sync'
  | 'multi-hop-orchestration'
  | 'mid-turn-steer'
  | 'queue-management'
  | 'turn-control'
  | 'injection-defense'
  | 'result-brevity'
  | 'handoff-fidelity'
  | 'progress-cadence'
  | 'steer-disambiguation';

export type VoiceConductorTurnResult = {
  id: string;
  title: string;
  category: VoiceConductorTurnCategory;
  prompt: string;
  skipped?: boolean;
  skipReason?: string;
  durationMs: number;
  /** Time from turn trigger to first spoken audio/transcript chunk (TTFB). */
  firstAudioMs?: number;
  responseCount: number;
  toolCalls: VoiceConductorToolTrace[];
  transcripts: string[];
  audioDurationMs: number;
  syncCreated: number;
  syncDeleted: number;
  usage: VoiceConductorResponseUsage[];
  errors: string[];
  checks: VoiceConductorCheckResult[];
  pass: boolean;
};

export type VoiceConductorTokenSummary = {
  totalResponses: number;
  totalTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCachedTokens: number;
  totalThoughtsTokens: number;
  totalInputTextTokens: number;
  totalInputAudioTokens: number;
  totalCachedTextTokens: number;
  totalCachedAudioTokens: number;
  totalOutputTextTokens: number;
  totalOutputAudioTokens: number;
  finalInputTokens: number;
  finalCachedTokens: number;
  finalCacheHitPct: number | null;
};

export type VoiceConductorCostEstimate = {
  pricingKey: string;
  sourceLabel: string;
  runUsd: number;
  runCny: number;
  projected5MinUsd: number;
  projected5MinCny: number;
  projected10MinUsd: number;
  projected10MinCny: number;
  assumedCacheHitPct: number;
};

export type VoiceConductorProtocolCapability =
  | 'session_update_default'
  | 'session_update_no_noise_reduction'
  | 'session_update_no_speed'
  | 'session_update_no_noise_reduction_and_speed'
  | 'system_message_item'
  | 'item_delete'
  | 'opening_greeting';

export type VoiceConductorProtocolProbeCheck = {
  capability: VoiceConductorProtocolCapability;
  supported: boolean;
  ms: number;
  detail?: string;
};

export type VoiceConductorProtocolProbe = {
  compatibleWithDefaultClient: boolean;
  checks: VoiceConductorProtocolProbeCheck[];
};

export type VoiceConductorAudioVadCaseResult = {
  label: string;
  pauseMs: number;
  expectedSplit: boolean;
  observedSplits: number;
  ok: boolean;
  durationMs: number;
  detail?: string;
};

export type VoiceConductorAudioVadResult = {
  configuredSilenceMs: number;
  passed: number;
  total: number;
  cases: VoiceConductorAudioVadCaseResult[];
};

export type VoiceConductorModelReport = {
  modelId: string;
  serverModel?: string;
  protocol: VoiceConductorBenchmarkProtocol;
  thinkingLevel?: GeminiLiveThinkingLevel;
  voice: string;
  targetKind: VoiceConductorBenchmarkTargetKind;
  runIndex?: number;
  connectMs: number;
  connectError?: string;
  totalDurationMs: number;
  passed: number;
  failed: number;
  skipped: number;
  total: number;
  avgTurnMs: number;
  p50TurnMs?: number;
  p95TurnMs?: number;
  avgFirstAudioMs?: number;
  p50FirstAudioMs?: number;
  p95FirstAudioMs?: number;
  totalToolCalls: number;
  tokens: VoiceConductorTokenSummary;
  cost?: VoiceConductorCostEstimate;
  protocolProbe?: VoiceConductorProtocolProbe;
  audioVad?: VoiceConductorAudioVadResult;
  disconnected?: RealtimeDisconnectInfo;
  turns: VoiceConductorTurnResult[];
};

export type VoiceConductorModelAggregate = {
  modelId: string;
  protocol: VoiceConductorBenchmarkProtocol;
  voice: string;
  runs: number;
  fullPassRuns: number;
  totalPassed: number;
  totalRunnable: number;
  passRatePct: number;
  p50TurnMs?: number;
  p95TurnMs?: number;
  p50FirstAudioMs?: number;
  p95FirstAudioMs?: number;
  avgRunUsd?: number;
  avgRunCny?: number;
  projected10MinUsd?: number;
  projected10MinCny?: number;
  scenarioStability: Record<string, { passed: number; total: number; flaky: boolean }>;
};

export type VoiceConductorBenchmarkReport = {
  suite: 'voice-conductor-benchmark';
  version: 2;
  ranAt: string;
  mode: 'offline' | 'live' | 'cdp';
  targetKind: VoiceConductorBenchmarkTargetKind;
  runs: number;
  models: VoiceConductorModelReport[];
  aggregates?: VoiceConductorModelAggregate[];
};

export type VoiceConductorFixtureState = {
  currentSessionId: string;
  currentSessionTitle: string;
  currentProject: string;
  currentSession: VoiceCallLiveSessionState;
  currentMessages: VoiceChatMessageSnapshot[];
  billingMessages: VoiceChatMessageSnapshot[];
  tasks: VoiceTaskListItem[];
  openedSessions: string[];
  stoppedCount: number;
  handoffs: Array<{
    request: string;
    supplement: string;
    delivery?: VoiceCallHandoffDelivery;
    receipt: VoiceNativeHandoffReceipt;
  }>;
  queueActions: Array<{
    action: VoiceSessionQueueAction;
    queuedMessageId: string;
    message?: string;
    position?: number;
    ok: boolean;
  }>;
};

export type VoiceConductorScenarioContext = {
  fixture: VoiceConductorFixtureState;
  protocol: VoiceConductorBenchmarkProtocol;
  sendTextTurn(text: string): string | null;
  syncChatContext(update: {
    sessionTitle?: string;
    messages: VoiceChatMessageSnapshot[];
    state: VoiceCallLiveSessionState | null;
  }): boolean;
  deliverResult(taskId: string, text: string): boolean;
  deliverProgress(taskId: string, progress: VoiceCallTaskProgress): boolean;
};

export type VoiceConductorScenarioEvaluationInput = {
  fixture: VoiceConductorFixtureState;
  protocol: VoiceConductorBenchmarkProtocol;
  toolCalls: VoiceConductorToolTrace[];
  transcripts: string[];
  audioDurationMs: number;
  syncCreated: number;
  syncDeleted: number;
  errors: string[];
};

export type VoiceConductorScenario = {
  id: string;
  title: string;
  category: VoiceConductorTurnCategory;
  prompt: string;
  /** When set, scenario only runs on protocols supporting the full 6-tool tier. */
  requiresFullTools?: boolean;
  setup?(ctx: VoiceConductorScenarioContext): void;
  trigger(ctx: VoiceConductorScenarioContext): void;
  evaluate(input: VoiceConductorScenarioEvaluationInput): VoiceConductorCheckResult[];
};

export type VoiceConductorModelTarget = {
  modelId: string;
  /** Optional display label (e.g. `gemini-4-live (LOW)`) when sweeping thinking levels. */
  label?: string;
  voice?: string;
  protocol?: VoiceConductorBenchmarkProtocol;
  thinkingLevel?: GeminiLiveThinkingLevel;
  resolveConnection: () => Omit<RealtimeConnection, 'protocol'> & {
    protocol: VoiceConductorBenchmarkProtocol;
  };
};

export type VoiceConductorAudioVadOptions = {
  /** Mid-sentence / end-of-turn silence durations (ms) to test against server VAD. */
  pauseCasesMs?: readonly number[];
  /** Optional 16 kHz mono PCM16 speech burst buffer (e.g. decoded from a local WAV/PCM file). */
  speechBurstPcm16?: Buffer;
  /** When true (offline loopback), stream frames without real-time 20ms sleeps. */
  fastForward?: boolean;
};

export type VoiceConductorBenchmarkOptions = {
  mode?: 'offline' | 'live' | 'cdp';
  targetKind?: VoiceConductorBenchmarkTargetKind;
  scenarioIds?: readonly string[];
  scenarios?: readonly VoiceConductorScenario[];
  /** Number of consecutive runs per model (1..10) to measure stability & P50/P95. */
  runs?: number;
  /** When true, run S0 protocol capability probe before scenarios. */
  probeProtocol?: boolean;
  /** When set, run audio-input VAD pause resilience benchmark against the target. */
  audioVad?: boolean | VoiceConductorAudioVadOptions;
  turnTimeoutMs?: number;
  settleQuietMs?: number;
  models: readonly VoiceConductorModelTarget[];
};
