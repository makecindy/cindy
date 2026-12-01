/**
 * The ring and the `/compact` slash command are both reachable from an archived
 * task. The host answers `PRECONDITION_FAILED ("Task is archived or deleted")`
 * and never starts the agent, so the generic "compaction failed" copy told the
 * user nothing while the usage ring stayed put — reported twice in one session
 * (2026-12-01 21:41 and 21:59, both from archived tasks).
 */
import { describe, expect, it } from 'vitest';

import { compactFailureMessageKey } from '../compactFailureMessage';

describe('compactFailureMessageKey', () => {
  it.each([
    ['NOT_FOUND', 'ccAgent.sidebar.sessionMenu.compactResumeFirst'],
    ['PRECONDITION_FAILED', 'ccAgent.sidebar.sessionMenu.compactArchived'],
    ['INTERNAL', 'ccAgent.sidebar.sessionMenu.compactFailed'],
    [undefined, 'ccAgent.sidebar.sessionMenu.compactFailed'],
  ])('maps %s to its user-facing message', (code, expected) => {
    expect(compactFailureMessageKey(code)).toBe(expected);
  });
});
