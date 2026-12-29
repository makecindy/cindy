import { expect, it } from 'vitest';
import { parseWorktreeDependencyControl } from '../worktreeDependencies';

const fingerprint = 'a'.repeat(64);

it('accepts only known actions, and approval only together with what was shown', () => {
  expect(parseWorktreeDependencyControl({ sessionId: 'demo', action: 'cancel' })).toEqual({ sessionId: 'demo', action: 'cancel' });
  expect(parseWorktreeDependencyControl({ sessionId: 'demo', action: 'approve', fingerprint, command: 'other' }))
    .toEqual({ sessionId: 'demo', action: 'approve', fingerprint });
  for (const input of [
    null, 'approve', { action: 'cancel' }, { sessionId: ' ', action: 'cancel' }, { sessionId: 'demo', action: 'run' },
    { sessionId: 'demo', action: 'approve' }, { sessionId: 'demo', action: 'approve', fingerprint: 'short' },
  ]) expect(parseWorktreeDependencyControl(input)).toBeNull();
});
