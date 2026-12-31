import {
  captureCompanionImportOwner, companionImportEnvironment, continueCompanionImport, getCompanionImportSetupStatus,
  useCindyImportSettings,
} from '../../../desktop/src/main/bot-import/companionImportCore.js';
import { createCompanionConnectionsProviderCore } from '../../../desktop/src/main/bot-import/connectionProviderCore.js';
import { createCompanionRuntime } from '../../../desktop/src/main/bot-import/runtimeCore.js';

const runtime = createCompanionRuntime({
  environment: companionImportEnvironment,
  captureOwner: () => captureCompanionImportOwner(),
});

export const { finishCompanionEnvironmentRemoval } = runtime;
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
    retry: continueCompanionImport,
  },
});
