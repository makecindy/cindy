import { gitGithubFamily } from '../git-github.js';
import { gitReviewFamily } from '../git-review.js';
import { makerProjectAutomationAssembly } from '../maker-project-automation.js';
import { worktreeLifecycleFamily } from '../worktree-lifecycle.js';

export const families = [
  gitGithubFamily,
  gitReviewFamily,
  makerProjectAutomationAssembly,
  worktreeLifecycleFamily,
] as const;
