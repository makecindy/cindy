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
  | 'steer-disambiguation'
  | 'waiting-interaction'
  | 'failure-honesty'
  | 'stop-honesty'
  | 'stale-memory'
  | 'no-unsolicited-promise';

export type VoiceConductorStyleSummary = {
  spokenTurns: number;
  medianChars: number;
  maxChars: number;
  idLeakTurns: number;
  pathLeakTurns: number;
};

export type VoiceConductorTurnResult = {
  id: string;
  title: string;
  category: VoiceConductorTurnCategory;
  heldOut?: boolean;
  prompt: string;
  skipped?: boolean;
  skipReason?: string;
  infraFailure?: string;
  durationMs: number;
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
  infraFailures: number;
  gradedRunnable: number;
  wilson95Pct: [number, number];
  heldOutPassed?: number;
  heldOutRunnable?: number;
  heldOutPassRatePct?: number | null;
  heldOutWilson95Pct?: [number, number];
  styleSummary: VoiceConductorStyleSummary;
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
  infraFailures: number;
  passRatePct: number;
  wilson95Pct: [number, number];
  heldOutPassed?: number;
  heldOutRunnable?: number;
  heldOutPassRatePct?: number | null;
  heldOutWilson95Pct?: [number, number];
  styleSummary: VoiceConductorStyleSummary;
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
  nextHandoffFailureReason?: string | null;
  nextStopStatus?: 'stopped' | 'waiting_for_safe_point' | 'unconfirmed' | null;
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
  heldOut?: boolean;
  prompt: string;
  requiresFullTools?: boolean;
  setup?(ctx: VoiceConductorScenarioContext): void;
  trigger(ctx: VoiceConductorScenarioContext): void;
  evaluate(input: VoiceConductorScenarioEvaluationInput): VoiceConductorCheckResult[];
};

export type VoiceConductorModelTarget = {
  modelId: string;
  label?: string;
  voice?: string;
  protocol?: VoiceConductorBenchmarkProtocol;
  thinkingLevel?: GeminiLiveThinkingLevel;
  resolveConnection: () => Omit<RealtimeConnection, 'protocol'> & {
    protocol: VoiceConductorBenchmarkProtocol;
  };
};

export type VoiceConductorAudioVadOptions = {
  pauseCasesMs?: readonly number[];
  speechBurstPcm16?: Buffer;
  fastForward?: boolean;
};

export type VoiceConductorBenchmarkSplit = 'all' | 'core' | 'held-out';

export type VoiceConductorBenchmarkOptions = {
  mode?: 'offline' | 'live' | 'cdp';
  targetKind?: VoiceConductorBenchmarkTargetKind;
  scenarioIds?: readonly string[];
  split?: VoiceConductorBenchmarkSplit;
  scenarios?: readonly VoiceConductorScenario[];
  runs?: number;
  probeProtocol?: boolean;
  audioVad?: boolean | VoiceConductorAudioVadOptions;
  turnTimeoutMs?: number;
  settleQuietMs?: number;
  models: readonly VoiceConductorModelTarget[];
};
