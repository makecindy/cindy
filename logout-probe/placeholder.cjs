const { app } = require('electron');
const { appendFileSync, mkdirSync } = require('node:fs');
const [variant, directory, log] = process.argv.slice(-3);
const note = (event, extra = {}) => appendFileSync(log, JSON.stringify({ at: Date.now(), who: variant, pid: process.pid, event, ...extra }) + '\n');
mkdirSync(directory, { recursive: true });
if (variant.includes('hide')) app.dock.hide();
if (variant.includes('prohibited')) app.setActivationPolicy('prohibited');
app.setPath('userData', directory);
app.commandLine.appendSwitch('disable-background-networking');
process.once('disconnect', () => { note('host-gone'); app.exit(0); });
const acquired = app.requestSingleInstanceLock();
app.on('before-quit', () => note('before-quit'));
app.on('will-quit', () => note('will-quit'));
process.on('exit', code => note('exit', { code }));
app.whenReady().then(() => {
  if (variant.includes('ignoreterm')) process.on('SIGTERM', () => note('sigterm-ignored'));
  note('ready');
});
process.send(acquired ? 'acquired' : 'in-use');
