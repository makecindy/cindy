import { nativeOAuthFamily } from '../native-oauth.js';
import { llamaCppWindowFamily } from '../maker-llamacpp.js';
import { wave4CredentialsFamily } from '../wave4-credentials.js';

export const families = [
  nativeOAuthFamily,
  llamaCppWindowFamily,
  wave4CredentialsFamily,
] as const;
