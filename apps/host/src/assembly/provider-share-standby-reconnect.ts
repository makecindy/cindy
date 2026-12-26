import { createStandbyReconnectCore, type StandbyReconnectSources } from '../agent/wave4/providerShareStandbyReconnectCore.js';

export function createHostStandbyReconnect(sources: StandbyReconnectSources) {
  if (![sources.members, sources.usage, sources.warn, sources.halted].every(port => typeof port === 'function')) {
    throw new Error('Standby reconnect requires members, usage, halted and warn');
  }
  return createStandbyReconnectCore(sources);
}
