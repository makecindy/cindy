import type { MakerSessionCreateOpts } from '../maker-ipc/sessionRequest.js';

export function enforceReviewCreateOptions(options: MakerSessionCreateOpts): void {
  options.reviewMode = true;
  options.makerMemoryEnabled = false;
  options.userPrompt = undefined;
  options.resumeSessionId = undefined;
  options.permissionMode = 'ask';
  options.planMode = false;
  options.orcaRole = null;
}
