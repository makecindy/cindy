import { describe, expect, it } from 'vitest';
import { formatMailDate, parseMailDate } from '@/plugins/mailReaderDate';

describe('mail reader dates', () => {
  it('honours the RFC 2822 zone offset', () => {
    expect(parseMailDate('Wed, 21 Oct 2026 09:55:03 +1300')?.toISOString()).toBe('2026-10-20T20:55:03.000Z');
  });
  it('converts RFC named zones instead of reading them as UTC', () => {
    expect(parseMailDate('Wed, 21 Oct 2026 09:55:03 EST')?.toISOString()).toBe('2026-10-21T14:55:03.000Z');
    expect(parseMailDate('21 Oct 2026 09:55 PDT (Pacific)')?.toISOString()).toBe('2026-10-21T16:55:00.000Z');
  });
  it.each([
    '31 Apr 2026 09:10:00 +0000',
    '29 Feb 2025 23:30 -0800',
    '29 Feb 2100 08:00 GMT',
    '30 Feb 2024 01:15 +1300',
    '00 Jan 2026 10:00 PST',
    '32 Dec 2026 05:30',
  ])('keeps an impossible calendar date as received: %s', (text) => {
    expect(parseMailDate(text)).toBeUndefined();
    expect(formatMailDate(text, 'en')).toBe(text);
  });
  it.each([
    ['29 Feb 2024 23:30 -0800', '2024-03-01T07:30:00.000Z'],
    ['29 Feb 2000 00:30 +1300', '2000-02-28T11:30:00.000Z'],
    ['1 Jan 2026 00:15 +0100', '2025-12-31T23:15:00.000Z'],
    ['31 Dec 2026 23:00 PST', '2027-01-01T07:00:00.000Z'],
  ])('validates the sender date before converting %s to UTC', (text, expected) => {
    expect(parseMailDate(text)?.toISOString()).toBe(expected);
  });
  it('keeps unknown provider text as-is', () => {
    expect(formatMailDate('yesterday-ish', 'en')).toBe('yesterday-ish');
  });
});
