import { expect, it, vi } from 'vitest';
import { APP_NOT_RUNNING_CONFIRM_MS, APP_NOT_RUNNING_MAX_GAP_MS, createAppNotRunningDevices } from '../appNotRunningDevices';

function harness() {
  let at = 1_000_000;
  const devices = createAppNotRunningDevices(() => at);
  const changed = vi.fn();
  devices.subscribe(changed);
  return {
    devices,
    changed,
    advance: (ms: number) => { at += ms; },
    marked: () => [...devices.getSnapshot()],
  };
}

it('marks a computer only when it keeps failing for the whole confirmation time', () => {
  const h = harness();
  h.devices.noteNotRunning('mac');
  h.devices.noteNotRunning('mac');
  h.advance(APP_NOT_RUNNING_CONFIRM_MS - 1);
  h.devices.noteNotRunning('mac');
  expect(h.marked()).toEqual([]);
  h.advance(1);
  expect(h.marked()).toEqual([]);
  h.devices.noteNotRunning('mac');
  expect(h.marked()).toEqual(['mac']);
  h.devices.noteNotRunning('mac');
  expect(h.changed).toHaveBeenCalledTimes(1);
});

it('starts over after any answer and clears the mark at once', () => {
  const h = harness();
  h.devices.noteNotRunning('mac');
  h.advance(APP_NOT_RUNNING_CONFIRM_MS);
  h.devices.clear('mac');
  expect(h.changed).not.toHaveBeenCalled();
  h.devices.noteNotRunning('mac');
  expect(h.marked()).toEqual([]);
  h.advance(APP_NOT_RUNNING_CONFIRM_MS);
  h.devices.noteNotRunning('mac');
  expect(h.marked()).toEqual(['mac']);
  h.devices.clear('mac');
  expect(h.marked()).toEqual([]);
  expect(h.changed).toHaveBeenCalledTimes(2);
});

it('keeps computers apart and ignores a clock that moved back', () => {
  const h = harness();
  h.devices.noteNotRunning('');
  h.devices.noteNotRunning('mac');
  h.devices.noteNotRunning('mini');
  h.advance(-60_000);
  h.devices.noteNotRunning('mac');
  h.advance(APP_NOT_RUNNING_CONFIRM_MS);
  h.devices.noteNotRunning('mac');
  expect(h.marked()).toEqual(['mac']);
  h.advance(60_000);
  h.devices.noteNotRunning('mini');
  expect(h.marked()).toEqual(['mac', 'mini']);
  h.devices.clear('mac');
  expect(h.marked()).toEqual(['mini']);
  h.devices.clearAll();
  expect(h.marked()).toEqual([]);
});

it('still marks a computer that is only asked every couple of minutes', () => {
  const h = harness();
  h.devices.noteNotRunning('mac');
  h.advance(130_000);
  h.devices.noteNotRunning('mac');
  expect(h.marked()).toEqual(['mac']);
});

it('forgets a first failure on request without touching confirmed marks', () => {
  const h = harness();
  h.devices.noteNotRunning('mac');
  h.advance(APP_NOT_RUNNING_CONFIRM_MS);
  h.devices.noteNotRunning('mac');
  h.devices.noteNotRunning('mini');
  expect(h.devices.isUnconfirmed('mini')).toBe(true);
  h.devices.clearUnconfirmed();
  h.advance(APP_NOT_RUNNING_CONFIRM_MS);
  h.devices.noteNotRunning('mini');
  expect(h.marked()).toEqual(['mac']);
});

it('confirms again when nothing was asked for a long time', () => {
  const h = harness();
  h.devices.noteNotRunning('mac');
  h.advance(APP_NOT_RUNNING_MAX_GAP_MS + 1);
  h.devices.noteNotRunning('mac');
  expect(h.marked()).toEqual([]);
  h.advance(APP_NOT_RUNNING_CONFIRM_MS);
  h.devices.noteNotRunning('mac');
  expect(h.marked()).toEqual(['mac']);
});
