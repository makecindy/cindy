import type { createHostDeviceLink } from '../device-link.js';
import { createHostSettingsObservationLinksFor, registerSettingsObservationLinks } from './wiring/device-link-settings-observation.js';

type HostLink = ReturnType<typeof createHostDeviceLink>;
type Services = Parameters<typeof createHostSettingsObservationLinksFor>[0];
type Runtime = ReturnType<typeof createRuntime>;

const runtimes = new WeakMap<object, Runtime>();

function createRuntime(services: Services, instanceId: string) {
  const links = createHostSettingsObservationLinksFor<HostLink>(services, { instanceId, enabled: true });
  registerSettingsObservationLinks(services, links);
  return {
    links,
    start: links.start,
    onDesktopSettingsCommitted: links.onDesktopSettingsCommitted,
    retire() {
      links.stop(links.current());
    },
  };
}

export function settingsObservationRuntimeFor(services: Services, instanceId: string) {
  const existing = runtimes.get(services);
  if (existing) return existing;
  const runtime = createRuntime(services, instanceId);
  runtimes.set(services, runtime);
  return runtime;
}
