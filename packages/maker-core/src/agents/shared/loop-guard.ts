import { createHash, type Hash } from 'node:crypto';
import { normalizeDisplayCommand } from '@cindy/maker-shared/command-display';
import {
  parseToolLoopInvalidArgsDetails,
  type ToolLoopInvalidArgsDetails,
} from '@cindy/maker-shared/tool-loop-error';
import { parseToolName } from '@cindy/maker-shared/tool-use-descriptor';

const DEFAULT_CONSECUTIVE_LIMIT = 4;
const DEFAULT_WINDOW_SIZE = 12;
const DEFAULT_WINDOW_DISTINCT_LIMIT = 2;
const DEFAULT_ROTATION_WINDOW_SIZE = 16;
const DEFAULT_ROTATION_DISTINCT_LIMIT = 4;
const STABLE_READ_WINDOW_SIZE = 128;
const STABLE_READ_DISTINCT_LIMIT = 32;
const STABLE_READ_MIN_REPEATS = 4;
const MAX_TRACKED_CALL_STARTS = 256;
const CODEX_CODE_MODE_CALL_ID = /^exec-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const READ_ONLY_TOOL_NAMES = new Set(['Read', 'Grep', 'Glob', 'read', 'grep', 'find', 'ls']);
const DEFAULT_PACED_INTERVAL_MS = 30_000;
const DEFAULT_FINAL_CONSECUTIVE_LIMIT = 30;
const DEFAULT_FINAL_STREAK_MS = 60 * 60_000;
const EVIDENCE_SIZE = 12;
const EVIDENCE_CAPTURE_LIMIT = 4_000;
const EVIDENCE_MAX_DEPTH = 6;
const EVIDENCE_MAX_ENTRIES = 50;
const DEFAULT_CONTRACT_CONSECUTIVE_LIMIT = 3;

const CONTRACT_ERROR_MAX_OUTPUT_LENGTH = 600;

export type ToolContractErrorCategory =
  | 'missing_required_field'
  | 'invalid_pages'
  | 'stale_locator'
  | 'ambiguous_locator'
  | 'no_changes';

const CONTRACT_ERROR_MATCHERS: ReadonlyArray<{
  category: ToolContractErrorCategory;
  tools?: ReadonlySet<string>;
  pattern: RegExp;
}> = [
  {
    category: 'missing_required_field',
    tools: new Set(['Edit', 'Write', 'Read', 'NotebookEdit', 'AskUserQuestion']),
    pattern: /required parameter[\s\S]{0,80}\bmissing\b|missing required parameter/i,
  },
  {
    category: 'invalid_pages',
    tools: new Set(['Read']),
    pattern: /\bpages?\b[\s\S]{0,80}\b(invalid|only applicable|not applicable|out of range|must)\b|\binvalid\b[\s\S]{0,40}\bpages?\b/i,
  },
  {
    category: 'stale_locator',
    tools: new Set(['Edit', 'NotebookEdit']),
    pattern: /string to replace not found|old_string[\s\S]{0,60}not found/i,
  },
  {
    category: 'ambiguous_locator',
    tools: new Set(['Edit', 'NotebookEdit']),
    pattern: /found \d+ matches of the string/i,
  },
  {
    category: 'no_changes',
    tools: new Set(['Edit', 'NotebookEdit']),
    pattern: /old_string and new_string are exactly the same|no changes to make/i,
  },
];

export function classifyToolContractError(
  toolName: string,
  output: string,
): ToolContractErrorCategory | null {
  if (output.length === 0 || output.length > CONTRACT_ERROR_MAX_OUTPUT_LENGTH) return null;
  for (const matcher of CONTRACT_ERROR_MATCHERS) {
    if (matcher.tools && !matcher.tools.has(toolName)) continue;
    if (matcher.pattern.test(output)) return matcher.category;
  }
  return null;
}

function readInvalidArgsReceipt(output: string): { missing: unknown } | null {
  if (output.length === 0) return null;
  let receipt: unknown;
  try {
    receipt = JSON.parse(output);
  } catch {
    return null;
  }
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return null;
  const record = receipt as { ok?: unknown; errorCode?: unknown; data?: unknown };
  if (record.ok !== false || record.errorCode !== 'INVALID_ARGS') return null;
  if (!record.data || typeof record.data !== 'object' || Array.isArray(record.data)) return null;
  const data = record.data as { validation_errors?: unknown; missing?: unknown };
  if (!Array.isArray(data.validation_errors) || data.validation_errors.length === 0) return null;
  return { missing: data.missing };
}

function isSchedulerArgumentRejection(output: string): boolean {
  return readInvalidArgsReceipt(output) !== null;
}

function invalidArgsTargetKey(toolName: string, input: unknown): string {
  const parsed = parseToolName(toolName);
  const leaf = parsed.kind === 'plain' ? parsed.name : parsed.tool;
  const record = input && typeof input === 'object' && !Array.isArray(input)
    ? input as Record<string, unknown>
    : null;
  const device = record && typeof record.device === 'string' ? record.device.trim() : '';
  if (leaf === 'call_tool' || leaf === 'run_tool' || leaf === 'describe_tool') {
    const innerName = record && typeof record.name === 'string' ? record.name : '';
    return JSON.stringify([toolName, 'name', innerName, device]);
  }
  if (leaf === 'ghost_call') {
    const ghostId = record && typeof record.ghost_id === 'string' ? record.ghost_id : '';
    const innerTool = record && typeof record.tool === 'string' ? record.tool : '';
    const ns = typeof record?.namespace === 'string' && record.namespace.length > 0
      ? record.namespace
      : '';
    return JSON.stringify([toolName, 'ghost_call', ghostId, ns, innerTool, device]);
  }
  if (leaf === 'ghost_info' || leaf === 'ghost_manual') {
    const ghostId = record && typeof record.ghost_id === 'string' ? record.ghost_id : '';
    return JSON.stringify([toolName, leaf, ghostId, device]);
  }
  return toolName;
}

const LOOP_GUARD_EXEMPT_TOOL_NAMES = new Set([
  'TaskOutput', 'write_stdin', 'wait', 'sleep',
  'collab:wait',
  'dynamic:functions:write_stdin', 'dynamic:functions:wait',
  'dynamic:clock:sleep', 'mcp:clock:sleep',
]);

function isPollingTool(name: string, input: unknown, isError: boolean): boolean {
  if (LOOP_GUARD_EXEMPT_TOOL_NAMES.has(name)) return true;
  if (!input || typeof input !== 'object') return false;
  const record = input as Record<string, unknown>;
  if (!isError && (name === 'exec' || name === 'Bash' || name === 'bash' || name === 'powershell')) {
    const command = record.command ?? record.cmd;
    if (typeof command === 'string') {
      const script = normalizeDisplayCommand(command) ?? command;
      const logPath = String.raw`(?:[A-Za-z0-9_./:@%+=,-]+\.log|'[A-Za-z0-9_./ :@%+=,-]+\.log'|"[A-Za-z0-9_./ :@%+=,-]+\.log")`;
      const tail = new RegExp(String.raw`^(?:/usr/bin/|/bin/)?tail\s+(?:(?:-\d+|-n\s+\d+)\s+)?${logPath}(?:\s+${logPath})*\s*$`);
      const windowsLogPath = String.raw`(?:[A-Za-z0-9_./\\:@%+=-]+\.log|'[A-Za-z0-9_./\\ :@%+=-]+\.log'|"[A-Za-z0-9_./\\ :@%+=-]+\.log")`;
      const target = String.raw`(?:(?:-Path|-LiteralPath)\s+)?${windowsLogPath}`;
      const getContent = new RegExp(String.raw`^Get-Content\s+(?:-Tail\s+\d+\s+${target}|${target}\s+-Tail\s+\d+)\s*$`, 'i');
      if (script.split(/;|&&/).every(part => tail.test(part.trim()) || getContent.test(part.trim()))) return true;
    }
  }
  if (name !== 'subagent') return false;
  const action = record.action;
  return action === 'status' || action === 'list';
}

interface PendingToolUse {
  name: string;
  input: unknown;
  startedAt: number;
  callFingerprint?: string;
  burstRepeat?: boolean;
}

export interface ToolLoopEvidence {
  toolName: string;
  input: unknown;
  output: string;
  isError: boolean;
  startedAt: number;
  finishedAt: number;
}

interface ContractObservation {
  toolName: string;
  category: ToolContractErrorCategory;
}

export interface ToolLoopGuardOptions {
  consecutiveLimit?: number;
  windowSize?: number;
  windowDistinctLimit?: number;
  rotationWindowSize?: number;
  rotationDistinctLimit?: number;
  contractConsecutiveLimit?: number;
  pacedIntervalMs?: number;
  burstRepeatGapMs?: number;
  finalConsecutiveLimit?: number;
  finalStreakMs?: number;
  now?: () => number;
}

export type ToolLoopReason = 'consecutive' | 'pingpong' | 'rotation' | 'contract';

export type ToolLoopGuardVerdict =
  | { kind: 'ok' }
  | {
    kind: 'hard';
    reason: ToolLoopReason;
    count: number;
    toolName: string;
    contractCategory?: ToolContractErrorCategory;
    repeatedInvalidArgs?: true;
    repeatedIdenticalError?: true;
    invalidArgs?: ToolLoopInvalidArgsDetails;
    final: boolean;
  };

export class ToolLoopGuard {
  readonly consecutiveLimit: number;
  readonly windowSize: number;
  readonly windowDistinctLimit: number;
  readonly rotationWindowSize: number;
  readonly rotationDistinctLimit: number;
  readonly contractConsecutiveLimit: number;
  readonly pacedIntervalMs: number;
  readonly burstRepeatGapMs: number | undefined;
  readonly finalConsecutiveLimit: number;
  readonly finalStreakMs: number;
  private readonly now: () => number;

  private pendingToolUses = new Map<string, PendingToolUse>();
  private lastResultObservedValue = false;
  private lastResultCallFingerprintValue: string | null = null;
  private lastSuspectPatternValue: ReadonlySet<string> = new Set();

  private lastOrdinaryStartedAt: number | null = null;
  private lastOrdinaryFinishedAt: number | null = null;
  private lastSlowCodeModeExecFingerprint: string | null = null;
  private evidence: ToolLoopEvidence[] = [];
  private evidenceSequence = 0;
  private suspicionGraceResults = 0;

  private lastFullFingerprint: string | null = null;
  private consecutiveStreak = 0;
  private streakHasError = false;
  private consecutiveErrorStreak = 0;
  private streakResults = 0;
  private streakStartedAt = 0;

  private callWindow: {
    fingerprint: string;
    sequence: number;
    invalidArgs?: ToolLoopInvalidArgsDetails;
    invalidArgsKey?: string;
  }[] = [];
  private stableReadWindow: string[] = [];
  private lastStartByCall = new Map<string, number>();

  private lastContractKey: string | null = null;
  private contractStreak = 0;

  private activeContractBatchId: string | null = null;
  private activeContractKeys = new Set<string>();
  private previousContractKeys = new Set<string>();
  private contractStreakByKey = new Map<string, number>();

  constructor(options: ToolLoopGuardOptions = {}) {
    this.consecutiveLimit = options.consecutiveLimit ?? DEFAULT_CONSECUTIVE_LIMIT;
    this.windowSize = options.windowSize ?? DEFAULT_WINDOW_SIZE;
    this.windowDistinctLimit = options.windowDistinctLimit ?? DEFAULT_WINDOW_DISTINCT_LIMIT;
    this.rotationWindowSize = options.rotationWindowSize ?? DEFAULT_ROTATION_WINDOW_SIZE;
    this.rotationDistinctLimit = options.rotationDistinctLimit ?? DEFAULT_ROTATION_DISTINCT_LIMIT;
    this.contractConsecutiveLimit = options.contractConsecutiveLimit ?? DEFAULT_CONTRACT_CONSECUTIVE_LIMIT;
    this.pacedIntervalMs = options.pacedIntervalMs ?? DEFAULT_PACED_INTERVAL_MS;
    this.burstRepeatGapMs = options.burstRepeatGapMs;
    this.finalConsecutiveLimit = options.finalConsecutiveLimit ?? DEFAULT_FINAL_CONSECUTIVE_LIMIT;
    this.finalStreakMs = options.finalStreakMs ?? DEFAULT_FINAL_STREAK_MS;
    this.now = options.now ?? Date.now;
  }

  onToolUse(toolUseId: string, toolName: unknown, input: unknown): void {
    if (toolUseId.length === 0) return;
    if (typeof toolName !== 'string' || toolName.length === 0) return;
    const previous = this.pendingToolUses.get(toolUseId);
    const startedAt = previous?.startedAt ?? this.now();
    const pending: PendingToolUse = { name: toolName, input, startedAt };
    if (this.burstRepeatGapMs !== undefined) {
      const callFingerprint = fingerprintToolCall(toolName, input, null);
      if (previous?.callFingerprint === callFingerprint) {
        pending.burstRepeat = previous.burstRepeat;
      } else {
        if (previous?.callFingerprint !== undefined
          && this.lastStartByCall.get(previous.callFingerprint) === startedAt) {
          this.lastStartByCall.delete(previous.callFingerprint);
        }
        pending.burstRepeat = this.noteCallStart(callFingerprint, startedAt);
      }
      pending.callFingerprint = callFingerprint;
    }
    this.pendingToolUses.set(toolUseId, pending);
  }

  get currentStreakHasError(): boolean {
    return this.streakHasError;
  }

  get lastResultObserved(): boolean {
    return this.lastResultObservedValue;
  }

  get lastResultCallFingerprint(): string | null {
    return this.lastResultCallFingerprintValue;
  }

  hasPendingCallOutside(pattern: ReadonlySet<string>): boolean {
    for (const call of this.pendingToolUses.values()) {
      if (isPollingTool(call.name, call.input, false)) continue;
      if (!pattern.has(fingerprintToolCall(call.name, call.input, null))) return true;
    }
    return false;
  }

  get lastSuspectPattern(): ReadonlySet<string> {
    return this.lastSuspectPatternValue;
  }

  recentEvidence(): readonly ToolLoopEvidence[] {
    return [...this.evidence];
  }

  acceptCurrentPattern(graceResults: number): void {
    this.suspicionGraceResults = Math.max(this.suspicionGraceResults, graceResults);
  }

  onToolResult(
    toolUseId: string,
    output: string | null,
    isError = false,
    toolResultBatchId?: string,
  ): ToolLoopGuardVerdict {
    const toolUse = this.pendingToolUses.get(toolUseId);
    this.pendingToolUses.delete(toolUseId);
    this.lastResultObservedValue = false;
    this.lastResultCallFingerprintValue = null;
    if (!toolUse) return { kind: 'ok' };
    if (isPollingTool(toolUse.name, toolUse.input, isError)) return { kind: 'ok' };
    this.lastResultObservedValue = true;

    const finishedAt = this.now();
    const sequence = ++this.evidenceSequence;
    const invalidArgsReceipt = isError && output !== null ? readInvalidArgsReceipt(output) : null;
    const currentDetails = invalidArgsReceipt ? parseToolLoopInvalidArgsDetails({
      toolName: toolUse.name,
      errorCode: 'INVALID_ARGS',
      missing: invalidArgsReceipt.missing,
    }) : undefined;
    const invalidArgsKey = invalidArgsTargetKey(toolUse.name, toolUse.input);
    if (!isError) {
      for (const call of this.callWindow) {
        if (call.invalidArgs && call.invalidArgsKey === invalidArgsKey) {
          delete call.invalidArgs;
          delete call.invalidArgsKey;
        }
      }
    }
    const withInvalidArgs = (verdict: ToolLoopGuardVerdict): ToolLoopGuardVerdict => {
      if (verdict.kind !== 'hard') return verdict;
      let invalidArgs = currentDetails;
      if (!invalidArgs && !verdict.final && (verdict.reason === 'pingpong' || verdict.reason === 'rotation')) {
        const start = Math.max(0, this.callWindow.length - verdict.count);
        for (let i = this.callWindow.length - 1; i >= start; i--) {
          const call = this.callWindow[i]!;
          if (sequence - call.sequence >= EVIDENCE_SIZE) break;
          if (call.invalidArgs) {
            invalidArgs = call.invalidArgs;
            break;
          }
        }
      }
      return invalidArgs ? { ...verdict, invalidArgs } : verdict;
    };
    const previousFinishedAt = this.lastOrdinaryFinishedAt;
    const paced = (this.lastOrdinaryStartedAt !== null
      && toolUse.startedAt - this.lastOrdinaryStartedAt >= this.pacedIntervalMs)
      || (previousFinishedAt !== null && finishedAt - previousFinishedAt >= this.pacedIntervalMs);
    this.lastOrdinaryStartedAt = Math.max(this.lastOrdinaryStartedAt ?? toolUse.startedAt, toolUse.startedAt);
    this.lastOrdinaryFinishedAt = finishedAt;
    this.recordEvidence(toolUse, output ?? '[Tool output omitted; contents unknown]', isError);
    const fullFingerprint = output === null ? null : fingerprintToolCall(toolUse.name, toolUse.input, output);
    if (output === null) {
      this.lastFullFingerprint = null;
      this.consecutiveStreak = 0;
      this.streakHasError = false;
      this.consecutiveErrorStreak = 0;
      this.streakResults = 0;
      this.streakStartedAt = 0;
      this.stableReadWindow = [];
    }
    const callFingerprint = toolUse.callFingerprint ?? fingerprintToolCall(toolUse.name, toolUse.input, null);
    this.lastResultCallFingerprintValue = callFingerprint;
    const slowCodeModeExec = this.burstRepeatGapMs !== undefined
      && toolUse.name === 'exec' && CODEX_CODE_MODE_CALL_ID.test(toolUseId)
      && !isError && output !== null && output.length > 0
      && finishedAt - toolUse.startedAt >= this.burstRepeatGapMs;
    const repeatsSlowCodeModeExec = slowCodeModeExec
      && fullFingerprint === this.lastSlowCodeModeExecFingerprint
      && fullFingerprint === this.lastFullFingerprint
      && previousFinishedAt !== null && toolUse.startedAt >= previousFinishedAt
      && toolUse.startedAt - previousFinishedAt < this.burstRepeatGapMs;
    this.lastSlowCodeModeExecFingerprint = slowCodeModeExec ? fullFingerprint : null;
    const burstRepeat = toolUse.burstRepeat === true || repeatsSlowCodeModeExec;
    const inGrace = this.suspicionGraceResults > 0;
    if (inGrace && !burstRepeat) this.suspicionGraceResults -= 1;
    if (paced) {
      if (!READ_ONLY_TOOL_NAMES.has(toolUse.name)) this.stableReadWindow = [];
      if (fullFingerprint !== null) this.observeStreak(fullFingerprint, false, isError);
      return withInvalidArgs(this.finalVerdict(toolUse.name));
    }
    if (burstRepeat) {
      this.lastResultObservedValue = false;
      if (!READ_ONLY_TOOL_NAMES.has(toolUse.name)) this.stableReadWindow = [];
      if (fullFingerprint === null || fullFingerprint !== this.lastFullFingerprint) return { kind: 'ok' };
      this.observeStreak(fullFingerprint, false, isError);
      return withInvalidArgs(this.finalVerdict(toolUse.name));
    }
    const suspect = (verdict: ToolLoopGuardVerdict, pattern: Iterable<string>): ToolLoopGuardVerdict => {
      if (inGrace) return { kind: 'ok' };
      this.lastSuspectPatternValue = new Set(pattern);
      return verdict;
    };

    const contractCategory = isError && output !== null ? classifyToolContractError(toolUse.name, output) : null;
    if (toolResultBatchId !== undefined) {
      this.beginContractBatch(toolResultBatchId);
      if (contractCategory !== null) {
        const contractKey = `${toolUse.name}\n${contractCategory}`;
        if (!this.activeContractKeys.has(contractKey)) {
          this.activeContractKeys.add(contractKey);
          const streak = this.previousContractKeys.has(contractKey)
            ? (this.contractStreakByKey.get(contractKey) ?? 0) + 1
            : 1;
          this.contractStreakByKey.set(contractKey, streak);
          if (streak >= this.contractConsecutiveLimit) {
            return withInvalidArgs(suspect({
              kind: 'hard',
              reason: 'contract',
              count: streak,
              toolName: toolUse.name,
              contractCategory,
              final: false,
            }, [callFingerprint]));
          }
        }
      }
    } else {
      this.resetContractBatchState();
      if (contractCategory !== null) {
        const contractKey = `${toolUse.name}\n${contractCategory}`;
        this.contractStreak = contractKey === this.lastContractKey ? this.contractStreak + 1 : 1;
        this.lastContractKey = contractKey;
        if (this.contractStreak >= this.contractConsecutiveLimit) {
          return withInvalidArgs(suspect({
            kind: 'hard',
            reason: 'contract',
            count: this.contractStreak,
            toolName: toolUse.name,
            contractCategory,
            final: false,
          }, [callFingerprint]));
        }
      } else {
        this.lastContractKey = null;
        this.contractStreak = 0;
      }
    }

    if (fullFingerprint !== null && READ_ONLY_TOOL_NAMES.has(toolUse.name)) {
      this.stableReadWindow.push(fullFingerprint);
      if (this.stableReadWindow.length > STABLE_READ_WINDOW_SIZE) this.stableReadWindow.shift();
      if (this.stableReadWindow.length === STABLE_READ_WINDOW_SIZE) {
        const counts = new Map<string, number>();
        for (const fingerprint of this.stableReadWindow) {
          counts.set(fingerprint, (counts.get(fingerprint) ?? 0) + 1);
        }
        const repeated = [...counts.values()].reduce((sum, count) =>
          sum + (count >= STABLE_READ_MIN_REPEATS ? count : 0), 0);
        if (counts.size <= STABLE_READ_DISTINCT_LIMIT &&
          repeated >= Math.ceil(STABLE_READ_WINDOW_SIZE * 0.9)) {
          return withInvalidArgs({
            kind: 'hard', reason: 'rotation', count: STABLE_READ_WINDOW_SIZE, toolName: toolUse.name, final: true,
          });
        }
      }
    } else {
      this.stableReadWindow = [];
    }

    if (fullFingerprint !== null) this.observeStreak(fullFingerprint, true, isError);
    const final = this.finalVerdict(toolUse.name);
    if (final.kind === 'hard') return withInvalidArgs(final);
    if (this.consecutiveStreak >= this.consecutiveLimit) {
      let repeatedInvalidArgs = false;
      let repeatedIdenticalError = false;
      if (!inGrace && isError && output !== null) {
        const isSchedulerTool = toolUse.name === 'mcp__cindy_scheduler__call_tool'
          || toolUse.name === 'mcp:cindy_scheduler:call_tool';
        const repeatedError = this.consecutiveErrorStreak >= this.consecutiveLimit;
        repeatedInvalidArgs = isSchedulerTool
          && repeatedError
          && isSchedulerArgumentRejection(output);
        repeatedIdenticalError = !isSchedulerTool && repeatedError;
      }
      return withInvalidArgs(suspect({
        ...(repeatedInvalidArgs ? { repeatedInvalidArgs: true as const } : {}),
        ...(repeatedIdenticalError ? { repeatedIdenticalError: true as const } : {}),
        kind: 'hard',
        reason: 'consecutive',
        count: this.consecutiveStreak,
        toolName: toolUse.name,
        final: false,
      }, [callFingerprint]));
    }

    this.callWindow.push({
      fingerprint: callFingerprint,
      sequence,
      ...(currentDetails ? { invalidArgs: currentDetails, invalidArgsKey } : {}),
    });
    const bufferSize = Math.max(this.windowSize, this.rotationWindowSize);
    if (this.callWindow.length > bufferSize) this.callWindow.shift();

    if (this.callWindow.length >= this.windowSize) {
      const recent = this.callWindow.slice(-this.windowSize).map(call => call.fingerprint);
      const distinct = new Set(recent).size;
      if (distinct <= this.windowDistinctLimit) {
        return withInvalidArgs(suspect({
          kind: 'hard',
          reason: 'pingpong',
          count: recent.length,
          toolName: toolUse.name,
          final: false,
        }, recent));
      }
    }

    if (this.callWindow.length >= this.rotationWindowSize) {
      const recent = this.callWindow.slice(-this.rotationWindowSize).map(call => call.fingerprint);
      const distinct = new Set(recent).size;
      if (distinct <= this.rotationDistinctLimit) {
        return withInvalidArgs(suspect({
          kind: 'hard',
          reason: 'rotation',
          count: recent.length,
          toolName: toolUse.name,
          final: false,
        }, recent));
      }
    }

    return { kind: 'ok' };
  }

  resetTurn(): void {
    this.pendingToolUses.clear();
    this.resetPatternState();
  }

  private noteCallStart(callFingerprint: string, startedAt: number): boolean {
    const previous = this.lastStartByCall.get(callFingerprint);
    this.lastStartByCall.delete(callFingerprint);
    this.lastStartByCall.set(callFingerprint, previous === undefined ? startedAt : Math.max(previous, startedAt));
    if (this.lastStartByCall.size > MAX_TRACKED_CALL_STARTS) {
      const oldest = this.lastStartByCall.keys().next().value;
      if (oldest !== undefined) this.lastStartByCall.delete(oldest);
    }
    return this.burstRepeatGapMs !== undefined && previous !== undefined
      && startedAt - previous < this.burstRepeatGapMs;
  }

  private observeStreak(fingerprint: string, counted: boolean, isError = false): void {
    if (fingerprint === this.lastFullFingerprint) {
      this.streakHasError ||= isError;
      if (counted) {
        this.consecutiveStreak += 1;
        this.consecutiveErrorStreak = isError ? this.consecutiveErrorStreak + 1 : 0;
      } else if (!isError) {
        this.consecutiveErrorStreak = 0;
      }
      this.streakResults += 1;
      return;
    }
    this.lastFullFingerprint = fingerprint;
    this.streakHasError = isError;
    this.consecutiveStreak = counted ? 1 : 0;
    this.consecutiveErrorStreak = counted && isError ? 1 : 0;
    this.streakResults = 1;
    this.streakStartedAt = this.now();
  }

  private finalVerdict(toolName: string): ToolLoopGuardVerdict {
    if (this.consecutiveStreak >= this.finalConsecutiveLimit) {
      return { kind: 'hard', reason: 'consecutive', count: this.consecutiveStreak, toolName, final: true };
    }
    if (this.streakResults >= this.consecutiveLimit && this.now() - this.streakStartedAt >= this.finalStreakMs) {
      return { kind: 'hard', reason: 'consecutive', count: this.streakResults, toolName, final: true };
    }
    return { kind: 'ok' };
  }

  private recordEvidence(toolUse: PendingToolUse, output: string, isError: boolean): void {
    this.evidence.push({
      toolName: toolUse.name,
      input: captureEvidenceValue(toolUse.input, 0),
      output: captureEvidence(output),
      isError,
      startedAt: toolUse.startedAt,
      finishedAt: this.now(),
    });
    if (this.evidence.length > EVIDENCE_SIZE) this.evidence.shift();
  }

  private resetPatternState(): void {
    this.lastFullFingerprint = null;
    this.consecutiveStreak = 0;
    this.streakHasError = false;
    this.consecutiveErrorStreak = 0;
    this.streakResults = 0;
    this.streakStartedAt = 0;
    this.lastOrdinaryStartedAt = null;
    this.lastOrdinaryFinishedAt = null;
    this.lastSlowCodeModeExecFingerprint = null;
    this.evidence = [];
    this.evidenceSequence = 0;
    this.suspicionGraceResults = 0;
    this.callWindow = [];
    this.stableReadWindow = [];
    this.lastStartByCall.clear();
    this.lastContractKey = null;
    this.contractStreak = 0;
    this.resetContractBatchState();
  }

  private beginContractBatch(batchId: string): void {
    if (this.activeContractBatchId === batchId) return;

    this.lastContractKey = null;
    this.contractStreak = 0;
    this.previousContractKeys = this.activeContractKeys;
    this.activeContractKeys = new Set<string>();
    for (const key of this.contractStreakByKey.keys()) {
      if (!this.previousContractKeys.has(key)) this.contractStreakByKey.delete(key);
    }
    this.activeContractBatchId = batchId;
  }

  private resetContractBatchState(): void {
    this.activeContractBatchId = null;
    this.activeContractKeys = new Set<string>();
    this.previousContractKeys = new Set<string>();
    this.contractStreakByKey = new Map<string, number>();
  }
}

function captureEvidenceValue(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return captureEvidence(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= EVIDENCE_MAX_DEPTH) return '[nested]';
  if (Array.isArray(value)) {
    return value.slice(0, EVIDENCE_MAX_ENTRIES).map((item) => captureEvidenceValue(item, depth + 1));
  }
  const copy: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value).slice(0, EVIDENCE_MAX_ENTRIES)) {
    copy[key] = captureEvidenceValue(item, depth + 1);
  }
  return copy;
}

const TRAILING_TOKEN_FRAGMENT_RE = /[A-Za-z0-9_\-+/=.:@%~]+$/;

export function captureEvidence(text: string): string {
  if (text.length <= EVIDENCE_CAPTURE_LIMIT) return text;
  const cut = text.slice(0, EVIDENCE_CAPTURE_LIMIT);
  const lastNewline = cut.lastIndexOf('\n');
  let kept = lastNewline >= 0 ? cut.slice(0, lastNewline + 1) : cut.replace(TRAILING_TOKEN_FRAGMENT_RE, '');
  if (lastNewline < 0) {
    for (const quote of ['"', "'"]) {
      if ((kept.split(quote).length - 1) % 2 === 1) kept = kept.slice(0, kept.lastIndexOf(quote));
    }
  }
  return `${kept}…(+${text.length - kept.length} chars)`;
}

function fingerprintToolCall(toolName: string, input: unknown, output: string | null): string {
  const hash = createHash('sha256');
  hash.update('tool:');
  hash.update(toolName);
  hash.update('\ninput:');
  writeStableValue(hash, input, new WeakSet<object>());
  if (output !== null) {
    hash.update('\noutput:');
    hash.update(output);
  }
  return hash.digest('hex');
}

function writeStableValue(hash: Hash, value: unknown, seen: WeakSet<object>): void {
  if (value === null) {
    hash.update('null');
    return;
  }

  const t = typeof value;
  if (t === 'string') {
    hash.update(JSON.stringify(value));
    return;
  }
  if (t === 'number' || t === 'boolean') {
    hash.update(String(value));
    return;
  }
  if (t === 'undefined') {
    hash.update('undefined');
    return;
  }
  if (t === 'bigint') {
    hash.update(`bigint:${String(value)}`);
    return;
  }
  if (t === 'symbol' || t === 'function') {
    hash.update(t);
    return;
  }

  const obj = value as object;
  if (seen.has(obj)) {
    hash.update('"[Circular]"');
    return;
  }
  seen.add(obj);

  if (Array.isArray(value)) {
    hash.update('[');
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) hash.update(',');
      writeStableValue(hash, value[i], seen);
    }
    hash.update(']');
    seen.delete(obj);
    return;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  hash.update('{');
  keys.forEach((key, index) => {
    if (index > 0) hash.update(',');
    hash.update(JSON.stringify(key));
    hash.update(':');
    writeStableValue(hash, record[key], seen);
  });
  hash.update('}');
  seen.delete(obj);
}
