import { ipcRenderer } from 'electron';
import { expect, it, vi } from 'vitest';
import { createLatchedBooleanBridge } from '../latchedBoolean';

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return { ipcRenderer: new EventEmitter() };
});

it('gives a page that opens during a lock the current state, separately for each channel', () => {
  const locked = createLatchedBooleanBridge('locked');
  const other = createLatchedBooleanBridge('other');
  ipcRenderer.emit('locked', {}, true);
  const page = vi.fn();
  const unrelated = vi.fn();
  locked(page);
  other(unrelated);
  ipcRenderer.emit('locked', {}, false);
  expect(page.mock.calls).toEqual([[true], [false]]);
  expect(unrelated.mock.calls).toEqual([[false]]);
});
