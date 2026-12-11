import { expect, it } from 'vitest';

import { resolveRunningIndicatorPhase } from '../features/cc-agent/lib/runningIndicatorPhase';

it.each([
  ['Running bash…', 'tool'],
  ['Bash running…', 'tool'],
  ['Thinking…', 'thinking'],
])('maps %j to the %s phase', (status, phase) => {
  expect(resolveRunningIndicatorPhase({ status })).toBe(phase);
});
