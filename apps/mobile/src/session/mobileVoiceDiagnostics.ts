import type { VoiceTimelineEvent } from '@cindy/voice-input-core';
import { mobileDebugLog, type MobileDebugLevel } from '@/debug/mobileDebugLog';

export type MobileVoiceDiagnosticPort = {
  portType: string;
  hasHardwareVoiceCallProcessing?: boolean;
  isSpatialAudioEnabled?: boolean;
  channelCount?: number;
};

export type MobileVoiceDiagnosticFields = Record<
  string,
  string | number | boolean | undefined | readonly string[] | readonly MobileVoiceDiagnosticPort[]
>;

export function tryMobileVoiceDiagnostics(record: () => void): boolean {
  try {
    record();
    return true;
  } catch {
    return false;
  }
}

export function logMobileVoice(
  level: MobileDebugLevel,
  message: string,
  fields: MobileVoiceDiagnosticFields = {},
): void {
  mobileDebugLog(level, 'voice', message, fields);
  if (!__DEV__) return;
  const log = level === 'error' ? console.error : level === 'warn' ? console.warn : console.info;
  log('[mobile-voice]', message, fields);
}

const REFINE_REJECTION_CODES = new Set([
  'empty_input',
  'empty_output',
  'no_change',
  'diverged_too_far',
  'unknown',
]);

function rejectionReason(reason: string): string {
  return REFINE_REJECTION_CODES.has(reason) ? reason : classifyMobileVoiceFailure(reason);
}

const FAILURE_PATTERNS: Array<[RegExp, string]> = [
  [/^Realtime microphone delivery fell behind\.$/, 'capture_overflow'],
  [/^Realtime audio route configuration changed\.$/, 'engine_configuration_changed'],
  [/^Realtime voice input microphone route became unavailable\.$/, 'input_route_lost'],
  [/^Realtime voice input was interrupted by the system\.$/, 'system_interruption'],
  [/^Failed to resume realtime voice input after interruption:/, 'system_resume_failed'],
  [/^empty_transcript$/, 'empty_transcript'],
  [/^Refinement deadline exceeded$/, 'refine_deadline_exceeded'],
  [/^Refinement stopped producing text$/, 'refine_idle_timeout'],
  [/不可优化|次数已用完/, 'refine_quota_exhausted'],
  [/rate.?limit|too many|频繁|\b429\b/i, 'rate_limited'],
  [/timed? ?out|timeout|超时/i, 'timeout'],
  [/json|parse|unexpected token|malformed/i, 'parse_error'],
  [/permission|denied|权限/i, 'permission'],
  [/stopped|cancel/i, 'cancelled'],
  [/network|socket|connect|closed|连接|中断/i, 'connection'],
];

export function classifyMobileVoiceFailure(error: unknown): string {
  if (error && typeof error === 'object') {
    const { code, status } = error as { code?: unknown; status?: unknown };
    if (
      typeof code === 'string' &&
      /^[A-Z][A-Z0-9_]{1,40}$/.test(code) &&
      typeof status === 'number'
    ) {
      return `api_${code.toLowerCase()}_${status}`;
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  const status = /\bstatus (\d{3})\b/i.exec(message)?.[1];
  if (status) return `http_${status}`;
  return FAILURE_PATTERNS.find(([pattern]) => pattern.test(message))?.[1] ?? 'other';
}

const VOICE_CALL_AUDIO_FAILURES = [
  'engine_configuration_changed',
  'input_route_lost',
  'system_interruption',
  'system_resume_failed',
  'capture_overflow',
  'capture_interrupted',
  'timeout',
  'playback_failed',
  'audio_session_failed',
  'audio_engine_failed',
  'permission',
  'watch_unavailable',
  'other',
] as const;

export type VoiceCallAudioFailure = (typeof VOICE_CALL_AUDIO_FAILURES)[number];

const VOICE_CALL_AUDIO_PATTERNS: ReadonlyArray<[RegExp, VoiceCallAudioFailure]> = [
  [/^Realtime audio playback failed\.$/, 'playback_failed'],
  [/^Realtime microphone capture was interrupted\.$/, 'capture_interrupted'],
  [/Failed to configure audio session:/, 'audio_session_failed'],
  [/Failed to start realtime audio engine:/, 'audio_engine_failed'],
  [/^watch_(?:transport_unbound|unreachable)$/, 'watch_unavailable'],
];

export function classifyVoiceCallAudioFailure(error: unknown): VoiceCallAudioFailure {
  const message = error instanceof Error ? error.message : String(error);
  const specific = VOICE_CALL_AUDIO_PATTERNS.find(([pattern]) => pattern.test(message))?.[1];
  if (specific) return specific;
  const general = classifyMobileVoiceFailure(error);
  return VOICE_CALL_AUDIO_FAILURES.find((value) => value === general) ?? 'other';
}

const SPEECH_CALL_HOST_FAILURES = [
  'send',
  'speech',
  'speech_format_unsupported',
  'recognition_failed',
];

const VOICE_CALL_REMOTE_FAILURES = new Set([
  ...SPEECH_CALL_HOST_FAILURES,
  'quota',
  'realtime_guide_outdated',
  'realtime_guide_reconnect',
  'realtime_unavailable',
  'standby_resume_failed',
  'connection_changed',
  'call_ended',
  'call_limit',
  'cert_error',
  'dial_timeout',
  'dial_rate_limit',
  'pong_timeout',
  'native_idle_timeout',
  'ping_failed',
  'socket_error',
  'socket_close',
  'send_failed',
  'message_error',
  'audio_error',
  'handoff_error',
  'deliver_progress_failed',
  'deliver_result_failed',
  'provider_error',
  'response_failed',
  'native_server_error',
  'invalid_audio',
  'audio_limit',
  'text_limit',
  'overlapping_responses',
  'changing_account',
  'call_context_unavailable',
  'busy',
  'model_unavailable',
  'invalid_request',
  'invalid_companion',
  'invalid_session',
  'voice_call_unavailable',
  'voice_call_failed',
  'channel_not_allowed',
  'not_found',
  'device_offline',
  'remote_disabled',
  'access_revoked',
  'not_connected',
  'link_not_open',
  'peer_reset',
  'invoke_timeout',
  'backpressure',
  'rate_limited',
  'version_mismatch',
  'payload_too_large',
  'bad_request',
  'internal',
  ...[1000, 1001, 1002, 1003, 1005, 1006, 1007, 1008, 1009, 1011, 1012, 1013, 1014, 1015]
    .map((code) => `socket_close_${code}`),
  ...[400, 401, 403, 404, 408, 429, 500, 502, 503, 504].map((status) => `socket_error_${status}`),
]);

const REMOTE_FAILURE_ALIASES: Readonly<Record<string, string>> = {
  quota_exceeded: 'quota',
  voice_quota_exceeded: 'quota',
  voice_call_ended: 'call_ended',
  voice_conversation_busy: 'busy',
  voice_model_unavailable: 'model_unavailable',
  realtime_model_unavailable: 'model_unavailable',
};

function remoteFailureToken(value: string): string | undefined {
  const token = value.trim().toLowerCase();
  const known = REMOTE_FAILURE_ALIASES[token] ?? token;
  return VOICE_CALL_REMOTE_FAILURES.has(known) ? known : undefined;
}

export function classifyVoiceCallHostFailure(text: string): string {
  return text ? remoteFailureToken(text) ?? 'other' : 'unspecified';
}

export function classifySpeechCallHostFailure(text: string, draft: string): string {
  if (!text) return 'unspecified';
  if (text === draft) return 'recognition_failed';
  return SPEECH_CALL_HOST_FAILURES.includes(text) ? text : 'other';
}

export function classifyVoiceCallRejection(error: unknown): string {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  const message = error instanceof Error ? error.message : String(error ?? '');
  const tagged = /^\[?([A-Z][A-Z0-9_]*)\]?:?\s+(.*)$/s.exec(message.trim());
  for (const candidate of [tagged?.[2], tagged?.[1], message, code]) {
    const known = typeof candidate === 'string' ? remoteFailureToken(candidate) : undefined;
    if (known) return known;
  }
  return 'other';
}

export function shortRunId(runId: string): string {
  return runId.slice(-8);
}

const chars = (text: string | undefined): number | undefined =>
  text === undefined ? undefined : text.length;

type RunTrace = {
  startAt: number;
  events: Map<string, number>;
  partialDrafts: number;
  refinementDrafts: number;
  refineRequests: number;
};

export function createMobileVoiceTimelineRecorder(context: {
  provider: string;
}): (event: VoiceTimelineEvent) => void {
  const runs = new Map<string, RunTrace>();
  const traceFor = (event: VoiceTimelineEvent): RunTrace => {
    let trace = runs.get(event.runId);
    if (!trace) {
      trace = {
        startAt: event.at,
        events: new Map(),
        partialDrafts: 0,
        refinementDrafts: 0,
        refineRequests: 0,
      };
      runs.set(event.runId, trace);
      if (runs.size > 4) runs.delete(runs.keys().next().value as string);
    }
    if (!trace.events.has(event.type)) trace.events.set(event.type, event.at);
    return trace;
  };
  const since = (trace: RunTrace, type: string): number | undefined => {
    const at = trace.events.get(type);
    return at === undefined ? undefined : at - trace.startAt;
  };

  return (event) => {
    const trace = traceFor(event);
    const runId = shortRunId(event.runId);
    switch (event.type) {
      case 'draft_changed':
        if (event.source === 'refinement') {
          trace.refinementDrafts += 1;
          logMobileVoice('debug', 'pause refinement shown', { runId, chars: chars(event.text) });
        } else {
          trace.partialDrafts += 1;
        }
        return;
      case 'first_partial':
        logMobileVoice('debug', 'first partial', {
          runId,
          elapsedMs: Math.round(event.elapsedMs),
          chars: chars(event.text),
        });
        return;
      case 'first_audio_chunk':
      case 'asr_connected':
        logMobileVoice('debug', event.type.replace(/_/g, ' '), {
          runId,
          elapsedMs: Math.round(event.elapsedMs),
        });
        return;
      case 'start_clicked':
      case 'stop_clicked':
      case 'cancelled':
        logMobileVoice('debug', event.type.replace(/_/g, ' '), {
          runId,
          elapsedMs: since(trace, event.type),
        });
        return;
      case 'stable_received':
        logMobileVoice('debug', 'stable received', {
          runId,
          elapsedMs: event.at - trace.startAt,
          chars: chars(event.text),
        });
        return;
      case 'submitted':
        logMobileVoice('info', 'latency summary', {
          runId,
          provider: context.provider,
          submitSource: event.source,
          chars: chars(event.text),
          firstAudioChunkMs: since(trace, 'first_audio_chunk'),
          asrConnectedMs: since(trace, 'asr_connected'),
          firstPartialMs: since(trace, 'first_partial'),
          stopMs: since(trace, 'stop_clicked'),
          submittedMs: event.at - trace.startAt,
          stopToSubmitMs: trace.events.has('stop_clicked')
            ? event.at - trace.events.get('stop_clicked')!
            : undefined,
          partialDrafts: trace.partialDrafts,
          pauseRefinementDrafts: trace.refinementDrafts,
        });
        return;
      case 'refine_requested':
        trace.refineRequests += 1;
        logMobileVoice('debug', 'refine requested', {
          runId,
          chars: chars(event.text),
          request: trace.refineRequests,
          duringRecording: !trace.events.has('stop_clicked'),
        });
        return;
      case 'speculative_refine_skipped':
        logMobileVoice('info', 'speculative refinement skipped', {
          runId,
          stage: event.stage,
          reason: event.reason,
          requestLimit: event.requestLimit,
          requestsStarted: event.requestsStarted,
        });
        return;
      case 'refine_discarded':
        logMobileVoice('debug', 'refine discarded', {
          runId,
          reason: event.reason,
          chars: chars(event.basedOnText),
        });
        return;
      case 'refine_accepted':
      case 'refine_rejected': {
        const accepted = event.type === 'refine_accepted';
        const stopAt = trace.events.get('stop_clicked');
        const expected =
          accepted || (event.type === 'refine_rejected' && event.reason === 'no_change');
        logMobileVoice(expected ? 'info' : 'warn', 'refinement latency summary', {
          runId,
          outcome: accepted ? 'accepted' : 'rejected',
          reason: accepted ? undefined : rejectionReason(event.reason),
          elapsedMs: event.elapsedMs === undefined ? undefined : Math.round(event.elapsedMs),
          stopToRefinedMs: stopAt === undefined ? undefined : event.at - stopAt,
          refineRequests: trace.refineRequests,
          basedOnChars: chars(event.basedOnText),
          refinedChars: chars(event.refinedText),
        });
        return;
      }
      case 'refine_applied':
        logMobileVoice('debug', 'refine applied', { runId, chars: chars(event.refinedText) });
        return;
      case 'refine_skipped_user_touched':
        logMobileVoice('info', 'refine skipped: user edited the text', { runId });
        return;
      case 'asr_stall_warning':
      case 'asr_recovery_attempted':
        logMobileVoice('warn', event.type.replace(/_/g, ' '), {
          runId,
          ...('trigger' in event ? { trigger: event.trigger, attempt: event.attempt } : {}),
          audioMsSinceLastSignal: Math.round(event.audioMsSinceLastSignal),
          voicedAudioMsSinceLastSignal: Math.round(event.voicedAudioMsSinceLastSignal),
          wallMsSinceLastSignal: Math.round(event.wallMsSinceLastSignal),
          everSawSignal: event.everSawSignal,
        });
        return;
      case 'asr_recovery_succeeded':
        logMobileVoice('info', 'asr recovery succeeded', {
          runId,
          elapsedMs: Math.round(event.elapsedMs),
        });
        return;
      case 'asr_recovery_failed':
        logMobileVoice('warn', 'asr recovery failed', {
          runId,
          elapsedMs: Math.round(event.elapsedMs),
          reason: classifyMobileVoiceFailure(event.reason),
        });
        return;
      case 'asr_stop_error_ignored':
        logMobileVoice('warn', 'asr error after stop ignored', {
          runId,
          reason: classifyMobileVoiceFailure(event.message),
          textChars: event.textChars,
        });
        return;
      case 'transcript_salvaged':
        logMobileVoice('warn', 'transcript salvaged', {
          runId,
          chars: chars(event.text),
          source: event.source,
          accepted: event.accepted,
        });
        return;
      case 'error':
        logMobileVoice('error', 'run failed', {
          runId,
          reason: event.code ?? classifyMobileVoiceFailure(event.message),
        });
        return;
    }
  };
}
