import { resolveOutboundDispatcher } from '../maker-host/outbound-fetch.desktop.js';
import { createPutLocalFile } from './putObjectCore.js';

export {
  PLUGIN_PUBLISHER_PUT_HIGH_WATER_MARK,
  PLUGIN_PUBLISHER_PUT_MAX_TOTAL_MS,
  PLUGIN_PUBLISHER_PUT_STALL_TIMEOUT_MS,
  PluginPublisherPutError,
  type PluginPublisherPutDisposition,
  type PutLocalFileOptions,
  type PutRequestInit,
  type PutRequestResponse,
} from './putObjectCore.js';

export const putLocalFile = createPutLocalFile(resolveOutboundDispatcher);
