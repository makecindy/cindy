// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Activity } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { BotModelRoute } from '../../../../shared/botModelChain';
import type { ModelGroupsConfig } from '../../../../shared/modelGroups';
import { RemoteBuddyModelsPage } from '../RemoteBuddyModelsPage';

type Device = 'B' | 'C';
type SettingsRequest = { input: { op: string }; resourceRef?: { id: string } };

const host = vi.hoisted(() => ({ invoke: vi.fn<(device: Device, channel: string, args: [SettingsRequest]) => Promise<unknown>>(), bots: ['B', 'C'].map((deviceId) => ({
  deviceId, deviceName: deviceId, id: 'buddy-1', name: `Buddy on ${deviceId}`,
})) }));

vi.mock('@/features/bots/useRemoteBots', () => ({ useRemoteBots: () => host.bots }));
vi.mock('@/features/bots/companionCloudStore', () => ({ useCompanionCloud: () => ({ enabled: false }) }));
vi.mock('@/features/bots/BotAvatar', () => ({ BotAvatar: () => null }));
vi.mock('@/features/bots/botPronounContext', () => ({ useBotTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/features/bots/BotModelChainEditor', () => ({
  BotModelChainEditor: ({ value, onChange, disabled, settingsRows, hostModelGroups }: {
    value: BotModelRoute[]; onChange(chain: BotModelRoute[]): void; disabled: boolean;
    settingsRows: { primaryLabel: string }; hostModelGroups?: ModelGroupsConfig;
  }) => (
    <div>
      <output aria-label={settingsRows.primaryLabel}>{value[0]?.model}</output>
      {hostModelGroups?.routes.map((group) => (
        <button key={group.id} type="button" disabled={disabled} onClick={() => onChange([{ ...value[0]!, modelGroup: group.id }])}>
          {`${settingsRows.primaryLabel} / ${group.name}`}
        </button>
      ))}
    </div>
  ),
}));

const route = (model: string, modelGroup?: string): BotModelRoute => ({
  harness: 'pi', model, providerId: null, effort: '', fastMode: false, ...(modelGroup ? { modelGroup } : {}),
});
const ok = (value: unknown) => ({ result: { ok: true, value }, effects: [] });
const profile = (device: Device, primary = route(`${device}-original`)) => ({
  id: 'buddy-1', name: `Buddy on ${device}`, currentVersion: 1, sessions: [],
  capabilities: { modelChain: [primary], modelChainOverride: [primary] },
});
const defaults = (device: Device, primary = route(`${device}-default`)) => ({
  modelChain: [primary], modelGroups: { routes: [{ id: `${device}-only`, name: `${device} only` }] },
});
const initialBots = host.bots;

function connect(
  handle: (device: Device, op: string) => unknown,
  getProfile: (device: Device, id: string | undefined) => unknown = (device) => ok({ profile: profile(device) }),
) {
  host.invoke.mockImplementation(async (device, _channel, [request]) => {
    const op = request.input.op;
    if (op === 'caps') return ok({ version: 1, ops: ['models.default', 'models.setDefault', 'profile.get', 'profile.update'] });
    if (op === 'profile.get') return getProfile(device, request.resourceRef?.id);
    return handle(device, op);
  });
}

const settingsCalls = (op: string) => host.invoke.mock.calls.flatMap(([device, , [request]]) =>
  request.input.op === op ? [{ device, ...request }] : []);

beforeEach(() => {
  host.bots = initialBots;
  host.invoke.mockReset();
  vi.stubGlobal('electronAPI', { deviceLink: { invoke: host.invoke } });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('requires a copyable default only when adding a buddy and waits for the saved chain', async () => {
  const user = userEvent.setup();
  const saved = Promise.withResolvers<unknown>();
  const following = {
    ...profile('B'), id: 'buddy-2', name: 'Following',
    capabilities: { modelChain: [route('inherited')], modelChainOverride: null },
  };
  host.bots = [...initialBots, { deviceId: 'B', deviceName: 'B', id: following.id, name: following.name }];
  const cleared = Promise.withResolvers<unknown>();
  connect((_device, op) => op === 'models.default' ? ok({ ...defaults('B'), modelChain: [] })
    : settingsCalls('models.setDefault').length === 1 ? saved.promise : cleared.promise,
    (device, id) => ok({ profile: id === following.id ? following : profile(device) }));
  render(<RemoteBuddyModelsPage deviceId="B" onBack={vi.fn()} />);
  const add = await screen.findByRole<HTMLButtonElement>('combobox', { name: 'modelGroups.buddies.addOwn' });
  const hint = screen.getByText('modelGroups.buddies.addOwnNeedsDefault');
  expect(add.getAttribute('aria-describedby')).toBe(hint.id);
  expect(add.disabled).toBe(true);
  const own = screen.getByRole<HTMLButtonElement>('button', { name: 'Buddy on B / B only' });
  expect(own.disabled).toBe(false);
  add.hasPointerCapture = () => false;
  await user.click(add);
  own.focus();
  await user.tab();
  expect(document.activeElement).not.toBe(add);
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(settingsCalls('profile.update')).toHaveLength(0);
  expect(settingsCalls('models.setDefault')).toHaveLength(0);

  const change = screen.getByRole('button', { name: 'modelGroups.buddies.defaultLabel / B only' });
  await user.click(change);
  expect(add.disabled).toBe(true);
  await act(async () => saved.resolve(ok({ modelChain: [route('B-saved')] })));
  const picker = () => screen.getByRole<HTMLButtonElement>('combobox', { name: 'modelGroups.buddies.addOwn' });
  expect(picker().disabled).toBe(false);
  expect(picker().hasAttribute('aria-describedby')).toBe(false);
  expect(screen.queryByText('modelGroups.buddies.addOwnNeedsDefault')).toBeNull();
  await user.click(change);
  expect(picker().disabled).toBe(true);
  await act(async () => cleared.resolve(ok({ modelChain: [] })));
  expect(picker().disabled).toBe(true);
  expect(screen.getByText('modelGroups.buddies.addOwnNeedsDefault').id).toBe(picker().getAttribute('aria-describedby'));
  expect(settingsCalls('profile.update')).toHaveLength(0);
});

it.each(['B', 'C'] as const)('writes C’s buddy on C even when %s’s catalog arrives first', async (first) => {
  const catalogs = { B: Promise.withResolvers<unknown>(), C: Promise.withResolvers<unknown>() };
  connect((device, op) => op === 'models.default' ? catalogs[device].promise
    : ok({ profile: profile(device, route(`${device}-resolved`, `${device}-only`)) }));
  const view = render(<RemoteBuddyModelsPage deviceId="B" onBack={vi.fn()} />);
  await waitFor(() => expect(settingsCalls('models.default')).toMatchObject([{ device: 'B' }]));
  view.rerender(<RemoteBuddyModelsPage deviceId="C" onBack={vi.fn()} />);
  await waitFor(() => expect(settingsCalls('models.default')).toMatchObject([{ device: 'B' }, { device: 'C' }]));

  const last = first === 'B' ? 'C' : 'B';
  await act(async () => catalogs[first].resolve(ok(defaults(first))));
  await act(async () => catalogs[last].resolve(ok(defaults(last))));

  expect(screen.queryByRole('button', { name: 'Buddy on C / B only' })).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: 'Buddy on C / C only' }));
  await waitFor(() => expect(settingsCalls('profile.update')).toMatchObject([{
    device: 'C', resourceRef: { id: 'buddy-1' }, input: { args: { patch: { capabilities: { modelChainOverride: [route('C-original', 'C-only')] } } } },
  }]));
  await waitFor(() => expect(screen.getByLabelText('Buddy on C').textContent).toBe('C-resolved'));
});

it.each(['B', 'C'] as const)('keeps both default saves with their original devices when %s responds first', async (first) => {
  const writes = { B: Promise.withResolvers<unknown>(), C: Promise.withResolvers<unknown>() };
  connect((device, op) => op === 'models.default' ? ok(defaults(device)) : writes[device].promise);
  const label = 'modelGroups.buddies.defaultLabel';
  const view = render(<RemoteBuddyModelsPage deviceId="B" onBack={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: `${label} / B only` }));
  await waitFor(() => expect(settingsCalls('models.setDefault')).toMatchObject([{ device: 'B' }]));
  view.rerender(<RemoteBuddyModelsPage deviceId="C" onBack={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: `${label} / C only` }));
  await waitFor(() => expect(settingsCalls('models.setDefault')).toMatchObject([{ device: 'B' }, { device: 'C' }]));

  const last = first === 'B' ? 'C' : 'B';
  await act(async () => writes[first].resolve(ok(defaults(first, route(`${first}-saved`)))));
  const expected = first === 'B' ? 'C-default' : 'C-saved';
  expect(screen.getByLabelText(label).textContent).toBe(expected);
  expect((screen.getByRole('button', { name: `${label} / C only` }) as HTMLButtonElement).disabled).toBe(first === 'B');
  await act(async () => writes[last].resolve(ok(defaults(last, route(`${last}-saved`)))));
  expect(screen.getByLabelText(label).textContent).toBe('C-saved');
});

it('keeps a saved default when an older same-device roster refresh finishes', async () => {
  const newBuddy = { deviceId: 'B', deviceName: 'B', id: 'buddy-2', name: 'New buddy on B' };
  const newProfile = Promise.withResolvers<unknown>();
  let hostDefault = route('B-default');
  connect((device, op) => {
    if (op === 'models.default') return ok(defaults(device, hostDefault));
    hostDefault = route('B-saved', 'B-only');
    return ok({ modelChain: [hostDefault] });
  }, (device, id) => id === newBuddy.id ? newProfile.promise : ok({ profile: profile(device) }));
  const label = 'modelGroups.buddies.defaultLabel';
  const page = <RemoteBuddyModelsPage deviceId="B" onBack={vi.fn()} />;
  const view = render(page);
  await screen.findByRole('button', { name: 'Buddy on B / B only' });

  host.bots = [...initialBots, newBuddy];
  view.rerender(<RemoteBuddyModelsPage deviceId="B" onBack={vi.fn()} />);
  await waitFor(() => expect(settingsCalls('profile.get')).toMatchObject([
    { resourceRef: { id: 'buddy-1' } }, { resourceRef: { id: newBuddy.id } },
  ]));
  expect(settingsCalls('models.default')).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: `${label} / B only` }));
  await waitFor(() => expect(screen.getByLabelText(label).textContent).toBe('B-saved'));

  await act(async () => newProfile.resolve(ok({ profile: { ...profile('B', route('B-new-buddy')), ...newBuddy } })));
  expect(screen.getByLabelText(newBuddy.name).textContent).toBe('B-new-buddy');
  expect(screen.getByLabelText(label).textContent).toBe('B-saved');

  hostDefault = route('B-updated-elsewhere');
  host.bots = initialBots;
  view.rerender(<RemoteBuddyModelsPage deviceId="B" onBack={vi.fn()} />);
  await waitFor(() => expect(screen.getByLabelText(label).textContent).toBe('B-updated-elsewhere'));
});

it.each(['hidden', 'visible'] as const)('settles a default save across Activity reentry when its receipt arrives while %s', async (receiptMode) => {
  const write = Promise.withResolvers<unknown>();
  const reentryRead = Promise.withResolvers<unknown>();
  const saved = route('B-saved', 'B-only');
  const resolveWrite = () => act(async () => write.resolve(ok({ modelChain: [saved] })));
  let defaultReads = 0;
  connect((device, op) => {
    if (op === 'models.default') return ++defaultReads === 1 ? ok(defaults(device)) : reentryRead.promise;
    return write.promise;
  });
  const label = 'modelGroups.buddies.defaultLabel';
  const button = () => screen.getByRole<HTMLButtonElement>('button', { name: `${label} / B only` });
  const page = <RemoteBuddyModelsPage deviceId="B" onBack={vi.fn()} />;
  const view = render(<Activity mode="visible">{page}</Activity>);
  fireEvent.click(await screen.findByRole('button', { name: `${label} / B only` }));
  await waitFor(() => expect(settingsCalls('models.setDefault')).toMatchObject([{ device: 'B' }]));

  view.rerender(<Activity mode="hidden">{page}</Activity>);
  expect(screen.queryByRole('button', { name: `${label} / B only` })).toBeNull();
  if (receiptMode === 'hidden') await resolveWrite();
  view.rerender(<Activity mode="visible">{page}</Activity>);
  await waitFor(() => expect(settingsCalls('models.default')).toHaveLength(2));
  if (receiptMode === 'visible') {
    expect(button().disabled).toBe(true);
    await resolveWrite();
  }
  expect(button().disabled).toBe(false);
  expect(screen.getByLabelText(label).textContent).toBe('B-saved');

  await act(async () => reentryRead.resolve(ok(defaults('B', receiptMode === 'hidden' ? saved : route('B-default')))));
  expect(button().disabled).toBe(false);
  expect(screen.getByLabelText(label).textContent).toBe('B-saved');
});

it('refreshes existing buddy profiles on Activity reentry even when the roster is unchanged', async () => {
  let hostProfile = profile('B');
  connect((device) => ok(defaults(device)), () => ok({ profile: hostProfile }));
  const page = <RemoteBuddyModelsPage deviceId="B" onBack={vi.fn()} />;
  const view = render(<Activity mode="visible">{page}</Activity>);
  expect((await screen.findByLabelText('Buddy on B')).textContent).toBe('B-original');

  view.rerender(<Activity mode="hidden">{page}</Activity>);
  hostProfile = { ...profile('B', route('B-updated-while-hidden')), currentVersion: 2 };
  view.rerender(<Activity mode="visible">{page}</Activity>);

  await waitFor(() => expect(screen.getByLabelText('Buddy on B').textContent).toBe('B-updated-while-hidden'));
  expect(settingsCalls('profile.get')).toMatchObject([
    { device: 'B', resourceRef: { id: 'buddy-1' } },
    { device: 'B', resourceRef: { id: 'buddy-1' } },
  ]);
});

it.each(['success', 'version conflict'] as const)('settles a buddy save across Activity reentry after %s', async (result) => {
  const write = Promise.withResolvers<unknown>();
  const reentryDefaults = Promise.withResolvers<unknown>();
  const postSaveProfile = Promise.withResolvers<unknown>();
  const savedProfile = { ...profile('B', route('B-saved')), currentVersion: 2 };
  const latestProfile = { ...profile('B', route('B-changed-on-host')), currentVersion: result === 'success' ? 3 : 2 };
  const buddyOnB = { device: 'B', resourceRef: { id: 'buddy-1' } };
  let defaultReads = 0;
  let profileReads = 0;
  connect((device, op) => {
    if (op === 'models.default') return ++defaultReads === 1 ? ok(defaults(device)) : reentryDefaults.promise;
    return write.promise;
  }, (device) => ++profileReads === 1 ? ok({ profile: profile(device) }) : postSaveProfile.promise);
  const button = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Buddy on B / B only' });
  const page = <RemoteBuddyModelsPage deviceId="B" onBack={vi.fn()} />;
  const view = render(<Activity mode="visible">{page}</Activity>);
  fireEvent.click(await screen.findByRole('button', { name: 'Buddy on B / B only' }));
  await waitFor(() => expect(settingsCalls('profile.update')).toMatchObject([buddyOnB]));

  view.rerender(<Activity mode="hidden">{page}</Activity>);
  view.rerender(<Activity mode="visible">{page}</Activity>);
  await waitFor(() => expect(settingsCalls('models.default')).toHaveLength(2));
  await act(async () => reentryDefaults.resolve(ok(defaults('B'))));
  expect(button().disabled).toBe(true);
  expect(settingsCalls('profile.get')).toMatchObject([buddyOnB]);

  await act(async () => write.resolve(result === 'success'
    ? ok({ profile: savedProfile })
    : { result: { ok: false, code: 'PRECONDITION_FAILED', message: 'Buddy profile changed' }, effects: [] }));
  await waitFor(() => expect(settingsCalls('profile.get')).toMatchObject([buddyOnB, buddyOnB]));
  await act(async () => postSaveProfile.resolve(ok({ profile: latestProfile })));

  expect(button().disabled).toBe(false);
  expect(screen.getByLabelText('Buddy on B').textContent).toBe('B-changed-on-host');
});
