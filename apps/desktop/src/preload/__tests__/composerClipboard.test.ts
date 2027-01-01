import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ on: vi.fn(), send: vi.fn(), invoke: vi.fn() }));
vi.mock('electron', () => ({ ipcRenderer: mocks }));

import { createComposerClipboardBridge } from '../composerClipboard';

const entry = (id: string, content: string) => ({ id: id.repeat(32), kind: 'chips', content, createdAt: Date.now() });

beforeEach(() => {
  mocks.on.mockReset();
  mocks.send.mockReset();
  mocks.invoke.mockReset().mockResolvedValue([]);
});

it('registers copies under unpredictable ids and resolves them immediately', () => {
  const bridge = createComposerClipboardBridge();
  const first = bridge.register('chips', 'one')!;
  const second = bridge.register('chips', 'one')!;
  expect(first).toMatch(/^[0-9a-f]{32}$/);
  expect(second).not.toBe(first);
  expect(bridge.resolve('chips', first)).toBe('one');
  expect(bridge.resolve('mention', first)).toBeNull();
  expect(mocks.send).toHaveBeenCalledWith('clipboard:composer-register', expect.objectContaining({ id: first, content: 'one' }));
  expect(bridge.register('chips', '')).toBeNull();
});

it('learns copies made before and after its composer opened', async () => {
  mocks.invoke.mockResolvedValue([entry('a', 'earlier'), { id: 'invalid' }]);
  const bridge = createComposerClipboardBridge();
  expect(mocks.invoke).not.toHaveBeenCalled();
  bridge.prepare();
  bridge.prepare();
  expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith('clipboard:composer-list');
  await vi.waitFor(() => expect(bridge.resolve('chips', 'a'.repeat(32))).toBe('earlier'));
  const [channel, listener] = mocks.on.mock.calls[0];
  expect(channel).toBe('clipboard:composer-registered');
  listener({}, entry('b', 'later'));
  expect(bridge.resolve('chips', 'b'.repeat(32))).toBe('later');
});
