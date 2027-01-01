import { codexAccountHome, isCodexAccountProvider } from '../maker-host/codex-account-auth.desktop.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { readNativeAccountUsage } from './nativeCli.js';
import { createStandaloneCodexReserve, throttleReserveFailures } from './standaloneCodexReserveCore.js';

export const { readStandaloneCodexReserveHold } = createStandaloneCodexReserve({
  isCodexAccountProvider,
  codexAccountHome,
  readUsage: ({ home }) => readNativeAccountUsage('openai', home),
});

const log = desktopMakerLogger.child('subscription-accounts');
const reportReserveFailure = throttleReserveFailures(failure => log.warn('local reserve check could not read the quota', failure));

export function readLocalStandaloneCodexReserveHold(providerId: string, model: string, reservePercent: number) {
  return readStandaloneCodexReserveHold(providerId, model, reservePercent, reportReserveFailure);
}
