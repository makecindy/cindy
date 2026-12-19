import { llamaCppWindowFamily } from '../maker-llamacpp.js';
import { nativeOAuthFamily } from '../native-oauth.js';
import { ollamaFamily } from '../maker-ollama.js';
import { wave4CredentialsFamily } from '../wave4-credentials.js';

export const families = [
  llamaCppWindowFamily,
  nativeOAuthFamily,
  ollamaFamily,
  wave4CredentialsFamily,
] as const;
