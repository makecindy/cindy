import { AppShortcutStore } from '../../desktop/src/main/app-shortcuts/AppShortcutStore.js';
import { isLinuxX11Session } from '../../desktop/src/main/linuxX11Session.js';
import { throwIpcError } from '../../desktop/src/main/utils/ipcValidate.js';
import { profileSettingPaths } from './profile-settings.mjs';

export async function applyAppShortcutChange(input: { dataDir: string; ownerId: string | null }, raw: unknown, platform: string = process.platform) {
  const change = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const file = profileSettingPaths(input.dataDir, input.ownerId).shortcuts;
  const store = new AppShortcutStore({ getFilePath: () => file, platform, linuxX11: isLinuxX11Session(platform) });
  if (change.op === 'set') {
    const rejection = await store.editLocked(() => store.setOverride(change.id, change.combo));
    if (rejection) throwIpcError('INVALID_PARAMS', `app shortcut rejected: ${rejection}`);
  } else if (change.op === 'clear') {
    await store.editLocked(() => store.clearOverride(change.id));
  } else if (change.op === 'reset') {
    await store.editLocked(() => store.resetAll());
  } else {
    throwIpcError('INVALID_PARAMS', 'app shortcuts accept one change at a time; reload the page');
  }
  return { overrides: store.getOverrides(), platform };
}
