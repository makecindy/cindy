/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PluginPublisherConfirmPayload } from '../../../../shared/pluginPublisher';
import { audienceOf, audienceOverLimit, draftOf } from '@cindy/plugin-protocol/audience-draft';
import { PluginPublisherConfirmHost } from '../PluginPublisherConfirmHost';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { kind?: string; count?: number; max?: number }) => options?.kind
      ? `${key} ${options.kind} ${options.count}/${options.max}`
      : key,
    i18n: { language: 'en' },
  }),
}));
vi.mock('@/contexts/dataOwnerGeneration', () => ({
  isDataOwnerPushStampCurrent: (stamp: { dataOwnerId: string }) => stamp.dataOwnerId === 'owner-a',
}));

const audience = 'settings.ghosts.audience';
let push: ((request: unknown) => void) | null = null;
const resolveConfirm = vi.fn(async () => ({ handled: true }));

beforeEach(() => {
  push = null;
  resolveConfirm.mockClear();
  Object.assign(window, {
    electronAPI: {
      pluginPublisher: {
        onConfirm: (callback: (request: unknown) => void) => {
          push = callback;
          return () => { push = null; };
        },
        resolveConfirm,
      },
      pluginAuthor: {
        departments: vi.fn(async () => [
          { id: 'd-tech', name: '技术部', parentId: null, sortOrder: 1 },
          { id: 'd-fe', name: '前端组', parentId: 'd-tech', sortOrder: 1 },
        ]),
        departmentMembers: vi.fn(async () => ({
          members: [{ membershipId: 'm-zx', displayName: '张晓', email: 'zx@acme.com', active: true }], total: 1,
        })),
        searchColleagues: vi.fn(async () => []),
        lookupColleagues: vi.fn(),
      },
      onAuthStateChange: () => () => undefined,
    },
  });
});
afterEach(cleanup);

function request(audienceContext: PluginPublisherConfirmPayload['audience'], requestId = 'request-1'): PluginPublisherConfirmPayload {
  return {
    requestId,
    ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
    facts: { orgSlug: 'acme', orgName: 'Acme', ghostId: 'meeting-notes', name: 'Meeting Notes', version: '1.0.0', sizeBytes: 2048 },
    audience: audienceContext,
  };
}

function deliver(payload: PluginPublisherConfirmPayload) {
  act(() => push?.(payload));
  return screen.getByRole('dialog');
}

describe('PluginPublisherConfirmHost', () => {
  it('shows a prefilled standalone visibility editor and returns the user selection only on save', async () => {
    render(<PluginPublisherConfirmHost />);
    const initial = { type: 'matchAny' as const, emails: ['user@example.test'] };
    const payload = request({ kind: 'editable', isNew: false, current: { type: 'all' }, initial, members: [], unresolved: [] });
    const dialog = deliver({ ...payload, facts: { kind: 'visibility', ghostId: 'demo', orgName: 'Acme', orgSlug: 'acme' } });
    expect(within(dialog).getByText('user@example.test')).toBeTruthy();
    expect(within(dialog).queryByText('settings.ghosts.publish.confirm')).toBeNull();
    expect(resolveConfirm).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('radio', { name: audience + '.all' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.ghosts.contribution.team.save' }));
    await waitFor(() => expect(resolveConfirm).toHaveBeenCalledExactlyOnceWith('request-1', true, { type: 'all' }));
  });

  describe('发布确认框弹出时不默认选中按钮', () => {
    const newPlugin: PluginPublisherConfirmPayload['audience'] = {
      kind: 'editable', isNew: true, current: { type: 'all' }, initial: { type: 'all' }, members: [], unresolved: [],
    };
    const departmentPlugin: PluginPublisherConfirmPayload['audience'] = {
      kind: 'editable', isNew: false, current: { type: 'matchAny', departmentIds: ['d-tech'] },
      initial: { type: 'matchAny', departmentIds: ['d-tech'] }, members: [], unresolved: [],
    };

    async function deliverWhileTyping(audienceContext: PluginPublisherConfirmPayload['audience']) {
      const user = userEvent.setup();
      render(<><textarea aria-label="composer" /><PluginPublisherConfirmHost /></>);
      const composer = screen.getByRole('textbox', { name: 'composer' });
      await user.click(composer);
      await user.keyboard('ni');
      const dialog = deliver(request(audienceContext));
      return { user, dialog };
    }

    it.each([
      ['新插件按空格', newPlugin, ' '],
      ['新插件按回车', newPlugin, '{Enter}'],
      ['限定部门的插件按空格', departmentPlugin, ' '],
      ['限定部门的插件按回车', departmentPlugin, '{Enter}'],
      ['沿用原范围的插件按回车', { kind: 'locked' }, '{Enter}'],
      ['不按键', newPlugin, ''],
    ] as const)('%s：继续等待选择', async (_name, audienceContext, key) => {
      const { user, dialog } = await deliverWhileTyping(audienceContext as PluginPublisherConfirmPayload['audience']);
      if (key) await user.keyboard(key + key);
      expect(resolveConfirm).not.toHaveBeenCalled();
      expect(screen.getByRole('dialog', { name: 'settings.ghosts.publish.confirmTitle' })).toBe(dialog);
      expect(document.activeElement).toBe(dialog);
    });

    it.each([
      ['settings.ghosts.publish.confirm', true, { type: 'all' }],
      ['settings.ghosts.publish.cancel', false, undefined],
    ] as const)('用 Tab 选中 %s 再按回车仍然有效', async (name, confirmed, chosen) => {
      const { user, dialog } = await deliverWhileTyping(newPlugin);
      const button = within(dialog).getByRole('button', { name });
      for (let step = 0; step < 10 && document.activeElement !== button; step += 1) await user.tab();
      expect(document.activeElement).toBe(button);
      await user.keyboard('{Enter}');
      expect(resolveConfirm).toHaveBeenCalledExactlyOnceWith('request-1', confirmed, chosen);
    });

    it('按 Esc 仍然取消', async () => {
      const { user } = await deliverWhileTyping(newPlugin);
      await user.keyboard('{Escape}');
      expect(resolveConfirm).toHaveBeenCalledExactlyOnceWith('request-1', false, undefined);
    });

    it('排队的下一个确认框也不默认选中按钮', async () => {
      const { user, dialog } = await deliverWhileTyping(newPlugin);
      act(() => push?.(request(newPlugin, 'request-2')));
      await user.click(within(dialog).getByRole('button', { name: 'settings.ghosts.publish.confirm' }));
      await waitFor(() => expect(screen.getByRole('dialog')).not.toBe(dialog));
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(document.activeElement).toBe(screen.getByRole('dialog'));
      await user.keyboard(' {Enter}');
      expect(resolveConfirm).toHaveBeenCalledExactlyOnceWith('request-1', true, { type: 'all' });
    });
  });

  it('dismisses the matching dialog when a phone has already answered', () => {
    render(<PluginPublisherConfirmHost />);
    deliver(request({ kind: 'locked' }));
    act(() => push?.({ dismissed: 'other' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    act(() => push?.({ dismissed: 'request-1' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(resolveConfirm).not.toHaveBeenCalled();
  });

  it('preselects what the user asked for and marks names it could not match', async () => {
    render(<PluginPublisherConfirmHost />);
    const dialog = deliver(request({
      kind: 'editable', isNew: true, current: { type: 'all' },
      initial: { type: 'matchAny', departmentIds: ['d-tech'], membershipIds: ['m-wang', 'm-zhao'] },
      members: [
        { membershipId: 'm-wang', displayName: '王一鸣', email: 'wang@acme.com' },
        { membershipId: 'm-zhao', displayName: '赵晴', email: 'zhao@acme.com', department: { id: 'd-fin', name: '财务部' } },
      ],
      unresolved: [{ kind: 'member', text: '赵六', reason: 'not_found' }, { kind: 'member', text: '李安', reason: 'ambiguous' }],
    }));
    expect(within(dialog).getByText('· wang@acme.com')).toBeTruthy();
    expect(within(dialog).getByText('· 财务部')).toBeTruthy();
    expect(within(dialog).queryByText('· zhao@acme.com')).toBeNull();
    expect((within(dialog).getByRole('radio', { name: `${audience}.specified` }) as HTMLInputElement).checked).toBe(true);
    expect(await within(dialog).findByText('技术部')).toBeTruthy();
    expect(within(dialog).getByText('赵六').nextSibling?.textContent).toBe(`${audience}.notFound`);
    expect(within(dialog).getByText('李安').nextSibling?.textContent).toBe(`${audience}.ambiguous`);

    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.ghosts.publish.confirm' }));
    await waitFor(() => expect(resolveConfirm).toHaveBeenCalledWith('request-1', true, {
      type: 'matchAny', departmentIds: ['d-tech'], membershipIds: ['m-wang', 'm-zhao'],
    }));
  });

  it('names the parent department of a nested department and the department of a member', async () => {
    render(<PluginPublisherConfirmHost />);
    const dialog = deliver(request({
      kind: 'editable', isNew: true, current: { type: 'all' },
      initial: { type: 'matchAny', departmentIds: ['d-tech', 'd-fe'], membershipIds: ['m-zhao'] },
      members: [{ membershipId: 'm-zhao', displayName: '赵晴', email: 'zhao@acme.com', department: { id: 'd-fin', name: '财务部' } }],
      unresolved: [],
    }));
    const chips = await within(dialog).findByRole('list', { name: `${audience}.selectedLabel` });
    await waitFor(() => expect(within(chips).getByText('前端组')).toBeTruthy());
    expect(within(chips).getByText('前端组').closest('li')?.textContent).toContain('· 技术部');
    expect(within(chips).getByText('技术部').closest('li')?.textContent).not.toContain('·');

    fireEvent.click(within(dialog).getByRole('button', { name: new RegExp(`${audience}.add`) }));
    const picker = await screen.findByRole('dialog', { name: `${audience}.picker.title` });
    const pickedDepartments = within(picker).getAllByRole('list', { name: `${audience}.picker.departments` }).at(-1)!;
    expect(within(pickedDepartments).getAllByRole('listitem').map((row) => row.textContent)).toEqual(['技术部', '前端组技术部']);
    const pickedMembers = within(picker).getByRole('list', { name: `${audience}.picker.members` });
    expect(pickedMembers.textContent).toContain('财务部');
    expect(pickedMembers.textContent).not.toContain('zhao@acme.com');
  });

  it('opens the picker for a new specified audience, reverts on cancel, and requires at least one item', async () => {
    render(<PluginPublisherConfirmHost />);
    let dialog = deliver(request({
      kind: 'editable', isNew: true, current: { type: 'all' }, initial: { type: 'all' }, members: [], unresolved: [],
    }));
    const publish = within(dialog).getByRole('button', { name: 'settings.ghosts.publish.confirm' });
    expect((within(dialog).getByRole('radio', { name: `${audience}.all` }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(within(dialog).getByRole('radio', { name: `${audience}.specified` }));
    const picker = await screen.findByRole('dialog', { name: `${audience}.picker.title` });
    expect(within(dialog).queryByText(`${audience}.requireOne`)).toBeNull();
    expect((within(dialog).getByRole('radio', { name: `${audience}.specified`, hidden: true }) as HTMLInputElement).checked).toBe(false);
    fireEvent.click(within(picker).getByRole('button', { name: `${audience}.picker.cancel` }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: `${audience}.picker.title` })).toBeNull());
    expect((within(dialog).getByRole('radio', { name: `${audience}.all` }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(publish);
    await waitFor(() => expect(resolveConfirm).toHaveBeenCalledWith('request-1', true, { type: 'all' }));

    dialog = await waitFor(() => deliver(request({
      kind: 'editable', isNew: false, current: { type: 'matchAny', emails: ['a@acme.com'] },
      initial: { type: 'matchAny', emails: ['a@acme.com'] }, members: [], unresolved: [],
    }, 'request-2')));
    expect(within(dialog).queryByText(`${audience}.requireOne`)).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: `${audience}.picker.remove` }));
    expect(within(dialog).getByText(`${audience}.requireOne`)).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'settings.ghosts.publish.confirm' })).toHaveProperty('disabled', true);
    expect(within(dialog).queryByText(`${audience}.impact`)).toBeNull();
  });

  it('blocks publishing when the audience the user asked for cannot be applied', async () => {
    render(<PluginPublisherConfirmHost />);
    const dialog = deliver(request({ kind: 'blocked', reason: 'locked' }));
    expect(within(dialog).getByRole('alert').textContent).toContain(`${audience}.blockedLocked`);
    expect(within(dialog).getByRole('button', { name: 'settings.ghosts.publish.confirm' })).toHaveProperty('disabled', true);
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.ghosts.publish.cancel' }));
    await waitFor(() => expect(resolveConfirm).toHaveBeenCalledWith('request-1', false, undefined));
  });

  it('explains why a plugin cannot be published and blocks confirming', async () => {
    render(<PluginPublisherConfirmHost />);
    const dialog = deliver(request({ kind: 'denied', reason: 'forbidden' }));
    expect(within(dialog).getByRole('alert').textContent).toContain('settings.ghosts.publish.denied.forbidden');
    expect(within(dialog).queryByRole('radio')).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'settings.ghosts.publish.confirm' })).toHaveProperty('disabled', true);
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.ghosts.publish.cancel' }));
    await waitFor(() => expect(resolveConfirm).toHaveBeenCalledWith('request-1', false, undefined));
  });

  it('keeps the current audience when it may not be edited', async () => {
    render(<PluginPublisherConfirmHost />);
    const dialog = deliver(request({ kind: 'locked' }));
    expect(within(dialog).getByText(`${audience}.keepCurrent`)).toBeTruthy();
    expect(within(dialog).queryByRole('radio')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.ghosts.publish.confirm' }));
    await waitFor(() => expect(resolveConfirm).toHaveBeenCalledWith('request-1', true, undefined));
  });

  it('keeps a current audience with legacy roles read-only and explains where to change it', async () => {
    render(<PluginPublisherConfirmHost />);
    let dialog = deliver(request({ kind: 'locked', reason: 'legacyRoles' }));
    expect(within(dialog).getByText(`${audience}.keepCurrent`)).toBeTruthy();
    expect(within(dialog).getByText(`${audience}.legacyRolesNote`)).toBeTruthy();
    expect(within(dialog).queryByRole('radio')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.ghosts.publish.confirm' }));
    await waitFor(() => expect(resolveConfirm).toHaveBeenCalledWith('request-1', true, undefined));

    dialog = await waitFor(() => deliver(request({ kind: 'blocked', reason: 'legacyRoles' }, 'request-2')));
    expect(within(dialog).getByRole('alert').textContent).toContain(`${audience}.blockedLegacyRoles`);
    expect(within(dialog).getByRole('button', { name: 'settings.ghosts.publish.confirm' })).toHaveProperty('disabled', true);
  });

  it('keeps the email preview local until accepted and publishes the combined selection only on confirmation', async () => {
    render(<PluginPublisherConfirmHost />);
    const dialog = deliver(request({
      kind: 'editable', isNew: false, current: { type: 'matchAny', departmentIds: ['d-tech'] },
      initial: { type: 'matchAny', departmentIds: ['d-tech'], emails: ['old@example.test'] }, members: [], unresolved: [],
    }));
    fireEvent.click(within(dialog).getByRole('button', { name: `${audience}.add` }));
    const button = (name: string) => screen.getByRole('button', { name: `${audience}.picker.${name}` });
    fireEvent.click(button('importEmails'));
    const input = () => screen.getByRole('textbox', { name: `${audience}.picker.pasteEmails` });
    fireEvent.change(input(), { target: { value: 'discard@example.test' } });
    fireEvent.click(button('cancel'));
    fireEvent.click(button('importEmails'));
    expect(input()).toHaveProperty('value', '');
    const list = Array.from({ length: 5000 }, (_, i) => `m${i}@example.test`).join('\n');
    fireEvent.change(input(), { target: { value: list.slice(list.indexOf('\n') + 1) } });
    expect(button('addEmails')).toHaveProperty('disabled', false);
    expect(screen.getByText('m1@example.test')).toBeDefined();
    expect(screen.queryByText('m101@example.test')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: `${audience}.nextPage` }));
    expect(screen.getByText('m101@example.test')).toBeDefined();
    fireEvent.change(input(), { target: { value: list } });
    expect(button('addEmails')).toHaveProperty('disabled', true);
    fireEvent.change(input(), { target: { value: 'OLD@example.test\nNew@example.test\nbroken@' } });
    expect(screen.getByRole('alert').textContent).toContain('broken@');
    fireEvent.click(button('addEmails'));
    fireEvent.click(button('confirm'));
    expect(resolveConfirm).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.ghosts.publish.confirm' }));
    await waitFor(() => expect(resolveConfirm).toHaveBeenCalledWith('request-1', true, {
      type: 'matchAny', departmentIds: ['d-tech'], emails: ['old@example.test', 'new@example.test'],
    }));
  });

  it('picks departments, shows included members and adds an email from the picker', async () => {
    render(<PluginPublisherConfirmHost />);
    const dialog = deliver(request({
      kind: 'editable', isNew: true, current: { type: 'all' }, initial: { type: 'all' }, members: [], unresolved: [],
    }));
    fireEvent.click(within(dialog).getByRole('radio', { name: `${audience}.specified` }));
    const picker = await screen.findByRole('dialog', { name: `${audience}.picker.title` });
    const expand = await within(picker).findByRole('button', { name: `${audience}.picker.expand` });
    fireEvent.focus(expand);
    expect((await screen.findByRole('tooltip')).textContent).toBe(`${audience}.picker.expand`);
    fireEvent.blur(expand);
    fireEvent.click(expand);
    const member = await within(picker).findByText('张晓');
    fireEvent.click(within(picker).getAllByRole('checkbox')[0]!);
    await waitFor(() => expect(member.closest('label')?.textContent).toContain(`${audience}.picker.included`));
    expect(within(member.closest('label')!).getByRole('checkbox')).toHaveProperty('disabled', true);

    fireEvent.change(within(picker).getByRole('textbox', { name: `${audience}.picker.search` }), { target: { value: 'Guest@Partner.com' } });
    fireEvent.click(await within(picker).findByText(`${audience}.picker.addEmail`));
    const removePicked = within(picker).getAllByRole('button', { name: `${audience}.picker.remove` })[0]!;
    fireEvent.focus(removePicked);
    expect((await screen.findByRole('tooltip')).textContent).toBe(`${audience}.picker.remove`);
    fireEvent.blur(removePicked);
    fireEvent.click(within(picker).getByRole('button', { name: `${audience}.picker.confirm` }));
    const removeChip = (await within(dialog).findAllByRole('button', { name: `${audience}.picker.remove` }))[0]!;
    fireEvent.focus(removeChip);
    expect((await screen.findByRole('tooltip')).textContent).toBe(`${audience}.picker.remove`);
    fireEvent.blur(removeChip);

    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.ghosts.publish.confirm' }));
    await waitFor(() => expect(resolveConfirm).toHaveBeenCalledWith('request-1', true, {
      type: 'matchAny', departmentIds: ['d-tech'], emails: ['guest@partner.com'],
    }));
  });

  it('keeps member search and adding by email when the department list fails', async () => {
    const author = (window as unknown as { electronAPI: { pluginAuthor: Record<string, ReturnType<typeof vi.fn>> } }).electronAPI.pluginAuthor;
    author.departments.mockRejectedValue(new Error('[NETWORK_UNREACHABLE] offline'));
    author.searchColleagues.mockResolvedValue([{ membershipId: 'm-wang', displayName: '王一鸣', email: 'wang@acme.com', active: true }]);
    render(<PluginPublisherConfirmHost />);
    const dialog = deliver(request({
      kind: 'editable', isNew: true, current: { type: 'all' }, initial: { type: 'all' }, members: [], unresolved: [],
    }));
    fireEvent.click(within(dialog).getByRole('radio', { name: `${audience}.specified` }));
    const picker = await screen.findByRole('dialog', { name: `${audience}.picker.title` });
    expect(await within(picker).findByRole('alert')).toBeTruthy();
    expect(within(picker).getByRole('button', { name: `${audience}.picker.retry` })).toBeTruthy();
    fireEvent.change(within(picker).getByRole('textbox', { name: `${audience}.picker.search` }), { target: { value: '王一鸣' } });
    expect(await within(picker).findByText('王一鸣')).toBeTruthy();
    fireEvent.change(within(picker).getByRole('textbox', { name: `${audience}.picker.search` }), { target: { value: 'guest@partner.com' } });
    expect(await within(picker).findByText(`${audience}.picker.addEmail`)).toBeTruthy();
    expect(within(picker).getByRole('button', { name: `${audience}.picker.retry` })).toBeTruthy();
  });

  it('reads a failed department list again once when the page recovers', async () => {
    const author = (window as unknown as { electronAPI: { pluginAuthor: Record<string, ReturnType<typeof vi.fn>> } }).electronAPI.pluginAuthor;
    author.departments.mockRejectedValueOnce(new Error('[NETWORK_UNREACHABLE] offline'));
    render(<PluginPublisherConfirmHost />);
    const dialog = deliver(request({
      kind: 'editable', isNew: true, current: { type: 'all' }, initial: { type: 'all' }, members: [], unresolved: [],
    }));
    fireEvent.click(within(dialog).getByRole('radio', { name: `${audience}.specified` }));
    const picker = await screen.findByRole('dialog', { name: `${audience}.picker.title` });
    expect(await within(picker).findByRole('alert')).toBeTruthy();
    const reads = author.departments.mock.calls.length;
    act(() => { window.dispatchEvent(new Event('online')); window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(within(picker).queryByRole('button', { name: `${audience}.picker.retry` })).toBeNull());
    expect(author.departments.mock.calls.length).toBe(reads + 1);
    act(() => { window.dispatchEvent(new Event('online')); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(author.departments.mock.calls.length).toBe(reads + 1);
  });

  it('does not recover a failed department list nobody needs any more', async () => {
    const author = (window as unknown as { electronAPI: { pluginAuthor: Record<string, ReturnType<typeof vi.fn>> } }).electronAPI.pluginAuthor;
    author.departments.mockRejectedValue(new Error('[NETWORK_UNREACHABLE] offline'));
    const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    render(<PluginPublisherConfirmHost />);
    const dialog = deliver(request({
      kind: 'editable', isNew: true, current: { type: 'all' }, initial: { type: 'all' }, members: [], unresolved: [],
    }));
    fireEvent.click(within(dialog).getByRole('radio', { name: `${audience}.specified` }));
    let picker = await screen.findByRole('dialog', { name: `${audience}.picker.title` });
    expect(await within(picker).findByRole('alert')).toBeTruthy();
    fireEvent.click(within(picker).getByRole('button', { name: `${audience}.picker.cancel` }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: `${audience}.picker.title` })).toBeNull());
    const reads = author.departments.mock.calls.length;
    act(() => { window.dispatchEvent(new Event('online')); window.dispatchEvent(new Event('focus')); });
    await settle();
    expect(author.departments.mock.calls.length).toBe(reads);
    fireEvent.click(within(dialog).getByRole('radio', { name: `${audience}.specified` }));
    picker = await screen.findByRole('dialog', { name: `${audience}.picker.title` });
    expect(within(picker).getByRole('button', { name: `${audience}.picker.retry` })).toBeTruthy();
    act(() => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(author.departments.mock.calls.length).toBe(reads + 1));
  });

  it.each([500, 501, 4999, 5000, 5001])('checks the production audience boundary for %i emails', (count) => {
    const emails = Array.from({ length: count }, (_, index) => `u${index}@acme.com`);
    const draft = draftOf({ type: 'matchAny', emails });
    expect(audienceOverLimit(draft)).toEqual(count <= 5000 ? null : { kind: 'emails', count: 5001, max: 5000 });
    expect(audienceOf(draft)).toEqual({ type: 'matchAny', emails });
  });

  it('keeps an oversized draft editable and skips it when publishing with unchanged visibility', () => {
    const emails = Array.from({ length: 4000 }, (_, index) => '人'.repeat(42) + index + '@example.test');
    const initial = { type: 'matchAny' as const, emails };
    const current = { type: 'all' as const };
    render(<PluginPublisherConfirmHost />);
    const dialog = deliver(request({
      kind: 'editable', isNew: true, current, initial, members: [], unresolved: [],
    }));
    expect(within(dialog).getByRole('alert').textContent).toBe(`${audience}.payloadTooLarge`);
    expect(within(dialog).getByText('settings.ghosts.publish.confirm', { selector: 'button' })).toHaveProperty('disabled', true);
    expect(within(dialog).getByText(emails[0]!)).toBeDefined();
    expect(audienceOverLimit(draftOf(initial, []), { sizeBytes: 2048, current: initial })).toBeNull();
  });

  it('counts the revision when an edited audience is sent to the server', () => {
    const emails = Array.from({ length: 5000 }, (_, i) => String(i).padStart(4, '0') + 'x'.repeat(i < 4170 ? 85 : 84) + '@example.test');
    const draft = draftOf({ type: 'matchAny', emails }, []);
    expect(audienceOverLimit(draft)).toBeNull();
    expect(audienceOverLimit(draft, { expectedVisibilityRevision: 'a'.repeat(64) })).toEqual({ kind: 'payload' });
    const legacy = { type: 'matchAny' as const, emails, roles: ['model_admin'] };
    const write = { current: legacy, sizeBytes: 2048, expectedVisibilityRevision: 'a'.repeat(64) };
    expect(audienceOverLimit(draftOf(legacy, []), write)).toBeNull();
    expect(audienceOverLimit(draftOf(legacy, []), { ...write, explicit: true })).toEqual({ kind: 'payload' });
  });

  it('blocks an over-limit audience and clears it on cancellation before the next request', async () => {
    const emails = Array.from({ length: 5001 }, (_, index) => `u${index}@acme.com`);
    render(<PluginPublisherConfirmHost />);
    const dialog = deliver(request({
      kind: 'editable', isNew: true, current: { type: 'all' }, initial: { type: 'matchAny', emails }, members: [], unresolved: [],
    }));
    const publish = within(dialog).getByText('settings.ghosts.publish.confirm', { selector: 'button' });
    expect(within(dialog).getByRole('alert').textContent).toBe(`${audience}.tooMany ${audience}.picker.emails 5001/5000`);
    expect(publish).toHaveProperty('disabled', true);
    fireEvent.click(publish);
    expect(resolveConfirm).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByText('settings.ghosts.publish.cancel', { selector: 'button' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(resolveConfirm).toHaveBeenCalledWith('request-1', false, undefined);

    const next = deliver(request({
      kind: 'editable', isNew: true, current: { type: 'all' }, initial: { type: 'matchAny', emails: ['fresh@acme.com'] }, members: [], unresolved: [],
    }, 'request-2'));
    expect(within(next).getByText('fresh@acme.com')).toBeTruthy();
    expect(within(next).queryByText('u0@acme.com')).toBeNull();
    expect(within(next).queryByRole('alert')).toBeNull();
    const nextPublish = within(next).getByText('settings.ghosts.publish.confirm', { selector: 'button' });
    expect(nextPublish).toHaveProperty('disabled', false);
    fireEvent.click(nextPublish);
    await waitFor(() => expect(resolveConfirm).toHaveBeenCalledWith('request-2', true, {
      type: 'matchAny', emails: ['fresh@acme.com'],
    }));
  });

  it('marks members found through their department as included once that department is selected', async () => {
    const author = (window as unknown as { electronAPI: { pluginAuthor: Record<string, ReturnType<typeof vi.fn>> } }).electronAPI.pluginAuthor;
    author.searchColleagues.mockResolvedValue([
      { membershipId: 'm-zz', displayName: '周舟', email: 'zz@acme.com', department: { id: 'd-fe', name: '前端组' }, active: true },
      { membershipId: 'm-old', displayName: '钱前', email: 'qq@acme.com', active: true },
    ]);
    render(<PluginPublisherConfirmHost />);
    const dialog = deliver(request({
      kind: 'editable', isNew: true, current: { type: 'all' }, initial: { type: 'all' }, members: [], unresolved: [],
    }));
    fireEvent.click(within(dialog).getByRole('radio', { name: `${audience}.specified` }));
    const picker = await screen.findByRole('dialog', { name: `${audience}.picker.title` });
    await within(picker).findByText('技术部');
    fireEvent.change(within(picker).getByRole('textbox', { name: `${audience}.picker.search` }), { target: { value: '前端' } });
    const members = await within(picker).findByRole('list', { name: `${audience}.picker.members` });
    const row = (name: string) => within(members).getByText(name).closest('label')!;
    expect(row('周舟').textContent).not.toContain(`${audience}.picker.included`);
    expect(within(row('周舟')).getByRole('checkbox')).toHaveProperty('disabled', false);

    const departments = within(picker).getByRole('list', { name: `${audience}.picker.departments` });
    fireEvent.click(within(within(departments).getByText('前端组').closest('label')!).getByRole('checkbox'));
    await waitFor(() => expect(row('周舟').textContent).toContain(`${audience}.picker.included`));
    expect(within(row('周舟')).getByRole('checkbox')).toHaveProperty('disabled', true);
    expect(within(row('周舟')).getByRole('checkbox')).toHaveProperty('checked', true);
    expect(row('钱前').textContent).not.toContain(`${audience}.picker.included`);
    expect(within(row('钱前')).getByRole('checkbox')).toHaveProperty('disabled', false);

    fireEvent.click(within(within(departments).getByText('前端组').closest('label')!).getByRole('checkbox'));
    fireEvent.change(within(picker).getByRole('textbox', { name: `${audience}.picker.search` }), { target: { value: '技术' } });
    const parents = await within(picker).findByRole('list', { name: `${audience}.picker.departments` });
    await waitFor(() => expect(within(parents).getByText('技术部')).toBeTruthy());
    fireEvent.click(within(within(parents).getByText('技术部').closest('label')!).getByRole('checkbox'));
    const again = await within(picker).findByRole('list', { name: `${audience}.picker.members` });
    await waitFor(() => expect(within(again).getByText('周舟').closest('label')!.textContent).toContain(`${audience}.picker.included`));

    fireEvent.click(within(picker).getByRole('button', { name: `${audience}.picker.confirm` }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.ghosts.publish.confirm' }));
    await waitFor(() => expect(resolveConfirm).toHaveBeenCalledWith('request-1', true, { type: 'matchAny', departmentIds: ['d-tech'] }));
  });

  it('adds an email when the colleague search fails or cannot take the text', async () => {
    const author = (window as unknown as { electronAPI: { pluginAuthor: Record<string, ReturnType<typeof vi.fn>> } }).electronAPI.pluginAuthor;
    author.searchColleagues.mockRejectedValue(new Error('[NETWORK_UNREACHABLE] offline'));
    render(<PluginPublisherConfirmHost />);
    const dialog = deliver(request({
      kind: 'editable', isNew: true, current: { type: 'all' }, initial: { type: 'all' }, members: [], unresolved: [],
    }));
    fireEvent.click(within(dialog).getByRole('radio', { name: `${audience}.specified` }));
    const picker = await screen.findByRole('dialog', { name: `${audience}.picker.title` });
    fireEvent.change(within(picker).getByRole('textbox', { name: `${audience}.picker.search` }), { target: { value: 'guest@partner.com' } });
    expect(await within(picker).findByText(`${audience}.picker.addEmail`)).toBeTruthy();
    const calls = author.searchColleagues.mock.calls.length;
    const long = `${'a'.repeat(260)}@partner.com`;
    fireEvent.change(within(picker).getByRole('textbox', { name: `${audience}.picker.search` }), { target: { value: long } });
    expect(await within(picker).findByText(`${audience}.picker.addEmail`)).toBeTruthy();
    expect(within(picker).getByText(`${audience}.picker.noMembers`)).toBeTruthy();
    expect(within(picker).queryByRole('alert')).toBeNull();
    expect(author.searchColleagues.mock.calls.length).toBe(calls);
    expect(author.searchColleagues).not.toHaveBeenCalledWith(long);
    fireEvent.change(within(picker).getByRole('textbox', { name: `${audience}.picker.search` }), { target: { value: `${'a'.repeat(320)}@partner.com` } });
    await waitFor(() => expect(within(picker).queryByText(`${audience}.picker.addEmail`)).toBeNull());
  });
});
