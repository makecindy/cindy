// @vitest-environment jsdom
import { useRef, useState, type ReactNode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import {
  assignBuddyToSet,
  BUDDY_SET_MEMBER_LIMIT,
  createBuddySet,
  emptyBuddySets,
  partitionBuddyRoster,
  setBuddySetCollapsed,
  type BuddySetsState,
} from '@cindy/maker-shared/buddy-sets';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { index?: number }) => options?.index ? `${key} ${options.index}` : key,
    i18n: { resolvedLanguage: 'en' },
  }),
}));
vi.mock('lucide-react', () => ({
  ChevronDown: () => null, ChevronRight: () => null, Pencil: () => null,
  Plus: () => null, Trash2: () => null, Users: () => null,
}));
vi.mock('@/components/ui/tooltip', () => ({ Tip: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('@/features/cc-agent/sidebar/SectionCollapse', () => ({ SectionCollapse: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('@/components/ui/dropdown-menu', async () => {
  const { createContext, useContext, useState } = await import('react');
  const SubMenuContext = createContext({ open: false, toggle: () => {} });
  return {
    DropdownMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    DropdownMenuSub: ({ children }: { children: ReactNode }) => {
      const [open, setOpen] = useState(false);
      return <SubMenuContext.Provider value={{ open, toggle: () => setOpen((value) => !value) }}>{children}</SubMenuContext.Provider>;
    },
    DropdownMenuSubTrigger: ({ children }: { children: ReactNode }) => {
      const { toggle } = useContext(SubMenuContext);
      return <button type="button" onClick={toggle}>{children}</button>;
    },
    DropdownMenuSubContent: ({ children }: { children: ReactNode }) => useContext(SubMenuContext).open ? <div>{children}</div> : null,
    DropdownMenuCheckboxItem: ({ checked, disabled, onCheckedChange, textValue, children, ...props }: any) => (
      <button type="button" role="menuitemcheckbox" aria-checked={checked} aria-label={props['aria-label']} data-text-value={textValue}
        disabled={disabled} onClick={() => onCheckedChange(!checked)}>{children}</button>
    ),
    DropdownMenuItem: ({ children, onSelect, disabled }: any) => (
      <button type="button" role="menuitem" disabled={disabled} onClick={onSelect}>{children}</button>
    ),
    DropdownMenuSeparator: () => <hr />,
  };
});

import { BuddySetGroups, BuddySetNameDialog, createBuddySetRosterMapper, labelBuddySetCandidates, type BuddySetChatEntry } from '../BuddySetGroups';
import { parseRemoteBots } from '../remoteBotRoster';

const toggleMemberMenu = () => fireEvent.click(screen.getByRole('button', { name: 'bots.buddySets.addBuddy' }));
const toBuddySetRosterItem = createBuddySetRosterMapper(new Set());

it('does not label members while the submenu is closed and reads current names when open', () => {
  const state = createBuddySet(emptyBuddySets(), 'set-1', 'Trio');
  const candidatesNamed = (name: string) => [toBuddySetRosterItem<BuddySetChatEntry>({
    kind: 'bot', bot: { id: 'buddy-a', name },
  })];
  const initial = vi.fn(() => candidatesNamed('Mimi'));
  const renamed = vi.fn(() => candidatesNamed('Nori'));
  const renderGroups = (getCandidates: typeof initial) => <BuddySetGroups
    groups={[{ set: state.sets[0]!, rows: [] }]}
    getCandidates={getCandidates}
    buddySets={state}
    renderEntry={() => null}
    onChange={() => {}}
    onNewSet={() => {}}
    onFocusFallback={() => {}}
    onRename={() => {}}
  />;
  const { rerender } = render(renderGroups(initial));
  rerender(renderGroups(renamed));
  expect(initial).not.toHaveBeenCalled();
  expect(renamed).not.toHaveBeenCalled();

  toggleMemberMenu();
  expect(screen.getByRole('menuitemcheckbox', { name: 'Nori' })).toBeTruthy();
  rerender(renderGroups(initial));
  expect(screen.getByRole('menuitemcheckbox', { name: 'Mimi' })).toBeTruthy();

  toggleMemberMenu();
  renamed.mockClear();
  rerender(renderGroups(renamed));
  expect(renamed).not.toHaveBeenCalled();
});

it('exposes buddy-set membership through controlled checkbox menu items', () => {
  let state: BuddySetsState = createBuddySet(emptyBuddySets(), 'set-1', 'Trio');
  state = assignBuddyToSet(state, 'buddy-a', 'set-1');
  const buddyA = toBuddySetRosterItem({ kind: 'bot', bot: { id: 'buddy-a', name: 'Mimi' } });
  const buddyB = toBuddySetRosterItem({ kind: 'bot', bot: { id: 'buddy-b', name: 'Nori' } });
  const onChange = vi.fn();

  render(<BuddySetGroups
    groups={[{ set: state.sets[0]!, rows: [buddyA] }] as any}
    getCandidates={() => [buddyA, buddyB] as any}
    buddySets={state}
    renderEntry={() => null}
    onChange={onChange}
    onNewSet={() => {}}
    onFocusFallback={() => {}}
    onRename={() => {}}
  />);

  toggleMemberMenu();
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

  const moved = assignBuddyToSet(createBuddySet(emptyBuddySets(), 'set-2', 'New set'), 'buddy-a', 'set-2');
  expect(removeChange(moved)).toBe(moved);
  expect(addChange(moved)).toBe(moved);
});

it.each(['visible', 'unavailable'] as const)('frees a slot in a full set when the removed member is %s', (availability) => {
  const offline = Array.from({ length: BUDDY_SET_MEMBER_LIMIT - 1 }, (_, index) => `offline-${index}`);
  const fullSet = { buddySetId: 'target', name: 'Writers', buddyIds: [...offline, 'current'] };
  const source = { buddySetId: 'source', name: 'Source', buddyIds: ['incoming'] };
  const state: BuddySetsState = { version: 1, sets: [fullSet, source] };
  const candidates = [toBuddySetRosterItem({ kind: 'bot', bot: { id: 'incoming', name: 'Incoming' } })];
  if (availability === 'visible') {
    candidates.push(toBuddySetRosterItem({ kind: 'bot', bot: { id: 'current', name: 'Current' } }));
  }
  const onChange = vi.fn();
  const groups = (next: BuddySetsState) => <BuddySetGroups
    groups={[{ set: next.sets[0]!, rows: [] }]}
    getCandidates={() => candidates}
    buddySets={next}
    renderEntry={() => null}
    onChange={onChange}
    onNewSet={() => {}}
    onFocusFallback={() => {}}
    onRename={() => {}}
  />;
  const { rerender } = render(groups(state));

  toggleMemberMenu();
  const add = screen.getByRole<HTMLButtonElement>('menuitemcheckbox', { name: 'Incoming' });
  const remove = screen.getByRole<HTMLButtonElement>('menuitemcheckbox', {
    name: availability === 'visible' ? 'Current' : `bots.buddySets.unavailableMember ${BUDDY_SET_MEMBER_LIMIT}`,
  });
  expect(add.disabled).toBe(true);
  expect(remove.disabled).toBe(false);
  expect(remove.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(add);
  expect(onChange).not.toHaveBeenCalled();

  fireEvent.click(remove);
  const afterRemoval = onChange.mock.calls[0]![0](state) as BuddySetsState;
  expect(afterRemoval.sets).toEqual([{ ...fullSet, buddyIds: offline }, source]);
  rerender(groups(afterRemoval));
  const replacement = screen.getByRole<HTMLButtonElement>('menuitemcheckbox', { name: 'Incoming' });
  expect(replacement.disabled).toBe(false);
  fireEvent.click(replacement);
  expect(onChange.mock.calls[1]![0](afterRemoval).sets).toEqual([
    { ...fullSet, buddyIds: [...offline, 'incoming'] }, { ...source, buddyIds: [] },
  ]);
});

it('distinguishes members on the same computer and preserves sidebar ordinals for local buddies', () => {
  const state = createBuddySet(emptyBuddySets(), 'set-1', 'Trio');
  const older = { id: 'local-older', name: 'Ｍｉｍｉ', createdAt: 2 };
  const newer = { id: 'local-newer', name: 'Mimi', createdAt: 3 };
  const hidden = { id: 'local-hidden', name: 'Mimi', createdAt: 1 };
  const deviceLabel = vi.fn((device: { deviceId: string; name: string }) => device.name);
  const remoteOnMac = parseRemoteBots({
    collectionId: 'teammates',
    items: ['buddy-z', 'buddy-a'].map((id) => ({
      ref: { collectionId: 'teammates', kind: 'bot', id },
      display: { title: 'Mimi' },
    })),
  }, 'mac-a', 'Mac');
  const entries: BuddySetChatEntry[] = [
    { kind: 'bot', bot: newer },
    { kind: 'bot', bot: older },
    ...remoteOnMac.map((bot) => ({ kind: 'bot' as const, bot })),
    { kind: 'bot', bot: { id: 'buddy-b', name: 'Mimi', deviceId: 'mac-b', deviceName: 'Studio' } },
    { kind: 'bot', bot: { id: 'buddy-c', name: 'Nori', deviceId: 'mac-b', deviceName: 'Studio' } },
  ];
  const candidates = labelBuddySetCandidates(entries.map(toBuddySetRosterItem), [newer, hidden, older], deviceLabel);
  const onChange = vi.fn<(change: (current: BuddySetsState) => BuddySetsState) => void>();

  render(<BuddySetGroups
    groups={[{ set: state.sets[0]!, rows: [] }]}
    getCandidates={() => candidates}
    buddySets={state}
    renderEntry={() => null}
    onChange={onChange}
    onNewSet={() => {}}
    onFocusFallback={() => {}}
    onRename={() => {}}
  />);

  toggleMemberMenu();
  const rows = screen.getAllByRole('menuitemcheckbox');
  const labels = ['Mimi · 3', 'Ｍｉｍｉ · 2', 'Mimi · 2 · Mac', 'Mimi · 1 · Mac', 'Mimi · Studio', 'Nori'];
  expect(rows.map((row) => row.getAttribute('aria-label'))).toEqual(labels);
  expect(rows.map((row) => row.getAttribute('data-text-value'))).toEqual(labels);
  expect(rows.map((row) => row.textContent)).toEqual(['Mimi · 3', 'Ｍｉｍｉ · 2', 'Mimi · 2Mac', 'Mimi · 1Mac', 'MimiStudio', 'Nori']);
  expect(deviceLabel).toHaveBeenCalledTimes(3);
  expect(deviceLabel).toHaveBeenCalledWith({ deviceId: 'mac-a', name: 'Mac' });
  expect(deviceLabel).toHaveBeenCalledWith({ deviceId: 'mac-b', name: 'Studio' });
  fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Mimi · 1 · Mac' }));
  expect(onChange.mock.calls[0]?.[0](state).sets[0]?.buddyIds).toEqual(['mac-a:buddy-a']);
});

it.each([
  { rowId: 'cindy-default', bot: { id: 'cindy-default', name: 'Cindy' } },
  { rowId: 'mac-a:cindy-peer', bot: { id: 'cindy-peer', name: 'Cindy', templateId: 'cindy', deviceId: 'mac-a' } },
])('keeps built-in Cindy $rowId outside sets and only lets its stale membership be removed', ({ rowId, bot }) => {
  const state = setBuddySetCollapsed(
    assignBuddyToSet(createBuddySet(emptyBuddySets(), 'set-1', 'Trio'), rowId, 'set-1'),
    'set-1',
    true,
  );
  const entries: BuddySetChatEntry[] = [
    { kind: 'bot', bot },
    { kind: 'bot', bot: { id: 'custom-cindy', name: 'Cindy' } },
  ];
  const candidates = entries.map(toBuddySetRosterItem);
  const { groups, flat } = partitionBuddyRoster(candidates, state);
  expect(flat.map((row) => row.id)).toEqual([rowId, 'custom-cindy']);
  expect(groups[0]?.rows).toEqual([]);

  const onChange = vi.fn<(change: (current: BuddySetsState) => BuddySetsState) => void>();
  const renderGroups = (next: BuddySetsState) => <BuddySetGroups
    groups={partitionBuddyRoster(candidates, next).groups}
    getCandidates={() => candidates}
    buddySets={next}
    renderEntry={() => null}
    onChange={onChange}
    onNewSet={() => {}}
    onFocusFallback={() => {}}
    onRename={() => {}}
  />;
  const view = render(renderGroups(state));

  toggleMemberMenu();
  const customCindy = screen.getByRole('menuitemcheckbox', { name: 'Cindy' });
  const unavailable = screen.getByRole('menuitemcheckbox', { name: 'bots.buddySets.unavailableMember 1' });
  expect(screen.getAllByRole('menuitemcheckbox')).toEqual([unavailable, customCindy]);
  expect(unavailable.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(unavailable);
  const cleaned = onChange.mock.calls[0]![0](state);
  expect(cleaned.sets[0]?.buddyIds).toEqual([]);
  view.rerender(renderGroups(cleaned));

  const addable = screen.getByRole('menuitemcheckbox', { name: 'Cindy' });
  expect(screen.getAllByRole('menuitemcheckbox')).toEqual([addable]);
  fireEvent.click(addable);
  expect(onChange.mock.calls[1]![0](cleaned).sets[0]?.buddyIds).toEqual(['custom-cindy']);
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

it('uses the standard modal layers for the naming dialog', () => {
  render(<BuddySetNameDialog open initialName="" onOpenChange={vi.fn()} onSubmit={vi.fn()} />);
  const scrim = document.body.querySelector('.modal-scrim');
  const dialog = screen.getByRole('dialog');
  expect(scrim?.classList.contains('z-modal')).toBe(true);
  expect(dialog.classList.contains('z-modal-raised')).toBe(true);
});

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
