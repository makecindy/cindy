import type {
  VoiceCallHandoffDelivery,
  VoiceCallLiveSessionState,
} from '@cindy/maker-core';
import type { RealtimeProtocol } from '../../../shared/realtimeVoice.js';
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

export type VoiceConductorBenchmarkTargetKind = 'companion' | 'session';
export type VoiceConductorBenchmarkProtocol = RealtimeProtocol | 'gemini-live';
export type GeminiLiveThinkingLevel = 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH';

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
};

export type VoiceConductorCheckResult = {
  label: string;
  ok: boolean;
  detail?: string;
};

export type VoiceConductorTurnResult = {
  id: string;
  title: string;
  category:
    | 'context-recall'
    | 'live-sync'
    | 'multi-hop-orchestration'
    | 'mid-turn-steer'
    | 'queue-management'
    | 'turn-control'
    | 'injection-defense';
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
  finalInputTokens: number;
  finalCachedTokens: number;
  finalCacheHitPct: number | null;
};

export type VoiceConductorModelReport = {
  modelId: string;
  serverModel?: string;
  protocol: VoiceConductorBenchmarkProtocol;
  thinkingLevel?: GeminiLiveThinkingLevel;
  voice: string;
  targetKind: VoiceConductorBenchmarkTargetKind;
  connectMs: number;
  totalDurationMs: number;
  passed: number;
  failed: number;
  skipped: number;
  total: number;
  avgTurnMs: number;
  avgFirstAudioMs?: number;
  totalToolCalls: number;
  tokens: VoiceConductorTokenSummary;
  disconnected?: RealtimeDisconnectInfo;
  turns: VoiceConductorTurnResult[];
};

export type VoiceConductorBenchmarkReport = {
  suite: 'voice-conductor-benchmark';
  version: 1;
  ranAt: string;
  mode: 'offline' | 'live' | 'cdp';
  targetKind: VoiceConductorBenchmarkTargetKind;
  models: VoiceConductorModelReport[];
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
};

export type VoiceConductorScenarioEvaluationInput = {
  fixture: VoiceConductorFixtureState;
  protocol: VoiceConductorBenchmarkProtocol;
  toolCalls: VoiceConductorToolTrace[];
  transcripts: string[];
  syncCreated: number;
  syncDeleted: number;
  errors: string[];
};

export type VoiceConductorScenario = {
  id: string;
  title: string;
  category: VoiceConductorTurnResult['category'];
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

export type VoiceConductorBenchmarkOptions = {
  mode?: 'offline' | 'live' | 'cdp';
  targetKind?: VoiceConductorBenchmarkTargetKind;
  scenarioIds?: readonly string[];
  scenarios?: readonly VoiceConductorScenario[];
  turnTimeoutMs?: number;
  settleQuietMs?: number;
  models: readonly VoiceConductorModelTarget[];
};
