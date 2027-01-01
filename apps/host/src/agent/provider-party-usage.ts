import type { AgentEvent, Session } from '@cindy/maker-core';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { recordSessionProviderPartyUsage, type SessionProviderPartyUsageDeps } from '../../../desktop/src/main/maker-ipc/sessionProviderPartyUsage.js';
import { getSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.js';
import type { RunUsageRecord } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import { createProviderPartyUsageStore, type ProviderPartyUsageStore } from '../../../desktop/src/main/usage/providerPartyUsageStore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createPartyUsageFileWriter } from './party-usage-file.js';

type Usage = Parameters<ProviderPartyUsageStore['record']>;
interface Entry { file: string; at: number; usage: Usage }

const log = createLogger('host-provider-party-usage');

export function createHostProviderPartyUsage(options: {
  isProfileHeld(): boolean;
  holdGeneration(): number;
  selfDeviceId(): string | null;
  bindingOf: SessionProviderPartyUsageDeps['bindingOf'];
}) {
  const unsaved = new Set<Entry>();
  const files = createPartyUsageFileWriter();
  let current: { key: string; store: ProviderPartyUsageStore } | null = null;
  let clock = Date.now();
  let writing: Promise<void> | null = null;
  let failing = false;
  const usageFile = () => ownerScopedUserDataPath('provider-usage-by-party.json');
  const keyOf = (file: string) => JSON.stringify([file, options.holdGeneration(), files.othersWrote(file)]);

  function add(store: ProviderPartyUsageStore, entry: Entry): void {
    clock = entry.at;
    store.record(...entry.usage);
  }
  function open(file: string, key = keyOf(file)): ProviderPartyUsageStore {
    if (current?.key === key) return current.store;
    const store = createProviderPartyUsageStore(file, {
      now: () => clock,
      transactionCheck() {
        if (options.isProfileHeld() || key !== keyOf(usageFile())) throwIpcError('PRECONDITION_FAILED', 'Provider usage cannot be saved now');
      },
    });
    for (const entry of unsaved) if (entry.file === file) add(store, entry);
    current = options.isProfileHeld() ? null : { key, store };
    return store;
  }

  async function write(): Promise<void> {
    await null;
    try {
      while (!options.isProfileHeld()) {
        const file = usageFile();
        const pending = () => [...unsaved].filter(entry => entry.file === file);
        if (!pending().length) break;
        await files.write(file, async () => {
          const batch = pending();
          await open(file).flush();
          for (const entry of batch) unsaved.delete(entry);
        });
        failing = false;
      }
    } catch (error) {
      if (!failing) log.warn('provider usage could not be saved yet; it is kept and still counted', { error: String(error) });
      failing = true;
    } finally {
      writing = null;
    }
  }
  const flush = (): Promise<void> => (writing ??= write());

  function record(...usage: Usage): void {
    const entry = { file: usageFile(), at: Date.now(), usage };
    unsaved.add(entry);
    try { if (current?.key === keyOf(entry.file)) add(current.store, entry); } catch { current = null; }
    void flush();
  }

  return {
    flush,
    recordDevice(deviceId: string, usage: RunUsageRecord): void {
      if (usage.providerId) record({ kind: 'device', deviceId }, { ...usage, providerId: usage.providerId });
    },
    recordSession(session: Session, event: AgentEvent): void {
      try {
        recordSessionProviderPartyUsage({ ...options, providerOf: getSessionProvider,
          record: usage => record({ kind: 'local' }, usage) }, session, event);
      } catch (error) {
        log.warn('provider usage of a task could not be recorded', { sessionId: session.id, error: String(error) });
      }
    },
    tokenSnapshot: (providerId: string) => open(usageFile()).tokenSnapshot(providerId, 30, Date.now()),
  };
}

export type HostProviderPartyUsage = ReturnType<typeof createHostProviderPartyUsage>;
