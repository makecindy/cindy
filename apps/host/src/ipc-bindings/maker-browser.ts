/**
 * Host IPC bindings for the `maker-browser` registry family:
 * - `maker:browser:open-for-login`
 * - `maker:browser:status`
 */

import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { isBrowserOpenForLoginError } from '../../../desktop/src/shared/browserBackend.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import type { BrowserAvailability } from '../../../desktop/src/main/mcp-integrations/browser-availability.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding, HostIpcResultFields, ResultFields } from './index.js';

const log = createLogger('host-ipc-browser');

export interface HostBrowserIpcPort {
  getBrowserAvailability(): Promise<BrowserAvailability>;
  openBrowserForLogin(options?: { assertBeforeStart?: () => void }): Promise<void>;
}

export interface MakerBrowserDeps {
  getBrowserRuntime(): HostBrowserIpcPort | null;
  isOwnerCurrent(ingress: HostIpcOwnerStamp): boolean;
  assertWritable(): void;
}

const BROWSER_OPEN_RESULT_FIELDS = {
  launched: 'required',
} as const satisfies ResultFields<{ launched: true }>;

const BROWSER_STATUS_RESULT_FIELDS = {
  detected: 'required',
  browserKind: 'required',
  executablePath: 'required',
  snapPackaged: 'optional',
} as const satisfies ResultFields<BrowserAvailability>;

export const MAKER_BROWSER_RESULT_FIELDS: HostIpcResultFields = {
  'maker:browser:open-for-login': {
    result: BROWSER_OPEN_RESULT_FIELDS,
  },
  'maker:browser:status': {
    result: BROWSER_STATUS_RESULT_FIELDS,
  },
};

export function makerBrowserIpcBindings(
  deps: MakerBrowserDeps,
): Record<string, HostIpcBinding> {
  return {
    'maker:browser:open-for-login': async (_args, ctx) => {
      const assertBeforeStart = () => {
        deps.assertWritable();
        if (!deps.isOwnerCurrent(ctx.owner)) {
          throwIpcError('OWNER_CHANGED', 'Active account changed');
        }
      };
      assertBeforeStart();
      const browser = deps.getBrowserRuntime();
      if (!browser) {
        throwIpcError('PRECONDITION_FAILED', 'Host browser runtime is not ready');
      }
      try {
        await browser.openBrowserForLogin({ assertBeforeStart });
        return { launched: true as const };
      } catch (err) {
        if (isBrowserOpenForLoginError(err)) {
          throwIpcError(err.code, err.code);
        }
        if (isIpcError(err)) throw err;
        log.warn('browser.openForLogin failed', {
          error: err instanceof Error ? err.message : String(err),
        });
        throwIpcError('INTERNAL', 'Failed to open the agent browser.');
      }
    },

    'maker:browser:status': async () => {
      const browser = deps.getBrowserRuntime();
      if (!browser) {
        throwIpcError('PRECONDITION_FAILED', 'Host browser runtime is not ready');
      }
      try {
        return await browser.getBrowserAvailability();
      } catch (err) {
        throwIpcError('INTERNAL', err instanceof Error ? err.message : String(err));
      }
    },
  };
}
