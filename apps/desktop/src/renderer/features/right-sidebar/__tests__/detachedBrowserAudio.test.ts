// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { WebviewTag } from 'electron';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { useHiddenPageAudioMute } from '../plugins/web-browser/useHiddenPageAudioMute';

const expose = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: expose },
  ipcRenderer: Object.assign(new EventEmitter(), { sendSync: vi.fn() }),
  webUtils: {},
}));

let ipc: EventEmitter;
beforeAll(async () => {
  ipc = (await import('electron')).ipcRenderer;
  await import('../../../../preload/sidebarWindowPreload');
});

function broadcast(hidden: boolean, physicalHidden?: boolean) {
  act(() => { ipc.emit('window-hidden-change', {}, hidden, physicalHidden); });
}

beforeEach(() => {
  vi.stubGlobal('electronAPI', expose.mock.calls.find(([name]) => name === 'electronAPI')![1]);
  broadcast(false);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mountPage() {
  const setAudioMuted = vi.fn();
  const guest = Object.assign(document.createElement('webview'), {
    isAudioMuted: () => false, setAudioMuted,
  });
  renderHook(() => useHiddenPageAudioMute(guest as WebviewTag, true));
  return setAudioMuted;
}

it('keeps detached browser audio playing when only rendering is suspended', () => {
  const mute = mountPage();
  broadcast(true, false);
  expect(mute).not.toHaveBeenCalled();
});

it('replays physical visibility to a detached browser mounted under the cover', () => {
  broadcast(true, false);
  const mute = mountPage();
  expect(mute).not.toHaveBeenCalled();
});

it('mutes on minimize and restores audio on show with single-flag broadcasts', () => {
  const mute = mountPage();
  broadcast(true);
  expect(mute).toHaveBeenLastCalledWith(true);
  broadcast(false);
  expect(mute).toHaveBeenLastCalledWith(false);
});
