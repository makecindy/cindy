import { app } from 'electron';
import { createCodexLocalSessions } from './codexLocalSessionsCore.js';

export const desktopCodexLocalSessions = createCodexLocalSessions({
  getUserDataDir: () => app.getPath('userData'),
});
