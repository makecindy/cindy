import { execFileSync, spawn } from 'node:child_process';
import { closeSync, cpSync, fsyncSync, mkdirSync, openSync, rmSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = process.env.PROBE_ELECTRON
  ?? '/Applications/Cindy.app/Contents/Resources/cindy-host/resources/credential-runtime/Electron.app';
const work = path.join(homedir(), 'cindy-logout-probe');
const log = path.join(work, 'probe.log');
const variants = {
  'A-hide': {},
  'B-prohibited': {},
  'C-prohibited-exclude': { LSExcludeFromLogoutTermination: true },
  'D-plist-background': { LSBackgroundOnly: true },
  'E-plist-background-exclude': { LSBackgroundOnly: true, LSExcludeFromLogoutTermination: true },
  'F-hide-exclude': { LSUIElement: true, LSExcludeFromLogoutTermination: true },
  'G-prohibited-exclude-ignoreterm': { LSExcludeFromLogoutTermination: true },
};
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
const fd = openSync(log, 'a');
const note = (event, extra = {}) => {
  writeSync(fd, JSON.stringify({ at: Date.now(), who: 'HOST', pid: process.pid, event, ...extra }) + '\n');
  fsyncSync(fd);
};
note('start', { ppid: process.ppid });
const children = [];
for (const [variant, plist] of Object.entries(variants)) {
  const bundle = path.join(work, variant, 'Electron.app');
  cpSync(source, bundle, { recursive: true, verbatimSymlinks: true });
  const file = path.join(bundle, 'Contents/Info.plist');
  for (const [key, value] of Object.entries(plist)) execFileSync('/usr/bin/plutil', ['-replace', key, '-bool', value ? 'YES' : 'NO', file]);
  execFileSync('/usr/bin/plutil', ['-replace', 'CFBundleIdentifier', '-string', 'probe.' + variant.toLowerCase(), file]);
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', bundle], { stdio: 'ignore' });
  const child = spawn(path.join(bundle, 'Contents/MacOS/Electron'),
    [path.join(here, 'placeholder.cjs'), variant, path.join(work, variant, 'profile'), log],
    { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: Object.fromEntries(Object.entries(process.env)
      .filter(([name]) => !['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH'].includes(name))) });
  child.once('message', message => note('lock', { variant, message }));
  child.once('exit', (code, signal) => note('placeholder-exit', { variant, code, signal }));
  child.on('error', error => note('placeholder-error', { variant, message: error.message }));
  children.push({ variant, child });
}
const describe = when => {
  for (const { variant, child } of children) {
    if (child.exitCode !== null || child.signalCode !== null) { note('type', { when, variant, type: 'gone' }); continue; }
    let type = '';
    try { type = ['ApplicationType', 'LSExcludeFromLogoutTermination'].map(key => execFileSync('/usr/bin/lsappinfo', ['info', '-only', key, String(child.pid)], { encoding: 'utf8' }).trim().replace(/.*=/, '')).join(' 排除='); } catch (error) { type = 'error ' + error.message; }
    note('type', { when, variant, pid: child.pid, type });
  }
};
setTimeout(() => describe('5s'), 5_000);
setTimeout(() => { describe('12s'); note('READY-TO-RESTART'); }, 12_000);
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => {
  note(signal, { alive: children.filter(({ child }) => child.exitCode === null && child.signalCode === null).map(({ variant }) => variant) });
  if (stopping || signal === 'SIGHUP') return;
  stopping = true;
  setInterval(() => note('still-running'), 100);
  if (process.env.PROBE_END) setTimeout(() => { for (const { child } of children) if (child.connected) child.disconnect(); setTimeout(() => { closeSync(fd); process.exit(0); }, 2_000); }, 500);
});
