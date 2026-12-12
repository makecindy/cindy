import { isBotDeliverableFile, type BotDeliverableFile } from './botDeliverable.js';
import { readAcpToolPresentation } from './messageNormalize.js';
import { describeToolUse, parseToolName } from './toolUseDescriptor.js';
import { extractToolResultDiagnostics, parseToolResultCompactionMarker } from './toolResultCompaction.js';
import { readToolProcessMedia } from './toolProcessMedia.js';

export const DELIVERY_RECEIPT_FILE_CAP = 20;
export const DELIVERY_RECEIPT_OUTPUT_CAP = 10;
export const DELIVERY_RECEIPT_COMMAND_CAP = 3;
export const DELIVERY_RECEIPT_MESSAGE_LIMIT = 100;
export const DELIVERY_RECEIPT_PR_STATUS_BATCH = 10;

export function prStatusBatches<T>(queries: readonly T[], size = DELIVERY_RECEIPT_PR_STATUS_BATCH): T[][] {
  if (queries.length === 0) return [];
  const limit = size > 0 ? size : queries.length;
  const batches: T[][] = [];
  for (let offset = 0; offset < queries.length; offset += limit) {
    batches.push(queries.slice(offset, offset + limit));
  }
  return batches;
}

export function receiptMessagesMayBeTruncated(
  count: number,
  limit = DELIVERY_RECEIPT_MESSAGE_LIMIT,
): boolean {
  return count >= limit;
}
const COMMAND_LINE_CAP = 120;

export const DELIVERY_COMMAND_TOOL_NAMES = new Set([
  'Bash',
  'shell',
  'exec_command',
  'shell_command',
  'local_shell',
  'powershell',
]);

function isDeliveryCommandTool(name: string): boolean {
  if (DELIVERY_COMMAND_TOOL_NAMES.has(name)) return true;
  const folded = name.toLowerCase();
  for (const known of DELIVERY_COMMAND_TOOL_NAMES) {
    if (known.toLowerCase() === folded) return true;
  }
  return false;
}

const NEW_FILE_STATUSES = new Set(['added', 'untracked', 'copied']);

export interface DeliveryReceiptCommandMessage {
  role: string;
  content: unknown;
  toolUseId?: string | null;
}

export interface ReceiptChangeSetInput {
  createdAt: number;
  cwd?: string | null;
  workspaceState?: string | null;
  state?: string | null;
  incompleteReasons?: readonly unknown[];
  fileCount: number;
  files: ReadonlyArray<{
    path: string;
    oldPath?: string | null;
    status?: string;
  }>;
}

export function projectReceiptChangeSets(sets: readonly ReceiptChangeSetInput[]): {
  changedFiles: DeliveryReceiptFileInput[];
  unlistedChangeCount: number;
  captureIncomplete: boolean;
  fileHistoryTruncated: boolean;
} {
  const changedFiles: DeliveryReceiptFileInput[] = [];
  let unlistedChangeCount = 0;
  let captureIncomplete = false;
  let fileHistoryTruncated = false;
  for (const set of [...sets].sort((a, b) => a.createdAt - b.createdAt)) {
    const applied = set.workspaceState !== 'undone';
    const hiddenFiles = Math.max(0, set.fileCount - set.files.length);
    if (applied) {
      unlistedChangeCount += hiddenFiles;
      const discardedDiff = (set.incompleteReasons ?? []).some((reason) => reason === 'diff-too-large');
      if (hiddenFiles > 0 || discardedDiff) fileHistoryTruncated = true;
      if (set.state === 'partial' || (set.incompleteReasons?.length ?? 0) > 0 || hiddenFiles > 0) {
        captureIncomplete = true;
      }
    }
    for (const file of set.files) {
      changedFiles.push({
        path: file.path,
        oldPath: file.oldPath,
        status: file.status,
        applied,
        cwd: set.cwd,
      });
    }
  }
  return { changedFiles, unlistedChangeCount, captureIncomplete, fileHistoryTruncated };
}

export interface DeliveryReceiptFileInput {
  path: string;
  status?: string;
  name?: string;
  artifact?: unknown;
  oldPath?: string | null;
  cwd?: string | null;
  applied?: boolean;
}

export interface DeliveryReceiptChecks {
  total: number;
  failed: number;
  passed: number;
  pending: number;
  skipped: number;
}

export interface DeliveryReceiptPullRequest {
  url: string | null;
  status: 'ok' | 'unknown';
  checks?: DeliveryReceiptChecks | null;
}

export type DeliveryReceiptNextStep =
  | 'waiting-answer'
  | 'waiting-approval'
  | 'waiting-merge'
  | 'none';

export type DeliveryReceiptCi = 'unknown' | 'none' | 'passed' | 'failed' | 'pending';

export interface DeliveryReceiptSection<T> {
  items: T[];
  omitted: number;
  shown: boolean;
}

export interface DeliveryReceiptChangeItem {
  path: string;
  openable: boolean;
}

export interface DeliveryReceipt {
  title: string;
  phase: string;
  workingDir: string | null;
  branch: string | null;
  changes: DeliveryReceiptSection<DeliveryReceiptChangeItem>;
  verification: DeliveryReceiptSection<{ command: string; outcome: string; failed: boolean }>;
  outputs: DeliveryReceiptSection<{ path: string; name: string }>;
  prUrl: string | null;
  ci: DeliveryReceiptCi;
  nextStep: DeliveryReceiptNextStep;
  conversationOnly: boolean;
}

export interface DeliveryReceiptInput {
  title: string;
  phase?: string | null;
  interactionKind?: string | null;
  workflowWaitingOn?: string | null;
  workingDir?: string | null;
  branch?: string | null;
  changedFiles?: DeliveryReceiptFileInput[];
  unlistedChangeCount?: number;
  messages?: DeliveryReceiptCommandMessage[];
  pullRequests?: DeliveryReceiptPullRequest[];
  pullRequestsUnavailable?: boolean;
  captureIncomplete?: boolean;
  fileHistoryTruncated?: boolean;
}

function isWindowsShaped(filePath: string): boolean {
  return filePath.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(filePath);
}

function fileIdentity(filePath: string): string {
  if (!isWindowsShaped(filePath)) return filePath;
  return filePath.replace(/\//g, '\\').toLowerCase();
}

function collapsePathDots(filePath: string, separator: string): string {
  const prefix = filePath.startsWith(`${separator}${separator}`)
    ? `${separator}${separator}`
    : filePath.startsWith(separator)
      ? separator
      : '';
  const parts: string[] = [];
  for (const part of filePath.split(separator)) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop();
      else if (!prefix) parts.push(part);
      continue;
    }
    parts.push(part);
  }
  return `${prefix}${parts.join(separator)}`;
}

export function resolveDeliveryReceiptPath(filePath: string, base: string | null | undefined): string {
  if (!filePath) return filePath;
  const root = base?.trim() ? base : null;
  const windows = isWindowsShaped(filePath) || (root != null && isWindowsShaped(root));
  if (windows) {
    const source = isWindowsShaped(filePath) || filePath.startsWith('/') || filePath.startsWith('\\')
      ? filePath
      : root
        ? `${root.replace(/[\\/]+$/, '')}\\${filePath.replace(/^[\\/]+/, '')}`
        : filePath;
    return collapsePathDots(source.replace(/\//g, '\\'), '\\');
  }
  const source = filePath.startsWith('/') || !root
    ? filePath
    : `${root.replace(/\/+$/, '')}/${filePath.replace(/^\/+/, '')}`;
  return collapsePathDots(source, '/');
}

export function judgeCommandOutcome(input: {
  isError?: unknown;
  exitCode?: unknown;
  text?: string;
}): string | undefined {
  if (input.isError === true) return 'failed';
  if (typeof input.exitCode === 'number' && Number.isFinite(input.exitCode)) {
    return `exit ${input.exitCode}`;
  }
  const text = input.text ?? '';
  const exitMatch = text.match(/(?:^|\n)\s*(?:process\s+)?exit(?:ed)?(?:\s+with)?(?:\s+code)?[:\s]+(-?\d+)/i);
  if (exitMatch) return `exit ${exitMatch[1]}`;
  if (text.startsWith('<tool_use_error>') && text.endsWith('</tool_use_error>')) return 'failed';
  const countedFailures = [...text.matchAll(/(?:^|\n|,)\s*(\d+)\s+tests?\s+failed\b([^\n]*)/gi)]
    .filter((match) => {
      const rest = match[2] ?? '';
      return rest.trim() === '' || /^\s*(?:out of\b|[,.;|)])/i.test(rest);
    });
  if (countedFailures.some((match) => match[1] !== '0')) return 'tests failed';
  if (
    (countedFailures.length === 0 && /(?:^|\n|,)\s*(?:tests? failed|failing tests)\b(?!\s+[a-z])/i.test(text))
    || /(?:^|\n)\s*AssertionError\b/.test(text)
  ) {
    return 'tests failed';
  }
  if (input.isError === false) return 'ok';
  return undefined;
}

export function isFailedCommandOutcome(outcome: string | undefined): boolean {
  if (!outcome) return false;
  if (outcome === 'ok' || outcome === 'exit 0' || outcome === 'compacted') return false;
  return true;
}

export function deliveryReceiptPhase(activity: {
  phase?: string | null;
  interactionKind?: string | null;
} | null): string {
  switch (activity?.phase) {
    case 'running':
      return 'running';
    case 'needs-interaction':
      return /permission|approval/i.test(activity.interactionKind ?? '')
        ? 'waiting-permission'
        : 'waiting-answer';
    case 'error':
      return 'errored';
    case 'completed':
      return 'finished';
    case 'waiting-permission':
    case 'waiting-answer':
    case 'errored':
    case 'usage-limit':
    case 'finished':
    case 'idle':
      return activity.phase;
    default:
      return 'idle';
  }
}

export function deliveryNextStep(input: {
  phase: string | null;
  interactionKind?: string | null;
  workflowWaitingOn?: string | null;
}): DeliveryReceiptNextStep {
  if (input.workflowWaitingOn === 'merge') return 'waiting-merge';
  if (
    input.phase === 'waiting-permission' ||
    /permission|approval/i.test(input.interactionKind ?? '')
  ) {
    return 'waiting-approval';
  }
  if (input.phase === 'waiting-answer' || input.phase === 'needs-interaction') return 'waiting-answer';
  return 'none';
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function contentRecord(content: unknown): Record<string, unknown> | undefined {
  if (typeof content === 'string') {
    const trimmed = content.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return contentRecord(JSON.parse(content));
      } catch {
        return { fullText: content };
      }
    }
    return { fullText: content };
  }
  return asRecord(content);
}

function persistedFailureDiagnostics(content: string): { isError?: boolean } | undefined {
  const trimmed = content.trim();
  const hasFooter = content.includes('\n\n[tool result diagnostics: ')
    && content.endsWith(']\n\n[tool result truncated: stored first 8KB]');
  const wrapped = trimmed.startsWith('<tool_use_error>') && trimmed.endsWith('</tool_use_error>');
  if (!hasFooter && !wrapped) return undefined;
  return extractToolResultDiagnostics(content);
}

function validatedProcessMediaText(content: unknown): string | undefined {
  const record = asRecord(content);
  if (!record || typeof record.text !== 'string' || !Array.isArray(record.cindy_process_media)) return undefined;
  const encoded = JSON.stringify({
    text: record.text,
    cindy_process_media: record.cindy_process_media,
  });
  return readToolProcessMedia(encoded).length > 0 ? record.text : undefined;
}

function commandResultText(content: unknown): { text: string; media: boolean } | undefined {
  if (typeof content === 'string') {
    const trimmed = content.trim();
    if (trimmed.startsWith('{')) {
      try {
        const unwrapped = validatedProcessMediaText(JSON.parse(content));
        if (unwrapped !== undefined) return { text: unwrapped, media: true };
      } catch {
        return { text: content, media: false };
      }
    }
    return { text: content, media: false };
  }
  const media = validatedProcessMediaText(content);
  return media === undefined ? undefined : { text: media, media: true };
}

function commandOutcomeOf(content: unknown): string | undefined {
  const compacted = parseToolResultCompactionMarker(content);
  if (compacted) {
    const diagnostics = compacted.diagnostics;
    if (diagnostics?.isError === true || diagnostics?.ok === false) return 'failed';
    const outcome = judgeCommandOutcome({ isError: diagnostics?.isError });
    if (outcome) return outcome;
    if (diagnostics?.ok === true) return 'ok';
    return 'compacted';
  }
  const text = commandResultText(content);
  if (text === undefined) return undefined;
  const openedHostError = text.media
    && text.text.trim().startsWith('<tool_use_error>')
    && !text.text.trim().endsWith('</tool_use_error>');
  return judgeCommandOutcome({
    isError: openedHostError || persistedFailureDiagnostics(text.text)?.isError,
    text: text.text,
  });
}

function commandField(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) return raw.filter((item) => typeof item === 'string').join(' ');
  return '';
}

function commandTextOf(input: Record<string, unknown>): string {
  return commandField(input.command) || commandField(input.cmd);
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function clipCommand(command: string): string {
  const line = oneLine(command);
  if (line.length <= COMMAND_LINE_CAP) return line;
  return `${line.slice(0, COMMAND_LINE_CAP)}…`;
}

function toolUseIdOf(message: DeliveryReceiptCommandMessage, content?: Record<string, unknown>): string {
  if (typeof message.toolUseId === 'string' && message.toolUseId) return message.toolUseId;
  if (!content) return '';
  return typeof content.toolUseId === 'string'
    ? content.toolUseId
    : typeof content.id === 'string'
      ? content.id
      : '';
}

export function recordedCommandsFromMessages(
  messages: DeliveryReceiptCommandMessage[],
): Array<{ command: string; outcome?: string }> {
  const commands: Array<{ command: string; outcome?: string }> = [];
  const commandByToolUseId = new Map<string, number>();
  for (const message of messages) {
    const content = contentRecord(message.content);
    if (message.role === 'tool_use') {
      if (!content) continue;
      const name = typeof content.toolName === 'string' ? content.toolName : '';
      const input = asRecord(content.input) ?? {};
      const described = name
        ? describeToolUse(name, input, { acp: readAcpToolPresentation(content) })
        : null;
      const command = described?.kind === 'command'
        ? described.command
        : isDeliveryCommandTool(name)
          ? commandTextOf(input)
          : '';
      if (!command) continue;
      const index = commands.push({ command: clipCommand(command) }) - 1;
      const toolUseId = toolUseIdOf(message, content);
      if (toolUseId) commandByToolUseId.set(toolUseId, index);
      continue;
    }
    if (message.role !== 'tool_result') continue;
    const toolUseId = toolUseIdOf(message, content);
    const index = toolUseId ? commandByToolUseId.get(toolUseId) : undefined;
    if (index === undefined) continue;
    const outcome = commandOutcomeOf(message.content);
    if (!outcome) continue;
    commands[index] = { ...commands[index]!, outcome };
  }
  return commands;
}

function isFileMutation(name: string, input: Record<string, unknown>, content: Record<string, unknown>): boolean {
  const described = describeToolUse(name, input, { acp: readAcpToolPresentation(content) });
  if (described.kind === 'file') return described.action !== 'read';
  return described.kind === 'fileChange' && described.changes.length > 0;
}

function retainedSuccessfulFileMutation(messages: DeliveryReceiptCommandMessage[]): boolean {
  const succeeded = new Map<string, boolean>();
  for (const message of messages) {
    const content = contentRecord(message.content);
    if (message.role === 'tool_use') {
      if (!content) continue;
      const name = typeof content.toolName === 'string' ? content.toolName : '';
      const input = asRecord(content.input) ?? {};
      if (!name || !isFileMutation(name, input, content)) continue;
      const toolUseId = toolUseIdOf(message, content);
      if (toolUseId) succeeded.set(toolUseId, false);
      continue;
    }
    if (message.role !== 'tool_result') continue;
    const toolUseId = toolUseIdOf(message, content);
    if (!toolUseId || !succeeded.has(toolUseId)) continue;
    if (!isFailedCommandOutcome(commandOutcomeOf(message.content))) succeeded.set(toolUseId, true);
  }
  for (const ok of succeeded.values()) {
    if (ok) return true;
  }
  return false;
}

function managedGeneratedImageUrl(value: unknown): boolean {
  return typeof value === 'string'
    && (value.startsWith('xdt-image://') || value.startsWith('cindy-media://'));
}

function managedGeneratedVideoUrl(value: unknown): boolean {
  return typeof value === 'string'
    && (value.startsWith('xdt-video://') || value.startsWith('cindy-media://'));
}

function isCindyMediaTool(name: string): boolean {
  const parsed = parseToolName(name);
  return parsed.kind === 'mcp' && parsed.server === 'cindy' && parsed.tool === 'media';
}

function hasManagedMedia(values: unknown, managed: (value: unknown) => boolean): boolean {
  return Array.isArray(values) && values.some(managed);
}

function retainedSuccessfulGeneratedImage(messages: DeliveryReceiptCommandMessage[]): boolean {
  const pending = new Map<string, 'imagegen' | 'media'>();
  for (const message of messages) {
    const content = contentRecord(message.content);
    if (message.role === 'tool_use') {
      if (!content || typeof content.toolName !== 'string') continue;
      const kind = content.toolName === 'imagegen'
        ? 'imagegen'
        : isCindyMediaTool(content.toolName)
          ? 'media'
          : null;
      if (!kind) continue;
      const toolUseId = toolUseIdOf(message, content);
      if (toolUseId) pending.set(toolUseId, kind);
      continue;
    }
    if (message.role !== 'tool_result') continue;
    const toolUseId = toolUseIdOf(message, content);
    const kind = toolUseId ? pending.get(toolUseId) : undefined;
    if (!kind || !content || content.ok !== true) continue;
    if (kind === 'imagegen') {
      if (managedGeneratedImageUrl(content.xdt_image_url)) return true;
      continue;
    }
    if (
      content.status === 'complete'
      && (
        hasManagedMedia(content.xdt_image_urls, managedGeneratedImageUrl)
        || hasManagedMedia(content.xdt_video_urls, managedGeneratedVideoUrl)
      )
    ) return true;
  }
  return false;
}

function fileName(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  return base || path;
}

function section<T>(items: T[], cap: number, extraOmitted = 0): DeliveryReceiptSection<T> {
  const shownItems = items.slice(0, cap);
  const omitted = Math.max(0, items.length - shownItems.length) + Math.max(0, extraOmitted);
  return { items: shownItems, omitted, shown: shownItems.length > 0 || omitted > 0 };
}

function receiptCi(
  pullRequests: DeliveryReceiptPullRequest[],
  unavailable: boolean,
): DeliveryReceiptCi {
  if (unavailable) return 'unknown';
  if (pullRequests.length === 0) return 'none';
  let unknown = false;
  let pending = false;
  let passed = 0;
  let known = 0;
  for (const pr of pullRequests) {
    if (pr.status !== 'ok' || pr.checks == null) {
      unknown = true;
      continue;
    }
    known += 1;
    if (pr.checks.failed > 0) return 'failed';
    if (pr.checks.pending > 0) {
      pending = true;
      continue;
    }
    if (pr.checks.total > 0 && pr.checks.passed > 0) passed += 1;
    else unknown = true;
  }
  if (unknown) return 'unknown';
  if (pending) return 'pending';
  if (known > 0 && passed === known) return 'passed';
  return 'unknown';
}

export function buildDeliveryReceipt(input: DeliveryReceiptInput): DeliveryReceipt {
  const phase = deliveryReceiptPhase({
    phase: input.phase,
    interactionKind: input.interactionKind,
  });
  const changed = input.changedFiles ?? [];
  const order: string[] = [];
  const byPath = new Map<string, DeliveryReceiptFileInput & { created: boolean; removed: boolean }>();
  const remember = (key: string) => {
    if (!byPath.has(key)) order.push(key);
  };
  for (let file of changed) {
    if (!file.path || file.applied === false) continue;
    const base = file.cwd ?? input.workingDir;
    const resolved = {
      ...file,
      path: resolveDeliveryReceiptPath(file.path, base),
      oldPath: file.oldPath ? resolveDeliveryReceiptPath(file.oldPath, base) : file.oldPath,
    };
    file = resolved;
    const key = fileIdentity(file.path);
    const oldKey = file.oldPath ? fileIdentity(file.oldPath) : '';
    if (file.status === 'renamed' && oldKey && oldKey !== key) {
      const previous = byPath.get(oldKey);
      if (previous) previous.removed = true;
      const current = byPath.get(key);
      remember(key);
      const stillThere = current != null && !current.removed && current.created;
      byPath.set(key, {
        ...file,
        created: previous?.created === true || stillThere,
        removed: false,
      });
      continue;
    }
    const previous = byPath.get(key);
    remember(key);
    const created = file.status && NEW_FILE_STATUSES.has(file.status)
      ? true
      : file.status === 'deleted'
        ? false
        : previous?.created ?? false;
    byPath.set(key, {
      ...file,
      created,
      removed: file.status === 'deleted',
    });
  }
  const changeItems = order.map((key) => {
    const file = byPath.get(key)!;
    return { path: file.path, openable: !file.removed };
  });
  const outputFiles: Array<BotDeliverableFile & { cwd?: string | null }> = [];
  for (const path of order) {
    const file = byPath.get(path)!;
    if (file.created && !file.removed) {
      outputFiles.push({
        path: file.path,
        name: file.name,
        artifact: file.artifact,
        cwd: file.cwd,
      });
    }
  }
  const outputs = input.fileHistoryTruncated
    ? []
    : outputFiles
      .filter((file) => isBotDeliverableFile(file, file.cwd ?? input.workingDir ?? undefined))
      .map((file) => ({ path: file.path, name: file.name || fileName(file.path) }));
  const commands = recordedCommandsFromMessages(input.messages ?? []);
  const recent = commands.slice(-DELIVERY_RECEIPT_COMMAND_CAP);
  const verification = section(
    recent.map((command) => ({
      command: command.command,
      outcome: command.outcome ?? '',
      failed: isFailedCommandOutcome(command.outcome),
    })).filter((command) => command.command),
    DELIVERY_RECEIPT_COMMAND_CAP,
    Math.max(0, commands.length - recent.length),
  );
  const changes = section(changeItems, DELIVERY_RECEIPT_FILE_CAP, input.unlistedChangeCount ?? 0);
  const outputSection = section(outputs, DELIVERY_RECEIPT_OUTPUT_CAP);
  const pullRequests = input.pullRequests ?? [];
  return {
    title: input.title.trim() || '',
    phase,
    workingDir: input.workingDir?.trim() ? input.workingDir : null,
    branch: input.branch?.trim() ? input.branch : null,
    changes,
    verification,
    outputs: outputSection,
    prUrl: pullRequests.find((pr) => pr.url)?.url ?? null,
    ci: receiptCi(pullRequests, input.pullRequestsUnavailable === true),
    nextStep: deliveryNextStep({
      phase,
      interactionKind: input.interactionKind,
      workflowWaitingOn: input.workflowWaitingOn,
    }),
    conversationOnly:
      !input.captureIncomplete
      && !changes.shown
      && !verification.shown
      && !outputSection.shown
      && !retainedSuccessfulFileMutation(input.messages ?? [])
      && !retainedSuccessfulGeneratedImage(input.messages ?? []),
  };
}
