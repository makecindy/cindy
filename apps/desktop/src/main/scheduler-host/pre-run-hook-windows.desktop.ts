import path from 'node:path';
import { app } from 'electron';
import { configurePreRunPosixLauncher, configurePreRunWindowsJobAddon } from './process-scope-paths.js';

const readAppRoot = (): string | null => {
  if (app.isPackaged) return typeof process.resourcesPath === 'string' && process.resourcesPath.length > 0 ? process.resourcesPath : null;
  if (typeof app.getAppPath !== 'function') return null;
  const value: unknown = app.getAppPath();
  return typeof value === 'string' && value.length > 0 ? value : null;
};
const appRoot = readAppRoot();
if (appRoot !== null) {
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
