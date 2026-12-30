// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { handleIncomingDeepLink, setDeepLinkMainWindow, takePendingDeepLink } from '../../../main/deepLink';
import { drainPendingDeepLinks } from '../pendingDeepLinks';

vi.mock('electron', () => ({ app: { focus: vi.fn() }, BrowserWindow: class {} }));
vi.mock('../../../main/logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() }) }));

afterEach(() => {
  setDeepLinkMainWindow(null);
  while (takePendingDeepLink()) continue;
});

it('delivers both ask links in order on the first renderer pull during startup', async () => {
  handleIncomingDeepLink('cindy://ask?prompt=first+prompt', 'cold-start-argv');
  handleIncomingDeepLink('cindy://ask?plugin=cindy-github', 'second-instance');
  const receive = vi.fn();
  await drainPendingDeepLinks(async () => takePendingDeepLink(), receive);
  expect(receive.mock.calls).toEqual([
    [{ type: 'ask', prompt: 'first prompt' }],
    [{ type: 'ask', plugin: 'cindy-github' }],
  ]);
  expect(takePendingDeepLink()).toBeNull();
});

it('keeps a legacy ask prompt intact when login refocuses the app', async () => {
  handleIncomingDeepLink('xdt-maker://ask?prompt=%E6%9F%A5%2B1', 'open-url');
  handleIncomingDeepLink('cindy://focus/desktop-login', 'open-url');
  const receive = vi.fn();
  await drainPendingDeepLinks(async () => takePendingDeepLink(), receive);
  expect(receive).toHaveBeenCalledExactlyOnceWith({ type: 'ask', prompt: '查+1' });
});

it('leaves pending ask links for the main window when a secondary window starts first', async () => {
  handleIncomingDeepLink('cindy://ask?plugin=cindy-github&namespace=_root', 'open-url');
  const previous = window.location.href;
  try {
    window.history.replaceState(null, '', '?secondaryWindow=1');
    await drainPendingDeepLinks(async () => takePendingDeepLink(), vi.fn());
  } finally {
    window.history.replaceState(null, '', previous);
  }
  expect(takePendingDeepLink()).toEqual({ type: 'ask', plugin: 'cindy-github', namespace: null });
});

it.each([
  ['repeated prompt', ['prompt=hello', 'prompt=hello', 'prompt=hello'], [{ type: 'ask', prompt: 'hello' }]],
  ['changed prompt', ['prompt=old', 'prompt=new'], [{ type: 'ask', prompt: 'new' }]],
  ['repeated plugin', ['plugin=missing', 'plugin=missing', 'plugin=missing'], [{ type: 'ask', plugin: 'missing' }]],
  ['changed plugin after prompt', ['prompt=hello', 'plugin=first', 'plugin=second'], [
    { type: 'ask', prompt: 'hello' }, { type: 'ask', plugin: 'second' },
  ]],
  ['new prompt after plugin', ['prompt=old', 'plugin=first', 'prompt=new'], [{ type: 'ask', prompt: 'new' }]],
] as const)('delivers only the effective startup ask links for %s', async (_, queries, expected) => {
  for (const query of queries) handleIncomingDeepLink(`cindy://ask?${query}`, 'open-url');
  const receive = vi.fn();
  await drainPendingDeepLinks(async () => takePendingDeepLink(), receive);
  expect(receive.mock.calls.map(([payload]) => payload)).toEqual(expected);
});
