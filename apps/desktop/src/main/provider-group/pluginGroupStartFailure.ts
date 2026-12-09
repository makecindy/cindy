import { AgentStartupStoppedError } from '@cindy/maker-core';

export class PluginGroupStartNotDispatchedError extends AgentStartupStoppedError {
  constructor(cause: unknown, readonly accountModelUnavailable = false) {
    super(cause);
  }
}
