import { MAKER_LLAMACPP_IPC } from '../hostIpcEntries/llamaCpp.js';
import { NATIVE_OAUTH_IPC } from '../hostIpcEntries/nativeOAuth.js';
import { MAKER_OLLAMA_IPC } from '../hostIpcEntries/ollama.js';
import { WAVE4_CREDENTIALS_IPC } from '../hostIpcEntries/wave4Credentials.js';

export const families = {
  'maker-llamacpp': MAKER_LLAMACPP_IPC,
  'maker-ollama': MAKER_OLLAMA_IPC,
  'native-oauth': NATIVE_OAUTH_IPC,
  'wave4-credentials': WAVE4_CREDENTIALS_IPC,
};
