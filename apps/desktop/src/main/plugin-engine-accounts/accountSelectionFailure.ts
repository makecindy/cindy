export const PLUGIN_ENGINE_ACCOUNT_MODEL_UNAVAILABLE = 'PLUGIN_ENGINE_ACCOUNT_MODEL_UNAVAILABLE';

export class PluginEngineAccountModelUnavailableError extends Error {
  readonly code = PLUGIN_ENGINE_ACCOUNT_MODEL_UNAVAILABLE;

  constructor() {
    super('No subscription account is available');
  }
}
