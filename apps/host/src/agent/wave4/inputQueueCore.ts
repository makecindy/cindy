import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { readInputTextEditCall } from './inputTextEditCore.js';

export const INPUT_QUEUE_CHANNELS = [
  'maker:input:cancel-usage-limit-wait', 'maker:input:clear-session', 'maker:input:compact',
  'maker:input:set-edit-lock', 'maker:input:set-interaction-lock', 'maker:input:update-content', 'maker:input:update-text',
] as const;
export type InputQueueChannel = typeof INPUT_QUEUE_CHANNELS[number];

const MAX_ID = 512;

function id(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_ID) throwIpcError('INVALID_PARAMS', field + ' required');
  return value;
}

export function readInputQueueCall(channel: InputQueueChannel, args: readonly unknown[]): unknown[] {
  if (channel === 'maker:input:update-text') return readInputTextEditCall(args);
  const session = id(args[0], 'sessionId');
  switch (channel) {
    case 'maker:input:cancel-usage-limit-wait':
      return [session];
    case 'maker:input:clear-session':
      return [session, args[1] ?? undefined];
    case 'maker:input:compact': {
      const options = (args[2] && typeof args[2] === 'object' ? args[2] : {}) as { userName?: unknown };
      const userName = typeof options.userName === 'string' ? options.userName : undefined;
      return [session, args[1], userName];
    }
    case 'maker:input:set-edit-lock':
      return [session, id(args[1], 'clientId'), args[2] === true, args[3] ?? undefined];
    case 'maker:input:set-interaction-lock':
      return [session, id(args[1], 'lockId'), args[2] === true];
    case 'maker:input:update-content': {
      const client = id(args[1], 'clientId');
      const item = args[2] as { clientId?: unknown } | null;
      if (item?.clientId !== client) throwIpcError('INVALID_PARAMS', 'queued.clientId must match clientId');
      return [session, client, item];
    }
  }
}
