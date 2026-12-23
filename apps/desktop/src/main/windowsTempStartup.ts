import { app } from 'electron';
import { loadPackagedWindowsShellNative } from './windowsTaskbarNative.js';
import { correctWindowsTempEnvironment, type WindowsTempProcessKind } from './windowsTempEnvironment.js';

function readProcessKind(): WindowsTempProcessKind {
  try {
    const native = loadPackagedWindowsShellNative();
    if (!native) return 'unknown';
    if (native.isProcessElevated()) return 'elevated';
    return native.isServiceSession() ? 'service' : 'user';
  } catch {
    return 'unknown';
  }
}

export const windowsTempStartup = process.platform === 'win32'
  ? correctWindowsTempEnvironment(process.env, readProcessKind(), directory => app.setPath('temp', directory))
  : null;
