import { isFeishuGeneratedReply } from '@cindy/maker-shared/execution-policy';
import { hasCurrentFeishuOutput } from './channelToolScope.js';
import type { TurnPermissionPolicy } from '@cindy/maker-core';

import {
  checkDestructiveToolCall,
  type GuardResult,
} from '../../destructiveGuard';

function record(value: unknown): Record<string, unknown> | null {
  let candidate = value;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return null;
    }
  }
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  return candidate as Record<string, unknown>;
}

const DESTRUCTIVE_INNER_NAME_RE = /(?:^|_)(?:merge|system_write|overwrite)(?:_|$)/i;

const SCHEDULER_EXECUTION_TOOL_NAMES = new Set([
  'schedule_create', 'schedule_update', 'schedule_set_pre_run_hook',
  'schedule_resume', 'schedule_run_now',
]);

function schedulerExecutionNeedsConfirmation(toolName: string): boolean {
  return SCHEDULER_EXECUTION_TOOL_NAMES.has(toolLeafName(toolName));
}

function isOpaqueWriteToolName(toolName: string): boolean {
  const normalized = toolName.toLowerCase();
  return normalized === 'file_change' || normalized === 'permissions';
}

interface InnerCall {
  name: string;
  args: Record<string, unknown> | null;
}

function dispatcherKind(toolName: string): 'call-tool' | 'ghost-call' | null {
  const normalized = toolName.toLowerCase();
  if (normalized === 'call_tool' || normalized.endsWith('__call_tool')) return 'call-tool';
  if (normalized === 'ghost_call' || normalized.endsWith('__ghost_call')) return 'ghost-call';
  return null;
}

function* unwrapInnerCalls(
  outerToolName: string,
  input: unknown,
  depth = 0,
): Generator<InnerCall> {
  if (depth > 3) return;
  const rec = record(input);
  if (!rec) return;

  const toolParams = record(rec.toolParams);
  if (typeof toolParams?.name === 'string') {
    yield { name: toolParams.name, args: record(toolParams.args) ?? toolParams };
    if (dispatcherKind(toolParams.name)) {
      yield* unwrapInnerCalls(toolParams.name, toolParams.args, depth + 1);
    }
  }

  if (dispatcherKind(outerToolName) === 'call-tool' && typeof rec.name === 'string') {
    yield { name: rec.name, args: record(rec.args) ?? rec };
    if (dispatcherKind(rec.name)) {
      yield* unwrapInnerCalls(rec.name, rec.args, depth + 1);
    }
  }

  if (dispatcherKind(outerToolName) === 'ghost-call' && typeof rec.tool === 'string') {
    yield { name: rec.tool, args: record(rec.args) ?? rec };
    if (dispatcherKind(rec.tool)) {
      yield* unwrapInnerCalls(rec.tool, rec.args, depth + 1);
    }
  }
}

export function checkChannelDestructiveToolCall(
  toolName: string,
  input: unknown,
  metadata?: Record<string, unknown>,
): GuardResult {
  const acpPolicyToolName = metadata?.acpPolicyToolName;
  const acpReportedToolName = metadata?.acpReportedToolName;
  const command = record(input)?.command;
  if (metadata?.acpToolKind === 'execute' && (typeof command !== 'string' || command.trim() === '')) {
    return { destructive: true, reason: 'ACP command missing' };
  }
  if (typeof acpPolicyToolName === 'string' && acpPolicyToolName !== toolName) {
    const canonical = checkChannelDestructiveToolCall(acpPolicyToolName, input);
    if (canonical.destructive) return canonical;
  }
  if (typeof acpReportedToolName === 'string' && acpReportedToolName !== toolName
    && acpReportedToolName !== acpPolicyToolName) {
    const reported = checkChannelDestructiveToolCall(acpReportedToolName, input);
    if (reported.destructive) return reported;
  }
  const direct = checkDestructiveToolCall(toolName, record(input));
  if (direct.destructive) return direct;
  for (const inner of unwrapInnerCalls(toolName, input)) {
    const nested = checkDestructiveToolCall(inner.name, inner.args);
    if (nested.destructive) return nested;
  }
  return { destructive: false };
}

function piManagementNeedsConfirmation(toolName: string, input: unknown): boolean {
  const name = toolLeafName(toolName);
  if (name !== 'cindy_pi_command' && name !== 'cindy_pi_extension') return false;
  const payload = record(input);
  if (!Array.isArray(payload?.args) || payload.action !== undefined || payload.source !== undefined) return true;
  const args = payload.args;
  if (args.some(arg => typeof arg !== 'string')) return true;
  if (args.length === 1 && ['--version', '-v', '--help', '-h', 'list'].includes(args[0])) return false;
  if (args.length === 2 && args[0] === 'list' && ['--no-approve', '-na'].includes(args[1])) return false;
  if (args.length === 2 && ['install', 'update', 'remove', 'uninstall', 'list', 'config'].includes(args[0])
      && ['--help', '-h'].includes(args[1])) return false;
  return true;
}

export function channelForceConfirmToolCall(toolName: string, input: unknown): boolean {
  if (checkChannelDestructiveToolCall(toolName, input).destructive) return true;
  if (piManagementNeedsConfirmation(toolName, input)) return true;
  if (schedulerExecutionNeedsConfirmation(toolName)) return true;

  for (const inner of unwrapInnerCalls(toolName, input)) {
    if (piManagementNeedsConfirmation(inner.name, inner.args)
        || schedulerExecutionNeedsConfirmation(inner.name)
        || isOpaqueWriteToolName(inner.name) || DESTRUCTIVE_INNER_NAME_RE.test(inner.name)) {
      return true;
    }
  }

  return isOpaqueWriteToolName(toolName);
}

const READ_ONLY_CHANNEL_TOOL_LEAVES = new Set([
  'read',
  'glob',
  'grep',
  'ls',
  'notebookread',
  'list_tools',
]);

function namespacedToolLeaf(normalized: string): string | null {
  if (!/^[\w.-]+(?:::[\w.-]+)*$/.test(normalized)) return null;
  const lastColon = normalized.lastIndexOf('::');
  const lastSegment = lastColon >= 0 ? normalized.slice(lastColon + 2) : normalized;
  const lastDoubleUnderscore = lastSegment.length >= 4
    ? lastSegment.lastIndexOf('__', lastSegment.length - 3)
    : -1;
  if (lastDoubleUnderscore >= 1) return lastSegment.slice(lastDoubleUnderscore + 2);
  if (lastColon >= 1) return lastSegment;
  return null;
}

function toolLeafName(toolName: string): string {
  const normalized = toolName.toLowerCase();
  const mcp = namespacedToolLeaf(normalized);
  if (mcp) return mcp;
  const last = normalized.split(/[:/]/).pop();
  return last || normalized;
}

export function isReadOnlyChannelToolName(toolName: string): boolean {
  return READ_ONLY_CHANNEL_TOOL_LEAVES.has(toolLeafName(toolName));
}

export function channelForceConfirmMutatingToolCall(toolName: string, input: unknown): boolean {
  if (channelForceConfirmToolCall(toolName, input)) return true;
  const inners = [...unwrapInnerCalls(toolName, input)];
  if (inners.length > 0) {
    return inners.some((inner) => !isReadOnlyChannelToolName(inner.name));
  }
  return !isReadOnlyChannelToolName(toolName);
}

const MEMORY_ACTION_NAME_RE = /^memory_[a-z_]+$/;

export function isCindyMemoryToolCall(toolName: string, input: unknown): boolean {
  const normalized = toolName.toLowerCase();
  if (normalized.startsWith('mcp__cindy_memory__')) {
    return normalized !== 'mcp__cindy_memory__list_tools';
  }
  if (normalized === 'mcp:cindy_memory') {
    const inner = record(record(input)?.toolParams)?.name;
    return !(typeof inner === 'string' && inner.toLowerCase() === 'list_tools');
  }
  if (normalized.startsWith('mcp:cindy_memory:')) {
    return normalized !== 'mcp:cindy_memory:list_tools';
  }
  if (normalized.startsWith('cindy_memory___')) {
    return normalized !== 'cindy_memory___list_tools';
  }
  if (normalized.startsWith('mcp_cindy_memory_')) {
    return normalized !== 'mcp_cindy_memory_list_tools';
  }
  if (MEMORY_ACTION_NAME_RE.test(toolLeafName(toolName))) return true;
  for (const inner of unwrapInnerCalls(toolName, input)) {
    if (MEMORY_ACTION_NAME_RE.test(inner.name.toLowerCase())) return true;
  }
  return false;
}

export function isGuestTurnAuthority(
  context: TurnPermissionPolicy['autoReviewContext'] | undefined,
): boolean {
  if (!context) return false;
  return context.requesterAuthority === 'guest'
    || (context.requesterAuthority === 'unknown' && context.source === 'group');
}

export function channelGuestForceConfirmToolCall(toolName: string, input: unknown): boolean {
  return channelForceConfirmToolCall(toolName, input) || isCindyMemoryToolCall(toolName, input);
}

export function channelGuestForceConfirmMutatingToolCall(
  this: Pick<TurnPermissionPolicy, 'origin'> | void, toolName: string, input: unknown,
): boolean {
  const origin = this?.origin;
  if (origin?.kind === 'im' && origin.channel === 'feishu' && origin.taskId &&
      (toolName === 'mcp:cindy_feishu_bot' || toolName === 'mcp__cindy_feishu_bot__send_file')) {
    const messageId = origin.taskId;
    const call = toolName === 'mcp:cindy_feishu_bot' ? record(input) : null;
    const params = toolName === 'mcp__cindy_feishu_bot__send_file' ? input
      : call?.serverName === 'cindy_feishu_bot' && call.toolName === 'send_file' ? call.toolParams : null;
    if (isFeishuGeneratedReply('cindy_feishu_bot', 'send_file', params,
      reference => hasCurrentFeishuOutput(reference, { messageId }))) {
      return channelGuestForceConfirmToolCall(toolName, input);
    }
  }
  return channelForceConfirmMutatingToolCall(toolName, input) || isCindyMemoryToolCall(toolName, input);
}

export function sharedTaskGuestForceConfirmToolCall(toolName: string, input: unknown): boolean {
  return isCindyMemoryToolCall(toolName, input);
}

export function createSharedTaskGuestMemoryTurnPolicy(): TurnPermissionPolicy {
  return {
    origin: { kind: 'desktop' },
    confirmationSurface: 'desktop',
    autoReviewContext: { source: 'group', requesterAuthority: 'guest' },
    forceConfirmToolCall: sharedTaskGuestForceConfirmToolCall,
  };
}

export function withGuestMemoryConfirmation(policy: TurnPermissionPolicy): TurnPermissionPolicy {
  if (!isGuestTurnAuthority(policy.autoReviewContext)) return policy;
  const current = policy.forceConfirmToolCall;
  if (current === channelGuestForceConfirmToolCall || current === channelGuestForceConfirmMutatingToolCall) {
    return policy;
  }
  const next: TurnPermissionPolicy['forceConfirmToolCall'] =
    current === channelForceConfirmToolCall
      ? channelGuestForceConfirmToolCall
      : current === channelForceConfirmMutatingToolCall
        ? channelGuestForceConfirmMutatingToolCall
        : (toolName, input) =>
            current.call(policy, toolName, input) || isCindyMemoryToolCall(toolName, input);
  return { ...policy, forceConfirmToolCall: next };
}
