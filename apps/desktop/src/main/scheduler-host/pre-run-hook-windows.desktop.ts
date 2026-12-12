import path from 'node:path';
import { app } from 'electron';
import { configurePreRunWindowsJobAddon } from './pre-run-hook.js';

if (process.platform === 'win32') {
  configurePreRunWindowsJobAddon(app.isPackaged
    ? path.join(process.resourcesPath, 'windows-process-job', 'cindy-windows-process-job.node')
    : path.join(app.getAppPath(), 'native', 'windows-process-job', 'dist', process.arch, 'cindy-windows-process-job.node'));
}
