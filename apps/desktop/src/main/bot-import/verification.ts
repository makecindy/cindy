import { getMakerIfReady } from '../maker-host/index.js';
import { getBotRemoteResourceSource } from '../localDb/ipc/bots.js';
import { withAuthorizedImportProbe } from './probeAuthorization.js';
import { companionEnvironmentStore } from './runtime.js';
import * as core from './verificationCore.js';

export { matchesReadEvidence, readImportHttpEvidence } from './verificationCore.js';

type Args = Parameters<typeof core.verifyImportedAutomation> extends [unknown, ...infer Rest] ? Rest : never;

export const verifyImportedAutomation = (...args: Args) => core.verifyImportedAutomation({
  environment: () => companionEnvironmentStore,
  maker: getMakerIfReady,
  readBot: getBotRemoteResourceSource,
  probe: withAuthorizedImportProbe,
}, ...args);
