import { isDeviceLinkInvoke } from '../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { INPUT_TEXT_EDIT_CHANNEL, readInputTextEditCall } from '../agent/wave4/inputTextEditCore.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { Wave4SessionToolsServices } from './wiring/wave4-session-tools.js';

export function bindInputTextEdit(capture: Wave4SessionToolsServices['captureWave4']): Record<string, HostIpcBinding> {
  return {
    [INPUT_TEXT_EDIT_CHANNEL]: (args, request) => {
      if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'Queued text edits are local only');
      const call = readInputTextEditCall(args);
      const db = getCurrentDbClientSnapshot();
      if (!db || db.userId !== request.owner.dataOwnerId) throwIpcError('PRECONDITION_FAILED', 'Original account database unavailable');
      const operation = capture(request)?.operation('sessionTools', INPUT_TEXT_EDIT_CHANNEL);
      if (!operation) throwIpcError('PRECONDITION_FAILED', 'Input queue owner unavailable');
      return operation(call);
    },
  };
}

export const inputTextEditAssembly = {
  family: 'input-text-edit',
  resultFields: {},
  bind: ctx => bindInputTextEdit(ctx.sessionToolOwner),
} satisfies HostFamilyAssembly;
