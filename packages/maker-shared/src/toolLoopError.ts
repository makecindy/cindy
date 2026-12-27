export type ToolLoopErrorKind = 'consecutive' | 'pingpong' | 'rotation' | 'contract';

export interface ToolLoopInvalidArgsDetails {
  toolName: string;
  errorCode: 'INVALID_ARGS';
  missing?: string[];
}

export interface ToolLoopErrorDetails {
  kind: ToolLoopErrorKind;
  count: number;
  invalidArgs?: ToolLoopInvalidArgsDetails;
}

const MAX_TOOL_LOOP_TOOL_NAME_LENGTH = 128;
const MAX_TOOL_LOOP_MISSING_KEYS = 8;
const MAX_TOOL_LOOP_MISSING_KEY_LENGTH = 40;
const TOOL_LOOP_TOOL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const TOOL_LOOP_MISSING_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,39}$/;

export function parseToolLoopInvalidArgsDetails(value: unknown): ToolLoopInvalidArgsDetails | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as { toolName?: unknown; errorCode?: unknown; missing?: unknown };
  if (raw.errorCode !== 'INVALID_ARGS') return undefined;
  if (
    typeof raw.toolName !== 'string' ||
    raw.toolName.length > MAX_TOOL_LOOP_TOOL_NAME_LENGTH ||
    !TOOL_LOOP_TOOL_NAME_PATTERN.test(raw.toolName)
  ) {
    return undefined;
  }
  const missing: string[] = [];
  if (Array.isArray(raw.missing)) {
    for (const item of raw.missing) {
      if (
        typeof item !== 'string' ||
        item.length > MAX_TOOL_LOOP_MISSING_KEY_LENGTH ||
        !TOOL_LOOP_MISSING_KEY_PATTERN.test(item) ||
        missing.includes(item)
      ) {
        continue;
      }
      missing.push(item);
      if (missing.length >= MAX_TOOL_LOOP_MISSING_KEYS) break;
    }
  }
  return {
    toolName: raw.toolName,
    errorCode: 'INVALID_ARGS',
    ...(missing.length > 0 ? { missing } : {}),
  };
}

export function parseToolLoopErrorDetails(value: unknown): ToolLoopErrorDetails | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as { kind?: unknown; count?: unknown; invalidArgs?: unknown };
  const kind = raw.kind;
  const count = raw.count;
  if (
    kind !== 'consecutive' &&
    kind !== 'pingpong' &&
    kind !== 'rotation' &&
    kind !== 'contract'
  ) {
    return undefined;
  }
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || count > 100_000) {
    return undefined;
  }
  const invalidArgs = parseToolLoopInvalidArgsDetails(raw.invalidArgs);
  return {
    kind,
    count,
    ...(invalidArgs ? { invalidArgs } : {}),
  };
}
