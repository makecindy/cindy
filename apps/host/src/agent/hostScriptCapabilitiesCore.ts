import type { ScriptCapability } from '@cindy/maker-scheduler';

export const HOST_UNAVAILABLE_SCRIPT_CAPABILITIES: readonly ScriptCapability[] = ['sessions.dispatch', 'settings.read'];

export function hostRefusesScriptCapabilities(capabilities: readonly ScriptCapability[] | undefined): boolean {
  return capabilities?.some(capability => HOST_UNAVAILABLE_SCRIPT_CAPABILITIES.includes(capability)) ?? false;
}
