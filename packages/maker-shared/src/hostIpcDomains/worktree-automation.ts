import { GIT_GITHUB_IPC } from '../hostIpcEntries/gitGithub.js';
import { GIT_REVIEW_IPC } from '../hostIpcEntries/gitReview.js';
import { GIT_WORKTREE_IPC, WORKTREE_LIFECYCLE_IPC } from '../hostIpcEntries/gitWorktree.js';
import { MAINTENANCE_SCHEDULE_MOUNT_IPC } from '../hostIpcEntries/maintenanceScheduleMount.js';
import { MAKER_PROJECT_AUTOMATION_IPC } from '../hostIpcEntries/makerProjectAutomation.js';
import { MAKER_SCHEDULE_IPC } from '../hostIpcEntries/makerSchedule.js';
import { NEW_MAKER_PREFERENCES_IPC } from '../hostIpcEntries/newMakerPreferences.js';
import { WORKTREE_AUTOMATION_MOUNT_IPC } from '../hostIpcEntries/worktreeAutomationMount.js';

export const families = {
  'git-github': GIT_GITHUB_IPC,
  'git-review': GIT_REVIEW_IPC,
  'git-worktree': GIT_WORKTREE_IPC,
  'maintenance-schedule-mount': MAINTENANCE_SCHEDULE_MOUNT_IPC,
  'maker-project-automation': MAKER_PROJECT_AUTOMATION_IPC,
  'maker-schedule': MAKER_SCHEDULE_IPC,
  'new-maker-preferences': NEW_MAKER_PREFERENCES_IPC,
  'worktree-automation-mount': WORKTREE_AUTOMATION_MOUNT_IPC,
  'worktree-lifecycle': WORKTREE_LIFECYCLE_IPC,
};
