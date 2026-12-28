import {
  captureCompanionImportOwner, companionImportEnvironment, getCompanionImportSetupStatus, useCindyImportSettings,
} from '../../../desktop/src/main/bot-import/companionImportCore.js';
import { createCompanionConnectionsProviderCore } from '../../../desktop/src/main/bot-import/connectionProviderCore.js';
import { createCompanionRuntime } from '../../../desktop/src/main/bot-import/runtimeCore.js';

const runtime = createCompanionRuntime({
  environment: companionImportEnvironment,
  captureOwner: () => captureCompanionImportOwner(),
});

export const { resolveCompanionRuntimeEnvironment } = createCompanionRuntime({
  environment: companionImportEnvironment,
  captureOwner: () => captureCompanionImportOwner(false),
});

export const companionConnectionsProvider = createCompanionConnectionsProviderCore({
  runtime,
  skills: { readResource: (...args) => companionImportEnvironment().readResource(...args) },
  setup: {
    status: getCompanionImportSetupStatus,
    useCindySettings: useCindyImportSettings,
    async retry() {
      throw new Error('Retrying the remaining import checks is not available on this computer yet. Saved data, commands and connections keep working.');
    },
  },
});
