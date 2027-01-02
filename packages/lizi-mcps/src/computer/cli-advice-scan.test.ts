import { describe, expect, it } from 'vitest';
import { withoutCliSessionAdvice } from './result.js';

const advice = 'Snapshots belong to the session that read them, and an unnamed one-shot CLI call may not see them.';

describe('withoutCliSessionAdvice', () => {
  it('removes the sentence case-insensitively and keeps the rest', () => {
    expect(withoutCliSessionAdvice(`Before. ${advice.toUpperCase()} After.`)).toBe('Before.  After.');
  });
  it('leaves an unterminated prefix untouched', () => {
    const text = 'x Snapshots belong to the session that read them, and an unnamed one-shot CLI call';
    expect(withoutCliSessionAdvice(text)).toBe(text);
  });
  it('stays fast on many repeated prefixes without a period', () => {
    const text = advice.slice(0, -1).repeat(20000);
    const started = Date.now();
    withoutCliSessionAdvice(text);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
