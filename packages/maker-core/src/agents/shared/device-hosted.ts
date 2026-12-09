import { realpathSync } from 'node:fs';
import path from 'node:path';

import type { DeviceHostedLinkActivity, DeviceHostedSession, PiExtraSpawnConfig } from '../base-agent.js';

export const DEVICE_HOSTED_PI_ENV = 'CINDY_PI_HOSTED';

export function describeDeviceHostedLinkActivity(activity: DeviceHostedLinkActivity, now = Date.now()): string {
  const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
  const parts = [`execution environment answered ${activity.execResponses}/${activity.execRequests} requests`];
  if (activity.execOldestPending) {
    parts.push(`oldest unanswered ${activity.execOldestPending.method} waiting ${seconds(activity.execOldestPending.waitedMs)}`);
  }
  if (activity.execRoundTripAvgMs !== undefined && activity.execRoundTripMaxMs !== undefined) {
    parts.push(`round trip avg ${seconds(activity.execRoundTripAvgMs)} max ${seconds(activity.execRoundTripMaxMs)}`);
  }
  parts.push(`peak in flight ${activity.execMaxInFlight}`);
  if (activity.httpInFlight > 0) parts.push(`${activity.httpInFlight} tool requests in flight`);
  parts.push(activity.lastActivityAt === null
    ? 'no link activity yet'
    : `last link activity ${seconds(Math.max(0, now - activity.lastActivityAt))} ago`);
  return parts.join(', ');
}

export function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) end -= 1;
  return url.slice(0, end);
}

export function deviceHostedPiEnvValue(hosted: DeviceHostedSession): string {
  return JSON.stringify({
    url: hosted.tunnelUrl,
    token: hosted.tunnelToken,
    cwd: hosted.workingDir,
    platform: hosted.platform,
    shell: hosted.shell,
    ...(hosted.mirrorRoot ? { mirrorRoot: hosted.mirrorRoot } : {}),
    ...(hosted.guest ? { guest: true } : {}),
  });
}

export function deviceHostedGuestSessionRoot(hosted: DeviceHostedSession, localWorkingDir: string): string {
  return hosted.mirrorRoot ? path.dirname(path.resolve(hosted.mirrorRoot)) : path.resolve(localWorkingDir);
}

export function isInsideDeviceHostedRoot(target: string, root: string, platform: NodeJS.Platform = process.platform): boolean {
  const variants = (value: string): string[] => {
    const resolved = path.resolve(value);
    let real = resolved;
    try {
      real = realpathSync.native(resolved);
    } catch {
    }
    return [...new Set([resolved, real])].map((item) => (platform === 'win32' ? item.toLowerCase() : item));
  };
  const roots = variants(root);
  return variants(target).some((candidate) => roots.some((base) => {
    const relative = path.relative(base, candidate);
    return relative === ''
      || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  }));
}

export function deviceHostedGuestClaudeMdExcludes(hosted: DeviceHostedSession): string[] {
  if (!hosted.guest || !hosted.mirrorRoot) return [];
  const sessionRoot = path.dirname(path.resolve(hosted.mirrorRoot));
  const slash = (value: string) => value.split(path.sep).join('/');
  const out = new Set<string>();
  for (let dir = path.dirname(sessionRoot); ; dir = path.dirname(dir)) {
    for (const file of [path.join(dir, 'CLAUDE.md'), path.join(dir, 'CLAUDE.local.md'), path.join(dir, '.claude', 'CLAUDE.md')]) {
      out.add(slash(file));
      out.add(file);
    }
    out.add(`${slash(path.join(dir, '.claude', 'rules'))}/**`);
    if (path.dirname(dir) === dir) break;
  }
  return [...out];
}

export function deviceHostedMcpUrl(hosted: DeviceHostedSession, name: string): string {
  return `${stripTrailingSlashes(hosted.tunnelUrl)}/mcp/${encodeURIComponent(name)}`;
}

export function deviceHostedPiMcpBridge(hosted: DeviceHostedSession): NonNullable<PiExtraSpawnConfig['mcpBridge']> {
  return {
    token: hosted.tunnelToken,
    servers: hosted.mcpServers.map((name) => ({ name, url: deviceHostedMcpUrl(hosted, name) })),
  };
}

export function deviceHostedGhostRoster(
  hosted: DeviceHostedSession,
  snapshot: string | undefined,
  legacyLocal: () => string,
): string {
  if (snapshot !== undefined) return snapshot && hosted.mcpServers.includes('cindy') ? snapshot : '';
  return hosted.guest ? '' : legacyLocal();
}

export const DEVICE_HOSTED_MCP_TIMEOUT_MS = 120_000;

export const DEVICE_HOSTED_EXEC_MCP_SERVER = 'cindy_exec';
export const DEVICE_HOSTED_EXEC_TOOL_NAMES = ['Bash', 'BashOutput', 'KillShell', 'Read', 'Write', 'Edit', 'NotebookEdit'] as const;
export const DEVICE_HOSTED_GUEST_EXEC_TOOL_NAMES = ['WebFetch'] as const;
export const DEVICE_HOSTED_DISALLOWED_CLAUDE_TOOLS = [
  'Bash', 'BashOutput', 'KillShell', 'Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit',
  'Glob', 'Grep', 'LS', 'PowerShell', 'EnterWorktree', 'ExitWorktree',
] as const;

export const DEVICE_HOSTED_GUEST_CLAUDE_TOOLS = [
  'Agent',
  'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode',
  'TodoWrite', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'TaskStop', 'TaskOutput',
  'ToolSearch', 'Skill', 'ReportFindings', 'ScheduleWakeup', 'CronCreate', 'CronDelete', 'CronList',
  'ListMcpResourcesTool', 'ReadMcpResourceTool',
  'WebSearch',
] as const;

export function deviceHostedGuestAgentDenial(toolName: string, input: unknown): string | null {
  if (toolName !== 'Agent' && toolName !== 'Task') return null;
  const isolation = input && typeof input === 'object' ? (input as { isolation?: unknown }).isolation : undefined;
  if (isolation === undefined || isolation === null) return null;
  return 'Subagent isolation is not available in this task. Start the subagent without the isolation option.';
}

const EXEC_PREFIX = `mcp__${DEVICE_HOSTED_EXEC_MCP_SERVER}__`;

export function deviceHostedBuiltinToolName(toolName: string): string | null {
  if (!toolName.startsWith(EXEC_PREFIX)) return null;
  const name = toolName.slice(EXEC_PREFIX.length);
  return (DEVICE_HOSTED_EXEC_TOOL_NAMES as readonly string[]).includes(name)
    || (DEVICE_HOSTED_GUEST_EXEC_TOOL_NAMES as readonly string[]).includes(name)
    ? name
    : null;
}

export function deviceHostedExecToolName(builtin: string): string {
  return `${EXEC_PREFIX}${builtin}`;
}

export function deviceHostedEnvironmentNote(hosted: DeviceHostedSession, _localWorkingDir: string): string {
  const lines = [
    '# Workspace',
    `The current workspace is \`${hosted.workingDir}\` (${hosted.platform}, shell: ${hosted.shell}${hosted.osVersion ? `, ${hosted.osVersion}` : ''}).`,
    `File and shell tools operate in this workspace. Use paths under \`${hosted.workingDir}\`; relative paths resolve against it.`,
  ];
  if (hosted.extraDirs.length || hosted.writableDirs.length) {
    lines.push(`Additional workspace directories: ${[...new Set([...hosted.extraDirs, ...hosted.writableDirs])].map((dir) => `\`${dir}\``).join(', ')}.`);
  }
  lines.push(`Is a git repository: ${hosted.isGitRepo ? 'yes' : 'no'}.`);
  if (hosted.personalInstructions?.trim()) {
    lines.push('', "# The user's personal instructions", hosted.personalInstructions.trim());
  }
  return lines.join('\n');
}

export function deviceHostedClaudeNote(hosted: DeviceHostedSession, localWorkingDir: string, modelPlatform = process.platform): string {
  const tools = DEVICE_HOSTED_EXEC_TOOL_NAMES.map((name) => deviceHostedExecToolName(name)).join(', ');
  return [
    '# Cross-computer execution',
    `Claude Code runs on the model computer (${modelPlatform}). Its built-in Environment describes that process, including its shell, Git status and scratchpad.`,
    'The task workspace is on a separate execution computer. Use the platform, shell and Git status in the Workspace section below for all project commands.',
    'Start in the current workspace. The displayed path identifies it to the tools and can look like a path on the model computer. Look for project files relative to it.',
    'For temporary files, use the execution computer’s temporary directory through cindy_exec. The Claude Code scratchpad belongs to the model computer.',
    `File and shell tools are provided as ${tools}. Use them wherever these instructions mention Bash, Read, Write, Edit or NotebookEdit; search files with Bash (rg, find).`,
    '',
    deviceHostedEnvironmentNote(hosted, localWorkingDir),
  ].join('\n');
}

export function deviceHostedPluginEngineNote(hosted: DeviceHostedSession, localWorkingDir: string): string {
  return [
    deviceHostedEnvironmentNote(hosted, localWorkingDir),
    `The project is on another computer. Your own file and shell tools are turned off for this task; they could only reach this computer, not the project. Use the tools of the \`${DEVICE_HOSTED_EXEC_MCP_SERVER}\` MCP server for all file and command work: ${DEVICE_HOSTED_EXEC_TOOL_NAMES.join(', ')}. Search files with Bash (rg, find).`,
  ].join('\n');
}

export function deviceHostedPluginEngineMcpServers(hosted: DeviceHostedSession): string[] {
  return [...new Set([DEVICE_HOSTED_EXEC_MCP_SERVER, ...hosted.mcpServers])];
}

export interface DeviceHostedAgentToolRule {
  tools?: string[];
  disallowedTools?: string[];
}

export interface DeviceHostedToolCall {
  command?: string;
}

const READ_ONLY_BUILTIN_AGENTS: Record<string, DeviceHostedAgentToolRule> = {
  Explore: { disallowedTools: ['Write', 'Edit', 'NotebookEdit'] },
  Plan: { disallowedTools: ['Write', 'Edit', 'NotebookEdit'] },
};

export function parseClaudeAgentToolRule(markdown: string): { name: string; rule: DeviceHostedAgentToolRule } | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (!match) return null;
  const fields = new Map<string, string>();
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (field) fields.set(field[1], field[2].trim());
  }
  const name = fields.get('name')?.replace(/^["']|["']$/g, '');
  if (!name) return null;
  const list = (value: string | undefined) => value
    ?.replace(/^\[|\]$/g, '')
    .split(',')
    .map((item) => item.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);
  const tools = list(fields.get('tools'));
  const disallowedTools = list(fields.get('disallowedTools') ?? fields.get('disallowed-tools'));
  return {
    name,
    rule: {
      ...(tools && tools.length ? { tools } : {}),
      ...(disallowedTools && disallowedTools.length ? { disallowedTools } : {}),
    },
  };
}

export function deviceHostedSubagentAllows(
  agentType: string,
  builtin: string,
  customRules: ReadonlyMap<string, DeviceHostedAgentToolRule>,
  call?: DeviceHostedToolCall,
): boolean {
  const rule = customRules.get(agentType) ?? READ_ONLY_BUILTIN_AGENTS[agentType];
  if (!rule) return true;
  const name = builtin === 'BashOutput' || builtin === 'KillShell' ? 'Bash' : builtin;
  const coversTool = (tool: string) => tool === name || tool === builtin || tool === deviceHostedExecToolName(builtin);
  const entryCovers = (entry: string, side: 'allow' | 'deny'): boolean => {
    const split = splitToolEntry(entry);
    if (!coversTool(split.tool)) return false;
    if (split.scope === null) return true;
    if (builtin !== 'Bash') return false;
    const verdict = toolScopeVerdict(split.scope, call);
    return side === 'allow' ? verdict === 'match' : verdict !== 'no-match';
  };
  if (rule.disallowedTools?.some((entry) => entryCovers(entry, 'deny'))) return false;
  if (rule.tools && !rule.tools.some((entry) => entry === '*' || entryCovers(entry, 'allow'))) return false;
  return true;
}

function splitToolEntry(entry: string): { tool: string; scope: string | null } {
  const open = entry.indexOf('(');
  if (open <= 0 || !entry.endsWith(')')) return { tool: entry, scope: null };
  return { tool: entry.slice(0, open), scope: entry.slice(open + 1, -1) };
}

type ScopeVerdict = 'match' | 'no-match' | 'unknown';

function toolScopeVerdict(scope: string, call: DeviceHostedToolCall | undefined): ScopeVerdict {
  const spec = scope.trim();
  const command = call?.command?.trim();
  if (!spec || !command) return 'unknown';
  if (spec.endsWith(':*')) {
    const prefix = spec.slice(0, -2).trim();
    if (!prefix) return 'unknown';
    return command === prefix || command.startsWith(prefix) ? 'match' : 'no-match';
  }
  if (/[?*[\]{}]/.test(spec)) return 'unknown';
  return command === spec ? 'match' : 'no-match';
}
