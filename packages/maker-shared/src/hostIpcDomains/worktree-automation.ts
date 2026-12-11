import { GIT_GITHUB_IPC } from '../hostIpcEntries/gitGithub.js';
import { GIT_REVIEW_IPC } from '../hostIpcEntries/gitReview.js';
import { GIT_WORKTREE_IPC, WORKTREE_LIFECYCLE_IPC } from '../hostIpcEntries/gitWorktree.js';
import { MAKER_PROJECT_AUTOMATION_IPC } from '../hostIpcEntries/makerProjectAutomation.js';
import { MAKER_SCHEDULE_IPC } from '../hostIpcEntries/makerSchedule.js';
import { NEW_MAKER_PREFERENCES_IPC } from '../hostIpcEntries/newMakerPreferences.js';

export const families = {
  'git-github': GIT_GITHUB_IPC,
  'git-review': GIT_REVIEW_IPC,
  'git-worktree': GIT_WORKTREE_IPC,
  'maker-project-automation': MAKER_PROJECT_AUTOMATION_IPC,
  'maker-schedule': MAKER_SCHEDULE_IPC,
  'new-maker-preferences': NEW_MAKER_PREFERENCES_IPC,
  'worktree-lifecycle': WORKTREE_LIFECYCLE_IPC,
};
