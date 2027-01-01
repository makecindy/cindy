import assert from 'node:assert/strict';
import test from 'node:test';
import { createLinkSettingsObservations, type DesktopSettingsListener } from './settingsObservationLinksCore.ts';

function harness() {
  const windows: Array<{ callback: () => void; released: number }> = [];
  const observers: DesktopSettingsListener[] = [];
  const state = { onSubscribe: undefined as ((callback: () => void) => void) | undefined, onRelease: undefined as ((callback: () => void) => void) | undefined };
  const links = createLinkSettingsObservations<object, object, object, object, object>({
    enabled: true,
    create(committed) {
      observers.push(committed);
      return { attach: () => ({}), binding: () => undefined, retire: () => {} };
    },
    onMainWindow(callback) {
      const entry = { callback, released: 0 };
      windows.push(entry);
      state.onSubscribe?.(callback);
      return () => {
        entry.released++;
        state.onRelease?.(callback);
      };
    },
  });
  const start = () => links.start(hook => {
    hook.desktopSettings?.({}, () => ({}));
    return {};
  });
  const queued = () => windows.map(({ callback }) => callback);
  return { links, windows, observers, state, start, queued };
}

test('a main-window signal already queued when its subscriber leaves or the observation closes is not delivered, and each source subscription is released', () => {
  const h = harness();
  h.start();
  const seen: string[] = [];
  const listen = (name: string) => h.links.onDesktopSettingsCommitted(version => { seen.push(`${name}:${version}`); });
  const offFirst = listen('first');
  listen('second');
  const take = () => seen.splice(0);
  const queued = h.queued();
  for (const deliver of queued) deliver();
  h.observers[0]('v1');
  assert.deepEqual(take(), ['first:undefined', 'second:undefined', 'first:v1', 'second:v1']);

  offFirst();
  assert.deepEqual(h.windows.map(({ released }) => released), [1, 0]);
  for (const deliver of queued) deliver();
  h.observers[0]('v2');
  assert.deepEqual(take(), ['second:undefined', 'second:v2']);

  h.state.onRelease = deliver => { deliver(); };
  h.links.dispose();
  assert.equal(h.windows[1].released, 1);
  for (const deliver of queued) deliver();
  h.observers[0]('v3');
  assert.deepEqual(take(), []);
});

test('a subscriber that is removed or closed out by an earlier one is skipped in the same round', () => {
  const h = harness();
  h.start();
  const seen: string[] = [];
  let offSecond = () => {};
  h.links.onDesktopSettingsCommitted(version => {
    seen.push(`first:${version}`);
    if (version === 'v1') offSecond();
    if (version === 'v2') h.links.dispose();
  });
  offSecond = h.links.onDesktopSettingsCommitted(version => { seen.push(`second:${version}`); });
  h.links.onDesktopSettingsCommitted(version => { seen.push(`third:${version}`); });
  h.observers[0]('v1');
  h.observers[0]('v2');
  assert.deepEqual(seen, ['first:v1', 'third:v1', 'first:v2']);
});

test('closing the observation from the signal replayed while subscribing leaves no source subscription behind', () => {
  const h = harness();
  h.start();
  let heard = 0;
  h.state.onSubscribe = deliver => { deliver(); };
  h.links.onDesktopSettingsCommitted(() => {
    heard++;
    h.links.dispose();
  });
  assert.deepEqual([heard, h.windows[0].released], [1, 1]);
  for (const deliver of h.queued()) deliver();
  assert.equal(heard, 1);
});
