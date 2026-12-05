// The JS services also run without an Ability in contract tests. Use the same base catalog there.
import base from '../../resources/base/element/feedback.json';

const defaults = new Map(base.string.map(({ name, value }) => [name, value]));
let resources;
export function setFeedbackResources(manager) { resources = manager; }

export function feedbackText(key, ...args) {
  const name = 'feedback_' + key;
  if (resources) return resources.getStringByNameSync(name, ...args);
  return defaults.get(name)?.replace(/%(\d+)\$s/g, (_, index) => String(args[index - 1])) || '';
}

export function feedbackError(key, ...args) {
  const error = new Error(feedbackText(key, ...args));
  error.feedbackKey = key;
  return error;
}
