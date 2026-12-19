import { llamaCppWindowFamily } from '../maker-llamacpp.js';
import { wave4CredentialsFamily } from '../wave4-credentials.js';

export const families = [
  llamaCppWindowFamily,
  wave4CredentialsFamily,
] as const;
