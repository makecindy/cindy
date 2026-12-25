export const crossAgentConvertService = {
  detect(workingDir: string, agentKind: 'claude-code' | 'codex'): Promise<{ items: CrossAgentMigrationItem[] }> {
    return window.electronAPI.maker.crossAgent.detect(workingDir, agentKind);
  },
  convert(items: CrossAgentMigrationItem[]): Promise<{
    total: number;
    successCount: number;
    skippedCount: number;
    failedCount: number;
  }> {
    return window.electronAPI.maker.crossAgent.convert(items);
  },
  onStep(cb: (ev: CrossAgentStepEvent) => void): () => void {
    return window.electronAPI.maker.crossAgent.onStep(cb);
  },
};
