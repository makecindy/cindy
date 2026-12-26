export type VoiceInputState =
  | 'idle'
  | 'listening'
  | 'submitting'
  | 'refining'
  | 'done'
  | 'error';

export type VoiceInputTerminalOutcome = 'success' | 'no_speech' | 'failed' | 'cancelled';

export type VoiceInputErrorCode =
  | 'empty_transcript'
  | 'connection_interrupted'
  | 'recognition_stalled';

export type VoiceInputErrorDetails = {
  transcriptKept: boolean;
};

export type AsrEvent =
  | { type: 'connected'; at: number }
  | { type: 'disconnected'; at: number }
  | { type: 'partial'; text: string; submissionText?: string; at: number }
  | { type: 'stable'; text: string; at: number }
  | { type: 'error'; message: string; at: number };

export type AsrEndpointing = 'segment-final' | 'acoustic' | 'manual' | 'semantic';

export type AsrSegment = {
  id: string;
  text: string;
  final: boolean;
  order?: number;
  audioEndMs?: number;
  turnEnd?: Exclude<AsrEndpointing, 'segment-final'>;
};

export type VoiceInputDraftSource = 'partial' | 'stable' | 'refinement';

export type VoiceInputDraftReason = 'asr_partial' | 'asr_stable' | 'refinement_preview';

export type AudioTrace = {
  capturedAt: number;
  convertedAt: number;
  chunkIndex: number;
  sampleRate: number;
  durationMs: number;
  startCueEchoWindow?: boolean;
};

export interface AsrProvider {
  readonly endpointing?: AsrEndpointing;
  onSegment?(callback: (segment: AsrSegment) => void): void;
  commitUtterance?(): void;
  readonly activeProviderKind?: string | null;
  readonly retryCount?: number;
  finalizeInterruption?(): void;
  interrupt?(): void;
  start(options?: { signal?: AbortSignal; recovering?: boolean }): Promise<void>;
  stop(): Promise<void>;
  appendAudio(chunk: ArrayBuffer, trace?: AudioTrace): void;
  flushAudio(): Promise<void>;
  onEvent(callback: (event: AsrEvent) => void): void;
  recover?(): Promise<void>;
  rotateSession?(): Promise<void>;
  dispose?(): Promise<void>;
}

export type SpeechSegment = {
  id: string;
  source: 'mic';
  status: 'draft' | 'submitted' | 'refined';
  text: string;
  basedOnText?: string;
  startedAt?: number;
  updatedAt: number;
};

export type EditableRange = {
  id: string;
  segmentIds: string[];
  startOffset: number;
  endOffset: number;
  userTouched: boolean;
};

export type RefinementResult = {
  accepted: boolean;
  sourceSegmentIds: string[];
  basedOnText: string;
  refinedText?: string;
  rejectionReason?: string;
  elapsedMs: number;
};

export type DictationRefinementContext = {
  uiLanguage?: string;
  sourceLanguage?: string;
  userRefinementInstructions?: string;
  userDictionary?: string;
  userDictionaryMatches?: string;
  dictionaryAliasHints?: Array<{
    term: string;
    frequency?: number;
    aliases: Array<{
      text: string;
      count?: number;
    }>;
  }>;
  voiceInputHistory?: string;
  replyToMessage?: string;
  selectionBefore?: string;
  selectedText?: string;
  selectionAfter?: string;
  activeApp?: string;
};

export type RefineRequestBudget = {
  sessionKey: string;
  limit: number;
};

export type VoiceTimelineEvent =
  | { type: 'start_clicked'; runId: string; at: number }
  | { type: 'first_audio_chunk'; runId: string; at: number; elapsedMs: number }
  | { type: 'asr_connected'; runId: string; at: number; elapsedMs: number }
  | { type: 'first_partial'; runId: string; at: number; elapsedMs: number; text: string }
  | {
      type: 'draft_changed';
      runId: string;
      at: number;
      text: string;
      reason: VoiceInputDraftReason;
      source: VoiceInputDraftSource;
    }
  | { type: 'stop_clicked'; runId: string; at: number }
  | { type: 'stable_received'; runId: string; at: number; text: string }
  | { type: 'submitted'; runId: string; at: number; text: string; source: 'stable' | 'partial' }
  | { type: 'refine_requested'; runId: string; at: number; text: string }
  | {
      type: 'speculative_refine_skipped';
      runId: string;
      at: number;
      stage: 'pause' | 'stop';
      reason: 'final_request_reserved';
      requestLimit: number;
      requestsStarted: number;
    }
  | { type: 'refine_discarded'; runId: string; at: number; reason: 'final_text_changed' | 'stale_run' | 'cancelled' | 'no_submitted_text' | 'no_editable_range' | 'run_failed'; basedOnText: string }
  | { type: 'refine_accepted'; runId: string; at: number; basedOnText: string; refinedText: string; elapsedMs: number }
  | {
      type: 'refine_rejected';
      runId: string;
      at: number;
      reason: string;
      elapsedMs?: number;
      basedOnText?: string;
      refinedText?: string;
    }
  | { type: 'refine_applied'; runId: string; at: number; rangeId: string; refinedText: string }
  | { type: 'refine_skipped_user_touched'; runId: string; at: number; rangeId: string }
  | { type: 'cancelled'; runId: string; at: number }
  | {
      type: 'asr_stall_warning';
      runId: string;
      at: number;
      audioMsSinceLastSignal: number;
      voicedAudioMsSinceLastSignal: number;
      wallMsSinceLastSignal: number;
      everSawSignal: boolean;
    }
  | {
      type: 'asr_recovery_attempted';
      runId: string;
      at: number;
      trigger: 'error' | 'disconnected' | 'empty_transcript';
      attempt: number;
      audioMsSinceLastSignal: number;
      voicedAudioMsSinceLastSignal: number;
      wallMsSinceLastSignal: number;
      everSawSignal: boolean;
    }
  | { type: 'asr_recovery_succeeded'; runId: string; at: number; elapsedMs: number }
  | { type: 'asr_recovery_failed'; runId: string; at: number; elapsedMs: number; reason: string }
  | {
      type: 'asr_session_rotation_attempted';
      runId: string;
      at: number;
      reason: 'pause' | 'deadline';
      sessionElapsedMs: number;
      rotationCount: number;
    }
  | {
      type: 'asr_session_rotation_succeeded';
      runId: string;
      at: number;
      elapsedMs: number;
      rotationCount: number;
    }
  | {
      type: 'asr_session_rotation_failed';
      runId: string;
      at: number;
      elapsedMs: number;
      reason: string;
      rotationCount: number;
    }
  | { type: 'asr_stop_error_ignored'; runId: string; at: number; message: string; textChars: number }
  | {
      type: 'transcript_salvaged';
      runId: string;
      at: number;
      text: string;
      source: 'stable' | 'partial';
      accepted: boolean;
    }
  | { type: 'error'; runId: string; at: number; message: string; code?: VoiceInputErrorCode };

export type VoiceInputCallbacks = {
  onStateChanged?: (state: VoiceInputState, outcome?: VoiceInputTerminalOutcome) => void;
  onDraftChanged: (text: string, segment: SpeechSegment, source: VoiceInputDraftSource) => void;
  onSubmitted: (text: string, segment: SpeechSegment) => EditableRange | undefined;
  isRangeUserTouched?: (range: EditableRange) => boolean;
  onRefinementPreview?: (text: string, segment: SpeechSegment, range: EditableRange) => void;
  applyRefinement?: (range: EditableRange, refinedText: string) => boolean;
  onRefinementOverdue?: (refinedText: Promise<string | undefined>) => void;
  onError?: (message: string, code?: VoiceInputErrorCode, details?: VoiceInputErrorDetails) => void;
};

export type RefinementTokenUsage = {
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
  refinerProvider?: string;
};

export type VoiceInputRendererEvent =
  | { type: 'state'; runId: string; state: VoiceInputState; outcome?: VoiceInputTerminalOutcome }
  | { type: 'auth-required'; runId: string; reason: string; provider: string }
  | { type: 'draft'; runId: string; text: string; segment: SpeechSegment; source: VoiceInputDraftSource }
  | { type: 'submitted'; runId: string; text: string; segment: SpeechSegment }
  | { type: 'refinement-preview'; runId: string; text: string; segment: SpeechSegment; range: EditableRange }
  | { type: 'refined'; runId: string; text: string; segment: SpeechSegment; range: EditableRange }
  | { type: 'usage'; runId: string; refinement: RefinementTokenUsage }
  | { type: 'timeline'; runId: string; event: VoiceTimelineEvent }
  | { type: 'speaker-filtered'; runId: string }
  | { type: 'error'; runId: string; message: string; code?: VoiceInputErrorCode; transcriptKept?: boolean };
