import { it, expect, vi } from 'vitest';
import { createCloudLoginWindowAdapter } from '../m8CloudLoginWindow';

it('requires the trusted opener and the actual login sender even when a different sender presents the same ids and generation', async () => {
  const opener = { id: 1 }, window = { id: 2 };
  const revoked = new Set<number>();
  const target = { deviceId: 'fixture', name: 'fixture', ordinal: 1, loginRequired: true };
  const ready = vi.fn(), present = vi.fn(() => window);
  const adapter = createCloudLoginWindowAdapter({
    manager: {
      nextGeneration: () => 3, present, assertCurrent: () => target,
      assertSender(sender) { if (sender !== window) throw Error('WRONG_WINDOW'); },
      controller: { markRendererReady: ready }, reset: vi.fn(), focus: vi.fn(),
    },
    authority: () => ({ assertCurrent() {}, assertWritable() {} }),
    login: { identity: () => null, http: { async request() { throw Error('unexpected request'); } } },
    async attemptFetch() { throw Error('unexpected fetch'); },
    candidates: async () => [target], completed: vi.fn(), revision: () => 1, isOpener: sender => sender === opener,
  });
  function document(sender: typeof window) {
    return adapter.identify(sender, { id: sender.id, revision: 1,
      assertCurrent() { if (revoked.has(sender.id)) throw Error('RETIRED'); } });
  }
  const origin = document(opener);
  expect(() => adapter.forDocument({ ...origin })).toThrow();
  expect(() => adapter.forDocument(document({ ...opener })).open('fixture')).toThrow();
  expect(present).not.toHaveBeenCalled();
  await adapter.forDocument(origin).open('fixture');
  expect(present).toHaveBeenCalledOnce();
  const alien = adapter.forDocument(document({ ...window }));
  expect(alien.ready).toThrow('WRONG_WINDOW');
  expect(() => alien.close(3)).toThrow('WRONG_WINDOW');
  expect(ready).not.toHaveBeenCalled();
  const login = adapter.forDocument(document(window));
  expect(login.ready().generation).toBe(3);
  expect(ready.mock.calls).toEqual([[window]]);
  revoked.add(window.id);
  expect(login.ready).toThrow('RETIRED');
});
