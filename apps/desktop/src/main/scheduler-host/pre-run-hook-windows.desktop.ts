import path from 'node:path';
import { app } from 'electron';
import { configurePreRunPosixLauncher, configurePreRunWindowsJobAddon } from './process-scope-paths.js';

const appRoot = app?.isPackaged ? process.resourcesPath : typeof app?.getAppPath === 'function' ? app.getAppPath() : undefined;
if (typeof appRoot === 'string' && appRoot.length > 0) {
  if (process.platform === 'win32') {
    configurePreRunWindowsJobAddon(app.isPackaged
      ? path.join(appRoot, 'windows-process-job', 'cindy-windows-process-job.node')
      : path.join(appRoot, 'native', 'windows-process-job', 'dist', process.arch, 'cindy-windows-process-job.node'));
  } else {
    configurePreRunPosixLauncher(app.isPackaged
      ? path.join(appRoot, 'posix-scope-launcher', `${process.platform}-${process.arch}`, 'cindy-posix-scope-launcher')
      : path.join(appRoot, 'native', 'posix-scope-launcher', 'dist', `${process.platform}-${process.arch}`, 'cindy-posix-scope-launcher'));
  }
}
