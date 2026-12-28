import { getWorktreeModelNamingEnabled } from '@/hooks/useWorktreeModelNamingPreference';
import { createLogger } from '@/lib/logger';

const log = createLogger('worktreeModelNaming');

export async function resolveTaskWorktreeName(taskText: string, generatedName: string, prefix?: string): Promise<string> {
  if (!getWorktreeModelNamingEnabled() || !taskText.trim()) return generatedName;
  try {
    const resp = await window.electronAPI.worktreeGenerateName({ taskText, ...(prefix && prefix !== 'cindy' ? { prefix } : {}) });
    const name = typeof resp?.name === 'string' ? resp.name.trim() : '';
    return name || generatedName;
  } catch (err) {
    log.warn('model worktree naming failed; keeping the generated name', err);
    return generatedName;
  }
}
