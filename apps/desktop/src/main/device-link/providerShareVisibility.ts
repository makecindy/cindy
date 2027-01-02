import { throwIpcError } from '../utils/ipcValidate.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { captureProviderManagementScope } from '../provider-group/managementScope.js';
import type { ProviderShareVisibility } from '../../shared/providerShareInsights.js';

interface VisibilitySettings {
  providers: Record<string, Partial<ProviderShareVisibility> & { revision: number }> | null;
}

const DEFAULT_QUOTA_VISIBILITY = true;

export function createProviderShareVisibilityStore(options: {
  filePath(): string;
  scopeKey(): string;
}) {
  const store = createOverrideSettingsFile<VisibilitySettings>({
    ...options,
    defaults: () => ({ providers: {} }),
    normalize(raw) {
      const providers = (raw as Partial<VisibilitySettings> | null)?.providers;
      if (!providers || typeof providers !== 'object' || Array.isArray(providers)) {
        return { providers: null };
      }
      return {
        providers: Object.fromEntries(
          Object.entries(providers)
            .filter(([id]) => id.length > 0)
            .map(([id, value]) => {
              if (!value || typeof value !== 'object' || Array.isArray(value)) {
                return [id, { quota: false, revision: -1 }];
              }
              return [
                id,
                {
                  ...(typeof value.quota === 'boolean' ? { quota: value.quota } : {}),
                  ...(value.usage === true ? { usage: true } : {}),
                  revision: Number.isSafeInteger(value.revision) ? value.revision : 0,
                },
              ];
            }),
        ),
      };
    },
    log: createLogger('provider-share:visibility'),
    label: 'provider-share-visibility',
    maxBytes: 1024 * 1024,
    preserveUnreadableFile: true,
    logLoadedValue: false,
    logReadErrorDetails: false,
  });
  return {
    read(providerId: string): ProviderShareVisibility & { revision: number } {
      store.invalidateIfChanged();
      if (store.isUnreadable()) {
        return { quota: false, usage: false, revision: 0 };
      }
      const providers = store.read().providers;
      if (providers === null) {
        return { quota: false, usage: false, revision: 0 };
      }
      const value = Object.hasOwn(providers, providerId) ? providers[providerId] : undefined;
      return {
        quota: value ? value.quota === true : DEFAULT_QUOTA_VISIBILITY,
        usage: value?.usage === true,
        revision: value?.revision ?? 0,
      };
    },
    async set(
      providerId: string,
      patch: Partial<ProviderShareVisibility>,
      assertCurrent: () => void,
    ) {
      assertCurrent();
      try {
        await store.updateAtomic(({ value }) => {
          assertCurrent();
          if (value.providers === null) {
            throwIpcError('PRECONDITION_FAILED', 'Could not save provider share visibility');
          }
          const previous = Object.hasOwn(value.providers, providerId)
            ? value.providers[providerId]
            : undefined;
          const quota = patch.quota ?? (previous ? previous.quota === true : DEFAULT_QUOTA_VISIBILITY);
          const usage = patch.usage ?? previous?.usage ?? false;
          return {
            providers: {
              ...value.providers,
              [providerId]: {
                quota,
                ...(usage ? { usage: true } : {}),
                revision: Math.max(0, previous?.revision ?? 0) + 1,
              },
            },
          };
        });
      } catch {
        assertCurrent();
        throwIpcError('PRECONDITION_FAILED', 'Could not save provider share visibility');
      }
      assertCurrent();
      return this.read(providerId);
    },
  };
}

export const providerShareVisibility = createProviderShareVisibilityStore({
  filePath: () => ownerScopedUserDataPath('provider-share-visibility.json'),
  scopeKey: () => {
    captureProviderManagementScope();
    return activeOwnerScopeKey();
  },
});
