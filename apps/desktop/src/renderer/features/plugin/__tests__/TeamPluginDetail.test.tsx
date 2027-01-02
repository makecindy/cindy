/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { personalPluginDetailSchema, type PersonalPluginDetail, type PluginMaintainer } from '../../../../shared/pluginAuthor';
import { TeamPluginDetail } from '../team/TeamPluginDetail';
import { __resetTeamPluginIconUrlCacheForTest, forgetTeamPluginIconUrl, teamPluginIconUrl } from '../team/teamPluginModel';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, args?: Record<string, unknown>) =>
      args?.version ? `${key} ${args.version}` : args?.name ? `${key} ${args.name}`
        : args?.audience !== undefined ? `${key} ${args.audience}` : key,
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
}));
const confirmation = vi.hoisted(() => ({ confirm: vi.fn(async () => true) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => confirmation }));
const reviews = vi.hoisted(() => ({ updates: [] as Array<Record<string, unknown>>, refresh: vi.fn(), markRead: vi.fn(async () => undefined) }));
vi.mock('@/contexts/PluginReviewUpdatesContext', () => ({ usePluginReviewUpdates: () => reviews }));

const team = 'settings.ghosts.contribution.team';
const formatted = (value: string) => new Date(value).toLocaleString('en');
const copy = 'settings.ghosts.contribution';
const saveImpact = new RegExp(`^${team.replaceAll('.', '\\.')}\\.saveImpact`);
const pickerCopy = 'settings.ghosts.audience.picker';

function plugin(overrides: Partial<PersonalPluginDetail> = {}): PersonalPluginDetail {
  return {
    id: 'p1', ghostId: 'meeting-notes', namespace: 'acme', name: 'Meeting Notes', description: 'Summarize meetings',
    myRole: 'creator', status: 'active', disabledByAdmin: false,
    currentRelease: { id: 'r1', version: '1.0.0', reviewStatus: 'approved' },
    latestRelease: { id: 'r1', version: '1.0.0', reviewStatus: 'approved' },
    pendingRelease: null,
    visibilityAudience: { type: 'all' },
    latestReviewEvent: { id: 'e1', kind: 'approved', at: '2026-11-10T00:00:00.000Z', releaseId: 'r1', actorType: 'organization' },
    ...overrides,
  };
}
const people: PluginMaintainer[] = [
  { id: 'a1', membershipId: 'm-li', authorizationRole: 'creator', displayName: '李安', email: 'li@acme.com' },
  { id: 'a2', membershipId: 'm-zx', authorizationRole: 'maintainer', displayName: '张晓', email: 'zx@acme.com' },
];

let api: Record<string, ReturnType<typeof vi.fn>>;
let windowHidden: ((hidden: boolean) => void) | null = null;
function mount(detail: PersonalPluginDetail) {
  api.plugin.mockResolvedValue(detail);
  render(<TeamPluginDetail pluginId="p1" memberId="m-li" orgName="Acme" localPlugins={[]} onStartPublish={vi.fn(async () => true)} />);
}

beforeEach(() => {
  confirmation.confirm.mockClear();
  reviews.updates = [];
  reviews.markRead.mockClear();
  api = {
    plugin: vi.fn(),
    maintainers: vi.fn(async () => people),
    updatePlugin: vi.fn(async (_id: string, update: object) => plugin(update as Partial<PersonalPluginDetail>)),
    cancelReview: vi.fn(async () => undefined),
    addMaintainer: vi.fn(),
    removeMaintainer: vi.fn(async () => undefined),
    departments: vi.fn(async () => []),
    departmentMembers: vi.fn(),
    searchColleagues: vi.fn(async () => []),
    lookupColleagues: vi.fn(),
    listPlugins: vi.fn(),
    releases: vi.fn(async () => ({ nextCursor: null, releases: [] })),
  };
  windowHidden = null;
  Object.assign(window, { electronAPI: { pluginAuthor: api,
    onWindowHiddenChange: (callback: (hidden: boolean) => void) => { windowHidden = callback; return () => {}; } } });
});
afterEach(cleanup);

describe('TeamPluginDetail', () => {
  it('lets only the creator manage maintainers and never removes the creator', async () => {
    mount(plugin());
    const list = await screen.findByRole('list', { name: `${team}.maintainers` });
    const rows = within(list).getAllByRole('listitem');
    expect(within(rows[0]!).queryByRole('button', { name: `${team}.removeMaintainer` })).toBeNull();
    fireEvent.click(within(rows[1]!).getByRole('button', { name: `${team}.removeMaintainer` }));
    await waitFor(() => expect(api.removeMaintainer).toHaveBeenCalledWith('p1', 'a2'));
    expect(confirmation.confirm).toHaveBeenCalledWith(expect.objectContaining({
      title: `${team}.removeMaintainerTitle 张晓`, description: `${team}.removeMaintainerDescription`,
      confirmText: `${team}.removeMaintainer`, confirmVariant: 'destructive',
    }), expect.anything());
    expect(screen.getByRole('button', { name: `${team}.addMaintainer` })).toBeTruthy();

    cleanup();
    mount(plugin({ myRole: 'maintainer' }));
    await screen.findByRole('list', { name: `${team}.maintainers` });
    expect(screen.queryByRole('button', { name: `${team}.addMaintainer` })).toBeNull();
    expect(screen.queryByRole('button', { name: `${team}.removeMaintainer` })).toBeNull();
  });

  it('delists and lists again only when the author may, and explains an admin delisting', async () => {
    mount(plugin());
    fireEvent.click(await screen.findByRole('button', { name: `${team}.delist` }));
    await waitFor(() => expect(api.updatePlugin).toHaveBeenCalledWith('p1', { status: 'disabled' }));
    expect(confirmation.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ title: `${team}.delistTitle Meeting Notes`, description: `${team}.delistDescription` }), expect.anything());

    cleanup();
    mount(plugin({ status: 'disabled', disabledBy: 'author', disabledByAdmin: false }));
    fireEvent.click(await screen.findByRole('button', { name: `${team}.list` }));
    await waitFor(() => expect(api.updatePlugin).toHaveBeenCalledWith('p1', { status: 'active' }));
    expect(confirmation.confirm).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: `${team}.listTitle`, description: `${team}.listDescription`, confirmText: `${team}.list` }),
      expect.anything());

    cleanup();
    mount(plugin({ status: 'disabled', disabledBy: 'organization', disabledByAdmin: true }));
    const delisted = await screen.findByRole('region', { name: `${copy}.listedVersion` });
    expect(within(delisted).getByText(`${team}.delistedByAdminVersion 1.0.0`)).toBeTruthy();
    expect(screen.queryByRole('button', { name: `${team}.list` })).toBeNull();
    expect(screen.queryByRole('button', { name: `${team}.delist` })).toBeNull();

    cleanup();
    mount(plugin({ status: 'disabled', currentRelease: null, pendingRelease: { id: 'r0', version: '0.1.0', reviewStatus: 'pending' } }));
    const listed = await screen.findByRole('region', { name: `${copy}.listedVersion` });
    expect(within(listed).getByText(`${copy}.market.not_listed`)).toBeTruthy();
    expect(screen.queryByRole('button', { name: `${team}.list` })).toBeNull();
  });

  it('does not write when the page is gone by the time the confirmation is answered', async () => {
    let answer!: (value: boolean) => void;
    confirmation.confirm.mockImplementationOnce(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    mount(plugin());
    fireEvent.click(await screen.findByRole('button', { name: `${team}.delist` }));
    await waitFor(() => expect(confirmation.confirm).toHaveBeenCalled());
    const signal = (confirmation.confirm.mock.calls[0] as unknown as [unknown, AbortSignal])[1];
    cleanup();
    expect(signal.aborted).toBe(true);
    answer(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(api.updatePlugin).not.toHaveBeenCalled();
  });

  it('cancels a pending review and shows the reason of a returned version', async () => {
    mount(plugin({ pendingRelease: { id: 'r2', version: '1.1.0', reviewStatus: 'pending', publishedAt: '2026-11-20T00:00:00.000Z' } }));
    fireEvent.click(await screen.findByRole('button', { name: `${copy}.cancelReview` }));
    await waitFor(() => expect(api.cancelReview).toHaveBeenCalledWith('p1', 'r2'));

    cleanup();
    mount(plugin({
      latestRelease: { id: 'r3', version: '1.2.0', reviewStatus: 'rejected' },
      lastRejection: { createdAt: '2026-11-20T00:00:00.000Z', detail: { reason: '缺少使用说明' } },
    }));
    expect(await screen.findByText('缺少使用说明')).toBeTruthy();
    expect(screen.queryByRole('button', { name: `${copy}.cancelReview` })).toBeNull();
  });

  it('only opens the picker when choosing a specified audience from all members', async () => {
    mount(plugin());
    fireEvent.click(await screen.findByRole('button', { name: `${team}.edit` }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: 'settings.ghosts.audience.specified' }));
    const picker = await screen.findByRole('dialog', { name: 'settings.ghosts.audience.picker.title' });
    expect(within(dialog).queryByText('settings.ghosts.audience.requireOne')).toBeNull();
    expect((within(dialog).getByRole('radio', { name: 'settings.ghosts.audience.specified', hidden: true }) as HTMLInputElement).checked).toBe(false);
    fireEvent.click(within(picker).getByRole('button', { name: 'settings.ghosts.audience.picker.cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'settings.ghosts.audience.picker.title' })).toBeNull());
    expect((within(dialog).getByRole('radio', { name: 'settings.ghosts.audience.all' }) as HTMLInputElement).checked).toBe(true);
    expect(within(dialog).getByRole('button', { name: `${team}.save` })).toHaveProperty('disabled', true);
  });

  it('saves a changed audience and keeps the dialog open when saving fails', async () => {
    mount(plugin({
      visibilityAudience: { type: 'matchAny', emails: ['a@acme.com'], roles: ['admin'] },
    }));
    fireEvent.click(await screen.findByRole('button', { name: `${team}.edit` }));
    const dialog = await screen.findByRole('dialog');
    const save = within(dialog).getByRole('button', { name: `${team}.save` });
    expect(save).toHaveProperty('disabled', true);
    fireEvent.click(within(dialog).getByRole('button', {
      name: 'settings.ghosts.audience.picker.remove settings.ghosts.audience.roleLabels.admin',
    }));
    api.updatePlugin.mockRejectedValueOnce(Object.assign(new Error('[PLUGIN_AUDIENCE_VALIDATION_UNAVAILABLE] x'), {}));
    fireEvent.click(save);
    await waitFor(() => expect(api.updatePlugin).toHaveBeenCalledWith('p1', {
      visibilityAudience: { type: 'matchAny', emails: ['a@acme.com'] },
    }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toBe(`${copy}.errors.PLUGIN_AUDIENCE_VALIDATION_UNAVAILABLE`);
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(within(dialog).queryByRole('button', {
      name: 'settings.ghosts.audience.picker.remove settings.ghosts.audience.roleLabels.admin',
    })).toBeNull();
    fireEvent.click(save);
    await waitFor(() => expect(api.updatePlugin).toHaveBeenCalledTimes(2));
    expect(api.updatePlugin).toHaveBeenLastCalledWith('p1', { visibilityAudience: { type: 'matchAny', emails: ['a@acme.com'] } });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('adds maintainers in a dialog and shows a failed addition inside it', async () => {
    api.searchColleagues.mockResolvedValue([
      { membershipId: 'm-new', displayName: '王五', email: 'w5@acme.com', department: { id: 'd1', name: '技术部 / 后端组' }, active: true },
      { membershipId: 'm-old', displayName: '赵六', email: 'z6@acme.com', active: true },
      { membershipId: 'm-zx', displayName: '张晓', email: 'zx@acme.com', active: true },
    ]);
    api.addMaintainer.mockRejectedValueOnce(new Error('[PLUGIN_MAINTAINER_EXISTS] exists')).mockResolvedValueOnce({});
    mount(plugin());
    fireEvent.click(await screen.findByRole('button', { name: `${team}.addMaintainer` }));
    const dialog = await screen.findByRole('dialog', { name: `${team}.addMaintainer` });
    const search = within(dialog).getByRole('textbox', { name: `${team}.searchMaintainer` });
    fireEvent.change(search, { target: { value: '王' } });
    await within(dialog).findByRole('list', { name: 'settings.ghosts.audience.picker.members' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'commonUi.clearSearch' }));
    expect(search).toHaveProperty('value', '');
    expect(within(dialog).queryByRole('list', { name: 'settings.ghosts.audience.picker.members' })).toBeNull();
    fireEvent.change(search, { target: { value: '王' } });
    const results = await within(dialog).findByRole('list', { name: 'settings.ghosts.audience.picker.members' });
    expect(within(results).getByText('技术部 / 后端组')).toBeTruthy();
    expect(within(results).getByText('z6@acme.com')).toBeTruthy();
    expect(within(results).queryByText('张晓')).toBeNull();
    fireEvent.click(within(results).getByRole('button', { name: `${team}.add 王五` }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toBe(`${copy}.errors.PLUGIN_MAINTAINER_EXISTS`);
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(search).toHaveProperty('value', '王');
    fireEvent.click(within(results).getByRole('button', { name: `${team}.add 王五` }));
    await waitFor(() => expect(api.addMaintainer).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('lists maintainers with their department, marks yourself and labels only the creator', async () => {
    api.maintainers.mockResolvedValue([
      { id: 'a1', membershipId: 'm-li', authorizationRole: 'creator', displayName: '李安', email: 'li@acme.com', department: { id: 'd2', name: '产品部' } },
      { id: 'a2', membershipId: 'm-zx', authorizationRole: 'maintainer', displayName: '张晓', email: 'zx@acme.com' },
    ]);
    mount(plugin());
    const list = await screen.findByRole('list', { name: `${team}.maintainers` });
    const [creator, other] = within(list).getAllByRole('listitem');
    expect(within(creator!).getByText(`${team}.self`)).toBeTruthy();
    expect(within(creator!).getByText('产品部')).toBeTruthy();
    expect(within(creator!).getByText(`${team}.role.creator`)).toBeTruthy();
    expect(within(other!).getByText('zx@acme.com')).toBeTruthy();
    expect(within(other!).queryByText(`${team}.self`)).toBeNull();
    expect(within(other!).getByRole('button', { name: `${team}.removeMaintainer` })).toBeTruthy();
    const audience = screen.getByRole('region', { name: 'settings.ghosts.audience.title' });
    expect(within(audience).getByText('settings.ghosts.audience.allMembersOf')).toBeTruthy();
    expect(within(audience).queryByText(saveImpact)).toBeNull();
  });

  it('shows download and use counts only for a listed plugin', async () => {
    mount(plugin({ downloadStatistics: { requestCount: '12' }, usageStatistics: { usageCount: '34' } }));
    expect(await screen.findByRole('group', { name: 'settings.ghosts.usage.downloadsValue' })).toBeTruthy();
    cleanup();
    mount(plugin({ currentRelease: null, downloadStatistics: { requestCount: '0' }, usageStatistics: { usageCount: '0' } }));
    await screen.findByRole('list', { name: `${team}.maintainers` });
    expect(screen.queryByRole('group', { name: 'settings.ghosts.usage.downloadsValue' })).toBeNull();
  });

  it('does not save an old copy over an audience changed elsewhere while the dialog is open', async () => {
    const wide = plugin({ visibilityAudience: { type: 'matchAny', emails: ['a@acme.com', 'b@acme.com'] } });
    const narrowed = plugin({ visibilityAudience: { type: 'matchAny', emails: ['a@acme.com'] } });
    api.plugin.mockResolvedValueOnce(wide).mockResolvedValue(narrowed);
    const page = (signal: string) => <TeamPluginDetail pluginId="p1" memberId="m-li" orgName="Acme" localPlugins={[]}
      onStartPublish={vi.fn(async () => true)} refreshSignal={signal} />;
    const view = render(page('s1'));
    fireEvent.click(await screen.findByRole('button', { name: `${team}.edit` }));
    const dialog = await screen.findByRole('dialog');
    const save = within(dialog).getByRole('button', { name: `${team}.save` });
    expect(save).toHaveProperty('disabled', true);
    expect(within(dialog).getByText('b@acme.com')).toBeTruthy();
    view.rerender(page('s2'));
    expect(await within(dialog).findByRole('alert')).toBeTruthy();
    expect(within(dialog).getByText(`${team}.audienceChangedElsewhere`)).toBeTruthy();
    await waitFor(() => expect(within(dialog).queryByText('b@acme.com')).toBeNull());
    expect(save).toHaveProperty('disabled', true);
    expect(within(dialog).queryByText(saveImpact)).toBeNull();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'settings.ghosts.audience.all' }));
    expect(save).toHaveProperty('disabled', false);
    expect(within(dialog).getByText(`${team}.saveImpact settings.ghosts.audience.allMembersOf`)).toBeTruthy();
    fireEvent.click(save);
    await waitFor(() => expect(api.updatePlugin).toHaveBeenCalledWith('p1', { visibilityAudience: { type: 'all' } }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('closes an open picker when the audience changes elsewhere, so its old copy cannot be saved', async () => {
    const wide = plugin({ visibilityAudience: { type: 'matchAny', emails: ['a@acme.com', 'b@acme.com'] } });
    const narrowed = plugin({ visibilityAudience: { type: 'matchAny', emails: ['a@acme.com'] } });
    api.plugin.mockResolvedValueOnce(wide).mockResolvedValue(narrowed);
    const page = (signal: string) => <TeamPluginDetail pluginId="p1" memberId="m-li" orgName="Acme" localPlugins={[]}
      onStartPublish={vi.fn(async () => true)} refreshSignal={signal} />;
    const view = render(page('s1'));
    fireEvent.click(await screen.findByRole('button', { name: `${team}.edit` }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.ghosts.audience.add' }));
    expect(await screen.findByRole('dialog', { name: `${pickerCopy}.title` })).toBeTruthy();
    view.rerender(page('s2'));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: `${pickerCopy}.title` })).toBeNull());
    expect(within(dialog).getByText(`${team}.audienceChangedElsewhere`)).toBeTruthy();
    expect(within(dialog).queryByText('b@acme.com')).toBeNull();
    const save = within(dialog).getByRole('button', { name: `${team}.save` });
    expect(save).toHaveProperty('disabled', true);
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.ghosts.audience.add' }));
    const picker = await screen.findByRole('dialog', { name: `${pickerCopy}.title` });
    expect(within(picker).queryByText('b@acme.com')).toBeNull();
    fireEvent.click(within(picker).getByRole('button', { name: `${pickerCopy}.confirm` }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: `${pickerCopy}.title` })).toBeNull());
    expect(save).toHaveProperty('disabled', true);
    expect(api.updatePlugin).not.toHaveBeenCalled();
  });

  it('treats the same people in another order as no change', async () => {
    mount(plugin({ visibilityAudience: { type: 'matchAny', emails: ['a@acme.com', 'b@acme.com'] } }));
    fireEvent.click(await screen.findByRole('button', { name: `${team}.edit` }));
    const dialog = await screen.findByRole('dialog');
    const save = within(dialog).getByRole('button', { name: `${team}.save` });
    fireEvent.click(within(dialog).getByRole('button', { name: `${pickerCopy}.remove a@acme.com` }));
    expect(save).toHaveProperty('disabled', false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.ghosts.audience.add' }));
    const picker = await screen.findByRole('dialog', { name: `${pickerCopy}.title` });
    fireEvent.change(within(picker).getByRole('textbox', { name: `${pickerCopy}.search` }), { target: { value: 'a@acme.com' } });
    fireEvent.click(await within(picker).findByText(`${pickerCopy}.addEmail`));
    fireEvent.click(within(picker).getByRole('button', { name: `${pickerCopy}.confirm` }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: `${pickerCopy}.title` })).toBeNull());
    expect(within(dialog).getByText('a@acme.com')).toBeTruthy();
    expect(save).toHaveProperty('disabled', true);
    expect(within(dialog).queryByText(saveImpact)).toBeNull();
  });

  it('names a department added in the dialog in the save notice without reading departments again', async () => {
    api.departments.mockResolvedValue([{ id: 'd-tech', name: '技术部', parentId: null, sortOrder: 1 }]);
    mount(plugin());
    fireEvent.click(await screen.findByRole('button', { name: `${team}.edit` }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: 'settings.ghosts.audience.specified' }));
    const picker = await screen.findByRole('dialog', { name: `${pickerCopy}.title` });
    const tech = await within(picker).findByText('技术部');
    fireEvent.click(within(tech.closest('label')!).getByRole('checkbox'));
    fireEvent.click(within(picker).getByRole('button', { name: `${pickerCopy}.confirm` }));
    expect(await within(dialog).findByText(`${team}.saveImpact 技术部`)).toBeTruthy();
    expect(api.departments).toHaveBeenCalledTimes(1);
  });

  it('does not save an audience over the per-kind limit', async () => {
    const emails = Array.from({ length: 5002 }, (_, index) => `u${index}@acme.com`);
    mount(plugin({ visibilityAudience: { type: 'matchAny', emails } }));
    fireEvent.click(await screen.findByRole('button', { name: `${team}.edit` }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.ghosts.audience.picker.remove u0@acme.com' }));
    expect(within(dialog).getByText('settings.ghosts.audience.tooMany')).toBeTruthy();
    const save = within(dialog).getByRole('button', { name: `${team}.save` });
    expect(save).toHaveProperty('disabled', true);
    fireEvent.click(within(dialog).getByRole('button', { name: 'settings.ghosts.audience.picker.remove u1@acme.com' }));
    expect(save).toHaveProperty('disabled', false);
  });

  it('renders the detail when the server sends malformed counters', async () => {
    const parsed = (counts: object) => personalPluginDetailSchema.parse({ plugin: { ...plugin(), ...counts } }).plugin;
    mount(parsed({ downloadStatistics: { requestCount: '1.5' }, usageStatistics: { usageCount: 'many' } }));
    expect(await screen.findByRole('region', { name: `${copy}.currentSubmission` })).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'settings.ghosts.usage.downloadsValue' })).toBeNull();
    cleanup();
    mount(parsed({ downloadStatistics: { requestCount: '1200' } }));
    expect(await screen.findByRole('group', { name: 'settings.ghosts.usage.downloadsValue' })).toBeTruthy();
  });

  it('reads a new review result on opening and marks 当前提审 with a dot', async () => {
    reviews.updates = [
      { pluginId: 'org:p1', key: 'e1', status: 'rejected', unread: true },
      { pluginId: 'org:p9', key: 'k9', status: 'approved', unread: true },
    ];
    mount(plugin());
    await waitFor(() => expect(reviews.markRead).toHaveBeenCalledWith('org:p1', 'e1'));
    expect(reviews.markRead).toHaveBeenCalledTimes(1);
    const submission = screen.getByRole('region', { name: `${copy}.currentSubmission` });
    expect(within(submission).getByRole('img', { name: `${copy}.unreadReview` })).toBeTruthy();
  });

  it('shows the latest submission with its state, submit time and return reason', async () => {
    const at = '2026-11-18T00:00:00.000Z';
    mount(plugin({ currentRelease: { id: 'r1', version: '1.0.0', reviewStatus: 'approved', publishedAt: at } }));
    let submission = await screen.findByRole('region', { name: `${copy}.currentSubmission` });
    expect(within(submission).getByText(`${copy}.review.published`)).toBeTruthy();
    expect(within(submission).getByText(`${copy}.submittedAt`)).toBeTruthy();
    expect(within(submission).queryByText(`${copy}.timeUnavailable`)).toBeNull();

    cleanup();
    mount(plugin({ status: 'disabled', disabledBy: 'organization', disabledByAdmin: true }));
    submission = await screen.findByRole('region', { name: `${copy}.currentSubmission` });
    expect(within(submission).getByText(`${copy}.market.disabled`)).toBeTruthy();

    cleanup();
    api.releases.mockResolvedValue({ nextCursor: null, releases: [{ id: 'r3', version: '1.2.0', reviewStatus: 'rejected', publishedAt: at, review: null }] });
    mount(plugin({
      latestRelease: { id: 'r3', version: '1.2.0', reviewStatus: 'rejected' },
      lastRejection: { createdAt: at, detail: { reason: '缺少使用说明' } },
    }));
    submission = await screen.findByRole('region', { name: `${copy}.currentSubmission` });
    expect(within(submission).getByText('1.2.0')).toBeTruthy();
    expect(within(submission).getByText(`${copy}.review.rejected`)).toBeTruthy();
    expect(within(submission).getByText('缺少使用说明')).toBeTruthy();
    await waitFor(() => expect(within(submission).queryByText(`${copy}.timeUnavailable`)).toBeNull());
  });

  it('shows a failed upload in 当前提审 once the history has the same version with uploadFailure', async () => {
    const message = '插件包缺少 ghost.json，请重新打包后再发布。';
    const failedLatest = { latestRelease: { id: 'r4', version: '1.3.0', reviewStatus: 'rejected' as const } };
    let finish!: (page: unknown) => void;
    api.releases.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    mount(plugin(failedLatest));
    const submission = await screen.findByRole('region', { name: `${copy}.currentSubmission` });
    expect(within(submission).getByText(`${copy}.review.rejected`)).toBeTruthy();
    expect(within(submission).queryByText(`${copy}.review.failed`)).toBeNull();
    await act(async () => finish({ nextCursor: null, releases: [
      { id: 'r4', version: '1.3.0', reviewStatus: 'rejected', status: 'ready', createdAt: '2026-11-20T00:00:00.000Z', review: null,
        uploadFailure: { code: 'PLUGIN_PACKAGE_INVALID', message } },
    ] }));
    await waitFor(() => expect(within(submission).getByText(`${copy}.review.failed`)).toBeTruthy());
    expect(within(submission).getByText(message)).toBeTruthy();
    expect(within(submission).queryByText(`${copy}.review.rejected`)).toBeNull();

    cleanup();
    api.releases.mockRejectedValueOnce(new Error('[NETWORK_UNREACHABLE] offline'));
    mount(plugin(failedLatest));
    const unread = await screen.findByRole('region', { name: `${copy}.currentSubmission` });
    await waitFor(() => expect(api.releases).toHaveBeenCalledTimes(2));
    expect(within(unread).getByText(`${copy}.review.rejected`)).toBeTruthy();
    expect(within(unread).queryByText(`${copy}.review.failed`)).toBeNull();
  });

  it('waits until the page is visible before marking a result read', async () => {
    const key = 'e1';
    reviews.updates = [{ pluginId: 'org:p1', key, status: 'approved', unread: true }];
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      mount(plugin());
      await screen.findByRole('list', { name: `${team}.maintainers` });
      expect(reviews.markRead).not.toHaveBeenCalled();
      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      await waitFor(() => expect(reviews.markRead).toHaveBeenCalledWith('org:p1', key));
    } finally {
      visibility.mockRestore();
    }
  });

  it('does not mark a result read while Main reports the window hidden', async () => {
    const key = 'e1';
    reviews.updates = [{ pluginId: 'org:p1', key, status: 'approved', unread: true }];
    mount(plugin());
    act(() => windowHidden?.(true));
    await screen.findByRole('list', { name: `${team}.maintainers` });
    expect(reviews.markRead).not.toHaveBeenCalled();
    act(() => windowHidden?.(false));
    await waitFor(() => expect(reviews.markRead).toHaveBeenCalledWith('org:p1', key));
  });

  it('says why the local version cannot be submitted in the words of the publish dialog', async () => {
    const local = (version: string) => [{ id: 'i1', ghostId: 'meeting-notes', name: 'Meeting Notes', version }] as never;
    const pending = plugin({ pendingRelease: { id: 'r2', version: '1.1.0', reviewStatus: 'pending', publishedAt: '2026-11-20T00:00:00.000Z' } });
    const show = (detail: PersonalPluginDetail, version: string) => {
      cleanup();
      api.plugin.mockResolvedValue(detail);
      render(<TeamPluginDetail pluginId="p1" memberId="m-li" orgName="Acme" localPlugins={local(version)} onStartPublish={vi.fn(async () => true)} />);
    };
    show(pending, '1.1.0');
    expect(await screen.findByText(`${copy}.unavailable.teamReviewing 1.1.0`)).toBeTruthy();
    expect(screen.queryByText(`${copy}.errors.PLUGIN_PENDING_RELEASE_EXISTS`)).toBeNull();
    show(pending, '1.2.0');
    expect(await screen.findByText(`${copy}.unavailable.teamOtherReviewing 1.1.0`)).toBeTruthy();
    show(plugin(), '1.0.0');
    expect(await screen.findByText(`${copy}.errors.VERSION_ALREADY_SUBMITTED 1.0.0`)).toBeTruthy();
  });

  it('marks a failed upload in the history only from uploadFailure', async () => {
    const message = '插件包缺少 ghost.json，请重新打包后再发布。';
    api.releases.mockResolvedValueOnce({ nextCursor: null, releases: [
      { id: 'r0', version: '0.9.0', reviewStatus: 'rejected', status: 'ready', createdAt: '2026-11-02T00:00:00.000Z', review: null,
        uploadFailure: { code: 'PLUGIN_PACKAGE_INVALID', message } },
      { id: 'r-old', version: '0.8.0', reviewStatus: 'rejected', status: 'ready', createdAt: '2026-11-01T00:00:00.000Z', review: null },
    ] });
    mount(plugin());
    const history = await screen.findByRole('list', { name: `${copy}.history` });
    const [failed, older] = within(history).getAllByRole('listitem');
    expect(within(failed!).getByText(`${copy}.review.failed`)).toBeTruthy();
    expect(within(failed!).getByText(message)).toBeTruthy();
    expect(within(failed!).queryByText(`${copy}.review.rejected`)).toBeNull();
    expect(within(older!).queryByText(`${copy}.review.failed`)).toBeNull();
    expect(within(older!).getByText('0.8.0')).toBeTruthy();
  });

  it('shows each version with its review result in the expanded history', async () => {
    api.releases.mockResolvedValueOnce({ nextCursor: 'c2', releases: [
      { id: 'r3', version: '1.2.0', reviewStatus: 'rejected', publishedAt: '2026-11-18T00:00:00.000Z',
        review: { outcome: 'rejected', decidedAt: '2026-11-19T00:00:00.000Z', reason: '缺少使用说明', actorType: 'organization' } },
      { id: 'r2', version: '1.1.0', reviewStatus: 'pending', publishedAt: '2026-11-17T00:00:00.000Z', review: null },
    ] }).mockResolvedValueOnce({ nextCursor: null, releases: [
      { id: 'r1', version: '1.0.0', reviewStatus: 'approved', publishedAt: '2026-11-01T00:00:00.000Z' },
    ] });
    mount(plugin());
    const history = await screen.findByRole('list', { name: `${copy}.history` });
    expect(api.releases).toHaveBeenCalledTimes(1);
    const rows = within(history).getAllByRole('listitem');
    expect(within(rows[0]!).getByText(`${copy}.review.rejected`)).toBeTruthy();
    expect(within(rows[0]!).getByText(formatted('2026-11-18T00:00:00.000Z'))).toBeTruthy();
    expect(rows[0]!.textContent).not.toContain(formatted('2026-11-19T00:00:00.000Z'));
    expect(within(rows[0]!).getByText('缺少使用说明')).toBeTruthy();
    expect(within(history).queryByText(`${copy}.reason`)).toBeNull();
    expect(within(history).queryByText(new RegExp(`${copy}.submittedAt|${team}.decidedAt`))).toBeNull();
    expect(within(rows[1]!).getByText(`${copy}.review.pending`)).toBeTruthy();
    expect(within(rows[1]!).getByText(formatted('2026-11-17T00:00:00.000Z'))).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: `${copy}.loadMoreVersions` }));
    await waitFor(() => expect(within(screen.getByRole('list', { name: `${copy}.history` })).getAllByRole('listitem')).toHaveLength(3));
    expect(api.releases).toHaveBeenLastCalledWith('p1', 'c2');
    const oldServer = within(screen.getByRole('list', { name: `${copy}.history` })).getAllByRole('listitem')[2]!;
    expect(within(oldServer).getByText(formatted('2026-11-01T00:00:00.000Z'))).toBeTruthy();
    expect(within(oldServer).getByText(`${copy}.review.published`)).toBeTruthy();
  });

  it('rereads open release history on refresh and drops collapsed history until reopened', async () => {
    const at = '2026-11-18T00:00:00.000Z';
    const release = (reviewStatus: string) => ({ nextCursor: null, releases: [{ id: 'r2', version: '1.1.0', reviewStatus, publishedAt: at,
      review: reviewStatus === 'pending' ? null : { outcome: reviewStatus, decidedAt: at, reason: null, actorType: 'organization' } }] });
    api.releases.mockResolvedValueOnce(release('pending')).mockResolvedValueOnce(release('rejected'))
      .mockResolvedValueOnce(release('approved'));
    api.plugin.mockResolvedValue(plugin());
    render(<TeamPluginDetail pluginId="p1" memberId="m-li" orgName="Acme" localPlugins={[]} onStartPublish={vi.fn(async () => true)}
      renderHeaderAction={(refresh) => <button onClick={refresh}>refresh detail</button>} />);
    const history = () => screen.getByRole('list', { name: `${copy}.history` });
    await screen.findByRole('list', { name: `${copy}.history` });
    expect(within(history()).getByText(`${copy}.review.pending`)).toBeTruthy();
    fireEvent.click(screen.getByText('refresh detail'));
    await waitFor(() => expect(within(history()).getByText(`${copy}.review.rejected`)).toBeTruthy());
    expect(api.releases).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByText(`${copy}.history`));
    fireEvent.click(screen.getByText('refresh detail'));
    await waitFor(() => expect(api.plugin).toHaveBeenCalledTimes(3));
    expect(api.releases).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByText(`${copy}.history`));
    await waitFor(() => expect(within(history()).getByText(`${copy}.review.approved`)).toBeTruthy());
    expect(api.releases).toHaveBeenCalledTimes(3);
  });

  it('drops release history and a pending read on collapse and reads again when reopened', async () => {
    const at = '2026-11-18T00:00:00.000Z';
    let answerOld!: (value: unknown) => void;
    api.releases.mockReturnValueOnce(new Promise((resolve) => { answerOld = resolve; }))
      .mockResolvedValueOnce({ nextCursor: null, releases: [{ id: 'r2', version: '1.1.0', reviewStatus: 'rejected', publishedAt: at,
        review: { outcome: 'rejected', decidedAt: at, reason: null, actorType: 'organization' } }] });
    api.plugin.mockResolvedValue(plugin());
    render(<TeamPluginDetail pluginId="p1" memberId="m-li" orgName="Acme" localPlugins={[]} onStartPublish={vi.fn(async () => true)} />);
    await screen.findByRole('list', { name: `${team}.maintainers` });
    await waitFor(() => expect(api.releases).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('status')).toBeTruthy();
    fireEvent.click(screen.getByText(`${copy}.history`));
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    await act(async () => answerOld({ nextCursor: null, releases: [{ id: 'r2', version: '1.1.0', reviewStatus: 'pending', publishedAt: at, review: null }] }));
    expect(screen.queryByRole('list', { name: `${copy}.history` })).toBeNull();
    fireEvent.click(screen.getByText(`${copy}.history`));
    const history = await screen.findByRole('list', { name: `${copy}.history` });
    expect(within(history).getByText(`${copy}.review.rejected`)).toBeTruthy();
    expect(within(history).queryByText(`${copy}.review.pending`)).toBeNull();
    expect(api.releases).toHaveBeenCalledTimes(2);
  });

  it('reloads once when a change signal and a newer review result arrive together', async () => {
    const at = '2026-11-18T00:00:00.000Z';
    api.releases.mockResolvedValue({ nextCursor: null, releases: [{ id: 'r1', version: '1.0.0', reviewStatus: 'approved', publishedAt: at, review: null }] });
    const newer = plugin({ latestReviewEvent: { id: 'e2', kind: 'approved', at, releaseId: 'r1', actorType: 'organization' } });
    api.plugin.mockResolvedValueOnce(plugin()).mockResolvedValue(newer);
    const page = (signal: string) => <TeamPluginDetail pluginId="p1" memberId="m-li" orgName="Acme" localPlugins={[]}
      onStartPublish={vi.fn(async () => true)} refreshSignal={signal} />;
    const view = render(page('s1'));
    await screen.findByRole('list', { name: `${copy}.history` });
    expect(api.releases).toHaveBeenCalledTimes(1);
    reviews.updates = [{ pluginId: 'org:p1', key: 'e2', status: 'approved', unread: true }];
    view.rerender(page('s2'));
    await waitFor(() => expect(reviews.markRead).toHaveBeenCalledWith('org:p1', 'e2'));
    await waitFor(() => expect(api.releases).toHaveBeenCalledTimes(2));
    expect(api.plugin).toHaveBeenCalledTimes(2);
    expect(api.maintainers).toHaveBeenCalledTimes(2);
    reviews.updates = [{ pluginId: 'org:p1', key: 'e3', status: 'approved', unread: true }];
    view.rerender(page('s2'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reviews.markRead).not.toHaveBeenCalledWith('org:p1', 'e3');
    expect(api.plugin).toHaveBeenCalledTimes(2);
  });

  it('marks a new review result read only once the detail on screen carries that event', async () => {
    const at = '2026-11-18T00:00:00.000Z';
    const newer = plugin({ latestReviewEvent: { id: 'e2', kind: 'rejected', at, releaseId: 'r1', actorType: 'organization' } });
    const page = (signal: string) => <TeamPluginDetail pluginId="p1" memberId="m-li" orgName="Acme" localPlugins={[]}
      onStartPublish={vi.fn(async () => true)} refreshSignal={signal} />;
    const dot = () => within(screen.getByRole('region', { name: `${copy}.currentSubmission` }))
      .queryByRole('img', { name: `${copy}.unreadReview` });
    const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    for (const outcome of ['succeeds', 'fails'] as const) {
      cleanup();
      reviews.markRead.mockClear();
      reviews.updates = [];
      let answer!: { resolve: (value: unknown) => void; reject: (error: Error) => void };
      api.plugin.mockReset();
      api.plugin.mockResolvedValueOnce(plugin())
        .mockImplementationOnce(() => new Promise((resolve, reject) => { answer = { resolve, reject }; }));
      const view = render(page('s1'));
      await screen.findByRole('region', { name: `${copy}.currentSubmission` });
      await settle();
      reviews.updates = [{ pluginId: 'org:p1', key: 'e2', status: 'rejected', unread: true }];
      view.rerender(page('s2'));
      await waitFor(() => expect(api.plugin).toHaveBeenCalledTimes(2));
      await settle();
      expect(reviews.markRead).not.toHaveBeenCalled();
      expect(dot()).toBeNull();
      if (outcome === 'succeeds') {
        await act(async () => answer.resolve(newer));
        await waitFor(() => expect(reviews.markRead).toHaveBeenCalledWith('org:p1', 'e2'));
        expect(dot()).toBeTruthy();
      } else {
        await act(async () => answer.reject(new Error('[NETWORK_UNREACHABLE] offline')));
        await settle();
        expect(reviews.markRead).not.toHaveBeenCalled();
        expect(dot()).toBeNull();
      }
    }
  });

  it('offers a retry when the first detail read fails and recovers in place', async () => {
    api.plugin.mockRejectedValueOnce(new Error('[NETWORK_UNREACHABLE] offline')).mockResolvedValue(plugin());
    render(<TeamPluginDetail pluginId="p1" memberId="m-li" orgName="Acme" localPlugins={[]} onStartPublish={vi.fn(async () => true)} />);
    expect(await screen.findByRole('alert')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.audience.picker.retry' }));
    expect(await screen.findByRole('list', { name: `${team}.maintainers` })).toBeTruthy();
    expect(api.plugin).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('reads a failed detail or release history again once when the page recovers', async () => {
    const page = <TeamPluginDetail pluginId="p1" memberId="m-li" orgName="Acme" localPlugins={[]} onStartPublish={vi.fn(async () => true)} />;
    const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    api.plugin.mockRejectedValueOnce(new Error('[NETWORK_UNREACHABLE] offline')).mockResolvedValue(plugin());
    render(page);
    expect(await screen.findByRole('alert')).toBeTruthy();
    act(() => { window.dispatchEvent(new Event('online')); window.dispatchEvent(new Event('focus')); });
    expect(await screen.findByRole('list', { name: `${team}.maintainers` })).toBeTruthy();
    await settle();
    expect(api.plugin).toHaveBeenCalledTimes(2);
    act(() => { window.dispatchEvent(new Event('online')); });
    await settle();
    expect(api.plugin).toHaveBeenCalledTimes(2);

    cleanup();
    api.plugin.mockClear();
    api.releases.mockRejectedValueOnce(new Error('[NETWORK_UNREACHABLE] offline'));
    render(page);
    await screen.findByRole('list', { name: `${team}.maintainers` });
    await settle();
    const releases = api.releases.mock.calls.length;
    act(() => { window.dispatchEvent(new Event('online')); window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(api.releases.mock.calls.length).toBe(releases + 1));
    await settle();
    act(() => { window.dispatchEvent(new Event('online')); });
    await settle();
    expect(api.releases.mock.calls.length).toBe(releases + 1);
    expect(api.plugin).toHaveBeenCalledTimes(1);
  });

  it('reads failed maintainers and department names again once when the page recovers', async () => {
    const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    api.maintainers.mockRejectedValueOnce(new Error('[NETWORK_UNREACHABLE] offline'));
    api.departments.mockRejectedValueOnce(new Error('[NETWORK_UNREACHABLE] offline'))
      .mockResolvedValue([{ id: 'd-tech', name: '技术部', parentId: null, sortOrder: 1 }]);
    mount(plugin({ visibilityAudience: { type: 'matchAny', departmentIds: ['d-tech'] } }));
    const section = await screen.findByRole('region', { name: `${team}.maintainers` });
    expect(within(section).getByText(`${copy}.loadFailed`)).toBeTruthy();
    await settle();
    expect(api.departments).toHaveBeenCalledTimes(1);
    act(() => { window.dispatchEvent(new Event('online')); window.dispatchEvent(new Event('focus')); });
    expect(await screen.findByRole('list', { name: `${team}.maintainers` })).toBeTruthy();
    expect(await screen.findByText('技术部')).toBeTruthy();
    await settle();
    expect(api.maintainers).toHaveBeenCalledTimes(2);
    expect(api.departments).toHaveBeenCalledTimes(2);
    expect(api.plugin).toHaveBeenCalledTimes(1);
    act(() => { window.dispatchEvent(new Event('online')); });
    await settle();
    expect(api.maintainers).toHaveBeenCalledTimes(2);
    expect(api.departments).toHaveBeenCalledTimes(2);
  });

  describe('one owner per remote list', () => {
    const tech = [{ id: 'd-tech', name: '技术部', parentId: null, sortOrder: 1 }];
    const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    let offline = true;
    beforeEach(() => {
      offline = true;
      api.departments.mockImplementation(async () => {
        if (offline) throw new Error('[NETWORK_UNREACHABLE] offline');
        return tech;
      });
    });
    const openPicker = async () => {
      fireEvent.click(await screen.findByRole('button', { name: `${team}.edit` }));
      const dialog = await screen.findByRole('dialog');
      fireEvent.click(within(dialog).getByRole('button', { name: 'settings.ghosts.audience.add' }));
      return screen.findByRole('dialog', { name: `${pickerCopy}.title` });
    };

    it('does not ask a running maintainer read again when another section recovers first', async () => {
      let answer!: (value: PluginMaintainer[]) => void;
      api.maintainers.mockRejectedValueOnce(new Error('[NETWORK_UNREACHABLE] offline'))
        .mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
      mount(plugin({ visibilityAudience: { type: 'matchAny', departmentIds: ['d-tech'] } }));
      const section = await screen.findByRole('region', { name: `${team}.maintainers` });
      await waitFor(() => expect(within(section).getByText(`${copy}.loadFailed`)).toBeTruthy());
      await settle();
      offline = false;
      act(() => { window.dispatchEvent(new Event('online')); });
      expect(await screen.findByText('技术部')).toBeTruthy();
      expect(api.maintainers).toHaveBeenCalledTimes(2);
      act(() => { window.dispatchEvent(new Event('focus')); });
      await settle();
      expect(api.maintainers).toHaveBeenCalledTimes(2);
      await act(async () => answer(people));
      expect(await screen.findByRole('list', { name: `${team}.maintainers` })).toBeTruthy();
      expect(api.departments).toHaveBeenCalledTimes(2);
    });

    it('does not read departments again after the editor retry succeeded', async () => {
      mount(plugin({ visibilityAudience: { type: 'matchAny', departmentIds: ['d-tech'] } }));
      const picker = await openPicker();
      const retry = await within(picker).findByRole('button', { name: `${pickerCopy}.retry` });
      expect(api.departments).toHaveBeenCalledTimes(1);
      offline = false;
      fireEvent.click(retry);
      await waitFor(() => expect(within(picker).queryByRole('button', { name: `${pickerCopy}.retry` })).toBeNull());
      expect(within(picker).getAllByText('技术部').length).toBeGreaterThan(0);
      expect(api.departments).toHaveBeenCalledTimes(2);
      await settle();
      const reads = api.departments.mock.calls.length;
      act(() => { window.dispatchEvent(new Event('online')); window.dispatchEvent(new Event('focus')); });
      await settle();
      expect(api.departments.mock.calls.length).toBe(reads);
    });

    it('does not recover departments the detail no longer needs', async () => {
      mount(plugin());
      fireEvent.click(await screen.findByRole('button', { name: `${team}.edit` }));
      const dialog = await screen.findByRole('dialog');
      fireEvent.click(within(dialog).getByRole('radio', { name: 'settings.ghosts.audience.specified' }));
      const picker = await screen.findByRole('dialog', { name: `${pickerCopy}.title` });
      expect(await within(picker).findByRole('button', { name: `${pickerCopy}.retry` })).toBeTruthy();
      fireEvent.click(within(picker).getByRole('button', { name: `${pickerCopy}.cancel` }));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: `${pickerCopy}.title` })).toBeNull());
      const reads = api.departments.mock.calls.length;
      act(() => { window.dispatchEvent(new Event('online')); window.dispatchEvent(new Event('focus')); });
      await settle();
      expect(api.departments.mock.calls.length).toBe(reads);
      fireEvent.click(within(dialog).getByRole('button', { name: `${pickerCopy}.cancel` }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      act(() => { window.dispatchEvent(new Event('online')); });
      await settle();
      expect(api.departments.mock.calls.length).toBe(reads);
    });

    it('shows the department tree in the open picker once the page recovers the list', async () => {
      mount(plugin({ visibilityAudience: { type: 'matchAny', departmentIds: ['d-tech'] } }));
      const picker = await openPicker();
      expect(await within(picker).findByRole('button', { name: `${pickerCopy}.retry` })).toBeTruthy();
      offline = false;
      act(() => { window.dispatchEvent(new Event('online')); });
      await waitFor(() => expect(within(picker).queryByRole('button', { name: `${pickerCopy}.retry` })).toBeNull());
      expect(within(picker).getAllByText('技术部').length).toBeGreaterThan(0);
      await settle();
      expect(api.departments).toHaveBeenCalledTimes(2);
    });
  });

  it('says a failed maintainer search failed instead of showing no members', async () => {
    api.searchColleagues.mockRejectedValue(new Error('[NETWORK_UNREACHABLE] offline'));
    mount(plugin());
    fireEvent.click(await screen.findByRole('button', { name: `${team}.addMaintainer` }));
    const dialog = await screen.findByRole('dialog', { name: `${team}.addMaintainer` });
    fireEvent.change(within(dialog).getByRole('textbox', { name: `${team}.searchMaintainer` }), { target: { value: '王' } });
    expect((await within(dialog).findByRole('alert')).textContent).toBe(`${pickerCopy}.loadFailed`);
    expect(within(dialog).queryByText(`${pickerCopy}.noMembers`)).toBeNull();
  });

  it('reuses unexpired signed team plugin icon URLs across detail navigation and accepts replacement after load failure', async () => {
    __resetTeamPluginIconUrlCacheForTest();
    const firstUrl = 'https://oss.example.test/team-icon.png?sig=list';
    const rotatedUrl = 'https://oss.example.test/team-icon.png?sig=detail';
    const recoveredUrl = 'https://oss.example.test/team-icon.png?sig=recovered';
    const listItem = plugin({
      currentRelease: { id: 'r1', version: '1.0.0', reviewStatus: 'approved', icon: { url: firstUrl } },
    });
    expect(teamPluginIconUrl(listItem)).toBe(firstUrl);

    const detailItem = plugin({
      currentRelease: { id: 'r1', version: '1.0.0', reviewStatus: 'approved', icon: { url: rotatedUrl } },
    });
    mount(detailItem);
    await screen.findByRole('heading', { name: 'Meeting Notes' });
    const heroImg = document.querySelector('.plugin-detail-identity-icon img');
    expect(heroImg?.getAttribute('src')).toBe(firstUrl);

    fireEvent.error(heroImg!);
    const recoveredItem = plugin({
      currentRelease: { id: 'r1', version: '1.0.0', reviewStatus: 'approved', icon: { url: recoveredUrl } },
    });
    expect(teamPluginIconUrl(recoveredItem)).toBe(recoveredUrl);
    forgetTeamPluginIconUrl(recoveredItem);
    __resetTeamPluginIconUrlCacheForTest();
  });

  it('clears the retained icon when a refreshed team detail release has no icon', async () => {
    __resetTeamPluginIconUrlCacheForTest();
    const iconUrl = 'https://oss.example.test/team-icon-removed.png?sig=1';
    const withIcon = plugin({
      currentRelease: { id: 'r1', version: '1.0.0', reviewStatus: 'approved', icon: { url: iconUrl } },
    });
    const withoutIcon = plugin({
      currentRelease: { id: 'r2', version: '1.1.0', reviewStatus: 'approved' },
      latestRelease: { id: 'r2', version: '1.1.0', reviewStatus: 'approved' },
    });
    api.plugin.mockResolvedValueOnce(withIcon).mockResolvedValueOnce(withoutIcon);
    const view = render(<TeamPluginDetail pluginId="p1" memberId="m-li" orgName="Acme" localPlugins={[]} onStartPublish={vi.fn(async () => true)} refreshSignal="first" />);
    await screen.findByRole('heading', { name: 'Meeting Notes' });
    const heroImg = document.querySelector('.plugin-detail-identity-icon img');
    expect(heroImg?.getAttribute('src')).toBe(iconUrl);
    fireEvent.load(heroImg!);

    view.rerender(<TeamPluginDetail pluginId="p1" memberId="m-li" orgName="Acme" localPlugins={[]} onStartPublish={vi.fn(async () => true)} refreshSignal="second" />);
    await waitFor(() => expect(api.plugin).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(document.querySelector('.plugin-detail-identity-icon img')).toBeNull());
    expect(document.querySelector('.plugin-detail-identity-icon svg')).not.toBeNull();
    __resetTeamPluginIconUrlCacheForTest();
  });
});
