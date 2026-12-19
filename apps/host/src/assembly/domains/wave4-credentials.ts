import { llamaCppWindowFamily } from '../maker-llamacpp.js';
import { nativeOAuthFamily } from '../native-oauth.js';
import { wave4CredentialsFamily } from '../wave4-credentials.js';

export const families = [
  llamaCppWindowFamily,
  nativeOAuthFamily,
  wave4CredentialsFamily,
] as const;
