import { WAVE4_PLUGIN_AUTHOR_REVIEW_IPC } from '../hostIpcEntries/wave4PluginAuthorReview.js';
import { WAVE4_PLUGIN_CONTRIBUTION_EXECUTION_IPC } from '../hostIpcEntries/wave4PluginContributionExecution.js';
import { WAVE4_PLUGIN_LIFECYCLE_IPC } from '../hostIpcEntries/wave4PluginLifecycle.js';

export const families = {
  'wave4-plugin-author-review': WAVE4_PLUGIN_AUTHOR_REVIEW_IPC,
  'wave4-plugin-contribution-execution': WAVE4_PLUGIN_CONTRIBUTION_EXECUTION_IPC,
  'wave4-plugin-lifecycle': WAVE4_PLUGIN_LIFECYCLE_IPC,
};
