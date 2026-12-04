import { expect, it } from 'vitest';
import { RoutineEventAdmission, ROUTINE_EVENT_LIMITS as limits } from '../routine-event-admission.js';

it('enforces global frequency and pending limits across distinct authenticated sources', () => {
  const admission = new RoutineEventAdmission();
  const releases = Array.from({ length: limits.pendingGlobal }, (_, i) => admission.acquire(`source-${i}`, 1000));
  expect(() => admission.acquire('another', 1000)).toThrow('busy');
  releases.forEach((release) => release());
  for (let i = releases.length; i < limits.global; i++) admission.acquire(`source-${i}`, 1000)();
  expect(() => admission.acquire('another', 1000)).toThrow('rate limit');
  expect(() => admission.acquire('another', 1000 + limits.windowMs)()).not.toThrow();
});

// Invariants: (1) a release is idempotent — calling it twice must not free another holder's
// slot (pending would go negative and both pending limits could be exceeded); (2) a window
// that started "in the future" (wall clock stepped back, e.g. an NTP correction) is over —
// before the fix a source or the whole host that hit its limit stayed rate-limited until the
// clock caught up again, possibly hours later.
it('keeps pending accounting exact under double release and recovers from a clock step back', () => {
  const admission = new RoutineEventAdmission();
  const first = admission.acquire('a', 1000);
  first();
  first();
  const held = Array.from({ length: limits.pendingGlobal }, (_, i) => admission.acquire(`h${i}`, 1000));
  expect(() => admission.acquire('another', 1000)).toThrow('busy');
  held.forEach((release) => release());

  for (let i = 0; i < limits.global; i++) admission.acquire(`s${i % 8}-${i}`, 10_000_000)();
  expect(() => admission.acquire('b', 10_000_000)).toThrow('rate limit');
  expect(() => admission.acquire('b', 1_000)()).not.toThrow();
});
