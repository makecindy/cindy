import { PLUGIN_POOL_MODEL_UNSUPPORTED_DETAIL } from '@cindy/maker-shared/error-redaction';

export const PLUGIN_ENGINE_ACCOUNT_MODEL_UNAVAILABLE = 'PLUGIN_ENGINE_ACCOUNT_MODEL_UNAVAILABLE';

export class PluginEngineAccountModelUnavailableError extends Error {
  readonly code = PLUGIN_ENGINE_ACCOUNT_MODEL_UNAVAILABLE;

  constructor() {
    super(PLUGIN_POOL_MODEL_UNSUPPORTED_DETAIL);
  }
}
