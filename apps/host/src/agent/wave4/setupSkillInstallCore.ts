import { clearIgnoredAutoSyncSkill } from '../../../../desktop/src/main/skillhub/autoSyncPreferences.js';
import { install } from '../../../../desktop/src/main/skillhub/installService.js';
import type { SkillhubMarketFetcher } from '../../../../desktop/src/main/skillhub/marketService.js';
import type { DownloadOptions, DownloadResult } from '../../../../desktop/src/main/downloader/types.js';
import type { SetupWriter } from '../../../../desktop/src/main/setup-migration/setupExecutionCore.js';

export interface SetupSkillNetwork {
  fetch(signal: AbortSignal): SkillhubMarketFetcher;
  download(options: DownloadOptions, check: () => void): Promise<DownloadResult>;
  canUseCloud(): boolean;
}

export interface SetupMarketSkillInstallPorts {
  network: SetupSkillNetwork;
  userDataDir(): string;
  identity(): { userId: string | null; dataOwnerId: string | null };
  admission(): void;
  changed(): void;
}

export function createSetupMarketSkillInstall(ports: SetupMarketSkillInstallPorts) {
  return async (name: string, catalogScope: 'market' | 'team' | null, writer?: SetupWriter) => {
    const owner = ports.identity().dataOwnerId;
    const controller = new AbortController();
    const current = () => {
      ports.admission();
      writer?.assertCurrent();
      if (ports.identity().dataOwnerId !== owner) throw new Error('Skill install account changed');
    };
    const live = () => {
      try { current(); return true; } catch { controller.abort(); return false; }
    };
    current();
    const result = await install({
      userDataDir: ports.userDataDir,
      getCurrentUserId: () => ports.identity().userId,
      getCurrentDataOwnerId: () => ports.identity().dataOwnerId,
      canUseSkillHubCloud: ports.network.canUseCloud,
      clearIgnoredAutoSyncSkill,
      fetch: (route, options) => { current(); return ports.network.fetch(controller.signal)(route, options); },
      download: (options, beforeRequest) => ports.network.download(options, () => { current(); beforeRequest?.(); }),
    }, { name, ...(catalogScope ? { catalogScope } : {}) }, () => {}, {
      current: live,
      async beforeCommit() {
        try { await writer?.check(); } catch { controller.abort(); return false; }
        return live();
      },
    });
    if (!result.success) {
      throw Object.assign(new Error(result.errorCode), { code: `SKILL_${result.errorCode}` });
    }
    ports.changed();
    return { absolutePath: result.absolutePath };
  };
}
