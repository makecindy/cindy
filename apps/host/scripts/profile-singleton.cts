import { app } from 'electron';
import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';

const profile = process.argv.at(-1);
if (!profile || !isAbsolute(profile) || !process.send || !process.connected) process.exit(1);
app.dock?.hide();
app.setPath('userData', realpathSync.native(profile));
app.commandLine.appendSwitch('disable-background-networking');
process.once('disconnect', () => app.exit(0));
const acquired = app.requestSingleInstanceLock();
process.send(acquired ? 'acquired' : 'in-use', (error: Error | null) => {
  if (error || !acquired) app.exit(error ? 1 : 0);
});
