// Isolated Electron integration: a registered renderer can still invoke the
// Worker preference IPC after the primary window closes. Assert the recovery
// reason survives Electron's error serialization. Run with node from any cwd.
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const sandbox = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cindy-worker-window-ipc-')));
const fixtureApp = path.join(sandbox, 'main', 'main.cjs');
const html = path.join(sandbox, 'renderer', 'fixture', 'index.html');
const preload = path.join(sandbox, 'preload.cjs');
const source = fileURLToPath(new URL('../src/main/', import.meta.url));
const expectedError = '[PRECONDITION_FAILED] worker-prefs-window-unavailable';
try {
  await mkdir(path.dirname(html), { recursive: true });
  await writeFile(html, '<meta charset=utf-8><title>Worker preferences IPC fixture</title>');
  await writeFile(preload, `
    const { contextBridge, ipcRenderer } = require('electron');
    contextBridge.exposeInMainWorld('workerPrefsFixture', {
      mirror: (channel, value) => ipcRenderer.send(channel, value),
      invoke: (channel, request) => ipcRenderer.invoke(channel, request),
    });
  `);
  await build({
    stdin: {
      resolveDir: source,
      contents: `
        import assert from 'node:assert/strict';
        import { app, BrowserWindow } from 'electron';
        import { registerWorkerCreationPrefsIpc } from './maker-ipc/workerCreationPrefsIpc.ts';
        import { MAKER_SEND } from './maker-ipc/channels.ts';
        import { markAppContentWindow } from './windowFocusClassifier.ts';
        import { getActiveDataOwnerPushStamp } from './appSessionState.js';
        import { setDeepLinkMainWindow } from './deepLink.js';
        const channel = 'maker:worker-permission-preference';
        const { electron } = process.versions;
        app.setPath('userData', ${JSON.stringify(path.join(sandbox, 'profile'))});
        app.whenReady().then(async () => {
          registerWorkerCreationPrefsIpc();
          const createWindow = async () => {
            const window = new BrowserWindow({ show: false, webPreferences: { preload: ${JSON.stringify(preload)} } });
            markAppContentWindow(window);
            await window.loadFile(${JSON.stringify(html)});
            return window;
          };
          const primary = await createWindow();
          const secondary = await createWindow();
          setDeepLinkMainWindow(primary);
          await primary.webContents.executeJavaScript(
            'window.workerPrefsFixture.mirror(' + JSON.stringify(MAKER_SEND.SYNC_WORKER_CREATION_PREFS) + ',' +
            JSON.stringify({ workerPermissionMode: 'bypassPermissions', ownerStamp: getActiveDataOwnerPushStamp() }) + ')');
          const invoke = (request) => secondary.webContents.executeJavaScript(
            'window.workerPrefsFixture.invoke(' + JSON.stringify(channel) + ',' + JSON.stringify(request) + ')');
          assert.equal((await invoke()).override, 'bypassPermissions');
          primary.destroy();
          await assert.rejects(() => invoke({ kind: 'reset' }), e => e.message.endsWith(${JSON.stringify(expectedError)}));
          console.log('PASS: Electron ' + electron + ' renderer → registered ipcMain Worker reset returns the closed-window reason');
          secondary.destroy();
          app.exit(0);
        }).catch(error => { console.error(error); app.exit(1); });
      `,
      loader: 'ts',
    },
    outfile: fixtureApp,
    external: ['electron'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    define: { MAIN_WINDOW_VITE_DEV_SERVER_URL: 'null', MAIN_WINDOW_VITE_NAME: '"fixture"' },
    plugins: [{
      name: 'isolated-window-fixture',
      setup(plugin) {
        plugin.onResolve({ filter: /^\.\.?\/.*(?:deepLink|appSessionState)\.js$/ }, arg => ({
          namespace: 'fixture', path: arg.path.includes('deepLink') ? 'deepLink' : 'appSessionState',
        }));
        plugin.onLoad({ filter: /.*/, namespace: 'fixture' }, arg => ({ contents: arg.path === 'deepLink'
          ? 'let primary; export const setDeepLinkMainWindow = value => primary = value; export const getDeepLinkMainWindow = () => primary && !primary.isDestroyed() ? primary : null;'
          : 'export const getActiveDataOwnerPushStamp = () => ({ dataOwnerId: "fixture", ownerGeneration: 1 }); export const isAppSessionBoundaryPending = () => false;' }));
      },
    }],
  });
  const result = spawnSync(require('electron'), [fixtureApp], { stdio: 'inherit', timeout: 30_000 });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  await rm(sandbox, { recursive: true, force: true });
}
