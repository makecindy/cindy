import {
  executeProviderShareReshareDecideCommand,
  parseProviderShareReshareDecideCommand,
  providerShareReshareControllerMatcher,
  type ProviderShareReshareDecidePorts,
} from '../../../../desktop/src/main/device-link/providerShareReshareDecideCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { ProviderShareLocal } from './providerShareOwnerLocalCore.js';

export const PROVIDER_SHARE_RESHARE_HOST_NOTES = {
  abortRequired: '撤回已批准的转分享必须能中止正在跑的转分享运行；没有中止端口时拒绝，不只改记录。',
  ownedChanged: '属主变更推送由 providerGuestCatalog 在提交后统一发出。',
} as const;

export interface ProviderShareReshareLocalSources {
  reshares?: { decide: ProviderShareReshareDecidePorts['decide'] };
  abortRuns?(match: (controller: string) => boolean, key: string): Promise<void>;
  warn?(message: string, detail: Record<string, unknown>): void;
  now?(): number;
  assertCurrent(): void;
}

function unavailable(message: string): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

export function createProviderShareReshareLocal(sources: ProviderShareReshareLocalSources): ProviderShareLocal {
  const requireStore = () => sources.reshares ?? unavailable('Reshare requests are unavailable on this computer');
  const requireAbort = () => sources.abortRuns ?? unavailable('Reshare runs cannot be stopped on this computer');
  return (registration, action) => {
    if (action !== 'reshare-decide') return undefined;
    return {
      registration,
      assertCurrent: () => sources.assertCurrent(),
      async prepare(raw, scope) {
        scope.assertCurrent();
        const command = parseProviderShareReshareDecideCommand(raw);
        requireStore();
        requireAbort();
        return {
          commit: async check => {
            check();
            const store = requireStore();
            const abortRuns = requireAbort();
            return executeProviderShareReshareDecideCommand(command, {
              decide: (id, decision, now, current) => store.decide(id, decision, now, current),
              abort: records => {
                for (const record of records) {
                  void abortRuns(providerShareReshareControllerMatcher(record), record.key).catch((error: unknown) => {
                    sources.warn?.('provider share reshare abort failed', { error: error instanceof Error ? error.message : String(error) });
                  });
                }
              },
              changed: () => undefined,
              now: () => sources.now?.() ?? Date.now(),
            }, check);
          },
        };
      },
    };
  };
}
