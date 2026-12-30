import type { CompanionView } from '../../../desktop/src/main/maker-ipc/companionLiveLocalCore.js';
import type { HostPluginTaskWindow } from './pluginTaskControlsCore.js';

export interface HostPluginCompanionOpenPorts {
  window(): HostPluginTaskWindow | undefined;
  view(guard: () => void): Promise<CompanionView>;
  isHomeHere(companionId: string): boolean;
  isLocalSession(sessionId: string, guard: () => void): Promise<boolean>;
}

const fail = (code: string): never => {
  throw Object.assign(new Error(code), { code });
};

function sessionToOpen(view: CompanionView, companionId: string, ref: string | undefined): string {
  const owner = view.companions.find(item => item.id === companionId) ?? fail('TARGET_UNAVAILABLE');
  if (ref === undefined) return view.conversations[companionId] ?? fail('TARGET_UNAVAILABLE');
  const sessionId = view.sessions[ref];
  if (!sessionId || !owner.interactions.some(item => item.ref === ref)) return fail('TARGET_UNAVAILABLE');
  return sessionId;
}

export function createHostPluginCompanionOpen(ports: HostPluginCompanionOpenPorts) {
  return {
    async open(companionId: string, ref: string | undefined, guard: () => void): Promise<void> {
      const window = ports.window();
      if (!window?.available()) return fail('HOST_NOT_READY');
      const view = await ports.view(guard);
      guard();
      const sessionId = sessionToOpen(view, companionId, ref);
      if (!await ports.isLocalSession(sessionId, guard)) return fail('TARGET_UNAVAILABLE');
      guard();
      if (!ports.isHomeHere(companionId)) return fail('TARGET_UNAVAILABLE');
      if (ports.window() !== window || !window.available()) return fail('HOST_NOT_READY');
      if (!await window.focus(sessionId)) return fail('HOST_NOT_READY');
    },
  };
}
