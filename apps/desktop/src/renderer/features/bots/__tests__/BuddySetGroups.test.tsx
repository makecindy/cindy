// @vitest-environment jsdom
import { useRef, useState, type ReactNode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import {
  assignBuddyToSet,
  createBuddySet,
  emptyBuddySets,
  type BuddySetsState,
} from '@cindy/maker-shared/buddy-sets';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { resolvedLanguage: 'en' } }) }));
vi.mock('lucide-react', () => ({
  ChevronDown: () => null, ChevronRight: () => null, Pencil: () => null,
  Plus: () => null, Trash2: () => null, Users: () => null,
}));
vi.mock('@/components/ui/tooltip', () => ({ Tip: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('@/features/cc-agent/sidebar/SectionCollapse', () => ({ SectionCollapse: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuSub: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuSubTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuSubContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuCheckboxItem: ({ checked, onCheckedChange, textValue, children, ...props }: any) => (
    <button type="button" role="menuitemcheckbox" aria-checked={checked} aria-label={props['aria-label']} data-text-value={textValue}
      onClick={() => onCheckedChange(!checked)}>{children}</button>
  ),
  DropdownMenuItem: ({ children, onSelect, disabled }: any) => (
    <button type="button" role="menuitem" disabled={disabled} onClick={onSelect}>{children}</button>
  ),
  DropdownMenuSeparator: () => <hr />,
}));

import { BuddySetGroups, BuddySetNameDialog, labelAmbiguousBuddySetCandidates, toBuddySetRosterItem } from '../BuddySetGroups';

it('exposes buddy-set membership through controlled checkbox menu items', () => {
  let state: BuddySetsState = createBuddySet(emptyBuddySets(), 'set-1', 'Trio');
  state = assignBuddyToSet(state, 'buddy-a', 'set-1');
  const buddyA = toBuddySetRosterItem({ kind: 'bot', bot: { id: 'buddy-a', name: 'Mimi' } });
  const buddyB = toBuddySetRosterItem({ kind: 'bot', bot: { id: 'buddy-b', name: 'Nori' } });
  const onChange = vi.fn();

  render(<BuddySetGroups
    groups={[{ set: state.sets[0]!, rows: [buddyA] }] as any}
    candidates={[buddyA, buddyB] as any}
    buddySets={state}
    renderEntry={() => null}
    onChange={onChange}
    onNewSet={() => {}}
    onRename={() => {}}
  />);

  const rows = screen.getAllByRole('menuitemcheckbox');
  expect(rows).toHaveLength(2);
  expect(rows[0]!.getAttribute('aria-checked')).toBe('true');
  expect(rows[0]!.getAttribute('data-text-value')).toBe('Mimi');
  expect(rows[1]!.getAttribute('aria-checked')).toBe('false');
  expect(rows[1]!.getAttribute('data-text-value')).toBe('Nori');
  expect(screen.queryByText('✓')).toBeNull();

  fireEvent.click(rows[0]!);
  const removeChange = onChange.mock.calls[0]![0] as (current: BuddySetsState) => BuddySetsState;
  expect(removeChange(state).sets[0]?.buddyIds).toEqual([]);

  fireEvent.click(rows[1]!);
  const addChange = onChange.mock.calls[1]![0] as (current: BuddySetsState) => BuddySetsState;
  expect(addChange(state).sets[0]?.buddyIds).toEqual(['buddy-a', 'buddy-b']);
});

it('keeps same-name device buddies distinguishable in the member picker', () => {
  const state = createBuddySet(emptyBuddySets(), 'set-1', 'Trio');
  const buddyA = { ...toBuddySetRosterItem({ kind: 'bot', bot: { id: 'buddy-a', name: 'Mimi', deviceId: 'mac-a', deviceName: 'Mac' } }), device: 'Mac' } as any;
  const buddyB = { ...toBuddySetRosterItem({ kind: 'bot', bot: { id: 'buddy-b', name: 'Mimi', deviceId: 'mac-b', deviceName: 'Studio' } }), device: 'Studio' } as any;
  const buddyC = toBuddySetRosterItem({ kind: 'bot', bot: { id: 'buddy-c', name: 'Nori', deviceId: 'mac-b', deviceName: 'Studio' } }) as any;

  render(<BuddySetGroups
    groups={[{ set: state.sets[0]!, rows: [buddyA] }] as any}
    candidates={[buddyA, buddyB, buddyC] as any}
    buddySets={state}
    renderEntry={() => null}
    onChange={() => {}}
    onNewSet={() => {}}
    onRename={() => {}}
  />);

  const rows = screen.getAllByRole('menuitemcheckbox');
  expect(rows[0]!.getAttribute('aria-label')).toBe('Mimi · Mac');
  expect(rows[0]!.getAttribute('data-text-value')).toBe('Mimi · Mac');
  expect(rows[1]!.getAttribute('aria-label')).toBe('Mimi · Studio');
  expect(rows[1]!.getAttribute('data-text-value')).toBe('Mimi · Studio');
  expect(screen.getByText('Mac')).not.toBeNull();
  expect(screen.getByText('Studio')).not.toBeNull();
  expect(rows[2]!.getAttribute('aria-label')).toBe('Nori');
  expect(rows[2]!.getAttribute('data-text-value')).toBe('Nori');
  expect(rows[2]!.textContent).not.toContain('Studio');
});

it('labels only ambiguous device-level buddy candidates', () => {
  const baseA = toBuddySetRosterItem({ kind: 'bot', bot: { id: 'buddy-a', name: 'Mimi', deviceId: 'mac-a', deviceName: 'Mac' } });
  const baseB = toBuddySetRosterItem({ kind: 'bot', bot: { id: 'buddy-b', name: 'Mimi', deviceId: 'mac-b', deviceName: 'Studio' } });
  const baseLocal = toBuddySetRosterItem({ kind: 'bot', bot: { id: 'buddy-local', name: 'Mimi' } });
  const baseUnique = toBuddySetRosterItem({ kind: 'bot', bot: { id: 'buddy-c', name: 'Nori', deviceId: 'mac-b', deviceName: 'Studio' } });
  const deviceLabel = vi.fn((device: { deviceId: string; name: string }) => device.name);

  const candidates = labelAmbiguousBuddySetCandidates([baseA, baseB, baseLocal, baseUnique], deviceLabel);
  expect(candidates.map((item) => item.device)).toEqual(['Mac', 'Studio', undefined, undefined]);
  expect(deviceLabel).toHaveBeenCalledTimes(2);
  expect(deviceLabel).toHaveBeenCalledWith({ deviceId: 'mac-a', name: 'Mac' });
  expect(deviceLabel).toHaveBeenCalledWith({ deviceId: 'mac-b', name: 'Studio' });
});

function NameDialogHarness({ initialName = '' }: { initialName?: string }) {
  const [open, setOpen] = useState(false);
  const openerRef = useRef<HTMLButtonElement | null>(null);
  return <>
    <button ref={openerRef} type="button" onClick={() => setOpen(true)}>opener</button>
    <BuddySetNameDialog
      open={open}
      initialName={initialName}
      onOpenChange={setOpen}
      onSubmit={() => setOpen(false)}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        openerRef.current?.focus({ preventScroll: true });
      }}
    />
  </>;
}

it.each([
  { label: 'isComposing', isComposing: true },
  { label: 'keyCode 229', keyCode: 229 },
])('keeps the naming draft while Escape only cancels IME composition ($label)', async (flags) => {
  const { label: _, ...keyFlags } = flags;
  const view = render(<NameDialogHarness />);
  const opener = screen.getByRole('button', { name: 'opener' });
  opener.focus();
  fireEvent.click(opener);
  const dialog = await screen.findByRole('dialog');
  const input = screen.getByRole('textbox', { name: /bots\.buddySets\.nameLabel/ }) as HTMLInputElement;
  fireEvent.change(input, { target: { value: 'Writers' } });

  fireEvent.keyDown(dialog, { key: 'Escape', ...keyFlags });
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(input.value).toBe('Writers');

  fireEvent.keyDown(dialog, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  view.unmount();
});

it('shows the set cap without resetting the draft and allows saving when space opens', () => {
  const onSubmit = vi.fn();
  const onOpenChange = vi.fn();
  const view = render(<BuddySetNameDialog open initialName="" onOpenChange={onOpenChange} onSubmit={onSubmit} />);
  const input = screen.getByRole('textbox', { name: /bots\.buddySets\.nameLabel/ }) as HTMLInputElement;
  const submit = screen.getByRole('button', { name: /bots\.buddySets\.createAction/ }) as HTMLButtonElement;
  fireEvent.change(input, { target: { value: 'Writers' } });

  view.rerender(<BuddySetNameDialog open initialName="" atLimit onOpenChange={onOpenChange} onSubmit={onSubmit} />);
  expect(screen.getByTestId('buddy-set-name-error').textContent).toBe('bots.buddySets.limitReached');
  expect(input.value).toBe('Writers');
  expect(submit.disabled).toBe(true);
  fireEvent.submit(input.closest('form')!);
  expect(onSubmit).not.toHaveBeenCalled();

  view.rerender(<BuddySetNameDialog open initialName="" onOpenChange={onOpenChange} onSubmit={onSubmit} />);
  expect(screen.queryByTestId('buddy-set-name-error')).toBeNull();
  fireEvent.click(submit);
  expect(onSubmit).toHaveBeenCalledWith('Writers');
});

it.each(['create', 'rename'] as const)('restores focus to the opener after every %s close path', async (kind) => {
  for (const mode of ['cancel', 'escape', 'submit'] as const) {
    const view = render(<NameDialogHarness initialName={kind === 'rename' ? 'Trio' : ''} />);
    const opener = screen.getByRole('button', { name: 'opener' });
    opener.focus();
    fireEvent.click(opener);
    await screen.findByRole('dialog');
    const input = screen.getByRole('textbox', { name: /bots\.buddySets\.nameLabel/ });
    fireEvent.change(input, { target: { value: 'Writers' } });

    if (mode === 'cancel') {
      fireEvent.click(screen.getByRole('button', { name: /bots\.buddySets\.cancel/ }));
    } else if (mode === 'escape') {
      await act(async () => { fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' }); });
    } else {
      fireEvent.click(screen.getByRole('button', {
        name: kind === 'rename' ? /bots\.buddySets\.saveAction/ : /bots\.buddySets\.createAction/,
      }));
    }
    await waitFor(() => expect(document.activeElement).toBe(opener));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    view.unmount();
  }
});
