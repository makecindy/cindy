import { basenameRemotePath } from './filePreview.js';
import { parseMessageToolUse, readAcpToolPresentation, type AcpToolPresentation } from './messageNormalize.js';
import { normalizeDisplayCommand } from './commandDisplay.js';
import {
  commandIntentFromActions,
  commandIntentFromCommand,
  type CommandIntent,
} from './commandIntent.js';

export type ParsedToolName =
  | { kind: 'plain'; name: string }
  | { kind: 'mcp'; server: string; tool: string }
  | { kind: 'dynamic'; namespace?: string; tool: string }
  | { kind: 'collab'; tool: string };

export function parseToolName(toolName: string): ParsedToolName {
  if (toolName.startsWith('mcp__')) {
    const segments = toolName.slice('mcp__'.length).split('__');
    if (segments.length >= 2 && segments[0]) {
      const tool = segments.slice(1).join('__');
      if (tool) return { kind: 'mcp', server: segments[0], tool };
    }
    return { kind: 'plain', name: toolName };
  }
  if (toolName.startsWith('mcp:')) {
    const segments = toolName.split(':');
    if (segments.length >= 3 && segments[1]) {
      const tool = segments.slice(2).join(':');
      if (tool) return { kind: 'mcp', server: segments[1], tool };
    }
    return { kind: 'plain', name: toolName };
  }
  if (toolName.startsWith('dynamic:')) {
    const segments = toolName.split(':');
    if (segments.length >= 3 && segments[1] && segments.slice(2).join(':')) {
      return { kind: 'dynamic', namespace: segments[1], tool: segments.slice(2).join(':') };
    }
    if (segments.length === 2 && segments[1]) {
      return { kind: 'dynamic', tool: segments[1] };
    }
    return { kind: 'plain', name: toolName };
  }
  if (toolName.startsWith('collab:')) {
    const tool = toolName.slice('collab:'.length);
    if (tool) return { kind: 'collab', tool };
    return { kind: 'plain', name: toolName };
  }
  return { kind: 'plain', name: toolName };
}

export type CollabToolAction = 'wait' | 'sendInput' | 'resume' | 'close' | 'spawn' | 'other';

export type ToolUseDescriptor =
  | {
      kind: 'command';
      toolName: string;
      description?: string;
      command: string;
      cwd?: string;
      intent?: CommandIntent;
    }
  | {
      kind: 'file';
      toolName: string;
      action: 'read' | 'edit' | 'create';
      filePath: string;
      fileName: string;
    }
  | {
      kind: 'fileChange';
      toolName: string;
      changes: Array<{
        action: 'add' | 'delete' | 'update' | 'move' | 'unknown';
        path: string;
        fileName: string;
        movePath?: string;
        moveFileName?: string;
        diff: string;
      }>;
    }
  | {
      kind: 'search';
      toolName: string;
      mode: 'grep' | 'glob';
      pattern: string;
      path?: string;
      glob?: string;
    }
  | {
      kind: 'web';
      toolName: string;
      mode: 'fetch' | 'search';
      target: string;
    }
  | { kind: 'todo'; toolName: string }
  | {
      kind: 'task';
      toolName: string;
      description?: string;
      subagentType?: string;
    }
  | {
      kind: 'mcp';
      toolName: string;
      server: string;
      tool: string;
      serverLabel: string;
      toolLabel: string;
      detail?: string;
      createdPath?: string;
      sourceCandidates?: string[];
    }
  | {
      kind: 'dynamic';
      toolName: string;
      namespace?: string;
      tool: string;
      toolLabel: string;
      detail?: string;
    }
  | {
      kind: 'collab';
      toolName: string;
      tool: string;
      action: CollabToolAction;
      toolLabel: string;
      targets?: string[];
      targetCount?: number;
      prompt?: string;
      detail?: string;
    }
  | {
      kind: 'wait';
      toolName: string;
      durationMs?: number;
    }
  | { kind: 'generic'; toolName: string; detail?: string };

export function formatWaitDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return '0s';
  if (durationMs > 0 && durationMs < 1000) return `${Math.round(durationMs)}ms`;
  const totalSec = Math.round(durationMs / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  if (totalSec < 3600) {
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  }
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

export interface PiEditReplacement {
  oldText: string;
  newText: string;
}

export function piEditReplacements(input: unknown): PiEditReplacement[] {
  const inp = readRecord(input);
  if (!inp) return [];
  const out: PiEditReplacement[] = [];
  if (Array.isArray(inp.edits)) {
    for (const raw of inp.edits) {
      const rec = readRecord(raw);
      const oldText = typeof rec?.oldText === 'string' ? rec.oldText : undefined;
      const newText = typeof rec?.newText === 'string' ? rec.newText : undefined;
      if (oldText === undefined && newText === undefined) continue;
      out.push({ oldText: oldText ?? '', newText: newText ?? '' });
    }
  }
  if (typeof inp.oldText === 'string' && typeof inp.newText === 'string') {
    out.push({ oldText: inp.oldText, newText: inp.newText });
  }
  return out;
}

export function humanizeToolToken(token: string): string {
  return token.replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
}

const COLLAB_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COLLAB_HEX_ID_RE = /^[0-9a-f]{24,}$/i;
const COLLAB_MAX_TARGETS = 8;
const COLLAB_PROMPT_MAX_CHARS = 240;

export function classifyCollabToolAction(tool: string): CollabToolAction {
  const normalized = tool.trim().toLowerCase();
  if (normalized === 'wait' || normalized === 'waitagent' || normalized === 'wait_agent') {
    return 'wait';
  }
  if (
    normalized === 'sendinput'
    || normalized === 'send_input'
    || normalized === 'sendmessage'
    || normalized === 'send_message'
    || normalized === 'followup'
  ) {
    return 'sendInput';
  }
  if (normalized === 'resume' || normalized === 'resumeagent' || normalized === 'resume_agent') {
    return 'resume';
  }
  if (normalized === 'close' || normalized === 'closeagent' || normalized === 'close_agent') {
    return 'close';
  }
  if (normalized.startsWith('spawn')) {
    return 'spawn';
  }
  return 'other';
}

function humanizeCollabToolToken(token: string): string {
  return humanizeToolToken(
    token.replace(/([a-z0-9])([A-Z])/g, '$1 $2'),
  ).toLowerCase();
}

export function isLikelyInternalThreadId(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  return COLLAB_UUID_RE.test(trimmed) || COLLAB_HEX_ID_RE.test(trimmed);
}

export function normalizeCollabTargetName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\/root(?:\/[^/\s]+)+\/?$/.test(trimmed)) {
    trimmed = trimmed.split('/').filter(Boolean).at(-1) ?? trimmed;
  }
  if (!trimmed || isLikelyInternalThreadId(trimmed)) return undefined;
  return trimmed.length <= 64 ? trimmed : `${trimmed.slice(0, 63)}…`;
}

export function formatCollabTargetsSummary(
  targets?: readonly string[],
  targetCount?: number,
  maxVisible = 2,
): string | undefined {
  if (!targets || targets.length === 0) return undefined;
  const visible = targets.slice(0, Math.max(1, maxVisible));
  const total = Math.max(targets.length, typeof targetCount === 'number' && Number.isFinite(targetCount) ? Math.floor(targetCount) : 0);
  const extra = total - visible.length;
  return extra > 0 ? `${visible.join(', ')} +${extra}` : visible.join(', ');
}

export type CollabToolResultState = 'completed' | 'failed' | 'running' | 'stopped';

function classifyCollabResultStateToken(token: string): CollabToolResultState | null {
  const lower = token.trim().toLowerCase();
  if (lower === 'completed' || lower === 'complete' || lower === 'succeeded' || lower === 'done' || lower === 'ok') {
    return 'completed';
  }
  if (lower === 'failed' || lower === 'error') {
    return 'failed';
  }
  if (lower === 'running' || lower === 'in_progress' || lower === 'inprogress' || lower === 'started' || lower === 'active') {
    return 'running';
  }
  if (lower === 'stopped' || lower === 'interrupted' || lower === 'cancelled') {
    return 'stopped';
  }
  return null;
}

function translateCollabResultSegment(
  segment: string,
  translateState: (state: CollabToolResultState) => string,
): string {
  const trimmed = segment.trim();
  if (!trimmed) return '';
  const direct = classifyCollabResultStateToken(trimmed);
  if (direct) return translateState(direct);
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    const head = trimmed.slice(0, colonIdx).trim();
    const tail = trimmed.slice(colonIdx + 1).trim();
    const headState = classifyCollabResultStateToken(head);
    if (headState) {
      return tail ? `${translateState(headState)}: ${tail}` : translateState(headState);
    }
  }
  return trimmed;
}

export function formatCollabToolResultText(
  toolResult: string,
  translateState: (state: CollabToolResultState) => string,
): string | null {
  const trimmed = toolResult.trim();
  if (!trimmed) return null;
  const direct = classifyCollabResultStateToken(trimmed);
  if (direct) return translateState(direct);
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const colonIdx = line.indexOf(':');
      if (colonIdx > 0) {
        const prefix = line.slice(0, colonIdx).trim();
        const rest = line.slice(colonIdx + 1).trim();
        if (isLikelyInternalThreadId(prefix)) {
          return rest ? translateCollabResultSegment(rest, translateState) : translateState('completed');
        }
        if (prefix && rest) {
          return `${prefix}: ${translateCollabResultSegment(rest, translateState)}`;
        }
      }
      if (isLikelyInternalThreadId(line)) return '';
      return translateCollabResultSegment(line, translateState);
    })
    .filter(Boolean);
  return lines.length > 0 ? lines.join('\n') : null;
}

function extractCollabTargets(inp: Record<string, unknown> | null): string[] {
  if (!inp) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: unknown) => {
    if (out.length >= COLLAB_MAX_TARGETS) return;
    const name = normalizeCollabTargetName(candidate);
    if (!name || seen.has(name)) return;
    seen.add(name);
    out.push(name);
  };
  if (Array.isArray(inp.targets)) {
    for (const item of inp.targets) add(item);
  }
  add(inp.agentName);
  add(inp.targetName);
  add(inp.name);
  return out;
}

function extractCollabTargetCount(
  inp: Record<string, unknown> | null,
  targets: readonly string[],
): number | undefined {
  if (inp && typeof inp.targetCount === 'number' && Number.isFinite(inp.targetCount) && inp.targetCount > 0) {
    return Math.max(targets.length, Math.floor(inp.targetCount));
  }
  if (targets.length > 0) return targets.length;
  if (inp && Array.isArray(inp.receiverThreadIds)) {
    const count = inp.receiverThreadIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).length;
    if (count > 0) return count;
  }
  return undefined;
}

function extractCollabPrompt(inp: Record<string, unknown> | null): string | undefined {
  if (!inp) return undefined;
  const raw = readNonEmptyString(inp.prompt) ?? readNonEmptyString(inp.message);
  if (!raw) return undefined;
  const oneLine = raw.replace(/\s+/g, ' ').trim();
  return oneLine.length <= COLLAB_PROMPT_MAX_CHARS
    ? oneLine
    : `${oneLine.slice(0, COLLAB_PROMPT_MAX_CHARS - 1)}…`;
}

function extractCollabDetail(inp: Record<string, unknown> | null): string | undefined {
  if (!inp) return undefined;
  for (const key of ['description', 'title'] as const) {
    const value = readNonEmptyString(inp[key]);
    if (value) return truncateToolText(value, DETAIL_MAX_CHARS);
  }
  return undefined;
}

export function truncateToolText(text: string, max: number): string {
  const normalized = text.trim();
  if (normalized.length <= max) return normalized;
  let end = Math.max(0, max - 3);
  if (
    end > 0 &&
    end < normalized.length &&
    normalized.charCodeAt(end - 1) >= 0xd800 &&
    normalized.charCodeAt(end - 1) <= 0xdbff &&
    normalized.charCodeAt(end) >= 0xdc00 &&
    normalized.charCodeAt(end) <= 0xdfff
  ) {
    end -= 1;
  }
  return `${normalized.slice(0, end).trimEnd()}...`;
}

const DETAIL_KEYS = ['description', 'url', 'query', 'path', 'file_path', 'title', 'name', 'prompt'] as const;

const DETAIL_MAX_CHARS = 80;

export interface DescribeToolUseOptions {
  acp?: AcpToolPresentation;
  includeCommandIntent?: boolean;
}

export const ACP_PATH_ARGUMENTS: readonly string[] = ['file_path', 'path', 'AbsolutePath', 'TargetFile'];

export function acpArgumentPath(input: unknown): string | undefined {
  const record = readRecord(input);
  for (const key of ACP_PATH_ARGUMENTS) {
    const value = record?.[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

export function describeToolUse(
  toolName: string,
  input: unknown,
  options?: DescribeToolUseOptions,
): ToolUseDescriptor {
  ({ toolName, input } = parseMessageToolUse({ role: 'tool_use', content: { toolName, input } }));
  const includeCommandIntent = options?.includeCommandIntent !== false;
  const inp = readRecord(input);

  const parsed = parseToolName(toolName);
  if (parsed.kind === 'mcp') {
    const createdPath = mcpOutputPath(inp);
    const sourceCandidates = createdPath ? mcpSourceCandidates(inp, createdPath) : [];
    return {
      kind: 'mcp',
      toolName,
      server: parsed.server,
      tool: parsed.tool,
      serverLabel: parsed.server,
      toolLabel: humanizeToolToken(parsed.tool),
      ...withDetail(inp),
      ...(createdPath ? { createdPath } : {}),
      ...(sourceCandidates.length > 0 ? { sourceCandidates } : {}),
    };
  }
  if (parsed.kind === 'dynamic') {
    return {
      kind: 'dynamic',
      toolName,
      ...(parsed.namespace ? { namespace: parsed.namespace } : {}),
      tool: parsed.tool,
      toolLabel: humanizeToolToken(parsed.tool),
      ...withDetail(inp),
    };
  }
  if (parsed.kind === 'collab') {
    const action = classifyCollabToolAction(parsed.tool);
    const targets = extractCollabTargets(inp);
    const targetCount = extractCollabTargetCount(inp, targets);
    const prompt = extractCollabPrompt(inp);
    const detail = prompt ? truncateToolText(prompt, DETAIL_MAX_CHARS) : extractCollabDetail(inp);
    return {
      kind: 'collab',
      toolName,
      tool: parsed.tool,
      action,
      toolLabel: humanizeCollabToolToken(parsed.tool),
      ...(targets.length > 0 ? { targets } : {}),
      ...(targetCount !== undefined ? { targetCount } : {}),
      ...(prompt ? { prompt } : {}),
      ...(detail ? { detail } : {}),
    };
  }

  const acp = options?.acp;
  if (toolName === 'file_change') {
    const descriptor = fileChangeDescriptor(toolName, inp);
    if (!acp || descriptor.kind === 'fileChange') return descriptor;
  }
  if (acp) {
    const preview = readNonEmptyString(inp?.acpCommandPreview)
      ?? (acp.legacyCommandPreview ? readNonEmptyString(inp?.command) : undefined);
    if (preview && (acp.kind === 'execute' || toolName === 'Bash' || toolName === 'bash' || toolName === 'exec')) {
      const description = toolName === 'Bash' || toolName === 'bash' ? readNonEmptyString(inp?.description) : undefined;
      return { kind: 'command', toolName, command: preview, ...(description ? { description } : {}), ...withCwd(inp) };
    }
    const path = acp.path ?? acpArgumentPath(inp);
    if (acp.kind === 'read' || acp.kind === 'edit') {
      const action = acp.kind === 'edit' && (toolName === 'Write' || toolName === 'write') ? 'create' : acp.kind;
      return { kind: 'file', toolName, action, filePath: path ?? '', fileName: path ? basenameRemotePath(path) || path : '' };
    }
    if (acp.kind === 'search') {
      const pattern = readNonEmptyString(inp?.pattern) ?? readNonEmptyString(inp?.query) ?? readNonEmptyString(inp?.Query) ?? '';
      return { kind: 'search', toolName, mode: 'grep', pattern, ...(path ? { path } : {}) };
    }
    if (acp.kind === 'execute' && toolName !== 'exec' && toolName !== 'bash' && toolName !== 'Bash') {
      const command = readNonEmptyString(inp?.command) ?? readNonEmptyString(inp?.CommandLine) ?? '';
      return { kind: 'command', toolName, command, ...withCwd(inp) };
    }
  }

  switch (toolName) {
    case 'Bash':
    case 'bash': {
      const description = readNonEmptyString(inp?.description);
      const command = readNonEmptyString(inp?.command) ?? '';
      const intent =
        !includeCommandIntent || description ? undefined : commandIntentFromCommand(command);
      return {
        kind: 'command',
        toolName,
        ...(description ? { description } : {}),
        command,
        ...withCwd(inp),
        ...(intent ? { intent } : {}),
      };
    }
    case 'exec': {
      const rawCommand = readNonEmptyString(inp?.command) ?? '';
      const command = readNonEmptyString(inp?.displayCommand)
        ?? normalizeDisplayCommand(rawCommand)
        ?? rawCommand;
      const intent = includeCommandIntent
        ? commandIntentFromActions(inp?.commandActions, command) ?? commandIntentFromCommand(command)
        : undefined;
      return { kind: 'command', toolName, command, ...withCwd(inp), ...(intent ? { intent } : {}) };
    }
    case 'Read':
    case 'read':
    case 'ls':
      return fileDescriptor(toolName, 'read', inp);
    case 'Edit':
    case 'MultiEdit':
    case 'edit':
      return fileDescriptor(toolName, 'edit', inp);
    case 'Write':
    case 'write':
      return fileDescriptor(toolName, 'create', inp);
    case 'Grep':
    case 'Glob':
    case 'grep':
    case 'find': {
      const pattern = readNonEmptyString(inp?.pattern);
      if (!pattern) return genericDescriptor(toolName, inp);
      const path = readNonEmptyString(inp?.path);
      const glob = readNonEmptyString(inp?.glob);
      return {
        kind: 'search',
        toolName,
        mode: toolName === 'Grep' || toolName === 'grep' ? 'grep' : 'glob',
        pattern,
        ...(path ? { path } : {}),
        ...(glob ? { glob } : {}),
      };
    }
    case 'WebFetch': {
      const url = readNonEmptyString(inp?.url);
      if (!url) return genericDescriptor(toolName, inp);
      return { kind: 'web', toolName, mode: 'fetch', target: url };
    }
    case 'WebSearch':
    case 'web_search': {
      const query = readNonEmptyString(inp?.query);
      if (!query) return genericDescriptor(toolName, inp);
      return { kind: 'web', toolName, mode: 'search', target: query };
    }
    case 'TodoWrite':
    case 'update_plan':
      return { kind: 'todo', toolName };
    case 'sleep': {
      const raw = inp?.durationMs ?? inp?.duration_ms;
      const durationMs = typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : undefined;
      return { kind: 'wait', toolName, ...(durationMs !== undefined ? { durationMs } : {}) };
    }
    case 'Task':
    case 'Agent': {
      const description = readNonEmptyString(inp?.description);
      const subagentType = readNonEmptyString(inp?.subagent_type);
      return {
        kind: 'task',
        toolName,
        ...(description ? { description } : {}),
        ...(subagentType ? { subagentType } : {}),
      };
    }
    default:
      return genericDescriptor(toolName, inp);
  }
}

const ACP_COMMAND_PREVIEW_LIMIT = 256;

export function compactAcpToolInput(toolName: string, input: unknown, acp: AcpToolPresentation): Record<string, unknown> {
  const descriptor = describeToolUse(toolName, input, { acp, includeCommandIntent: false });
  const slim: Record<string, unknown> = {};
  const path = descriptor.kind === 'file' ? descriptor.filePath : descriptor.kind === 'search' ? descriptor.path : undefined;
  if (path && !acp.path && path.length <= 4096) slim.path = path;
  if (descriptor.kind === 'search' && descriptor.pattern) slim.pattern = truncateToolText(descriptor.pattern, 512);
  if (descriptor.kind === 'command' && descriptor.command) {
    const source = readRecord(input);
    if (descriptor.command.length > ACP_COMMAND_PREVIEW_LIMIT || acp.legacyCommandPreview || source?.acpCommandPreview) {
      slim.acpCommandPreview = truncateToolText(descriptor.command, ACP_COMMAND_PREVIEW_LIMIT);
    } else {
      slim.command = descriptor.command;
      slim.acpCommandComplete = true;
      if (descriptor.cwd && descriptor.cwd.length <= 512) slim.cwd = descriptor.cwd;
      if (descriptor.description) slim.description = truncateToolText(descriptor.description, ACP_COMMAND_PREVIEW_LIMIT);
    }
  }
  return slim;
}

export function compactMobileToolInput(toolName: string, input: unknown, content: unknown): Record<string, unknown> | null {
  const machineName = readNonEmptyString(readRecord(content)?.mcpToolName);
  if (/(?:^|:|__)ghost_call$/.test(machineName ?? toolName)) {
    const args = readRecord(input);
    const identity: Record<string, unknown> = {};
    for (const key of ['ghost_id', 'namespace', 'tool', 'grant_only']) {
      const value = args?.[key];
      if ((key === 'namespace' && value === null) || typeof value === 'boolean' ||
        (typeof value === 'string' && value.length <= 256)) identity[key] = value;
    }
    return identity;
  }
  const acp = readAcpToolPresentation(content);
  return acp ? compactAcpToolInput(toolName, input, acp) : null;
}

function fileDescriptor(
  toolName: string,
  action: 'read' | 'edit' | 'create',
  inp: Record<string, unknown> | null,
): ToolUseDescriptor {
  const filePath = readNonEmptyString(inp?.file_path) ?? readNonEmptyString(inp?.path);
  if (!filePath) return genericDescriptor(toolName, inp);
  return {
    kind: 'file',
    toolName,
    action,
    filePath,
    fileName: basenameRemotePath(filePath) || filePath,
  };
}

function fileChangeDescriptor(
  toolName: string,
  inp: Record<string, unknown> | null,
): ToolUseDescriptor {
  if (!Array.isArray(inp?.changes) || inp.changes.length === 0) {
    return genericDescriptor(toolName, inp);
  }

  const changes: Extract<ToolUseDescriptor, { kind: 'fileChange' }>['changes'] = [];
  for (const rawChange of inp.changes) {
    const change = readRecord(rawChange);
    const kind = readRecord(change?.kind);
    const path = readNonEmptyString(change?.path);
    const kindType = readNonEmptyString(kind?.type);
    if (!change || !kind || !path || !kindType || typeof change.diff !== 'string') {
      return genericDescriptor(toolName, inp);
    }

    const movePath = readNonEmptyString(kind.move_path)
      ?? readNonEmptyString(kind.movePath)
      ?? readNonEmptyString(change.move_path)
      ?? readNonEmptyString(change.movePath);
    const action = movePath
      ? 'move'
      : kindType === 'add' || kindType === 'delete' || kindType === 'update'
        ? kindType
        : 'unknown';

    changes.push({
      action,
      path,
      fileName: basenameRemotePath(path) || path,
      ...(movePath
        ? {
            movePath,
            moveFileName: basenameRemotePath(movePath) || movePath,
          }
        : {}),
      diff: change.diff,
    });
  }

  return { kind: 'fileChange', toolName, changes };
}

function genericDescriptor(toolName: string, inp: Record<string, unknown> | null): ToolUseDescriptor {
  return { kind: 'generic', toolName, ...withDetail(inp) };
}

function withDetail(inp: Record<string, unknown> | null): { detail?: string } {
  const detail = extractDetail(inp);
  return detail ? { detail } : {};
}

function withCwd(inp: Record<string, unknown> | null): { cwd?: string } {
  const cwd = readNonEmptyString(inp?.cwd);
  return cwd ? { cwd } : {};
}

const MCP_OUTPUT_PATH_KEYS = ['outPath', 'out_path', 'outputPath', 'output_path'] as const;

function mcpOutputPath(inp: Record<string, unknown> | null): string | undefined {
  if (!inp) return undefined;
  for (const key of MCP_OUTPUT_PATH_KEYS) {
    const value = readNonEmptyString(inp[key]);
    if (value) return value;
  }
  return undefined;
}

const MCP_SOURCE_CANDIDATE_MAX_CHARS = 512;

function mcpSourceCandidates(
  inp: Record<string, unknown> | null,
  createdPath: string,
): string[] {
  if (!inp) return [];
  const out: string[] = [];
  for (const value of Object.values(inp)) {
    const text = readNonEmptyString(value);
    if (!text || text === createdPath) continue;
    if (text.length > MCP_SOURCE_CANDIDATE_MAX_CHARS) continue;
    out.push(text);
  }
  return out;
}

function extractDetail(inp: Record<string, unknown> | null): string | undefined {
  if (!inp) return undefined;
  for (const key of DETAIL_KEYS) {
    const value = readNonEmptyString(inp[key]);
    if (value) return truncateToolText(value, DETAIL_MAX_CHARS);
  }
  return undefined;
}

export function sourcePathCandidatesFromDescriptor(descriptor: ToolUseDescriptor): string[] {
  return descriptor.kind === 'mcp' ? (descriptor.sourceCandidates ?? []) : [];
}

export function createdPathsFromDescriptor(descriptor: ToolUseDescriptor): string[] {
  if (descriptor.kind === 'file') {
    return descriptor.action === 'create' && descriptor.filePath ? [descriptor.filePath] : [];
  }
  if (descriptor.kind === 'fileChange') {
    return descriptor.changes
      .filter((change) => change.action === 'add' && change.path)
      .map((change) => change.path);
  }
  if (descriptor.kind === 'mcp') {
    return descriptor.createdPath ? [descriptor.createdPath] : [];
  }
  return [];
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
