import { extractIpcError } from '../../../shared/ipcError';
import { isCloudRefusal } from '../../../shared/cloudSettingsErrors';

export function cloudRefusalKey(error: unknown): string | null {
  const code = extractIpcError(error)?.code ?? (error instanceof Error ? error.message : null);
  return isCloudRefusal(code) ? `cloudSettings.refusal.${code}` : null;
}
