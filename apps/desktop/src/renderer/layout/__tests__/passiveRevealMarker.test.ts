import { expect, it } from 'vitest';
import { createPassiveRevealMarker } from '../passiveRevealMarker';

it('survives landings on other tasks and is consumed by the first one it named', () => {
  const marker = createPassiveRevealMarker();
  marker.mark('task-b');
  expect(marker.consume('task-a')).toBe(false);
  expect(marker.consume('task-b')).toBe(true);
  expect(marker.consume('task-b')).toBe(false);
});

it('drops the marker when the same task is taken down by the program', () => {
  const marker = createPassiveRevealMarker();
  marker.mark('task-b');
  marker.drop('task-b');
  expect(marker.consume('task-b')).toBe(false);
});

it('keeps only the recent targets', () => {
  const marker = createPassiveRevealMarker();
  for (let index = 0; index < 40; index++) marker.mark(`task-${index}`);
  expect(marker.consume('task-0')).toBe(false);
  expect(marker.consume('task-39')).toBe(true);
});
