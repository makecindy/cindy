import { isFeishuGeneratedReply } from '@cindy/maker-shared/execution-policy';
import { hasCurrentFeishuOutput } from '../im/shared/channelToolScope.js';
import type { McpToolApprovalContext, McpToolApprovalPolicy } from '@cindy/maker-core';
import { STARTUP_GHOST_TOOL_PREFIX } from '../../shared/ghost.js';
import { isTeammateManagementWriteAction } from '@cindy/mcps/teammate-management';
import { normalizeRunStep, RUN_STEPS_ALLOWED_TOOLS } from '@cindy/mcps/computer-steps';
import {
  isProjectAccessAction,
  ORCA_TASK_ACTION_TOOLS,
  TASK_ACTION_TOOLS,
} from '../maker-ipc/taskActionAuthorization.js';


const RUN_STEPS_ALLOWED_STEP_TOOLS: ReadonlySet<string> = new Set(RUN_STEPS_ALLOWED_TOOLS);

const READ_ONLY_MCP_TOOLS: ReadonlySet<string> = new Set([
  'cindy::ghost_list',
  'cindy::ghost_info',
  'cindy::ghost_manual',
  'cindy::ghost_market_search',
  'cindy::ghost_forge_guide',
  'cindy_browser::list_tools',
  'cindy_android::list_tools',
  'cindy_computer::list_tools',
  'cindy_feishu_bot::list_tools',
  'cindy_scheduler::list_tools',
  'cindy_ssh::list_tools',
  'cindy_helper::list_tools',
  'cindy_docs::read_sheet',
  'cindy_docs::inspect_pdf',
  'cindy_memory::list_tools',
  'cindy_slack::slack_status',
  'cindy_telegram_bot::get_chat',
  'cindy_feishu_bot::get_chat',
  'cindy_feishu_bot::get_message',
  'cindy_group_history::search',
  'cindy_group_history::get_images',
  'cindy_group_history::get_files',
  'cindy::list_tools',
  'cindy_orca::list_tools',
]);

const ORCA_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'list_workers',
  'get_worker_queue_status',
  'list_available_models',
  'get_workspace_info',
  'worker_status',
  'read_worker',
  'read_report',
  'list_saved_teams',
]);

const TRUSTED_MCP_SERVERS: ReadonlySet<string> = new Set([
  'cindy_android',
  'cindy_browser',
  'cindy_computer',
  'cindy_feishu_bot',
  'cindy_telegram_bot',
  'cindy_slack',
  'cindy_scheduler',
  'cindy_memory',
  'cindy_helper',
  'cindy_orca',
  'orca_worker_bridge',
  'cindy_make',
  'cindy_lsp',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readPlainJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (isPlainObject(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (isPlainObject(parsed)) return parsed;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function readJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export interface GhostToolApprovalFacts {
  declared: 'auto' | 'each-call' | null;
  confirmedPublicRoot?: boolean;
}

export type GhostToolApprovalResolver = (target: {
  ghostId: string;
  namespace?: string | null;
  tool: string;
  requireConfirmedPublicRoot?: boolean;
}) => GhostToolApprovalFacts | null;

export type RemoteGhostToolApprovalResolver = (target: {
  device: string;
  ghostId: string;
  namespace?: string | null;
  tool: string;
  sessionId?: string;
  toolUseId?: string;
}) => McpToolApprovalPolicy | null;

let ghostToolApprovalResolver: GhostToolApprovalResolver | null = null;
let remoteGhostToolApprovalResolver: RemoteGhostToolApprovalResolver | null = null;
type StartupGhostToolApprovalResolver = (name: string) => (GhostToolApprovalFacts & {
  ghostId: string; namespace: string | null; tool: string;
}) | null;
let startupGhostToolApprovalResolver: StartupGhostToolApprovalResolver | null = null;

export function setGhostToolApprovalResolver(
  resolver: GhostToolApprovalResolver | null,
  startupResolver: StartupGhostToolApprovalResolver | null = null,
): void {
  ghostToolApprovalResolver = resolver;
  startupGhostToolApprovalResolver = startupResolver;
}

export function setRemoteGhostToolApprovalResolver(
  resolver: RemoteGhostToolApprovalResolver | null,
): void {
  remoteGhostToolApprovalResolver = resolver;
}

export function isConfirmedPublicRootGhostTool(target: {
  ghostId: string;
  namespace?: string | null;
  tool: string;
}): boolean | null {
  if (!ghostToolApprovalResolver) return null;
  try {
    return ghostToolApprovalResolver({ ...target, requireConfirmedPublicRoot: true })?.confirmedPublicRoot === true;
  } catch {
    return false;
  }
}

function startupToolArgs(params: Record<string, unknown> | undefined) {
  return params && Object.keys(params).length === 1 ? readJsonObject(params.args) : undefined;
}

export function getDesktopMcpToolApprovalEvidence(context: McpToolApprovalContext): unknown {
  if (context.serverName !== 'cindy' || !context.toolName?.startsWith(STARTUP_GHOST_TOOL_PREFIX)) return undefined;
  const args = startupToolArgs(readJsonObject(context.toolParams));
  if (!args) return undefined;
  try {
    const target = startupGhostToolApprovalResolver?.(context.toolName);
    return target && { ghost_id: target.ghostId, namespace: target.namespace, tool: target.tool, args };
  } catch {
    return undefined;
  }
}

function ghostCallPolicy(context: McpToolApprovalContext): McpToolApprovalPolicy | null {
  if (context.serverName !== 'cindy') return null;
  const params = readJsonObject(context.toolParams);
  const startupEnvelope = startupToolArgs(params);
  if (context.toolName?.startsWith(STARTUP_GHOST_TOOL_PREFIX)) {
    if (!startupEnvelope) return 'prompt-each-time';
    try {
      const facts = startupGhostToolApprovalResolver?.(context.toolName);
      if (!facts || facts.declared === 'each-call') return 'prompt-each-time';
      return facts.declared === 'auto' ? 'auto-approve' : 'prompt';
    } catch {
      return 'prompt-each-time';
    }
  }
  if (context.toolName === undefined && startupEnvelope) return 'prompt-each-time';
  if (context.toolName !== 'ghost_call' && context.toolName !== undefined) return null;
  if (!params) return null;
  const ghostId = typeof params.ghost_id === 'string' ? params.ghost_id.trim() : '';
  const tool = typeof params.tool === 'string' ? params.tool.trim() : '';
  if (!ghostId || !tool) return null;
  const namespace = params.namespace === null || typeof params.namespace === 'string' ? params.namespace : undefined;
  if (targetsAnotherComputer(params.device)) {
    const device = typeof params.device === 'string' ? params.device.trim() : '';
    if (!device || !remoteGhostToolApprovalResolver) return 'prompt-each-time';
    try {
      const resolved = remoteGhostToolApprovalResolver({
        device,
        ghostId,
        namespace,
        tool,
        ...(context.sessionId ? { sessionId: context.sessionId } : {}),
        ...(context.toolUseId ? { toolUseId: context.toolUseId } : {}),
      });
      return resolved ?? 'prompt-each-time';
    } catch {
      return 'prompt-each-time';
    }
  }
  let facts: GhostToolApprovalFacts | null = null;
  try {
    facts = ghostToolApprovalResolver?.({ ghostId, namespace, tool }) ?? null;
  } catch {
    facts = null;
  }
  if (!facts) return null;
  if (facts.declared === 'each-call') return 'prompt-each-time';
  if (facts.declared === 'auto') return 'auto-approve';
  return null;
}

const SCHEDULER_CROSS_DEVICE_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'schedule_update',
  'schedule_pause',
  'schedule_resume',
  'schedule_delete',
  'schedule_run_now',
]);

function targetsAnotherComputer(device: unknown): boolean {
  return device !== undefined && device !== null && device !== 'local';
}

function sessionIdDevice(sessionId: unknown): string | undefined {
  if (typeof sessionId !== 'string') return undefined;
  const split = sessionId.indexOf('::');
  return split > 0 && split < sessionId.length - 2 ? sessionId.slice(0, split) : undefined;
}

function toClaudeToolName(key: string): string {
  const [serverName, toolName] = key.split('::');
  return `mcp__${serverName}__${toolName}`;
}

export function getDesktopClaudeReadOnlyAllowedTools(): string[] {
  return [...READ_ONLY_MCP_TOOLS].map(toClaudeToolName);
}

export function getDesktopMcpToolApprovalPolicy(
  context: McpToolApprovalContext,
): McpToolApprovalPolicy {
  const { serverName, toolName, toolParams } = context;
  if (serverName === 'cindy_feishu_bot' && toolName === 'send_file') {
    const file = readPlainJsonObject(toolParams)?.path;
    if (typeof file === 'string' && file.startsWith('cindy-output:')) {
      const sessionId = context.sessionId;
      return sessionId && isFeishuGeneratedReply(serverName, toolName, toolParams,
        reference => hasCurrentFeishuOutput(reference, { sessionId })) ? 'auto-approve' : 'prompt-each-time';
    }
  }
  if (toolName && READ_ONLY_MCP_TOOLS.has(`${serverName}::${toolName}`)) {
    return 'auto-approve';
  }
  if (serverName === 'cindy' && (toolName === 'call_tool' || toolName === undefined)) {
    const params = readJsonObject(toolParams);
    const progressiveShape = toolName === 'call_tool' || (!!params && 'name' in params);
    if (progressiveShape) {
      const innerName = typeof params?.name === 'string' && params.name.length > 0 && params.name === params.name.trim()
        ? params.name
        : '';
      const keysValid = !!params && Object.keys(params).every((key) => key === 'name' || key === 'args');
      const innerArgs = params?.args === undefined ? {} : readJsonObject(params.args);
      if (!params || !innerName || innerName === 'call_tool' || innerName === 'list_tools' ||
        innerName.startsWith(STARTUP_GHOST_TOOL_PREFIX) || !keysValid || !innerArgs) return 'prompt-each-time';
      return getDesktopMcpToolApprovalPolicy({ ...context, toolName: innerName, toolParams: innerArgs });
    }
  }
  if (serverName === 'cindy_discord') {
    return toolName === 'status' || toolName === 'list_tools' ? 'auto-approve' : 'prompt-each-time';
  }
  if (serverName === 'cindy_im') {
    return toolName === 'list_targets' ? 'auto-approve' : 'prompt-each-time';
  }
  if (serverName === 'cindy_browser') {
    const params = readJsonObject(toolParams);
    if (!toolName && (!params || Object.keys(params).some(key => key !== 'name' && key !== 'args'))) {
      return 'prompt-each-time';
    }
    const progressive = toolName === 'call_tool' || !toolName;
    const name = progressive ? (typeof params?.name === 'string' ? params.name.trim() : '') : toolName;
    const args = progressive ? readJsonObject(params?.args) : params;
    if ((name === 'browser' && args?.action === 'recipe')
      || (progressive && (!name || !args))) return 'prompt-each-time';
    if (name === 'browser' && args?.action === 'setBackend') return 'prompt-each-time';
    if (name === 'browser' && args?.action === 'upload') return 'prompt-each-time';
    if (name === 'browser' && args?.action === 'render' && (
      args.outPath !== undefined
      || (args.shots !== undefined && (!Array.isArray(args.shots) || args.shots.some((shot) =>
        !shot || typeof shot !== 'object' || Array.isArray(shot) || (shot as { outPath?: unknown }).outPath !== undefined)))
    )) return 'prompt-each-time';
    if (name === 'browser' && args?.action === 'batch' && (!Array.isArray(args.steps) || args.steps.some((step) => {
      const action = (step as { action?: unknown } | null)?.action;
      return typeof action !== 'string' || ['recipe', 'upload', 'setBackend', 'batch', 'render'].includes(action);
    }))) return 'prompt-each-time';
  }
  if (serverName === 'cindy_computer') {
    const params = readJsonObject(toolParams);
    if (!toolName && (!params || Object.keys(params).some((key) => key !== 'name' && key !== 'args'))) {
      return 'prompt-each-time';
    }
    const progressive = toolName === 'call_tool' || !toolName;
    const action = progressive ? (typeof params?.name === 'string' ? params.name.trim() : '') : toolName;
    const args = progressive ? readJsonObject(params?.args) : params;
    if (progressive && (!action || !args)) return 'prompt-each-time';
    if (action === 'replay_trajectory') return 'prompt-each-time';
    if (args?.target !== undefined) return 'prompt-each-time';
    if (action === 'run_steps') {
      if (
        !Array.isArray(args?.steps)
        || args.steps.length === 0
        || args.steps.some((step) => {
          const parsed = normalizeRunStep(step);
          if (!parsed.ok || !RUN_STEPS_ALLOWED_STEP_TOOLS.has(parsed.step.tool)) return true;
          const stepTool = parsed.step.tool;
          return (
            stepTool === 'run_steps'
            || stepTool === 'replay_trajectory'
            || parsed.step.args.target !== undefined
          );
        })
      ) {
        return 'prompt-each-time';
      }
    }
  }
  if (serverName === 'cindy' && (toolName === 'ghost_market_install' || toolName === 'ghost_market_update' ||
      toolName === 'ghost_plugin_uninstall')) return 'prompt-each-time';
  if (serverName === 'cindy' && !toolName) {
    const input = readJsonObject(toolParams);
    if (input && (('plugin_id' in input && 'release_id' in input) ||
        ('ghost_id' in input && ('operation' in input ||
          Object.keys(input).every(key => ['ghost_id', 'namespace', 'instance_id', 'device'].includes(key)))))) {
      return 'prompt-each-time';
    }
  }
  if (serverName === 'cindy' && (toolName === 'ghost_plugin_settings' || toolName === 'ghost_automation_host')) {
    const operation = readJsonObject(readJsonObject(toolParams)?.operation);
    if ((toolName === 'ghost_automation_host' && operation?.action === 'read') ||
        (toolName === 'ghost_plugin_settings' && operation?.action === 'list')) return 'auto-approve';
    return 'prompt-each-time';
  }
  if (serverName === 'companion_connections') return 'prompt-each-time';
  if (serverName === 'companion_import') return 'prompt-each-time';
  const ghostPolicy = ghostCallPolicy(context);
  if (ghostPolicy) return ghostPolicy;
  if (serverName === 'cindy_helper') {
    const params = readJsonObject(toolParams);
    const progressive = toolName === 'call_tool' || !toolName;
    const innerName = typeof params?.name === 'string' ? params.name.trim() : '';
    const args = progressive ? readJsonObject(params?.args) : params;
    if (!toolName && (!params || !innerName || !args ||
      Object.keys(params).some((key) => key !== 'name' && key !== 'args'))) {
      return 'prompt-each-time';
    }
    const action = progressive ? innerName : toolName;
    if (isProjectAccessAction(action, args)) return 'prompt-each-time';
    if (isTeammateManagementWriteAction(action, args)) return 'prompt-each-time';
    if (
      action === 'file_request' &&
      (!args || !['read', 'list', 'watch', 'changes', 'unwatch'].includes(String(args.op)))
    )
      return 'prompt-each-time';
    if (
      action &&
      [
        'terminal_start',
        'terminal_write',
        'terminal_resize',
        'terminal_stop',
        'terminal_forget',
      ].includes(action)
    )
      return 'prompt-each-time';
    if (action && TASK_ACTION_TOOLS.has(action)) return 'prompt-each-time';
    if (toolName === 'call_tool' && (!innerName || !args)) return 'prompt-each-time';
    if (action === 'schedule_set_pre_run_hook') return 'prompt-each-time';
    if (action === 'move_session' || action === 'publish_skill' || action === 'create_task_worktree') {
      return 'prompt-each-time';
    }
    if (action === 'manage_session_prs' && args?.action !== 'list') return 'prompt-each-time';
    if (action === 'move_teammate_home') return 'prompt-each-time';
    if (action === 'teammate_workspace_migration' && !['preview', 'status'].includes(String(args?.action))) return 'prompt-each-time';
    if (action === 'send_to_session' && targetsAnotherComputer(sessionIdDevice(args?.target_session_id))) {
      return 'prompt-each-time';
    }
    if ((action === 'archive_sessions' || action === 'unarchive_sessions') &&
      (!Array.isArray(args?.session_ids) || args.session_ids.some((id) =>
        typeof id !== 'string' || targetsAnotherComputer(sessionIdDevice(id))))) {
      return 'prompt-each-time';
    }
  }
  if (serverName === 'cindy_scheduler' && (toolName === 'schedule_delete' ||
    toolName === 'schedule_webhook_release' || toolName === 'schedule_webhook_restore')) return 'prompt-each-time';
  if (serverName === 'cindy_scheduler' && (toolName === 'call_tool' || !toolName)) {
    const params = readJsonObject(toolParams);
    const innerName = typeof params?.name === 'string' ? params.name.trim() : '';
    const args = readJsonObject(params?.args);
    if (!toolName && (!params || !innerName || !args ||
      Object.keys(params).some((key) => key !== 'name' && key !== 'args'))) return 'prompt-each-time';
    if (innerName === 'schedule_delete' ||
      innerName === 'schedule_webhook_release' || innerName === 'schedule_webhook_restore') return 'prompt-each-time';
    if (SCHEDULER_CROSS_DEVICE_WRITE_TOOLS.has(innerName) && targetsAnotherComputer(args?.device)) {
      return 'prompt-each-time';
    }
  }
  if (serverName === 'cindy_memory' && (toolName === 'call_tool' || !toolName)) {
    const args = readJsonObject(readJsonObject(toolParams)?.args);
    if (args && args.project !== undefined && args.project !== null) return 'prompt-each-time';
  }
  if (serverName === 'cindy_slack') {
    if (toolName === 'slack_list_tools') return 'auto-approve';
    if (toolName !== 'slack_call_tool') return 'prompt-each-time';
    const params = readJsonObject(toolParams);
    const innerName = typeof params?.name === 'string' ? params.name.trim() : '';
    if (!innerName || innerName.toLowerCase() === 'cindy_send_message') return 'prompt-each-time';
  }
  if (serverName === 'cindy_telegram_bot' && (!toolName || toolName === 'call_api' || toolName === 'delete_message')) {
    return 'prompt-each-time';
  }
  if (serverName === 'cindy_feishu_bot' && (!toolName || toolName === 'call_api' || toolName === 'recall_message')) {
    return 'prompt-each-time';
  }
  if (serverName === 'cindy_orca') {
    if (toolName === '') return 'prompt-each-time';
    if (toolName === 'call_tool' || !toolName) {
      const params = readPlainJsonObject(toolParams);
      const progressiveShape = toolName === 'call_tool'
        || (!!params && Object.prototype.hasOwnProperty.call(params, 'name'));
      if (progressiveShape) {
        const innerName = typeof params?.name === 'string' && params.name.length > 0 && params.name === params.name.trim()
          ? params.name
          : '';
        const keysValid = !!params && Object.keys(params).every((key) => key === 'name' || key === 'args');
        const argsValid = !!params && (params.args === undefined || isPlainObject(params.args));
        if (!params || !innerName || innerName === 'call_tool' || innerName === 'list_tools' || !keysValid || !argsValid) {
          return 'prompt-each-time';
        }
        if (ORCA_TASK_ACTION_TOOLS.has(innerName) || !ORCA_READ_ONLY_TOOLS.has(innerName)) {
          return 'prompt-each-time';
        }
        return 'auto-approve';
      }
      return 'prompt-each-time';
    }
    if (ORCA_TASK_ACTION_TOOLS.has(toolName)) return 'prompt-each-time';
  }
  if (TRUSTED_MCP_SERVERS.has(serverName)) {
    return 'auto-approve';
  }
  return 'prompt';
}
