import { parseAgentErrorCode, requiresAgentErrorConfigurationChange } from './errorRedaction.js';
import type { ToolLoopErrorKind } from './toolLoopError.js';

export const UI_ACTION_TRIGGER_PREFIX = '[UI_ACTION_TRIGGER]';

export const REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX = 'remote-exec-bg:';
export const INPUT_HANDOFF_RESULT_CLIENT_ID_PREFIX = 'input-handoff-result:';
export const BOT_AUTHORIZATION_RESUME_CLIENT_ID_PREFIX = 'bot-authorization-resume:';

export function isRemoteExecBackgroundWakeupClientId(clientId: unknown): boolean {
  return typeof clientId === 'string' && clientId.startsWith(REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX);
}

export const APP_EXIT_INTERRUPTED_REASON = 'app-exit-interrupted';
export const REMOTE_RUN_ENDED_REASON = 'remote_agent_run_ended';
export const REMOTE_RUN_MANUAL_RECOVERY_REASON = 'remote_agent_manual_recovery';

export type RemoteRunInterruptionKey = 'remoteRunWaiting' | 'remoteRunEnded' | 'remoteRunManual';

export function remoteRunInterruptionKey(
  reason: unknown,
  message: string,
  recoveryWait?: { reason?: unknown } | null,
): RemoteRunInterruptionKey | undefined {
  if (reason !== REMOTE_RUN_ENDED_REASON && reason !== REMOTE_RUN_MANUAL_RECOVERY_REASON) return undefined;
  const code = parseAgentErrorCode(message)?.code;
  if (reason === REMOTE_RUN_MANUAL_RECOVERY_REASON) {
    return !code || code === 'REMOTE_AGENT_UNAVAILABLE' ? 'remoteRunManual' : undefined;
  }
  if (code !== 'REMOTE_AGENT_UNAVAILABLE') return undefined;
  return recoveryWait?.reason === 'remote-device' ? 'remoteRunWaiting' : 'remoteRunEnded';
}

export function canContinueFailedTurn(input: {
  error: string | null;
  retryText: string | null;
  running: boolean;
  hostCanContinue: boolean;
}): boolean {
  return Boolean(input.error && !input.retryText && !input.running && input.hostCanContinue
    && !requiresAgentErrorConfigurationChange(input.error));
}

export function isSyntheticTriggerText(text: string): boolean {
  return text.startsWith(UI_ACTION_TRIGGER_PREFIX);
}

export function isSyntheticTriggerContent(content: unknown): boolean {
  return isSyntheticTriggerText(readUserText(content));
}

function readUserText(content: unknown): string {
  if (typeof content === 'string' && content.trimStart().startsWith('{')) {
    try { content = JSON.parse(content) as unknown; }
    catch { return ''; }
  }
  const text = typeof content === 'string' ? content
    : (content as { text?: unknown } | null)?.text;
  return typeof text === 'string' ? text : '';
}

const CONTINUE_COMMON =
  ' Review the conversation above to determine how far the task progressed,' +
  ' then continue from where it left off.' +
  ' Do not repeat steps that already completed and had external effects' +
  ' (messages or comments already sent, commits already pushed, files already written).';

export const INTERRUPTED_TOOL_RESULT_GUIDANCE =
  'If the interruption left the last tool call marked as failed, interrupted, canceled, or \'rejected by user\',' +
  ' that result came from the interruption, not from the user: check what actually took effect,' +
  ' then continue without asking the user about it.';

export const CONTINUE_AFTER_APP_EXIT_PROMPT =
  `${UI_ACTION_TRIGGER_PREFIX} The previous turn was interrupted because the app exited mid-run.` +
  CONTINUE_COMMON;

export const CONTINUE_AFTER_ERROR_PROMPT =
  `${UI_ACTION_TRIGGER_PREFIX} The previous turn errored partway through.` +
  CONTINUE_COMMON;

const REMOTE_RUN_ENDED_CONTINUATION_BASE =
  `${UI_ACTION_TRIGGER_PREFIX} The connection to the device executing this task was interrupted and the remote run has ended. The previous turn may or may not have completed.` +
  CONTINUE_COMMON;

export const CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT =
  `${REMOTE_RUN_ENDED_CONTINUATION_BASE} ${INTERRUPTED_TOOL_RESULT_GUIDANCE}`;

export function isRemoteRunEndedContinuationPrompt(text: string): boolean {
  return text.startsWith(REMOTE_RUN_ENDED_CONTINUATION_BASE);
}

export interface ToolLoopRecoverySummary {
  kind: ToolLoopErrorKind;
  count: number;
  toolName?: string;
}

const TOOL_LOOP_PATTERN_HINTS: Record<ToolLoopErrorKind, string> = {
  consecutive: 'the same call repeated with identical arguments',
  pingpong: 'a small set of calls alternating with each other',
  rotation: 'a small set of calls rotating through each other',
  contract: 'the same call failing the same way repeatedly',
};

const TOOL_LOOP_RECOVERY_TOOL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export function buildToolLoopRecoveryNote(summary: ToolLoopRecoverySummary): string {
  const toolName = summary.toolName && TOOL_LOOP_RECOVERY_TOOL_NAME_PATTERN.test(summary.toolName)
    ? summary.toolName
    : undefined;
  const tool = toolName ? `, tool \`${toolName}\`` : '';
  return '[CINDY_TOOL_LOOP_RECOVERY v1]\n'
    + 'The previous turn was stopped by the repeated tool call guard, not by a transient failure.\n'
    + `Guard counters: ${summary.count} repeated calls, pattern ${summary.kind}`
    + ` (${TOOL_LOOP_PATTERN_HINTS[summary.kind]})${tool}.\n`
    + 'Do not repeat the same call with the same arguments. Re-read the current file or state and'
    + ' check the actual difference before editing again, then either apply a correct change or'
    + ' state why the task cannot progress. If the conversation is too large or this approach is'
    + ' wrong, say so and ask for a compacted or new task instead of retrying.';
}

const CONTINUATION_PROMPTS = [
  CONTINUE_AFTER_APP_EXIT_PROMPT,
  CONTINUE_AFTER_ERROR_PROMPT,
  REMOTE_RUN_ENDED_CONTINUATION_BASE,
  CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT,
];

export function syntheticTriggerKind(text: string): 'continue' | 'generic' | null {
  if (!isSyntheticTriggerText(text)) return null;
  return CONTINUATION_PROMPTS.some(prompt =>
    text === prompt || text.startsWith(`${prompt}\n\n[CINDY_RECOVERY_CHECKPOINT v1]`),
  ) ? 'continue' : 'generic';
}

export function isContinuationMessage(message: {
  role?: string | null;
  content?: unknown;
  agentMeta?: object | null;
  systemCardType?: string;
  isContinuationTrigger?: boolean;
}): boolean {
  if (message.role !== 'user') return false;
  if (message.isContinuationTrigger === true
    || (message.agentMeta as { autoResume?: unknown } | null)?.autoResume === true
    || message.systemCardType === 'auto-resume') return true;
  return syntheticTriggerKind(readUserText(message.content)) === 'continue';
}

export const INPUT_HANDOFF_ENDED_PREFIX = '[Input handoff ended]';

export interface InputHandoffEndRecord {
  status: 'succeeded' | 'cancelled' | 'failed' | 'expired';
  nothingToFill: boolean;
  steps: number;
  origin?: string;
  app?: string;
  answeredOn?: { kind: 'this_computer' | 'phone' | 'another_device' } | { kind: 'named'; name: string };
}

const END_STATUSES = new Set(['succeeded', 'cancelled', 'failed', 'expired']);
const QUOTED = '"(?:[^"\\\\]|\\\\.)*"';

function readQuoted(text: string, key: string): string | undefined {
  const match = new RegExp(`(?:^| )${key}=(${QUOTED})`).exec(text);
  if (!match) return undefined;
  try {
    const value = JSON.parse(match[1]) as unknown;
    return typeof value === 'string' && value.trim() ? value.trim().slice(0, 200) : undefined;
  } catch {
    return undefined;
  }
}

export function parseInputHandoffEndRecord(content: string): InputHandoffEndRecord | null {
  const text = content.startsWith(UI_ACTION_TRIGGER_PREFIX) ? content.slice(UI_ACTION_TRIGGER_PREFIX.length) : content;
  if (!text.startsWith(INPUT_HANDOFF_ENDED_PREFIX)) return null;
  const facts = text.slice(INPUT_HANDOFF_ENDED_PREFIX.length);
  const status = / status=(\w+)/.exec(facts)?.[1];
  const steps = Number(/ steps=(\d+)/.exec(facts)?.[1]);
  if (!status || !END_STATUSES.has(status) || !Number.isSafeInteger(steps)) return null;
  const origin = / origin=([^\s"]+)/.exec(facts)?.[1]?.replace(/\.$/, '');
  const app = readQuoted(facts, 'app');
  const answered = / answered_on=(this_computer|phone|another_device)\b/.exec(facts)?.[1];
  const answeredName = answered ? undefined : readQuoted(facts, 'answered_on');
  return {
    status: status as InputHandoffEndRecord['status'],
    nothingToFill: / failure=nothing_to_fill\b/.test(facts),
    steps,
    ...(origin ? { origin: origin.slice(0, 300) } : {}),
    ...(app ? { app } : {}),
    ...(answered
      ? { answeredOn: { kind: answered as 'this_computer' | 'phone' | 'another_device' } }
      : answeredName
        ? { answeredOn: { kind: 'named' as const, name: answeredName } }
        : {}),
  };
}

export type InputHandoffRecordKey =
  | 'nothingToFill' | 'cancelled' | 'expired' | 'failed' | 'done'
  | 'doneOn' | 'doneHost' | 'donePhone' | 'doneElsewhere';

export function inputHandoffRecordMessage(record: InputHandoffEndRecord): {
  key: InputHandoffRecordKey;
  params?: { count: number; device?: string };
} {
  if (record.nothingToFill) return { key: 'nothingToFill' };
  if (record.status !== 'succeeded') return { key: record.status };
  const count = record.steps;
  const on = record.answeredOn;
  if (count < 1 || !on) return { key: 'done' };
  if (on.kind === 'named') return { key: 'doneOn', params: { count, device: on.name } };
  if (on.kind === 'this_computer') return { key: 'doneHost', params: { count } };
  if (on.kind === 'phone') return { key: 'donePhone', params: { count } };
  return { key: 'doneElsewhere', params: { count } };
}

export function inputHandoffRecordHost(origin?: string): string | undefined {
  if (!origin) return undefined;
  try {
    return new URL(origin).host || undefined;
  } catch {
    return undefined;
  }
}
