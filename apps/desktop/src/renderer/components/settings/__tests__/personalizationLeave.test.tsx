// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '@/hooks/useLocale';
import { WallpaperSettingsProvider } from '@/hooks/useWallpaperSettings';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { SettingsView } from '../SettingsView';
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key === 'settings.taskEditor.label' ? 'Task editor picker' : key }),
}));
vi.mock('@/features/cloud-settings/CloudInstanceAccess', () => ({ useCloudInstanceAccess: () => 'hidden' }));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalDataOwnerGeneration: () => 0, useAuth: () => ({ mode: 'local', dataOwnerId: null, user: null }) }));
const leaveProbe = vi.hoisted(() => ({
  confirm: vi.fn(async () => false),
  realDialog: false,
  strict: false,
  value: 'saved original',
  save: vi.fn(async (v: string) => { leaveProbe.value = v; }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/components/ui/confirm-dialog-provider')>();
  return { ...real, useConfirmDialog: () => leaveProbe.realDialog ? real.useConfirmDialog() : { confirm: leaveProbe.confirm } };
});
vi.mock('@/hooks/useUserPrompt', async () => {
  const { useState } = await import('react');
  return { useUserPrompt: () => {
    const [value, setValue] = useState(leaveProbe.value);
    const [revision, setRevision] = useState('rev-0');
    return { value, ready: true, unavailable: false, revision, ownerKey: 'owner', legacyConflict: undefined,
      setValue: async (v: string) => { await leaveProbe.save(v); setValue(v); setRevision(`rev-${revision.length}${v.length}`); } };
  } };
});
vi.mock('@/voice-input/useFieldVoiceInput', async () => {
  const { useState } = await import('react');
  return { useFieldVoiceInput: ({ value, onChange }: { value: string; onChange: (next: string) => void }) => {
    const [busy, setBusy] = useState(false);
    return { displayText: value, isBusy: busy, stop: async () => value, cancel: async () => {}, noticeProps: {},
      buttonProps: { onClick: () => onChange(value + ' voice'), onStart: () => setBusy(true) } };
  } };
});
vi.mock('@/voice-input/VoiceInputButton', () => ({
  VoiceInputButton: ({ onClick, onStart }: { onClick?: () => void; onStart?: () => void }) => (
    <><button type="button" onClick={onClick}>fake voice result</button><button type="button" onClick={onStart}>fake voice start</button></>
  ),
}));
vi.mock('@/voice-input/FieldVoiceInputNotice', () => ({ FieldVoiceInputNotice: () => null }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({ useDeviceLinkDeviceList: () => [] }));
vi.mock('@/lib/useCindyVersions', () => ({ useCindyVersions: () => ({ state: 'idle' }) }));
vi.mock('@/features/model-groups/modelGroupsClient', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/features/model-groups/modelGroupsClient')>(), hasCachedSmartRoutes: () => false,
}));
const Stub = vi.hoisted(() => () => null);
vi.mock('../AppearanceSection', () => ({ AppearanceSection: Stub }));
vi.mock('../ProvidersSection', () => ({ ProvidersSection: Stub }));
vi.mock('../CompactionSection', () => ({ CompactionSection: Stub }));
vi.mock('../TerminalShellSection', () => ({ TerminalShellSection: Stub }));
vi.mock('../LinkOpenSection', () => ({ LinkOpenSection: Stub }));
vi.mock('../TipsSection', () => ({ TipsSection: Stub }));
vi.mock('../HelpAssistantPanel', () => ({ HelpAssistantPanel: Stub }));
const memoryPanel = vi.hoisted(() => ({ leave: vi.fn(async () => true) }));
vi.mock('../MemoryEntriesPanel', async () => {
  const { useEffect } = await import('react');
  return { MemoryEntriesPanel: ({ leaveRef }: { leaveRef: { current: (() => Promise<boolean>) | null } }) => {
    useEffect(() => { leaveRef.current = memoryPanel.leave; return () => { leaveRef.current = null; }; }, [leaveRef]);
    return <p>Saved memories</p>;
  } };
});
function LocationProbe() {
  const loc = useLocation(); const navigate = useNavigate();
  return (<><output data-testid="location">{loc.pathname + loc.search}</output>
    <button type="button" onClick={() => navigate('/settings?tab=providers', { replace: true })}>External switch</button></>);
}
function renderSettings(entry: string) {
  const view = <MemoryRouter initialEntries={[entry]}>
    <Routes><Route path="/settings" element={<SettingsView />} /><Route path="/" element={<p>Home</p>} /></Routes>
    <LocationProbe />
  </MemoryRouter>;
  return render(<LocaleProvider><WallpaperSettingsProvider>
    {leaveProbe.realDialog ? <ConfirmDialogProvider>{view}</ConfirmDialogProvider> : view}
  </WallpaperSettingsProvider></LocaleProvider>, { reactStrictMode: leaveProbe.strict });
}
const location = () => screen.getByTestId('location').textContent;
const pressEscape = () => act(() => {
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
});
beforeEach(() => {
  memoryPanel.leave.mockReset().mockResolvedValue(true);
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('electronAPI', {
    platform: 'darwin', osRelease: '23.0.0', appVersion: '1.0.0',
    maker: { memoryGet: async () => ({ enabled: true }), memoryGetSettingsState: async () => ({ isCustomized: false }) },
    voiceInput: {
      getModelSelection: vi.fn(async () => ({ selection: { serviceMode: 'cindy', asrProvider: 'openai' } })),
      onDataChanged: () => () => {},
    },
  });
  Element.prototype.scrollTo = function (options?: ScrollToOptions | number, y?: number) {
    this.scrollTop = typeof options === 'number' ? y ?? 0 : options?.top ?? 0;
  };
});
afterEach(() => { leaveProbe.realDialog = leaveProbe.strict = false; localStorage.clear(); vi.unstubAllGlobals(); });
describe('unsaved personalization leave', () => {
  const field = async () => await screen.findByRole('textbox', { name: 'settings.personalization.ariaLabel' }, { timeout: 15000 }) as HTMLTextAreaElement;
  const tab = (name: string) => screen.getByRole('tab', { name: `settings.tabs.${name}` });
  const saveButton = () => screen.getByRole('button', { name: 'settings.personalization.save' }) as HTMLButtonElement;
  async function setup() {
    leaveProbe.value = 'saved original';
    leaveProbe.confirm.mockReset().mockResolvedValue(false);
    leaveProbe.save.mockReset().mockImplementation(async (v: string) => { leaveProbe.value = v; });
    renderSettings('/settings?tab=personalization');
    return await field();
  }
  function deferConfirm() {
    const answers: Array<(discard: boolean) => void> = [];
    leaveProbe.confirm.mockImplementation(() => new Promise<boolean>(resolve => { answers.push(resolve); }));
    return async (input: HTMLTextAreaElement, discard = false) => {
      await waitFor(() => expect(answers.length).toBeGreaterThan(0));
      input.blur(); const resolve = answers.shift()!;
      await act(async () => { resolve(discard); });
      await waitFor(() => expect(document.activeElement).toBe(input));
    };
  }
  it('stay preserves draft, focus, and selection on tab switch', async () => {
    const input = await setup(); const answer = deferConfirm();
    fireEvent.change(input, { target: { value: 'draft text' } }); input.focus(); input.setSelectionRange(2, 5);
    fireEvent.click(tab('appearance')); await answer(input);
    expect(leaveProbe.confirm).toHaveBeenCalledWith({
      title: 'bots.memory.unsavedTitle', description: 'bots.remoteSettings.leaveDescription',
      confirmText: 'bots.memory.discard', cancelText: 'bots.memory.continueEditing',
    });
    expect(location()).toContain('tab=personalization'); expect(input.value).toBe('draft text');
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 5]);
  });
  it('discard asks once then returns to the saved value', async () => {
    const input = await setup(); leaveProbe.confirm.mockResolvedValue(true);
    fireEvent.change(input, { target: { value: 'draft text' } }); fireEvent.click(tab('appearance'));
    await waitFor(() => expect(location()).toContain('tab=appearance'));
    expect(leaveProbe.confirm).toHaveBeenCalledTimes(1);
    fireEvent.click(tab('personalization')); expect((await field()).value).toBe('saved original');
  });
  it.each(['unchanged', 'reverted', 'saved'])('%s value leaves without a prompt', async (kind) => {
    const input = await setup();
    if (kind !== 'unchanged') fireEvent.change(input, { target: { value: 'draft text' } });
    if (kind === 'reverted') fireEvent.change(input, { target: { value: 'saved original' } });
    if (kind === 'saved') {
      fireEvent.click(saveButton());
      await waitFor(() => { expect(leaveProbe.save).toHaveBeenCalled(); expect(input.readOnly).toBe(false); expect(saveButton().disabled).toBe(true); });
      await act(async () => {});
    }
    fireEvent.click(tab('appearance')); await waitFor(() => expect(location()).toContain('tab=appearance'));
    expect(leaveProbe.confirm).not.toHaveBeenCalled();
  });
  it('asks before leaving while saving is pending', async () => {
    let finish!: () => void; const input = await setup(); const answer = deferConfirm();
    leaveProbe.save.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    fireEvent.change(input, { target: { value: 'draft text' } }); input.focus(); input.setSelectionRange(2, 5);
    fireEvent.click(saveButton()); fireEvent.click(tab('appearance')); await answer(input);
    expect(location()).toContain('tab=personalization');
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 5]);
    await act(async () => { finish(); });
  });
  it('failed save retains unsaved guard', async () => {
    const input = await setup(); const answer = deferConfirm(); leaveProbe.save.mockRejectedValue(new Error('fake failure'));
    fireEvent.change(input, { target: { value: 'draft text' } }); fireEvent.click(saveButton());
    await waitFor(() => { expect(leaveProbe.save).toHaveBeenCalled(); expect(input.readOnly).toBe(false); });
    await act(async () => {}); fireEvent.click(tab('appearance')); await answer(input);
    expect(location()).toContain('tab=personalization');
  });
  it('two navigation requests share one pending prompt', async () => {
    const input = await setup(); leaveProbe.confirm.mockImplementation(() => new Promise<boolean>(() => {}));
    fireEvent.change(input, { target: { value: 'draft text' } });
    fireEvent.click(tab('appearance')); fireEvent.click(tab('providers'));
    await waitFor(() => expect(leaveProbe.confirm).toHaveBeenCalledTimes(1));
  });
  it('voice dictated text triggers unsaved guard', async () => {
    await setup(); fireEvent.click(screen.getByRole('button', { name: 'fake voice result' })); fireEvent.click(tab('appearance'));
    await waitFor(() => expect(leaveProbe.confirm).toHaveBeenCalledTimes(1));
  });
  it('back and escape cannot silently discard an unsaved draft', async () => {
    const input = await setup(); const answer = deferConfirm(); fireEvent.change(input, { target: { value: 'draft text' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.back' })); await answer(input);
    pressEscape(); await answer(input);
    expect(location()).toContain('tab=personalization');
  });
  it('settings search navigation cannot discard a draft', async () => {
    const input = await setup(); const answer = deferConfirm(); fireEvent.change(input, { target: { value: 'draft text' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'settings.search.ariaLabel' }), { target: { value: 'Task editor picker' } });
    fireEvent.click(await screen.findByRole('option')); await answer(input);
    expect(location()).toContain('tab=personalization');
  });
  it('opening saved memories cannot discard a draft', async () => {
    const input = await setup(); const answer = deferConfirm(); fireEvent.change(input, { target: { value: 'draft text' } });
    fireEvent.click(await screen.findByRole('button', { name: 'settings.memory.entries.open' })); await answer(input);
    expect(location()).not.toContain('openPanel');
  });
  it('active transcription with no text still asks before leaving', async () => {
    const input = await setup(); const answer = deferConfirm(); fireEvent.click(screen.getByRole('button', { name: 'fake voice start' })); fireEvent.click(tab('appearance'));
    await answer(input); expect(location()).toContain('tab=personalization');
  });
  it('first Escape blurs the editor and second Escape asks before leaving', async () => {
    const input = await setup(); const answer = deferConfirm(); fireEvent.change(input, { target: { value: 'draft text' } }); input.focus();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(document.activeElement).not.toBe(input); expect(leaveProbe.confirm).not.toHaveBeenCalled();
    pressEscape(); await answer(input); expect(location()).toContain('tab=personalization');
  });
  it('external navigation off personalization does not leave a stale dirty guard on other tabs', async () => {
    const input = await setup(); fireEvent.change(input, { target: { value: 'draft text' } });
    fireEvent.click(screen.getByRole('button', { name: 'External switch' }));
    await waitFor(() => expect(location()).toContain('tab=providers'));
    fireEvent.click(tab('appearance')); await waitFor(() => expect(location()).toContain('tab=appearance'));
    expect(leaveProbe.confirm).not.toHaveBeenCalled();
  });
  async function openRealDialog(strict = false) {
    leaveProbe.realDialog = true; leaveProbe.strict = strict;
    const input = await setup();
    fireEvent.change(input, { target: { value: 'draft text' } }); input.focus(); input.setSelectionRange(2, 5);
    const leaveTab = tab('appearance'); leaveTab.focus(); fireEvent.click(leaveTab);
    const dialog = await screen.findByRole('alertdialog');
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    return { input, leaveTab };
  }
  async function answerDialog(how: 'continueEditing' | 'discard' | 'escape') {
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const previous = env.IS_REACT_ACT_ENVIRONMENT;
    env.IS_REACT_ACT_ENVIRONMENT = false;
    vi.useFakeTimers();
    try {
      if (how === 'escape') document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      else screen.getByRole('button', { name: `bots.memory.${how}` }).click();
      await vi.advanceTimersByTimeAsync(300);
    } finally { vi.useRealTimers(); env.IS_REACT_ACT_ENVIRONMENT = previous; }
    expect(screen.queryByRole('alertdialog')).toBeNull();
  }
  const expectBackInEditor = (input: HTMLTextAreaElement) => {
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 5]);
  };
  it.each([
    ['continueEditing', false], ['escape', false], ['continueEditing', true], ['escape', true],
  ] as const)('returns focus and selection to the editor after the real dialog closes (%s, strict=%s)', async (how, strict) => {
    const { input } = await openRealDialog(strict);
    await answerDialog(how);
    expectBackInEditor(input);
    expect(location()).toContain('tab=personalization');
  });
  it('a repeated leave keeps one dialog and still restores the editor each time', async () => {
    const { input, leaveTab } = await openRealDialog();
    fireEvent.click(leaveTab);
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1);
    await answerDialog('continueEditing'); expectBackInEditor(input);
    leaveTab.focus(); fireEvent.click(leaveTab); await screen.findByRole('alertdialog');
    await answerDialog('escape'); expectBackInEditor(input);
  });
  it('discarding does not pull focus back to the editor', async () => {
    const { input } = await openRealDialog(); const focus = vi.spyOn(input, 'focus');
    await answerDialog('discard');
    await waitFor(() => expect(location()).toContain('tab=appearance'));
    expect(focus).not.toHaveBeenCalled();
  });
  it('does not focus an editor removed while the dialog was open', async () => {
    const { input } = await openRealDialog(); const focus = vi.spyOn(input, 'focus');
    fireEvent.click(screen.getByText('External switch'));
    await waitFor(() => expect(input.isConnected).toBe(false));
    await answerDialog('continueEditing');
    expect(location()).toContain('tab=providers');
    expect(focus).not.toHaveBeenCalled();
  });
});
