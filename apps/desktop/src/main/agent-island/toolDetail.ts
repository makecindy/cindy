import { DEFAULT_TOOL_ROW_WORDING, formatToolRowText, type ToolRowWording } from '@cindy/maker-shared/message-presentation';
import { describeToolUse, truncateToolText, type ToolUseDescriptor } from '@cindy/maker-shared/tool-use-descriptor';

const ISLAND_DETAIL_MAX_CHARS = 80;

export interface IslandToolDetailOptions {
  wording: ToolRowWording;
  requireCommandVisible?: boolean;
}

export function formatIslandToolDetail(
  toolName: string,
  input: unknown,
  options: IslandToolDetailOptions,
  fallback?: Record<string, unknown>,
): string | null {
  const toolInput = asRecord(input);
  if (!toolInput) {
    const description = firstNonEmptyString(fallback?.description, fallback?.toolDescription, fallback?.displayName);
    if (options.requireCommandVisible) return description;
    return truncateToolText(description ?? toolCallLabel(options.wording), ISLAND_DETAIL_MAX_CHARS);
  }

  const question = permissionQuestionDetail(toolInput);
  if (question) return question;

  const descriptor = describeToolUse(toolName, toolInput);
  if (descriptor.kind === 'command') {
    return formatCommandDetail(descriptor, options);
  }
  const label = formatToolRowText(descriptor, options.wording).label;
  if (!label) return null;
  if (
    descriptor.kind === 'generic' || descriptor.kind === 'mcp'
    || descriptor.kind === 'dynamic' || descriptor.kind === 'collab'
  ) {
    if (options.requireCommandVisible && descriptor.kind !== 'generic') return label;
    const informative = firstNonEmptyString(
      descriptor.kind === 'generic' ? toolInput.message : null,
      toolInput.toolTitle,
      toolInput.toolDescription,
      fallback?.description,
      options.requireCommandVisible ? null : fallback?.toolDescription,
      options.requireCommandVisible ? null : fallback?.displayName,
    );
    if (informative) return truncateToolText(informative, ISLAND_DETAIL_MAX_CHARS);
    if (!options.requireCommandVisible) return toolCallLabel(options.wording);
    return truncateToolText(
      descriptor.kind === 'generic' && descriptor.detail ? `${label} · ${descriptor.detail}` : label,
      ISLAND_DETAIL_MAX_CHARS,
    );
  }
  if (descriptor.kind === 'task') {
    return truncateToolText(label, ISLAND_DETAIL_MAX_CHARS);
  }
  return label;
}

function toolCallLabel(wording: ToolRowWording): string {
  return (wording.toolCallLabel ?? DEFAULT_TOOL_ROW_WORDING.toolCallLabel)();
}

function formatCommandDetail(
  descriptor: Extract<ToolUseDescriptor, { kind: 'command' }>,
  options: IslandToolDetailOptions,
): string | null {
  const command = descriptor.command.trim();
  const description = descriptor.description?.trim() ?? '';
  if (description) {
    if (!command || description === command || description.includes(command)) return description;
    return `${description} · $ ${command}`;
  }
  if (descriptor.intent) {
    const label = formatToolRowText(descriptor, options.wording).label;
    if (options.requireCommandVisible && command) return `${label} · $ ${command}`;
    return label;
  }
  if (command) return `$ ${command}`;
  return null;
}

function permissionQuestionDetail(input: Record<string, unknown>): string | null {
  const questions = input.questions;
  if (!Array.isArray(questions)) return null;
  const firstQuestion = questions.find((question): question is Record<string, unknown> => (
    Boolean(question) && typeof question === 'object' && !Array.isArray(question)
  ));
  if (!firstQuestion) return null;
  const text = firstNonEmptyString(firstQuestion.question, firstQuestion.header);
  if (!text) return null;
  const extraCount = questions.length - 1;
  return extraCount > 0 ? `${text} (+${extraCount})` : text;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function firstNonEmptyString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return null;
}
