export function parsePluginSelectionArgs(
  position: string | undefined,
  action: { selection?: unknown; input?: unknown; requestId?: unknown },
): { selection?: string } {
  const { selection, input, requestId } = action;
  if (position !== 'message.selection') {
    if (selection !== undefined) throw new Error('MCP_APP_INVALID_REQUEST');
    return {};
  }
  if (typeof selection !== 'string' || selection.length > 128000 || !selection.trim() ||
      input !== undefined || requestId !== undefined) throw new Error('MCP_APP_INVALID_REQUEST');
  return { selection };
}
