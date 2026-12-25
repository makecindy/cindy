// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToastOptions } from '@/lib/toast';
import type { IdleSkillsResult } from '../../../../../shared/idleSkills';

const mocks = vi.hoisted(() => ({
  scan: vi.fn(), setEnabled: vi.fn(), getIdleSkills: vi.fn(), success: vi.fn(), error: vi.fn(),
  localStateChanged: null as null | (() => void), usageRefreshed: null as null | (() => void),
}));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('react-i18next', () => {
  const t = (key: string, values?: { count?: number }) => values?.count === undefined ? key : `${key}:${values.count}`;
  return { useTranslation: () => ({ t, i18n: { language: 'en', resolvedLanguage: 'en' } }) };
});
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'owner-a' }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: mocks.success, error: mocks.error, warning: vi.fn(), dismiss: vi.fn() } }));

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { refresh, reset, setSkillhubDataOwner, bootstrapSkillhub } from '../../hooks/useSkillhub';
import { IdleSkillsReminder } from '../IdleSkillsReminder';

const names = ['photo-notes', 'recipe-helper', 'weekly-report'];
let enabled: Map<string, boolean>;
const pathOf = (name: string) => `/sample/skills/${name}`;
const result = (idle: string[], status: IdleSkillsResult['status'] = 'ready') => ({
  status, windowDays: 30,
  skills: idle.map((name) => ({ id: name, absolutePath: pathOf(name), lastUsedAt: name === 'photo-notes' ? Date.UTC(2026, 8, 3, 12) : null })),
}) as IdleSkillsResult;
const notice = (count: number) => screen.findByText(`skillhub.idle.notice:${count}`);
const openDialog = async (count: number) => {
  await notice(count);
  fireEvent.click(screen.getByRole('button', { name: 'skillhub.idle.review' }));
  return screen.findByRole('dialog');
};
const settle = () => act(async () => { await refresh(); });

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  enabled = new Map(names.map((name) => [name, true]));
  mocks.scan.mockImplementation(async () => ({
    success: true, sources: [], learnSkillEnabled: true,
    skills: names.map((name) => ({
      id: name, name, kind: 'skill', scope: 'global', absolutePath: pathOf(name), cindyEnabled: enabled.get(name), linkedEngines: [],
    })),
  }));
  mocks.setEnabled.mockImplementation(async (input: { skillId: string; enabled: boolean }) => {
    enabled.set(input.skillId, input.enabled);
    mocks.localStateChanged?.();
    return { cindyEnabled: input.enabled };
  });
  mocks.getIdleSkills.mockImplementation(async () => result(['recipe-helper', 'photo-notes'].filter((name) => enabled.get(name))));
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    onAuthStateChange: () => () => {},
    skillhub: {
      scan: mocks.scan, setEnabled: mocks.setEnabled, getIdleSkills: mocks.getIdleSkills,
      onLocalStateChanged: (listener: () => void) => { mocks.localStateChanged = listener; return () => {}; },
      onUsageAnalyticsRefreshed: (listener: () => void) => { mocks.usageRefreshed = listener; return () => {}; },
    },
  } });
  reset();
  setDataOwnerGeneration('owner-a', 1);
  setSkillhubDataOwner('owner-a');
  bootstrapSkillhub();
});
afterEach(cleanup);

describe('IdleSkillsReminder', () => {
  it.each([
    ['there are no idle Skills', async () => result([])],
    ['statistics are not ready', async () => result([], 'unavailable')],
    ['the check fails', async () => { throw new Error('unavailable'); }],
  ])('shows nothing when %s', async (_label, answer) => {
    mocks.getIdleSkills.mockImplementation(answer);
    const { container } = render(<IdleSkillsReminder active />);
    await settle();
    expect(mocks.getIdleSkills).toHaveBeenCalled();
    expect(container.innerHTML).toBe('');
  });

  it('does not check while the page is inactive', async () => {
    render(<IdleSkillsReminder active={false} />);
    await settle();
    expect(mocks.getIdleSkills).not.toHaveBeenCalled();
  });

  it('checks again when pending statistics finish', async () => {
    mocks.getIdleSkills.mockResolvedValue(result([], 'pending'));
    render(<IdleSkillsReminder active />);
    await settle();
    expect(screen.queryByRole('status')).toBeNull();
    mocks.getIdleSkills.mockResolvedValue(result(['recipe-helper']));
    act(() => mocks.usageRefreshed!());
    await notice(1);
  });

  it('lists last use with nothing selected and turns off only what the user picks', async () => {
    render(<IdleSkillsReminder active />);
    const dialog = await openDialog(2);
    const boxes = within(dialog).getAllByRole('checkbox') as HTMLInputElement[];
    expect(boxes.every((box) => !box.checked)).toBe(true);
    expect((within(dialog).getByRole('button', { name: 'skillhub.idle.disable' }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(dialog).getByText('skillhub.idle.lastUsed')).toBeTruthy();
    expect(within(dialog).getByText('skillhub.idle.noRecord')).toBeTruthy();
    expect(within(dialog).queryByText('weekly-report')).toBeNull();

    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'photo-notes' }));
    expect(mocks.setEnabled).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'skillhub.idle.disableSelected:1' }));
    await waitFor(() => expect(mocks.success).toHaveBeenCalled());
    expect(mocks.setEnabled.mock.calls).toEqual([[{ absolutePath: pathOf('photo-notes'), skillId: 'photo-notes', enabled: false }]]);
    await notice(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('turns off all selected Skills with one rescan and can undo', async () => {
    render(<IdleSkillsReminder active />);
    const dialog = await openDialog(2);
    mocks.scan.mockClear();
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'skillhub.idle.selectAll' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'skillhub.idle.disableSelected:2' }));
    await waitFor(() => expect(mocks.success).toHaveBeenCalledWith('skillhub.idle.disabled:2', expect.anything()));
    expect([...enabled]).toEqual([['photo-notes', false], ['recipe-helper', false], ['weekly-report', true]]);
    expect(mocks.scan).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());

    const { action } = mocks.success.mock.calls[0]![1] as ToastOptions;
    await act(async () => { action!.onClick(); });
    await waitFor(() => expect([...enabled.values()]).toEqual([true, true, true]));
    await notice(2);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('reports a Skill that could not be turned off and keeps it listed', async () => {
    render(<IdleSkillsReminder active />);
    const dialog = await openDialog(2);
    mocks.setEnabled.mockRejectedValueOnce(new Error('denied'));
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'skillhub.idle.selectAll' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'skillhub.idle.disableSelected:2' }));
    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith('skillhub.idle.disableFailed:1'));
    expect(mocks.success).toHaveBeenCalledWith('skillhub.idle.disabled:1', expect.anything());
    await notice(1);
  });

  it('stays dismissed after the page is opened again', async () => {
    const view = render(<IdleSkillsReminder active />);
    await notice(2);
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.idle.dismiss' }));
    expect(screen.queryByRole('status')).toBeNull();
    expect(mocks.setEnabled).not.toHaveBeenCalled();
    view.unmount();
    mocks.getIdleSkills.mockClear();
    render(<IdleSkillsReminder active />);
    await settle();
    expect(mocks.getIdleSkills).toHaveBeenCalled();
    expect(screen.queryByRole('status')).toBeNull();
  });
});
