// @vitest-environment jsdom
import type { PeerAppUpdateRequest, PeerAppUpdateStatus } from '@cindy/device-link';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { SelfHostedRelayCommand } from '../../../../../shared/selfHostedRelay';
import { peerUpdateStore, SELF_UPDATE_TARGET_ID } from '../../peerAppUpdate';
import { cloudHostUpdateStore } from '../cloudHostUpdates';
import type { UpdatePlanDevice } from '../updatePlan';
import { changeUpdateQueue, readUpdateQueue } from '../updateQueueStore';
import {
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_CHECK_WATCHED_INTERVAL_MS,
  updateChecks,
  useUpdateAll,
} from '../useUpdateAll';
import { LATEST, OLD } from './fakeFleet';

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast }));
vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});

const device = (id: string, extra: Partial<UpdatePlanDevice> = {}): UpdatePlanDevice => ({
  id, online: true, version: OLD, block: null, silent: false, direct: true, busy: false, ...extra,
});
const DEVICES = [device('mini'), device('off', { online: false })];
const available: PeerAppUpdateStatus = {
  version: 1, state: 'available', currentVersion: OLD, targetVersion: LATEST, platform: 'darwin',
};
type Reply = { ok: true; result: unknown } | { ok: false; code: string; message: string };

describe('updating all computers from the dialog', () => {
  const asked: string[] = [];
  let answer: (id: string, request: PeerAppUpdateRequest) => Reply;
  let generation = 700;

  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse('2026-12-25T08:00:00Z') });
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    window.localStorage.clear();
    asked.length = 0;
    answer = () => ({ ok: true, result: available });
    vi.stubGlobal('electronAPI', {
      selfHostedRelay: {
        command: async (command: SelfHostedRelayCommand) => {
          if (command.type !== 'peer-app-update' && command.type !== 'self-app-update') throw new Error(command.type);
          const id = command.type === 'self-app-update' ? SELF_UPDATE_TARGET_ID : command.deviceId;
          asked.push(`${id} ${command.request.action}`);
          return { peerUpdate: answer(id, command.request) };
        },
      },
    });
    setDataOwnerGeneration('account-a', (generation += 1));
  });

  afterEach(() => {
    cleanup();
    changeUpdateQueue(() => null);
    peerUpdateStore.resetForTest();
    cloudHostUpdateStore.resetForTest();
    setDataOwnerGeneration(null, (generation += 1));
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  const render = async (initial: Partial<Parameters<typeof useUpdateAll>[0]> = {}) => {
    const view = renderHook((props: Partial<Parameters<typeof useUpdateAll>[0]>) => useUpdateAll({
      active: true, watched: false, devices: DEVICES, selfVersion: OLD, selfName: 'Book', ...props,
    }), { initialProps: initial });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    return view;
  };
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const countOf = (entry: string) => asked.filter((item) => item === entry).length;

  it('asks only computers that can answer', () => {
    const checks = updateChecks([
      ...DEVICES,
      device('blocked', { block: 'peer-off' }),
      device('silent', { silent: true }),
      device('dev', { version: '0.0.0' }),
      device('cloud', { cloudId: 'c1', online: false }),
    ], OLD);
    expect(checks.map(({ id }) => id)).toEqual([SELF_UPDATE_TARGET_ID, 'mini', 'c1']);
    expect(updateChecks([], '0.0.0')).toEqual([]);
  });

  it('checks on opening, then rarely, and more often while the page is looked at', async () => {
    const { rerender, unmount } = await render();
    expect(asked).toEqual([`${SELF_UPDATE_TARGET_ID} status`, 'mini status']);
    await pass(UPDATE_CHECK_INTERVAL_MS - 1);
    expect(countOf('mini status')).toBe(1);
    await pass(1);
    expect(countOf('mini status')).toBe(2);
    rerender({ watched: true });
    await pass(UPDATE_CHECK_WATCHED_INTERVAL_MS);
    expect(countOf('mini status')).toBe(3);
    unmount();
    await pass(UPDATE_CHECK_INTERVAL_MS);
    expect(countOf('mini status')).toBe(3);
  });

  it('stays quiet while the dialog is closed', async () => {
    await render({ active: false });
    await pass(UPDATE_CHECK_INTERVAL_MS);
    expect(asked).toEqual([]);
  });

  it('queues every computer that is behind and leaves this one for last', async () => {
    const { result } = await render();
    expect(result.current.plan).toMatchObject({ phase: 'ready', total: 2 });
    act(() => result.current.startAll());
    expect(readUpdateQueue()).toMatchObject({
      on: true,
      items: [{ id: 'mini', step: 'queued', to: LATEST }, { id: 'off', step: 'queued', to: LATEST }],
      self: { from: OLD, to: LATEST },
    });
    expect(result.current.plan.phase).toBe('running');
    act(() => result.current.skip(['off']));
    expect(result.current.plan.skipped.map((row) => row.id)).toEqual(['off']);
    act(() => result.current.stop());
    expect(readUpdateQueue()).toBeNull();
    expect(asked.filter((entry) => entry.endsWith('install'))).toEqual([]);
  });

  it('updates a single computer without starting the rest', async () => {
    const { result } = await render();
    act(() => result.current.updateNow({ id: 'mini', from: OLD, to: LATEST }, { force: true }));
    expect(readUpdateQueue()).toMatchObject({ on: false, items: [{ id: 'mini', now: Date.now(), force: true }] });
  });

  it('installs on this computer now and says why it could not', async () => {
    const { result } = await render();
    answer = (_id, request) => (request.action === 'install'
      ? { ok: false, code: 'IPC_ERROR', message: '[PEER_APP_UPDATE_BUSY] busy' }
      : { ok: true, result: available });
    await act(() => result.current.installSelf());
    expect(toast.error).toHaveBeenCalledWith('settings.remoteControl.v2.peerUpdate.toast.busy');
    expect(result.current.installingSelf).toBe(false);
    answer = () => ({ ok: true, result: { version: 1, accepted: true, state: 'relaunching', targetVersion: LATEST } });
    await act(() => result.current.installSelf());
    expect(result.current.plan.self.state).toBe('relaunching');
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it('lets this computer install once it is idle and takes that back', async () => {
    const { result } = await render({ devices: [DEVICES[1]!] });
    act(() => result.current.startAll());
    const waiting = { ...available, idleInstall: { targetVersion: LATEST, waitingFor: 'person' as const } };
    const requests: PeerAppUpdateRequest[] = [];
    answer = (_id, request) => {
      requests.push(request);
      return { ok: true, result: request.action === 'cancel-idle-install' ? available : waiting };
    };
    await act(() => result.current.installSelfWhenIdle());
    expect(requests).toEqual([{ action: 'install', expectedVersion: LATEST, whenIdle: true }]);
    expect(result.current.plan.self.state).toBe('waiting');
    expect(readUpdateQueue()?.self).toMatchObject({ idle: true });
    await act(() => result.current.cancelSelfIdleInstall());
    expect(result.current.plan.self.state).toBe('pending');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('tells whether an automatic-update choice reached every computer', async () => {
    const { result } = await render();
    answer = (id) => (id === 'mini'
      ? { ok: true, result: { ...available, autoRelaunchOnIdle: true } }
      : { ok: false, code: 'NOT_CONNECTED', message: '' });
    const reached: boolean[] = [];
    await act(async () => { reached.push(await result.current.setAutoUpdate(['mini'], { autoRelaunchOnIdle: true })); });
    await act(async () => { reached.push(await result.current.setAutoUpdate(['mini', 'off'], { autoRelaunchOnIdle: true })); });
    expect(reached).toEqual([true, false]);
  });

  it('asks everything again on request', async () => {
    const { result } = await render();
    let running!: Promise<void>;
    act(() => { running = result.current.recheck(); });
    expect(result.current.rechecking).toBe(true);
    await act(() => running);
    expect(result.current.rechecking).toBe(false);
    expect(countOf('mini status')).toBe(2);
  });
});
