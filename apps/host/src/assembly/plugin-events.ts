import type { createHostPluginRuntime } from '../plugins/runtime.js';
import type { HostPluginEvents } from '../plugins/pluginEventsCore.js';

export const PLUGIN_EVENTS_ASSEMBLY_NOTES = {
  lifetime: 'The subscription belongs to one plugin runtime and ends when that runtime closes, so a later account never feeds the events of an earlier one.',
};

export function mountHostPluginEvents(
  runtime: Pick<Awaited<ReturnType<typeof createHostPluginRuntime>>, 'taskEvents'>,
  hub: { subscribe: Parameters<HostPluginEvents['attach']>[0] },
) {
  const { taskEvents } = runtime;
  taskEvents.attach(hub.subscribe);
  return { task: { events: taskEvents }, engine: { nativeRecoveryObserver: taskEvents.nativeRecoveryObserver } };
}
