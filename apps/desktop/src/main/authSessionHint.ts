import path from 'node:path';
import fs from 'node:fs';

const PERSISTED_TOKEN_FILES = [
  'cindy_auth_session_v1.enc',
  'cindy_auth_session_v1.enc.bak',
  'cindy_auth_refresh_token.enc',
  'cindy_auth_account_refresh_token.enc',
  'refresh_token.enc',
];

export interface AuthSessionHintDeps {
  userDataPath: string;
  existsSync?: (filepath: string) => boolean;
  readFileSync?: (filepath: string) => string;
}

export function hasPersistedSessionHint(deps: AuthSessionHintDeps): boolean {
  const exists = deps.existsSync ?? fs.existsSync;
  const read = deps.readFileSync ?? ((p: string) => fs.readFileSync(p, 'utf-8'));

  const safeStorageDir = path.join(deps.userDataPath, 'safe-storage');
  for (const file of PERSISTED_TOKEN_FILES) {
    try {
      if (exists(path.join(safeStorageDir, file))) return true;
    } catch {
    }
  }

  try {
    const raw = read(path.join(deps.userDataPath, 'app-session.json'));
    const activeMode = (JSON.parse(raw) as { activeMode?: unknown }).activeMode;
    if (activeMode === 'local') return true;
  } catch {
  }
  return false;
}
