import { createRequire, Module } from 'node:module';
import { EventEmitter } from 'node:events';

const [profile, windowData, owner] = process.argv.slice(2);
const windowUrl = 'http://window.invalid/';
const frame = { url: windowUrl, parent: null };
const sender = { isDestroyed: () => false, mainFrame: frame };
const window = { isDestroyed: () => false, webContents: sender };
const ipcMain = Object.assign(new EventEmitter(), { handle() {} });
const electron = {
  ipcMain, app: { getPath: () => windowData, on() {} },
  BrowserWindow: { fromWebContents: () => window, getAllWindows: () => [] },
};

Reflect.set(globalThis, 'MAIN_WINDOW_VITE_DEV_SERVER_URL', windowUrl);
Reflect.set(globalThis, 'MAIN_WINDOW_VITE_NAME', 'main_window');
const desktop = createRequire(new URL('../../../desktop/package.json', import.meta.url));
const electronModule = new Module(desktop.resolve('electron'));
electronModule.exports = electron;
electronModule.loaded = true;
desktop.cache[electronModule.id] = electronModule;

const load = <T>(name: string) => import(new URL(`../../../desktop/src/main/${name}`, import.meta.url).href) as Promise<T>;
const { configureUserDataDir } = await load<typeof import('../../../desktop/src/main/userDataPath.js')>('userDataPath.ts');
const { setHostClientMode } = await load<typeof import('../../../desktop/src/main/host-client-mode.js')>('host-client-mode.ts');
const { commitActiveAppSession } = await load<typeof import('../../../desktop/src/main/appSessionState.js')>('appSessionState.ts');
const { markAppContentWindow } = await load<typeof import('../../../desktop/src/main/windowFocusClassifier.js')>('windowFocusClassifier.ts');
configureUserDataDir(profile);
setHostClientMode(true);
markAppContentWindow(window as never);

if (owner) {
  commitActiveAppSession('cloud', owner);
  (await load<typeof import('../../../desktop/src/main/sidebarSettingsStore.js')>('sidebarSettingsStore.ts')).registerSidebarSettingsIpc();
  (await load<typeof import('../../../desktop/src/main/maker-host/model-visibility-owner-claim.js')>('maker-host/model-visibility-owner-claim.ts')).registerModelVisibilityOwnerClaimIpc();
  const answers = ['sidebar-settings:claim-renderer-legacy-owner-sync', 'maker:model-visibility:legacy-owner-claim-sync'].map(channel => {
    const event = { sender, senderFrame: frame, returnValue: undefined as { canInitialize?: boolean } | undefined };
    ipcMain.emit(channel, event);
    return event.returnValue?.canInitialize;
  });
  process.stdout.write(JSON.stringify(answers));
} else {
  commitActiveAppSession('local');
  await (await load<typeof import('../../../desktop/src/main/ownerNamespaceMigration.js')>('ownerNamespaceMigration.ts')).warmStaleProcessProvenance();
}
