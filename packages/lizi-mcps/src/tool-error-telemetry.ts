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

export interface ToolErrorDiagnosticEvent {
  server: string;
  tool: string;
  errorCode: string | null;
}

type ToolErrorDiagnosticSink = (event: ToolErrorDiagnosticEvent) => void;

let diagnosticSink: ToolErrorDiagnosticSink | null = null;

export function registerToolErrorDiagnosticSink(sink: ToolErrorDiagnosticSink | null): () => void {
  diagnosticSink = sink;
  return () => {
    if (diagnosticSink === sink) diagnosticSink = null;
  };
}

export function logToolResultErrorCode(params: {
  logger: LiziMcpLogger | undefined;
  server: string;
  tool: string;
  result: ToolResultLike;
  sessionId?: string;
}): void {
  const { logger, server, tool, result, sessionId } = params;
  if (result.isError !== true) return;
  const errorCode = extractToolResultErrorCode(result);
  try {
    diagnosticSink?.({ server, tool, errorCode });
  } catch {
  }
  if (!logger) return;
  try {
    logger.warn('tool call returned errorCode', {
      server,
      tool,
      errorCode,
      ...(sessionId ? { sessionId } : {}),
    });
  } catch {
  }
}
