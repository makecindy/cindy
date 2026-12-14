import { app } from 'electron';
import path from 'node:path';

export function getCodexHome(): string {
  return path.join(app.getPath('userData'), 'codex-home');
}
