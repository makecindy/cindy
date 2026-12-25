export async function refreshCodexMcpEnvironment(deps: {
  restartCodex: (refreshEnvironment: () => Promise<void>) => Promise<void>;
  shutdownCodexEnvironment: () => Promise<void>;
  onDeferred?: () => void;
  logger?: {
    warn: (message: string, meta?: Record<string, unknown>) => void;
  };
}): Promise<{ codexMcpRefreshed: boolean }> {
  let refreshingBridge = false;
  try {
    await deps.restartCodex(async () => {
      refreshingBridge = true;
      await deps.shutdownCodexEnvironment();
    });
  } catch (err) {
    deps.logger?.warn(refreshingBridge
      ? 'Codex MCP refresh deferred because the old bridge could not shut down'
      : 'Codex MCP refresh deferred because the shared host could not restart', {
      error: err instanceof Error ? err.message : String(err),
    });
    deps.onDeferred?.();
    return { codexMcpRefreshed: false };
  }

  return { codexMcpRefreshed: true };
}
