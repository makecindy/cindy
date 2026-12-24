import { wave4PluginAuthorReview } from '../wave4-plugin-author-review.js';
import { wave4PluginContributionExecution } from '../wave4-plugin-contribution-execution.js';
import { wave4PluginLifecycle } from '../wave4-plugin-lifecycle.js';

export const families = [
  wave4PluginAuthorReview,
  wave4PluginContributionExecution,
  wave4PluginLifecycle,
] as const;
