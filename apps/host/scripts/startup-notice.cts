import { app, BrowserWindow, nativeTheme } from 'electron';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createStartupNoticeHost, type StartupNoticeHandle } from '../../desktop/src/main/desktopStartupNotice.js';
import {
  defaultChainEnvironment, ignoreFailure, isStartupNoticeEnded, processAlive, readUpdateProbe,
} from '../../desktop/src/main/startupNoticeChain.js';

const arg = (prefix: string) => process.argv.find(item => item.startsWith(prefix))?.slice(prefix.length);
const profileDir = arg('--cindy-notice-profile=');
const directory = arg('--cindy-notice-dir=');
const hostPid = Number(arg('--cindy-notice-host=') ?? 0);
const startedAt = Number(arg('--cindy-notice-started=') ?? 0);
if (!profileDir || !isAbsolute(profileDir) || !directory || !isAbsolute(directory)
    || !Number.isSafeInteger(hostPid) || hostPid < 1 || !Number.isFinite(startedAt) || startedAt <= 0
    || !process.send || !process.connected) process.exit(1);

const parentAlive = () => (process.platform === 'win32' || process.ppid === hostPid) && processAlive(hostPid);
mkdirSync(profileDir, { recursive: true, mode: 0o700 });
app.setPath('userData', profileDir);
app.setPath('sessionData', join(profileDir, 'session'));
app.setPath('crashDumps', join(profileDir, 'Crashpad'));
app.setPath('logs', join(profileDir, 'logs'));
for (const flag of ['disable-crash-reporter', 'disable-breakpad', 'disable-background-networking', 'use-mock-keychain']) {
  app.commandLine.appendSwitch(flag);
}
app.disableHardwareAcceleration();
app.dock?.hide();
app.on('window-all-closed', ignoreFailure);

let handle: StartupNoticeHandle | undefined;
let closing = false;
let timer: ReturnType<typeof setInterval> | undefined;
const finish = () => {
  if (closing) return;
  closing = true;
  if (timer) clearInterval(timer);
  void (handle?.close().catch(ignoreFailure) ?? Promise.resolve()).finally(() => app.exit(0));
};
process.once('disconnect', finish);
process.once('SIGTERM', finish);
process.on('message', message => { if (message === 'close') finish(); });
if (!parentAlive()) app.exit(0);

const environment = defaultChainEnvironment();
const update = process.platform === 'win32' ? readUpdateProbe(directory) : undefined;
const text = (() => { try { return readFileSync(join(directory, 'text'), 'utf8').trim(); } catch { return ''; } })();
if (!text) app.exit(0);

void app.whenReady().then(() => {
  if (closing || !process.connected || !parentAlive() || isStartupNoticeEnded(directory, environment, startedAt, update)) {
    app.exit(0);
    return;
  }
  const host = createStartupNoticeHost({ app, nativeTheme, createWindow: options => new BrowserWindow(options) }, () => text);
  try {
    handle = host.open(
      () => { try { writeFileSync(join(directory, 'closed'), ''); } catch { ignoreFailure(); } finish(); },
      () => { try { process.send?.('shown'); } catch { ignoreFailure(); } },
    );
  } catch { finish(); return; }
  timer = setInterval(() => {
    if (!process.connected || !parentAlive() || isStartupNoticeEnded(directory, environment, startedAt, update)) finish();
  }, 250);
}).catch(() => app.exit(0));
