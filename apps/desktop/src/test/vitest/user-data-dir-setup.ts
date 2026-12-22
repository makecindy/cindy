import path from 'node:path';
import { app } from 'electron';
import { configureAppDataDir, configureUserDataDir } from '../../main/userDataPath';

configureUserDataDir(app.getPath('userData'));
configureAppDataDir(app.getPath('appData'));

process.env.CINDY_PR_STATE_DIR = path.join(app.getPath('userData'), 'cindy-pr-state');

delete process.env.CODEX_HOME;
