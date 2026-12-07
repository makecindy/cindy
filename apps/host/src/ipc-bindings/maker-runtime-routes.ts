/**
 * Host IPC bindings for the `maker-runtime-routes` registry family:
 * - `maker:api-key:present`
 * - `maker:claude-session-route:get`
 */

import { readClaudeSessionRoute } from '../../../desktop/src/main/maker-host/claude-session-route-registry.js';
import type { HostUsageService } from '../agent/usage-service.js';
import type { HostIpcBinding, HostIpcResultFields, ResultFields } from './index.js';

export interface MakerRuntimeRoutesDeps {
  getUsageService(): HostUsageService | null;
}

const API_KEY_PRESENT_FIELDS = {
  present: 'required',
} as const satisfies ResultFields<{ present: boolean }>;

export const MAKER_RUNTIME_ROUTES_RESULT_FIELDS: HostIpcResultFields = {
  'maker:api-key:present': {
    result: API_KEY_PRESENT_FIELDS,
  },
};

export function makerRuntimeRoutesIpcBindings(
  deps: MakerRuntimeRoutesDeps,
): Record<string, HostIpcBinding> {
  return {
    'maker:api-key:present': () => {
      const usage = deps.getUsageService();
      return usage ? usage.readApiKeyPresent() : { present: false };
    },
    'maker:claude-session-route:get': ([sessionId]) => {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
      return readClaudeSessionRoute(sessionId);
    },
  };
}
