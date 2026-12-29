import type { BrowserBackendSettings } from '../../../../desktop/src/main/browser-backend-settings-store.js';
import type { OverrideSettingsFile, OverrideSettingsState, PortableOverrideSettings } from '../../../../desktop/src/main/maker-host/override-settings-file.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { isBrowserBackendKind, type BrowserBackendKind } from '../../../../desktop/src/shared/browserBackend.js';

export interface SetupBrowser {
  getHostBrowserBackendStore(): OverrideSettingsFile<BrowserBackendSettings>;
  commitHostBrowserBackendKind(kind: BrowserBackendKind, persist: () => Promise<void>): Promise<boolean>;
  getActiveBrowserBackendKind(): BrowserBackendKind;
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Browser settings changed or unavailable');
}

function customized(state: OverrideSettingsState<BrowserBackendSettings>) {
  return state.customizedKeys.includes('kind') ? { kind: state.value.kind } : {};
}

export function setupBrowserSettings(
  runtime: () => SetupBrowser | null, current: () => void,
): PortableOverrideSettings {
  return {
    readCustomized() {
      current();
      const snapshot = runtime()?.getHostBrowserBackendStore().inspect();
      return snapshot?.status === 'ready' ? customized(snapshot) : unavailable();
    },
    async applyPatch(select, check, publish) {
      const browser = runtime() ?? unavailable();
      const store = browser.getHostBrowserBackendStore();
      const valid = () => {
        current();
        check?.();
        if (browser !== runtime()) unavailable();
      };
      valid();
      if (!publish) {
        await store.commitAtomic(state => {
          if (browser.getActiveBrowserBackendKind() !== state.value.kind ||
              Object.keys(select(customized(state))).length) unavailable();
          return {};
        }, { assertCurrent: valid, assertWritable: valid });
        return false;
      }
      const before = store.inspect();
      if (before.status !== 'ready' || !check) unavailable();
      const patch = select(customized(before));
      if (!Object.hasOwn(patch, 'kind')) return false;
      const kind = patch.kind;
      if (!isBrowserBackendKind(kind)) throwIpcError('INVALID_PARAMS', 'Invalid browser backend');
      if (before.customizedKeys.includes('kind')) unavailable();
      await browser.commitHostBrowserBackendKind(kind, async () => {
        await store.commitAtomic({ set: { kind } }, {
          assertCurrent: valid, assertWritable: valid, expectedRevision: before.revision,
          coordinatePublish: commit => publish(() => {
            valid();
            if (store.inspect().revision !== before.revision) unavailable();
            const revision = commit();
            if (store.inspect().revision !== revision) unavailable();
          }),
        });
      });
      valid();
      if (browser.getActiveBrowserBackendKind() !== kind) unavailable();
      return true;
    },
  };
}
