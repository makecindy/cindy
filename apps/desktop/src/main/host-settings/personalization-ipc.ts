import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { isDataOwnerPushStamp, type DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { assertTrustedAppRendererEvent, isTrustedAppRendererWindow } from '../security/trustedAppRenderer.js';
import { getUserDataDir } from '../userDataPath.js';
import { createPersonalizationService, type PersonalizationOwner } from './personalization-service.js';

function assertOwner(owner: DataOwnerPushStamp): asserts owner is PersonalizationOwner {
  const current = getActiveDataOwnerPushStamp();
  if (isAppSessionBoundaryPending() || owner.dataOwnerId !== current.dataOwnerId || owner.ownerGeneration !== current.ownerGeneration)
    throw new Error('OWNER_CHANGED');
}

let changedListener: ((revision: string | null) => void) | null = null;

export function setPersonalizationChangedListener(listener: ((revision: string | null) => void) | null): void {
  changedListener = listener;
}

export const personalizationService = createPersonalizationService({
  userDataDir: getUserDataDir,
  assertOwner,
  changed: (owner, revision) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (isTrustedAppRendererWindow(window)) window.webContents.send('personalization:changed', owner);
    }
    try {
      changedListener?.(revision);
    } catch {}
  },
});

export function registerPersonalizationIpc(): void {
  function capture(event: IpcMainInvokeEvent, raw: unknown) {
    if (!isDataOwnerPushStamp(raw)) throw new Error('INVALID_OWNER');
    const check = () => { assertTrustedAppRendererEvent(event); assertOwner(raw); };
    check();
    assertOwner(raw);
    return { owner: raw, check };
  }
  function wire(state: ReturnType<typeof personalizationService.inspect>) {
    if (state.status !== 'ready') throw new Error('PERSONALIZATION_UNREADABLE');
    return { initialized: state.value.initialized, userPrompt: state.value.userPrompt, revision: state.revision,
      acceptsLegacy: state.value.migrationState === 'provisional' };
  }
  ipcMain.handle('personalization:get', (event, raw: unknown) => {
    const { owner, check } = capture(event, raw);
    return wire(personalizationService.inspect(owner, check));
  });
  ipcMain.handle('personalization:migrate', async (event, raw: unknown, legacy: unknown) => {
    const { owner, check } = capture(event, raw);
    if (legacy !== null && (typeof legacy !== 'string' || legacy.length > 16777216)) throw new Error('INVALID_PARAMS');
    return wire(await personalizationService.migrate(owner, legacy, check));
  });
  ipcMain.handle('personalization:save', async (event, raw: unknown, value: unknown, revision: unknown) => {
    const { owner, check } = capture(event, raw);
    if (typeof value !== 'string' || typeof revision !== 'string') throw new Error('INVALID_PARAMS');
    return wire(await personalizationService.save(owner, value, revision, check));
  });
}
