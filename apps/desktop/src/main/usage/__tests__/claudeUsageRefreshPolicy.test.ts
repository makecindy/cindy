import { expect, it } from 'vitest';

import { classifyClaudeUsageFailure } from '../claudeUsageRefreshPolicy.js';

it.each([
  ['claude get_usage failed: Request failed with status code 401', 'auth'],
  ['claude get_usage failed: OAuth error: access_denied', 'auth'],
  ['claude get_usage failed: invalid_grant', 'auth'],
  ['claude get_usage failed: OAuth token has expired', 'auth'],
  ['claude get_usage failed: Please run /login', 'auth'],
  ['claude get_usage failed: Request failed with status code 429', 'rate-limited'],
  ['claude get_usage failed: rate_limit_error', 'rate-limited'],
  ['claude get_usage response has no rate_limits', 'other'],
  ['claude get_usage returned unrecognized rate_limits', 'other'],
  ['claude get_usage timed out', 'other'],
  ['claude cli exited before get_usage response (code 1)', 'other'],
  ['claude stored login unavailable', 'other'],
])('classifies "%s" as %s', (message, kind) => {
  expect(classifyClaudeUsageFailure(new Error(message))).toBe(kind);
});
