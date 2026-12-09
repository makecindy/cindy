// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration, getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getUserPrompt, setUserPrompt, setUserPromptOwner } from '@/lib/userPromptStore';
import { readLocalPrompts, saveLocalPrompts } from '../lib/localPrompts';
import { PromptHomeView } from '../PromptHomeView';

const { confirm, error } = vi.hoisted(() => ({ confirm: vi.fn(), error: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock('@/lib/toast', () => ({ toast: { error, success: vi.fn() } }));

const entry = { id: 'one', name: 'Writing', content: '中文\n\nsecond line' };
function owner(id: string) { setDataOwnerGeneration(id); setUserPromptOwner(id); }
function open() { return render(<MemoryRouter><PromptHomeView active onSelectCatalogTab={vi.fn()} /></MemoryRouter>); }
function seed() { saveLocalPrompts(getDataOwnerGeneration(), [], [entry]); }
function apply() { fireEvent.click(screen.getByRole('button', { name: 'skillhub.home.promptsApply' })); }
beforeEach(() => { localStorage.clear(); owner('a'); setUserPrompt('original'); confirm.mockReset(); error.mockClear(); });
afterEach(() => { cleanup(); localStorage.clear(); setUserPromptOwner(null); setDataOwnerGeneration(null); });

describe('local prompt catalog', () => {
  it('creates, searches, edits and removes a saved template without changing settings', async () => {
    open();
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.home.promptsNew' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'skillhub.home.promptsName' }), { target: { value: entry.name } });
    fireEvent.change(screen.getByRole('textbox', { name: 'skillhub.home.promptsContent' }), { target: { value: entry.content } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.personalization.save' }));
    expect(readLocalPrompts()).toEqual([expect.objectContaining({ name: entry.name, content: entry.content })]);
    fireEvent.change(screen.getByRole('textbox', { name: 'skillhub.home.promptsSearch' }), { target: { value: 'missing' } });
    expect(screen.queryByText(entry.name)).toBeNull();
    fireEvent.change(screen.getByRole('textbox', { name: 'skillhub.home.promptsSearch' }), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.remote.button.edit' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'skillhub.home.promptsName' }), { target: { value: 'Edited' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.personalization.save' }));
    expect(readLocalPrompts()[0].name).toBe('Edited');
    confirm.mockResolvedValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'settings.voiceInput.history.delete' }));
    await waitFor(() => expect(readLocalPrompts()).toEqual([]));
    expect(getUserPrompt()).toBe('original');
  });
  it('replaces saved custom instructions only after confirmation', async () => {
    seed(); open(); confirm.mockResolvedValueOnce(false); apply();
    await waitFor(() => expect((screen.getByRole('button', { name: 'skillhub.home.promptsApply' }) as HTMLButtonElement).disabled).toBe(false));
    expect(getUserPrompt()).toBe('original');
    confirm.mockResolvedValueOnce(true); apply();
    await waitFor(() => expect(getUserPrompt()).toBe(entry.content));
  });
  it('does not apply a stale selection after an account switch', async () => {
    seed(); open(); let finish!: (ok: boolean) => void;
    confirm.mockImplementation(() => new Promise<boolean>(resolve => { finish = resolve; })); apply();
    act(() => { owner('b'); setUserPrompt('b prompt'); });
    await act(async () => { finish(true); });
    expect(getUserPrompt()).toBe('b prompt');
    expect(screen.queryByText(entry.name)).toBeNull();
    act(() => owner('a')); expect(getUserPrompt()).toBe('original');
  });
  it('preserves newer settings edited while confirmation is open', async () => {
    seed(); open(); let finish!: (ok: boolean) => void;
    confirm.mockImplementation(() => new Promise<boolean>(resolve => { finish = resolve; })); apply();
    setUserPrompt('newer settings');
    await act(async () => { finish(true); });
    expect(getUserPrompt()).toBe('newer settings');
    expect(error).toHaveBeenCalledWith('hostSettings.saveFailed');
  });
  it('reports a failed settings write without replacing the current value', async () => {
    seed(); open(); confirm.mockResolvedValue(true);
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage unavailable'); });
    try {
      apply();
      await waitFor(() => expect(error).toHaveBeenCalledWith('hostSettings.saveFailed'));
      expect(getUserPrompt()).toBe('original');
    } finally { spy.mockRestore(); }
  });
  it('rejects malformed and stale template catalog writes without losing data', () => {
    seed();
    const owner = getDataOwnerGeneration();
    expect(() => saveLocalPrompts(owner, [entry], [{ ...entry, content: 'a'.repeat(8001) }])).toThrow();
    expect(() => saveLocalPrompts(owner, [], [])).toThrow();
    expect(readLocalPrompts()).toEqual([entry]);
  });
  it('shows an unavailable public catalog without publishing or loading skills', () => {
    seed(); open(); fireEvent.click(screen.getByRole('radio', { name: 'skillhub.home.catalogFilter.public' }));
    expect(screen.getByText('skillhub.home.promptsPublicUnavailable')).toBeTruthy();
    expect(screen.queryByText(entry.name)).toBeNull();
  });
});
