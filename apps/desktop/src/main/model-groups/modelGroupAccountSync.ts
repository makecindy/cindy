import { randomUUID } from 'node:crypto';
import type { AccountPreferences } from '../account-preferences/accountPreferencesCore.js';
import { createBoundProviderReader, type LocalProviderSources } from '../provider-sync/localProviderFacts.js';
import type { ProviderSyncStorage } from '../provider-sync/providerSyncCore.js';
import type { ProviderUse } from '../provider-sync/providerUseCore.js';
import type { ProviderUseRecorder } from '../provider-sync/providerUseRecorderCore.js';
import { createModelGroupSync, type ModelGroupSync, type ModelGroupSyncPorts } from './modelGroupSyncCore.js';
import { inspectStoredModelGroups, onModelGroupsStoredChanged, replaceStoredModelGroups } from './store.js';

export function createModelGroupAccountSync(ports: {
  use: Pick<ProviderUse, 'running' | 'onRunningChange'>;
  recorder: Pick<ProviderUseRecorder, 'ready' | 'local'>;
  localProviders: LocalProviderSources;
  preferences: AccountPreferences;
  storage: ProviderSyncStorage;
  account(): string | null;
  deviceId(): string | null;
  deviceName(): string;
  assertWritable?(): void;
  onApplied(): void;
  log: ModelGroupSyncPorts['log'];
}): ModelGroupSync {
  const sync = createModelGroupSync({
    preferences: ports.preferences,
    storage: ports.storage,
    store: {
      read: inspectStoredModelGroups,
      async write(config, options) {
        ports.assertWritable?.();
        return replaceStoredModelGroups(config, {
          expectedRevision: options.expectedRevision,
          assertCurrent() {
            ports.assertWritable?.();
            options.assertCurrent();
          },
        });
      },
      onChanged: onModelGroupsStoredChanged,
    },
    account: ports.account,
    deviceId: ports.deviceId,
    deviceName: ports.deviceName,
    boundProviders: createBoundProviderReader(ports.localProviders, ports.recorder, ports.log),
    newId: randomUUID,
    now: () => Date.now(),
    onApplied: ports.onApplied,
    log: ports.log,
  });
  let offRunning: (() => void) | null = null;
  const follow = (running: boolean) => (running ? sync.start() : sync.stop());
  return {
    ...sync,
    start() {
      if (offRunning) return;
      offRunning = ports.use.onRunningChange(follow);
      follow(ports.use.running());
    },
    stop() {
      offRunning?.();
      offRunning = null;
      sync.stop();
    },
  };
}
