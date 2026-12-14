import { expect, it } from 'vitest';

import { resolveRunningIndicatorPhase } from '../features/cc-agent/lib/runningIndicatorPhase';

it.each([
  ['Running bash…', 'tool'],
  ['Bash running…', 'tool'],
  ['Waiting for background tool: grep -rn "foo"…', 'background'],
  ['Waiting for 2 background tools: npm test', 'background'],
  ['Waiting for background tool', 'background'],
  ['Thinking…', 'thinking'],
])('maps %j to the %s phase', (status, phase) => {
  expect(resolveRunningIndicatorPhase({ status })).toBe(phase);
});
