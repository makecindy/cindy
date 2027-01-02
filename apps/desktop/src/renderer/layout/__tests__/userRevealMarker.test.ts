import { expect, it } from 'vitest';

import { createUserRevealMarker } from '../userRevealMarker';

it('consumes the marker for the task the user asked to reveal', () => {
  const marker = createUserRevealMarker();
  expect(marker.consume('task-a')).toBe(false);
  marker.mark('task-a');
  expect(marker.consume('task-a')).toBe(true);
  expect(marker.consume('task-a')).toBe(false);
});

it('keeps the reveal for its own task when another task is merely re-declared', () => {
  const marker = createUserRevealMarker();
  marker.mark('task-a');
  expect(marker.consume('task-b')).toBe(false);
  expect(marker.target()).toBe('task-a');
  expect(marker.consume('task-a')).toBe(true);
  expect(marker.target()).toBe(null);
});

it('drops a superseded reveal instead of handing it to a later task switch', () => {
  const marker = createUserRevealMarker();
  marker.mark('task-a');
  marker.cancel();
  expect(marker.consume('task-a')).toBe(false);
});

it('drops the marker when the navigation loses its landing', () => {
  const marker = createUserRevealMarker();
  marker.mark('task-a');
  marker.cancel();
  expect(marker.consume('task-a')).toBe(false);
});
