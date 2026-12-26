// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  __resetDeviceStatusModalStoreForTests,
  closeDeviceStatusModal,
  isDeviceStatusModalOpen,
  openDeviceStatusModal,
  selectDeviceStatusPage,
  settleDeviceStatusDefault,
  showDeviceStatusList,
  useDeviceStatusModalState,
} from '../deviceStatusModalStore';

describe('page shown by the status dialog', () => {
  beforeEach(__resetDeviceStatusModalStoreForTests);
  const open = (options?: Parameters<typeof openDeviceStatusModal>[0]) => {
    const { result } = renderHook(useDeviceStatusModalState);
    act(() => openDeviceStatusModal(options));
    return result;
  };

  it('starts on the list and leaves the first page to what needs attention', () => {
    const state = open();
    expect(state.current).toMatchObject({ open: true, tab: 'devices', deviceId: null, pane: 'list' });
    act(() => settleDeviceStatusDefault('mini'));
    expect(state.current).toMatchObject({ tab: 'devices', deviceId: 'mini', pane: 'list' });
  });

  it('falls back to this computer when nothing needs attention', () => {
    const state = open();
    act(() => settleDeviceStatusDefault(null));
    expect(state.current).toMatchObject({ tab: 'this-device', deviceId: null, pane: 'list' });
  });

  it('never moves away from a page that was asked for', () => {
    const state = open({ focusDeviceId: 'win', highlightNewIds: ['win'] });
    act(() => settleDeviceStatusDefault('mini'));
    expect(state.current).toMatchObject({ deviceId: 'win', pane: 'detail', highlightNewIds: ['win'] });
    act(() => selectDeviceStatusPage('updates', 'ignored'));
    act(() => settleDeviceStatusDefault('mini'));
    expect(state.current).toMatchObject({ tab: 'updates', deviceId: null, pane: 'detail' });
  });

  it('goes back to the list on small windows and forgets everything when closed', () => {
    const state = open({ tab: 'network' });
    act(showDeviceStatusList);
    expect(state.current).toMatchObject({ tab: 'network', pane: 'list' });
    act(closeDeviceStatusModal);
    expect(isDeviceStatusModalOpen()).toBe(false);
    act(() => settleDeviceStatusDefault('mini'));
    expect(state.current).toMatchObject({ open: false, tab: 'devices', deviceId: null, highlightNewIds: [] });
  });
});
