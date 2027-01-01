import { randomUUID } from 'node:crypto';
import { PROVIDER_KEYS_CHANNEL, type InvokeResultPayload } from '@cindy/device-link';
import { runtimeCustomProviderId } from '@cindy/model-providers';
import { effectiveProviderUse } from '@cindy/model-providers/provider-use';
import type { AccountPreferences } from '../account-preferences/accountPreferencesCore.js';
import type { ProviderSync, ProviderSyncStorage } from '../provider-sync/providerSyncCore.js';
import type { ProviderUse } from '../provider-sync/providerUseCore.js';
import type { ProviderUseRecorder } from '../provider-sync/providerUseRecorderCore.js';
import { createKeySync, keySyncErrorCode, type KeySync, type KeySyncPorts } from './keySyncCore.js';
import { KeySyncError } from './keySyncDoc.js';
import { createKeySyncLocal, type KeySyncLocalSources } from './keySyncLocal.js';

export interface KeySyncCodec {
  available(): boolean;
  encrypt(plaintext: string): string;
  decrypt(ciphertext: string): string;
}

export interface KeySyncLink {
  isOnline(deviceId: string): boolean;
  canBeAsked(): boolean;
  invoke(deviceId: string, channel: string, args: unknown[]): Promise<InvokeResultPayload>;
}

export interface ProviderKeySync extends Omit<KeySync, 'sync' | 'serve'> {
  channel: { channel: string; handle(controller: string, raw: unknown): Promise<unknown> };
}

const own = <T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined =>
  (record !== undefined && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined);

export function createProviderKeySync(ports: {
  use: Pick<ProviderUse, 'running' | 'onRunningChange'>;
  sync: Pick<ProviderSync, 'snapshot' | 'subscribe'>;
  recorder: Pick<ProviderUseRecorder, 'local'>;
  preferences: AccountPreferences;
  storage: ProviderSyncStorage;
  codec: KeySyncCodec;
  sources: KeySyncLocalSources;
  link: KeySyncLink;
  account(): string | null;
  deviceId(): string | null;
  onLocalChange(listener: () => void): () => void;
  onChanged(): void;
  log: KeySyncPorts['log'];
}): ProviderKeySync {
  const listedApart = (providerId: string) => [...ports.recorder.local()]
    .some(([entryKey, item]) => item.localId === providerId && entryKey.includes('~'));

  function wanted(entryKey: string): ReturnType<KeySyncPorts['wanted']> {
    const self = ports.deviceId();
    const snapshot = ports.sync.snapshot();
    if (!self || snapshot.phase !== 'ready' || snapshot.unsupported || !own(snapshot.table.devices, self)) return 'unknown';
    const entry = own(snapshot.index.entries, entryKey);
    if (!entry || entry.deleted || entry.kind !== 'api') return 'no';
    if ([...ports.recorder.local().keys()].some((key) => key.startsWith(`${entryKey}~`))) return 'no';
    const use = effectiveProviderUse(snapshot, entryKey, self);
    if (use.source === 'cell') return use.mode === 'direct' ? 'chosen' : 'no';
    return use.source === 'device-default' && use.mode !== 'direct' ? 'no' : 'yes';
  }

  const keys = createKeySync({
    preferences: ports.preferences,
    vault: {
      available: () => ports.codec.available(),
      async load(account) {
        const box = (await ports.storage.load(account) as { box?: unknown } | null)?.box;
        return typeof box === 'string' ? JSON.parse(ports.codec.decrypt(box)) : null;
      },
      async save(account, value) {
        const box = ports.codec.encrypt(JSON.stringify(value));
        await ports.storage.update(account, () => ({ v: 1, box }));
      },
    },
    local: createKeySyncLocal({
      ...ports.sources,
      eligible: (config) => ports.sources.eligible(config) && !listedApart(runtimeCustomProviderId(config.id)),
    }),
    running: () => ports.use.running(),
    account: ports.account,
    deviceId: ports.deviceId,
    isOnline: (deviceId) => ports.link.isOnline(deviceId),
    canBeAsked: () => ports.link.canBeAsked(),
    async invoke(deviceId, request) {
      const reply = await ports.link.invoke(deviceId, PROVIDER_KEYS_CHANNEL, [request]);
      if (reply.ok) return reply.result;
      throw Object.assign(new Error(reply.error.message), { code: reply.error.code });
    },
    wanted,
    newId: randomUUID,
    now: () => Date.now(),
    onChanged: ports.onChanged,
    log: ports.log,
  });

  let offs: Array<() => void> = [];
  const { sync: _sync, serve, ...rest } = keys;
  return {
    ...rest,
    channel: {
      channel: PROVIDER_KEYS_CHANNEL,
      async handle(controller, raw) {
        try {
          return await serve(raw, controller);
        } catch (error) {
          const code = keySyncErrorCode(error);
          throw new KeySyncError(`[${code.startsWith('KEY_SYNC_') ? code : 'KEY_SYNC_UNAVAILABLE'}]`);
        }
      },
    },
    start() {
      if (offs.length > 0) return;
      offs = [
        ports.use.onRunningChange(() => keys.changed()),
        ports.sync.subscribe(() => keys.changed()),
        ports.onLocalChange(() => keys.changed()),
      ];
      keys.start();
    },
    stop() {
      for (const off of offs) off();
      offs = [];
      keys.stop();
    },
  };
}
