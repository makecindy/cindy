import { gitGithubFamily } from '../git-github.js';
import { gitReviewFamily } from '../git-review.js';
import { makerProjectAutomationAssembly } from '../maker-project-automation.js';
import { newMakerPreferencesAssembly } from '../new-maker-preferences.js';
import { worktreeLifecycleFamily } from '../worktree-lifecycle.js';

export const families = [
  gitGithubFamily,
  gitReviewFamily,
  makerProjectAutomationAssembly,
  newMakerPreferencesAssembly,
  worktreeLifecycleFamily,
] as const;
