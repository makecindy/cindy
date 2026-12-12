import assert from 'node:assert/strict';
import test from 'node:test';

import { formatImCliFailure } from './im-cli-errors.mjs';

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
