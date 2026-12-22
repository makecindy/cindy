// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteText } from '@cindy/device-link';
import type { AlertButton } from 'react-native';
import idDevices from '@/i18n/locales/id/devices.json';
import type { CompanionProfileData } from '@/session/companionProfileData';

const h = vi.hoisted(() => ({
  alert: vi.fn(), t: vi.fn((key: string) => key), read: vi.fn(), apply: vi.fn(), openLink: vi.fn(async (_deviceId: string) => undefined),
}));
vi.mock('react-native', () => ({ Alert: { alert: h.alert } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: h.t, i18n: { language: 'id' } }) }));
vi.mock('@/device-link/remoteResources', () => ({ invokeRemoteResourceAction: h.apply }));
vi.mock('@/session/companionProfileData', () => ({ loadCompanionProfile: h.read }));
import { useCompanionAutomations } from '@/session/useCompanionAutomations';

type Input = Parameters<typeof useCompanionAutomations>[0];
type ShownAlert = [string, string | undefined, AlertButton[]];

const confirmation = { title: 'Pause automation "Daily report"?', body: 'This automation has 1 execution currently in progress.' };
const profile = (confirmLabel?: RemoteText): CompanionProfileData => ({
  resource: { ref: { collectionId: 'teammates', kind: 'bot', id: 'buddy' }, display: { title: 'Buddy' }, links: [], revision: 'v1' },
  panels: [{ id: 'automations', text: '', title: 'Automations', values: { x: true },
    entries: [{ id: 'x', title: 'Daily report', resourceId: 'settings:buddy/automations/x' }],
    action: { id: 'automations', label: 'Automations', confirmation: confirmLabel === undefined ? confirmation : { ...confirmation, confirmLabel } } }],
});
const input = (): Input => ({
  invoke: vi.fn() as unknown as Input['invoke'], openLink: h.openLink as unknown as Input['openLink'],
  deviceId: 'mac', deviceName: 'Mac', botRef: { collectionId: 'teammates', kind: 'bot', id: 'buddy' }, resourceId: 'settings:buddy/automations',
  online: true, visible: true, binding: 'owner/mac/buddy', locale: 'id',
});

async function mount(confirmLabel?: RemoteText) {
  h.read.mockResolvedValue(profile(confirmLabel));
  const { result } = renderHook(() => useCompanionAutomations(input()));
  await act(async () => {
    await h.openLink.mock.results[0]!.value;
    await h.read.mock.results[0]!.value;
  });
  expect(result.current.rows).toEqual([{ id: 'x', title: 'Daily report', on: true }]);
  return result;
}
const turnOff = (result: { current: ReturnType<typeof useCompanionAutomations> }) => {
  act(() => result.current.toggle('x', false));
  return h.alert.mock.calls.at(-1) as ShownAlert;
};

describe('companion automation confirm labels', () => {
  beforeEach(() => { vi.clearAllMocks(); h.t.mockReset(); h.t.mockImplementation((key: string) => key); });
  afterEach(cleanup);

  it('takes the cancel label from the shared devices key and keeps the host title and body', async () => {
    const [title, body, buttons] = turnOff(await mount());
    expect([title, body]).toEqual([confirmation.title, confirmation.body]);
    expect(h.t).toHaveBeenCalledWith('devices.common.cancel');
    expect(buttons[0]).toEqual({ text: 'devices.common.cancel', style: 'cancel' });
  });

  it('labels the confirm button instead of a bare OK when the host sends no confirmLabel', async () => {
    const [, , buttons] = turnOff(await mount());
    expect(buttons[1]!.text).not.toBe('OK');
    expect(h.t).toHaveBeenCalledWith('devices.companionProfile.confirmToggleOff');
    expect(buttons[1]).toEqual({ text: 'devices.companionProfile.confirmToggleOff', style: 'destructive', onPress: expect.any(Function) });
  });

  it('uses a host confirmLabel verbatim', async () => {
    const [, , buttons] = turnOff(await mount('Pause'));
    expect(buttons[1]).toMatchObject({ text: 'Pause', style: 'destructive' });
    expect(h.t).not.toHaveBeenCalledWith('devices.companionProfile.confirmToggleOff');
  });

  it('gives Indonesian users the cancel label in their language instead of the English fallback', async () => {
    h.t.mockImplementation(key => key.slice(key.indexOf('.') + 1).split('.').reduce<unknown>((node, part) => (node as Record<string, unknown>)[part], idDevices) as string);
    const [, , buttons] = turnOff(await mount());
    expect(buttons[0]!.text).toBe(idDevices.common.cancel);
    expect(buttons[0]!.text).not.toBe('Cancel');
  });
});

describe('companion automation toggle failure', () => {
  beforeEach(vi.clearAllMocks);
  afterEach(cleanup);

  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  const offProfile = (): CompanionProfileData => { const base = profile(); return { ...base, panels: [{ ...base.panels[0]!, values: { x: false } }] }; };
  const mountWith = async (props: Input) => {
    const view = renderHook((next: Input) => useCompanionAutomations(next), { initialProps: props });
    await settle();
    return view;
  };
  const shown = async () => {
    h.read.mockResolvedValue(offProfile());
    const props = input();
    const view = await mountWith(props);
    expect(view.result.current.rows).toEqual([{ id: 'x', title: 'Daily report', on: false }]);
    return { ...view, props };
  };
  const failedToggle = async () => {
    const view = await shown();
    h.apply.mockRejectedValueOnce(new Error('host rejected'));
    act(() => view.result.current.toggle('x', true));
    await settle();
    expect(h.apply).toHaveBeenCalledOnce();
    return view;
  };

  it('keeps error true after a failed toggle when the resync load succeeds', async () => {
    const { result } = await failedToggle();
    expect(h.read).toHaveBeenCalledTimes(2);
    expect(result.current.pending).toBeNull();
    expect(result.current.rows).toEqual([{ id: 'x', title: 'Daily report', on: false }]);
    expect(result.current.error).toBe(true);
  });

  it('raises the flag on failure and keeps it when the resync lands later', async () => {
    const { result } = await shown();
    let finish!: (value: CompanionProfileData) => void;
    h.apply.mockRejectedValueOnce(new Error('host rejected'));
    h.read.mockImplementationOnce(() => new Promise<CompanionProfileData>(resolve => { finish = resolve; }));
    act(() => result.current.toggle('x', true));
    await settle();
    expect(result.current.pending).toBeNull();
    expect(result.current.error).toBe(true);
    await act(async () => { finish(offProfile()); });
    expect(result.current.error).toBe(true);
  });

  it('keeps the flag when the resync load fails too', async () => {
    const { result } = await shown();
    h.apply.mockRejectedValueOnce(new Error('host rejected'));
    h.read.mockRejectedValueOnce(new Error('link dropped'));
    act(() => result.current.toggle('x', true));
    await settle();
    expect(h.read).toHaveBeenCalledTimes(2);
    expect(result.current.error).toBe(true);
  });

  it('clears the flag when the next toggle starts and keeps it clear when that toggle succeeds', async () => {
    const { result } = await failedToggle();
    expect(result.current.error).toBe(true);
    let finish!: (value: unknown) => void;
    h.apply.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    act(() => result.current.toggle('x', true));
    expect(result.current.error).toBe(false);
    expect(result.current.pending).toBe('x');
    await settle();
    expect(h.apply).toHaveBeenCalledTimes(2);
    expect(result.current.pending).toBe('x');
    await act(async () => { finish({ effects: [] }); });
    await settle();
    expect(result.current.pending).toBeNull();
    expect(result.current.error).toBe(false);
  });

  it('clears the flag when the binding changes', async () => {
    const { result, rerender, props } = await failedToggle();
    expect(result.current.error).toBe(true);
    rerender({ ...props, binding: 'owner/mac/buddy/again' });
    await settle();
    expect(h.read).toHaveBeenCalledTimes(3);
    expect(result.current.error).toBe(false);
    expect(result.current.rows).toEqual([{ id: 'x', title: 'Daily report', on: false }]);
  });

  it('keeps the flag while offline and clears it once a regular reload succeeds', async () => {
    const { result, rerender, props } = await failedToggle();
    expect(result.current.error).toBe(true);
    rerender({ ...props, online: false });
    await settle();
    expect(h.read).toHaveBeenCalledTimes(2);
    expect(result.current.error).toBe(true);
    rerender(props);
    await settle();
    expect(h.read).toHaveBeenCalledTimes(3);
    expect(result.current.error).toBe(false);
  });

  it('flags a failed first read', async () => {
    h.read.mockRejectedValueOnce(new Error('offline'));
    const { result } = await mountWith(input());
    expect(h.read).toHaveBeenCalledOnce();
    expect(result.current.rows).toBeNull();
    expect(result.current.error).toBe(true);
  });
});
