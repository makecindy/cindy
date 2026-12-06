import assert from 'node:assert/strict';
import test from 'node:test';

import { formatImCliFailure } from './im-cli-errors.mjs';

// Production entry: main.ts uses this helper in the Feishu and Discord CLI
// catches. Local usage errors and typed Host codes remain actionable, while
// platform text is replaced by a fixed message that cannot echo credentials.
test('classifies local and typed IM CLI failures without exposing platform text', () => {
  assert.equal(
    formatImCliFailure(new Error('Usage: cindy-host feishu connect ...'), 'fixed'),
    'Usage: cindy-host feishu connect ...',
  );
  assert.equal(
    formatImCliFailure(new Error('Host control request failed (503): HOOK_ENDPOINT_UNAVAILABLE'), 'fixed'),
    'HOOK_ENDPOINT_UNAVAILABLE',
  );
  assert.equal(
    formatImCliFailure(new Error('remote platform detail SECRET'), 'fixed'),
    'fixed',
  );
});
