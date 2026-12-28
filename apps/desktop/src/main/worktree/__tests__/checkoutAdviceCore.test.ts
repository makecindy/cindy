import { describe, expect, it } from 'vitest';
import { detectCwdReply, slowProject } from '../checkoutAdviceCore.js';
import type { WorktreeMeta } from '../types.js';

describe('ordinary project recommendations', () => {
  const entry = (i: number, ms: number, fields?: Partial<WorktreeMeta>): WorktreeMeta => ({
    sessionId: String(i), name: 'x', path: '/repo/.cindy-worktrees/x', baseRepo: '/repo', branch: 'x',
    sourceBranch: 'main', ownerStamp: { dataOwnerId: 'a' }, createdAt: new Date(i).toISOString(), creationMs: ms, ...fields,
  });
  it('counts the five latest completed full checkouts on this repository and owner', () => {
    const samples = [entry(1, 500), entry(2, 30_000), entry(3, 600_000), entry(4, 500), entry(5, 500)];
    expect(slowProject(samples, '/repo', 'a')).toBe(false);
    expect(slowProject([...samples, entry(6, 35_000)], '/repo', 'a')).toBe(true);
    expect(slowProject([entry(8, 60_000, { sparseProfile: 'docs' }), entry(9, 60_000, { backgroundCheckoutPending: true }),
      entry(10, 100_000, { ephemeral: true }), entry(11, 60_000, { ownerStamp: { dataOwnerId: 'b' } })], '/repo', 'a')).toBe(false);
    expect(slowProject([entry(1, 33_000)], '/elsewhere', 'a')).toBe(false);
  });
});

it('keeps the internal ownership reason out of directory replies', () => {
  const directory = { isGitRepo: false, isInsideWorktree: false, gitInstalled: true };
  expect(detectCwdReply({ ...directory, dubiousOwnership: true })).toEqual(directory);
  expect(detectCwdReply(directory)).toEqual(directory);
});
