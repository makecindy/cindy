import { createDownloader } from '../../../desktop/src/main/downloader/service.js';
import { DownloadError } from '../../../desktop/src/main/downloader/types.js';
import { getAppCapabilities } from '../../../desktop/src/main/appCapabilities.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { SkillhubMarketFetcher } from '../../../desktop/src/main/skillhub/marketService.js';
import type { SetupSkillNetwork } from '../agent/wave4/setupSkillInstallCore.js';
import { hostOutbound } from '../outbound.mjs';

type MarketFetch = (ctx: { signal: AbortSignal }) => SkillhubMarketFetcher;

const downloadSetupSkill = createDownloader();

export function hostSetupSkillNetwork(fetch: MarketFetch | undefined): SetupSkillNetwork {
  return {
    fetch: signal => (fetch ?? unavailable)({ signal }),
    download: (options, check) => downloadSetupSkill({ ...options,
      request: (url, init) => hostOutbound.guardedOutboundFetch(url, { ...init, credentials: 'omit' }, () => {
        try { check(); }
        catch { throw new DownloadError('URL_POLICY', 'Skill download authorization changed'); }
      }) }),
    canUseCloud: () => fetch !== undefined && getAppCapabilities().canUseSkillHubCloud,
  };
}

function unavailable(): never {
  return throwIpcError('UNSUPPORTED_CAPABILITY', 'SkillHub is unavailable');
}
