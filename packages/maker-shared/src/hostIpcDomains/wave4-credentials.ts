import { NATIVE_OAUTH_IPC } from '../hostIpcEntries/nativeOAuth.js';
import { MAKER_LLAMACPP_IPC } from '../hostIpcEntries/llamaCpp.js';
import { WAVE4_CREDENTIALS_IPC } from '../hostIpcEntries/wave4Credentials.js';

export const families = {
  'native-oauth': NATIVE_OAUTH_IPC,
  'maker-llamacpp': MAKER_LLAMACPP_IPC,
  'wave4-credentials': WAVE4_CREDENTIALS_IPC,
};
