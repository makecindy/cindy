import { app } from 'electron';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

const profile = process.argv.at(-1);
if (!profile || !isAbsolute(profile) || !process.send || !process.connected) process.exit(1);
let ownedPark: string | null = null;
const cleanupPark = () => {
  if (!ownedPark) return;
  const dir = ownedPark;
  ownedPark = null;
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
};
if (process.platform === 'darwin') {
  app.setActivationPolicy('prohibited');
  process.on('SIGTERM', () => {});
  void app.whenReady().then(() => process.on('SIGTERM', () => {}));
}
app.setPath('userData', realpathSync.native(profile));
app.commandLine.appendSwitch('disable-background-networking');
process.once('disconnect', () => {
  cleanupPark();
  app.exit(0);
});
const acquired = app.requestSingleInstanceLock();
if (acquired && (process.platform === 'win32' || process.platform === 'darwin')) {
  const provided = process.env.CINDY_SINGLETON_USER_DATA_PARK?.trim();
  const park = provided && isAbsolute(provided) ? provided : (ownedPark = mkdtempSync(join(tmpdir(), 'cindy-singleton-park-')));
  app.setPath('userData', park);
}
process.send(acquired ? 'acquired' : 'in-use', (error: Error | null) => {
  if (error || !acquired) {
    cleanupPark();
    app.exit(error ? 1 : 0);
  }
});
