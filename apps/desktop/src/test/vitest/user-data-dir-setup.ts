import path from 'node:path';
import { app } from 'electron';
import { afterAll } from 'vitest';
import { configureAppDataDir, configureUserDataDir } from '../../main/userDataPath';
import { installElectronTestDirectory } from './electron-stub';

afterAll(installElectronTestDirectory());
configureUserDataDir(app.getPath('userData'));
configureAppDataDir(app.getPath('appData'));

process.env.CINDY_PR_STATE_DIR = path.join(app.getPath('userData'), 'cindy-pr-state');

delete process.env.CODEX_HOME;
