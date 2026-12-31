import { app } from 'electron';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

const WINDOWS_PLACEHOLDER_SHUTDOWN_PRIORITY = 0x180;

const profile = process.argv.at(-1);
if (!profile || !isAbsolute(profile) || !process.send || !process.connected) process.exit(1);
app.dock?.hide();
app.setPath('userData', realpathSync.native(profile));
app.commandLine.appendSwitch('disable-background-networking');
let parkedDir: string | null = null;
let ownParkedDir = false;
const cleanupParkedDir = () => {
  if (!ownParkedDir || !parkedDir) return;
  try { rmSync(parkedDir, { recursive: true, force: true }); } catch {}
};
process.once('disconnect', () => {
  cleanupParkedDir();
  app.exit(0);
});
const acquired = app.requestSingleInstanceLock();
if (acquired && process.platform === 'win32') {
  const provided = process.env.CINDY_SINGLETON_USER_DATA_PARK;
  if (provided && isAbsolute(provided)) {
    parkedDir = provided;
  } else {
    parkedDir = mkdtempSync(join(tmpdir(), 'cindy-singleton-park-'));
    ownParkedDir = true;
  }
  app.setPath('userData', parkedDir);
  const pinBinary = process.env.CINDY_SINGLETON_PIN_BINARY;
  if (pinBinary && isAbsolute(pinBinary)) {
    try {
      const addon = createRequire(__filename)(pinBinary) as { setShutdownPriority?: (level: number) => boolean };
      addon.setShutdownPriority?.(WINDOWS_PLACEHOLDER_SHUTDOWN_PRIORITY);
    } catch {}
  }
}
process.send(acquired ? 'acquired' : 'in-use', (error: Error | null) => {
  if (error || !acquired) {
    cleanupParkedDir();
    app.exit(error ? 1 : 0);
  }
});
