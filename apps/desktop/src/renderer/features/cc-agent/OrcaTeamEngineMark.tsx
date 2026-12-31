export function orcaTeamEngineName(kind: string, genericName: string, name?: string): string {
  if (kind === 'claude-code' || kind === 'cc') return 'Claude Code';
  if (kind === 'codex') return 'Codex';
  if (kind === 'pi') return 'Pi';
  return name?.trim() || (kind === 'acp' ? genericName : kind);
}
