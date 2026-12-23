// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { useEffect } from 'react';
import { act, renderHook } from '@testing-library/react';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { useRemoteSyncTask } from '@/device-link/remoteSyncTask';
import {
  useDeviceSessionListVersionSync,
  type DeviceSessionListVersionSyncOptions,
} from '@/session/useDeviceSessionListVersionSync';

type SyncInput = DeviceSessionListVersionSyncOptions;
const listQueryScope = {};

function useScopedListScreen({ loadSessions, screenFocused, appStateActive, sessionListVersion }: SyncInput) {
  useEffect(() => {
    void loadSessions();
  }, [loadSessions, listQueryScope]);
  useDeviceSessionListVersionSync({ loadSessions, screenFocused, appStateActive, sessionListVersion });
}

function mountWith(useHarness: (input: SyncInput) => void, initial: Partial<SyncInput> = {}) {
  const input: SyncInput = {
    appStateActive: true,
    loadSessions: vi.fn(async () => {}),
    screenFocused: true,
    sessionListVersion: 0,
    ...initial,
  };
  const hooked = renderHook((next: Partial<SyncInput> = {}) => {
    Object.assign(input, next);
    useHarness(input);
  });
  return { loadSessions: input.loadSessions, rerender: hooked.rerender };
}

describe('device session list version sync', () => {
  it('leaves the mount sync to the list-scope effect once a schedule event has touched the list', () => {
    const { loadSessions } = mountWith(useScopedListScreen, { sessionListVersion: 3 });
    expect(loadSessions).toHaveBeenCalledTimes(1);
  });

  it('runs the list sync task once on mount through the remote sync runner', async () => {
    const syncSessions = vi.fn(async () => {});
    renderHook(() => {
      const loadSessions = useRemoteSyncTask(syncSessions);
      useScopedListScreen({ appStateActive: true, loadSessions, screenFocused: true, sessionListVersion: 3 });
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(syncSessions).toHaveBeenCalledTimes(1);
  });

  it('still reloads on every later version bump, focus regain and foreground', () => {
    const { loadSessions, rerender } = mountWith(useScopedListScreen, { sessionListVersion: 3 });
    rerender({ sessionListVersion: 4 });
    expect(loadSessions).toHaveBeenCalledTimes(2);
    rerender({ screenFocused: false });
    expect(loadSessions).toHaveBeenCalledTimes(2);
    rerender({ screenFocused: true });
    expect(loadSessions).toHaveBeenCalledTimes(3);
    rerender({ appStateActive: false });
    expect(loadSessions).toHaveBeenCalledTimes(3);
    rerender({ appStateActive: true });
    expect(loadSessions).toHaveBeenCalledTimes(4);
  });

  it('consumes the skipped pass while the screen is inactive and reloads once it becomes eligible', () => {
    const background = mountWith(useDeviceSessionListVersionSync, { appStateActive: false, sessionListVersion: 3 });
    expect(background.loadSessions).not.toHaveBeenCalled();
    background.rerender({ appStateActive: true });
    expect(background.loadSessions).toHaveBeenCalledTimes(1);
    const blurred = mountWith(useDeviceSessionListVersionSync, { screenFocused: false, sessionListVersion: 3 });
    expect(blurred.loadSessions).not.toHaveBeenCalled();
    blurred.rerender({ screenFocused: true });
    expect(blurred.loadSessions).toHaveBeenCalledTimes(1);
  });

  it('adds nothing on a fresh mount before any schedule event has touched the list', () => {
    const { loadSessions, rerender } = mountWith(useDeviceSessionListVersionSync, { sessionListVersion: 0 });
    expect(loadSessions).not.toHaveBeenCalled();
    rerender({ sessionListVersion: 1 });
    expect(loadSessions).toHaveBeenCalledTimes(1);
  });
});

it('wires the scoped task list route through the hook instead of a second inline mount effect', () => {
  const route = ts.createSourceFile(
    'screen.tsx',
    readFileSync('app/devices/[deviceId].tsx', 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const effects: string[] = [];
  const versionSyncCalls: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(route);
      if (callee === 'useEffect') {
        effects.push(node.arguments.map(argument => argument.getText(route)).join(' '));
      }
      if (callee === 'useDeviceSessionListVersionSync') {
        versionSyncCalls.push(node.arguments[0]?.getText(route) ?? '');
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(route);
  expect(effects.filter(effect => effect.includes('sessionListVersion'))).toEqual([]);
  expect(versionSyncCalls).toHaveLength(1);
  expect(versionSyncCalls[0]).toContain('scheduleEventSnapshot.sessionListVersion');
});
