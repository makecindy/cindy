import type { LiziMcpLogger } from './types.js';

interface ToolResultLike {
  content?: unknown;
  isError?: boolean;
  [k: string]: unknown;
}

export function extractToolResultErrorCode(result: ToolResultLike): string | null {
  const content = result.content;
  if (!Array.isArray(content)) return null;
  const firstText = content.find(
    (item): item is { type: 'text'; text: string } =>
      !!item &&
      typeof item === 'object' &&
      (item as { type?: unknown }).type === 'text' &&
      typeof (item as { text?: unknown }).text === 'string',
  );
  if (!firstText) return null;
  try {
    const parsed: unknown = JSON.parse(firstText.text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const errorCode = (parsed as { errorCode?: unknown }).errorCode;
      if (typeof errorCode === 'string' && errorCode) return errorCode;
    }
  } catch {
  }
  return null;
}

export function logToolResultErrorCode(params: {
  logger: LiziMcpLogger | undefined;
  server: string;
  tool: string;
  result: ToolResultLike;
  sessionId?: string;
}): void {
  const { logger, server, tool, result, sessionId } = params;
  if (!logger) return;
  if (result.isError !== true) return;
  try {
    logger.warn('tool call returned errorCode', {
      server,
      tool,
      errorCode: extractToolResultErrorCode(result),
      ...(sessionId ? { sessionId } : {}),
    });
  } catch {
  }
}
