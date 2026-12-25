import path from 'node:path';
import { app } from 'electron';

const electronApp = app as { getPath?: (name: string) => string } | undefined;
if (!process.env.XDT_BROWSER_RUNTIME_DIR && electronApp?.getPath) {
  process.env.XDT_BROWSER_RUNTIME_DIR = path.join(electronApp.getPath('userData'), 'browser-runtime');
}
