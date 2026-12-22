import { describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ ready: false, calls: [] as string[] }));

vi.mock('../../cindy-brain/index.js', () => ({
  get listAvailableGhostsAsync() {
    return state.ready ? async () => { state.calls.push('list'); return []; } : undefined;
  },
  get getGhostManager() {
    return state.ready ? () => { state.calls.push('manager'); return { verifyApprovedSkillSnapshot: async () => true }; } : undefined;
  },
  get loadGhostFirstPartyFactsForGhost() {
    return state.ready ? () => { state.calls.push('facts'); return { kind: 'missing' }; } : undefined;
  },
}));
vi.mock('../built-in-skills.js', () => ({
  sharedBuiltInSkillsRoot: (root: string) => root,
  builtInSkillDescriptorsAsync: async () => [],
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'owner',
  getActiveAppSession: () => ({ dataOwnerId: 'owner' }),
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../authBoundaryQuarantine.js', () => ({
  withSharedGlobalSkillProjectionMutation: async (_owner: string, work: () => Promise<unknown>) => work(),
}));
vi.mock('../../userDataPath.js', () => ({ getUserDataDir: () => '/unused', getAppDataDir: () => '/unused' }));

describe('the desktop managed Skill binding', () => {
  it('resolves the plugin registry when listing, not when the module loads', async () => {
    const { listCindyManagedSkills } = await import('../managed-skills.js');
    state.ready = true;
    await expect(listCindyManagedSkills()).resolves.toEqual([]);
    expect(state.calls).toEqual(['manager', 'list']);
  });
});
