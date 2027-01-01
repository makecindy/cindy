// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({ value: 'current', acceptsLegacy: false, importPrompt: vi.fn(), ready: vi.fn() }));
vi.mock('@/lib/userPromptStore', () => ({
  getUserPrompt: () => fixture.value,
  getUserPromptSnapshot: () => ({ status: 'ready', value: fixture.value, revision: 'r1', acceptsLegacy: fixture.acceptsLegacy }),
  ensureUserPromptReady: fixture.ready,
  importPortableUserPrompt: fixture.importPrompt,
  getUserPromptRevision: () => undefined,
}));
vi.mock('@/contexts/dataOwnerGeneration', () => ({ getDataOwnerGeneration: () => ({ dataOwnerId: 'owner-a', generation: 1 }), isDataOwnerGenerationCurrent: () => true }));
import { applyPortableRendererPrefs, diffPortableRendererPrefs, readPortableRendererPrefs } from '../rendererPrefs';

describe('portable authoritative prompt', () => {
  beforeEach(() => { localStorage.clear(); fixture.value = 'current'; fixture.acceptsLegacy = false; fixture.ready.mockResolvedValue(undefined); fixture.importPrompt.mockReset(); });
  it('exports the current prompt instead of the obsolete localStorage copy', () => {
    localStorage.setItem('userPrompt.value.owner-a', 'obsolete');
    expect(readPortableRendererPrefs()).toMatchObject({ 'userPrompt.value.owner-a': 'current' });
  });
  it('asks the host to import without overwriting a current prompt', async () => {
    localStorage.setItem('userPrompt.value.owner-a', 'obsolete');
    fixture.importPrompt.mockResolvedValue(false);
    expect(await applyPortableRendererPrefs({ 'userPrompt.value.owner-a': 'from old device' })).toBe(0);
    expect(fixture.importPrompt).toHaveBeenCalledWith('from old device');
    expect(localStorage.getItem('userPrompt.value.owner-a')).toBe('obsolete');
  });
  it('imports a prompt into a fresh provisional store', async () => {
    fixture.value = '';
    fixture.acceptsLegacy = true;
    expect(diffPortableRendererPrefs({ 'userPrompt.value.owner-a': 'from old device' }).applyCount).toBe(1);
    fixture.importPrompt.mockResolvedValue(true);
    expect(await applyPortableRendererPrefs({ 'userPrompt.value.owner-a': 'from old device' })).toBe(1);
  });
  it('previews an explicitly cleared prompt as kept', () => {
    fixture.value = '';
    expect(diffPortableRendererPrefs({ 'userPrompt.value.owner-a': 'from old device' }).keptCount).toBe(1);
  });
});
