import { gitGithubFamily } from '../git-github.js';
import { gitReviewFamily } from '../git-review.js';
import { maintenanceScheduleMountFamily } from '../maintenance-schedule-mount.js';
import { makerProjectAutomationAssembly } from '../maker-project-automation.js';
import { newMakerPreferencesAssembly } from '../new-maker-preferences.js';
import { worktreeAutomationMountFamily } from '../worktree-automation-mount.js';
import { worktreeLifecycleFamily } from '../worktree-lifecycle.js';

export const families = [
  gitGithubFamily,
  gitReviewFamily,
  maintenanceScheduleMountFamily,
  makerProjectAutomationAssembly,
  newMakerPreferencesAssembly,
  worktreeAutomationMountFamily,
  worktreeLifecycleFamily,
] as const;
