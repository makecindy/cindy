import { afterEach, describe, expect, it, vi } from 'vitest';

import { extractUsageLimitRecoveryHint } from '@/lib/usageLimitRecovery';

const NOW = Date.parse('2026-01-24T10:00:00.000Z');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('usage limit recovery detection', () => {
  it('uses Claude structured rate-limit data and a structured reset timestamp', () => {
    expect(
      extractUsageLimitRecoveryHint(
        {
          sdkError: 'rate_limit',
          message: 'Rate limit reached',
          resetAt: '2026-01-24T12:30:00.000Z',
        },
        NOW,
      ),
    ).toEqual({ resetAtMs: Date.parse('2026-01-24T12:30:00.000Z') });
  });

  it('recognizes Codex usage-limit signals and relative retry times', () => {
    expect(
      extractUsageLimitRecoveryHint(
        {
          codexErrorInfo: 'usageLimitExceeded',
          message: 'Usage limit reached. Try again in 1h 15m.',
        },
        NOW,
      ),
    ).toEqual({ resetAtMs: NOW + 75 * 60_000, isAccountUsageLimit: true });
  });

  it('parses short, full and combined relative retry units including milliseconds', () => {
    const cases: Array<[string, number]> = [
      ['Retry after 248ms.', 248],
      ['Try again in 1.5s.', 1_500],
      ['Try again in 20s.', 20_000],
      ['Try again in 6m0s.', 6 * 60_000],
      ['Try again in 1h2m.', 62 * 60_000],
      ['Try again in 5 minutes.', 5 * 60_000],
      ['Retry after 1500 milliseconds.', 1_500],
      ['Try again in 2 hours 3 minutes 4 seconds 5 milliseconds.', 2 * 3_600_000 + 3 * 60_000 + 4_000 + 5],
      ['Try again in 1 day 2 hours 3 minutes 4 seconds.', 86_400_000 + 2 * 3_600_000 + 3 * 60_000 + 4_000],
      ['Try again in 0.25s.', 250],
      ['Resets in 1m 30s.', 90_000],
      ['Try again in ~12 min.', 12 * 60_000],
      ['Try again in 1h 15m.', 75 * 60_000],
    ];
    for (const [message, delayMs] of cases) {
      expect(
        extractUsageLimitRecoveryHint({ message: `Usage limit reached. ${message}` }, NOW)?.resetAtMs,
      ).toBe(NOW + delayMs);
    }
  });

  it('parses the Codex app-server "try again at" wording in local time', () => {
    const sameDay = new Date(NOW);
    sameDay.setHours(23, 30, 0, 0);
    if (sameDay.getTime() <= NOW) sameDay.setDate(sameDay.getDate() + 1);
    expect(
      extractUsageLimitRecoveryHint(
        {
          codexErrorInfo: 'usageLimitExceeded',
          message: "You've hit your usage limit. Upgrade to Pro, or try again at 11:30 PM.",
        },
        NOW,
      )?.resetAtMs,
    ).toBe(sameDay.getTime());

    expect(
      extractUsageLimitRecoveryHint(
        {
          codexErrorInfo: 'usageLimitExceeded',
          message: "You've hit your usage limit. Try again at Jan 27, 2026 3:05 PM.",
        },
        NOW,
      )?.resetAtMs,
    ).toBe(new Date(2026, 0, 27, 15, 5).getTime());
  });

  it.each([
    ['2026-01-24T23:59:59.000Z', '2026-01-25T00:00:00.000Z'],
    ['2026-01-25T00:00:00.000Z', '2026-01-25T00:00:00.000Z'],
    ['2026-01-25T00:00:59.999Z', '2026-01-25T00:00:59.999Z'],
    ['2026-01-25T00:01:00.000Z', '2026-01-26T00:00:00.000Z'],
  ])('rolls an undated midnight reset forward only after its minute ends at %s', (now, expected) => {
    const error = { message: 'Usage limit reached. Try again at 12:00 AM (UTC).' };
    expect(extractUsageLimitRecoveryHint(error, Date.parse(now), { localTimeZoneTrusted: false })?.resetAtMs)
      .toBe(Date.parse(expected));
  });

  it('keeps dates, structured resets and zone trust ahead of an undated current minute', () => {
    const now = new Date(2026, 0, 24, 19, 50, 15).getTime();
    const error = { codexErrorInfo: 'usageLimitExceeded', message: 'Try again at 7:50 PM.' };
    expect(extractUsageLimitRecoveryHint(error, now)?.resetAtMs).toBe(now);
    expect(extractUsageLimitRecoveryHint(error, now, { localTimeZoneTrusted: false })?.resetAtMs).toBeNull();
    expect(extractUsageLimitRecoveryHint({ ...error, usageResetAt: now + 90_000 }, now)?.resetAtMs).toBe(now + 90_000);
    expect(extractUsageLimitRecoveryHint({ ...error, message: 'Try again at Jan 24, 2026 7:50 PM.' }, now)?.resetAtMs)
      .toBeNull();
  });

  it.each(['1st', '2nd', '3rd', '11th', '22nd', '23rd', '27th'])('parses Codex reset dates with ordinal days (%s)', day => {
    const error = { codexErrorInfo: 'usageLimitExceeded', message: `Try again at Feb ${day}, 2026 3:05 PM.` };
    expect(extractUsageLimitRecoveryHint(error, NOW)?.resetAtMs).toBe(new Date(2026, 1, parseInt(day, 10), 15, 5).getTime());
    expect(extractUsageLimitRecoveryHint(error, NOW, { localTimeZoneTrusted: false })?.resetAtMs).toBeNull();
  });

  it('drops zone-less clock times when the local time zone is not trusted (SSH sessions)', () => {
    const remote = { localTimeZoneTrusted: false };
    expect(
      extractUsageLimitRecoveryHint(
        { codexErrorInfo: 'usageLimitExceeded', message: 'Try again at Jan 27, 2026 3:05 PM.' },
        NOW,
        remote,
      )?.resetAtMs,
    ).toBeNull();
    expect(
      extractUsageLimitRecoveryHint(
        { sdkError: 'rate_limit', message: "You've hit your limit · resets 11pm (UTC)" },
        NOW,
        remote,
      )?.resetAtMs,
    ).toBe(Date.parse('2026-01-24T23:00:00.000Z'));
    expect(
      extractUsageLimitRecoveryHint(
        { codexErrorInfo: 'usageLimitExceeded', message: 'Try again in 1h 15m.' },
        NOW,
        remote,
      )?.resetAtMs,
    ).toBe(NOW + 75 * 60_000);
  });

  it('parses Chinese retry clock wording with an explicit time zone', () => {
    expect(
      extractUsageLimitRecoveryHint(
        { errorStatus: 429, message: '请求过于频繁，18:58 前不再请求（Asia/Shanghai）' },
        NOW,
      ),
    ).toEqual({ resetAtMs: Date.parse('2026-01-24T10:58:00.000Z') });
    expect(
      extractUsageLimitRecoveryHint(
        { errorStatus: 429, message: '请求过于频繁，18:58 后可重试 (UTC+8)' },
        NOW,
      ),
    ).toEqual({ resetAtMs: Date.parse('2026-01-24T10:58:00.000Z') });
    expect(
      extractUsageLimitRecoveryHint(
        { errorStatus: 429, message: '请求过于频繁，北京时间 18:58 后重试' },
        NOW,
      ),
    ).toEqual({ resetAtMs: Date.parse('2026-01-24T10:58:00.000Z') });
    expect(
      extractUsageLimitRecoveryHint(
        { message: '请求过于频繁，18:58 前不再请求（Asia/Shanghai）' },
        NOW,
      ),
    ).toEqual({ resetAtMs: Date.parse('2026-01-24T10:58:00.000Z') });
    expect(
      extractUsageLimitRecoveryHint(
        { errorStatus: 429, message: '请求过于频繁，18:58 前不再请求' },
        NOW,
      ),
    ).toEqual({ resetAtMs: null });
  });

  it('leaves untrusted or ambiguous Chinese clock wording without a reset time', () => {
    expect(
      extractUsageLimitRecoveryHint(
        { errorStatus: 429, message: '请求过于频繁，18:58 前不再请求' },
        NOW,
        { localTimeZoneTrusted: false },
      )?.resetAtMs,
    ).toBeNull();
    expect(
      extractUsageLimitRecoveryHint(
        { errorStatus: 429, message: '请求过于频繁，18:58 前可重试（Asia/Shanghai）' },
        NOW,
      )?.resetAtMs,
    ).toBeNull();
    expect(
      extractUsageLimitRecoveryHint(
        { errorStatus: 429, message: '请求过于频繁，18:58 前不再请求（Mars/Phobos）' },
        NOW,
      )?.resetAtMs,
    ).toBeNull();
    expect(
      extractUsageLimitRecoveryHint(
        { errorStatus: 429, message: '请求过于频繁，25:70 前不再请求（Asia/Shanghai）' },
        NOW,
      )?.resetAtMs,
    ).toBeNull();
    expect(
      extractUsageLimitRecoveryHint(
        { errorStatus: 429, message: '请求过于频繁，18:58 后可重试（CST）' },
        NOW,
      )?.resetAtMs,
    ).toBeNull();
    expect(
      extractUsageLimitRecoveryHint(
        { errorStatus: 429, message: '请求过于频繁，18:58 后可重试（EST）' },
        NOW,
      )?.resetAtMs,
    ).toBeNull();
    expect(
      extractUsageLimitRecoveryHint(
        { errorStatus: 429, message: '请求过于频繁，18:58 后可重试（PST）' },
        NOW,
      )?.resetAtMs,
    ).toBeNull();
    expect(
      extractUsageLimitRecoveryHint(
        { errorStatus: 429, message: '请求过于频繁，18:58 后可重试（Etc/GMT+8）' },
        NOW,
      )?.resetAtMs,
    ).toBeNull();
  });

  it.each([
    ['18:15:00 后可重试（Asia/Shanghai）', null],
    ['18:15:30 后可重试（Asia/Shanghai）', null],
    ['18 :15:00 后可重试（Asia/Shanghai）', null],
    ['18 ： 15:00 后可重试（Asia/Shanghai）', null],
    ['18：58 后可重试（Asia/Shanghai）', '2026-01-24T10:58:00Z'],
    ['18 : 58 后可重试（Asia/Shanghai）', '2026-01-24T10:58:00Z'],
    ['18:15： 30 后可重试（Asia/Shanghai）', null],
    ['118:15 后可重试（Asia/Shanghai）', null],
    ['118:15:00 后可重试（Asia/Shanghai）', null],
    ['123456789　：　15 : 00 后可重试（Asia/Shanghai）', null],
    ['１１８ : 15：00 后可重试（Asia/Shanghai）', null],
    ['１18:58 后可重试（Asia/Shanghai）', null],
    ['24:15 后可重试（Asia/Shanghai）', null],
    ['18:60 后可重试（Asia/Shanghai）', null],
    ['（北京时间）明天（UTC）18:58 后可重试', null],
    ['（北京时间）UTC 18:58 后可重试', null],
    ['(UTC) GMT 明天（北京时间）18:58 后可重试', null],
    ['(UTC) 明天（Mars/Phobos）18:58 后可重试', null],
    ['(UTC) 明天（GMT）的 18:58 后可重试', '2026-01-25T18:58:00Z'],
    ['明天（UTC）18:58 后可重试', '2026-01-25T18:58:00Z'],
    ['明天（UTC）：18:58 后可重试（UTC）', '2026-01-25T18:58:00Z'],
    ['明天（北京时间）：18:58 后可重试（UTC）', null],
    ['明天（北京时间）：18:58 后可重试（UTC）。UTC 19:30 后可重试', '2026-01-24T19:30:00Z'],
    ['明天（UTC）:18:58 后可重试（UTC）', '2026-01-25T18:58:00Z'],
    ['明天（北京时间）:18:58 后可重试（UTC）', null],
    ['明天（北京时间）:18:58 后可重试（UTC）。UTC 19:30 后可重试', '2026-01-24T19:30:00Z'],
    ['明天（UTC），18:58（UTC）后可重试', '2026-01-25T18:58:00Z'],
    ['明天（北京时间）、（UTC）18:58 后可重试', null],
    ['北京时间, 明天（UTC）18:58 后可重试', null],
    ['明天（北京时间）、（UTC）18:58 后可重试。UTC 19:30 后可重试', '2026-01-24T19:30:00Z'],
    ['(北京时间)。UTC 18:58 后可重试', '2026-01-24T18:58:00Z'],
    ['北京时间 18:58 后可重试（UTC）', null],
    ['（北京时间）18:58 后可重试（UTC）', null],
    ['( Asia/Shanghai ）的　18 ： 58 后可重试(UTC)', null],
    ['（Mars/Phobos）18:58 后可重试（UTC）', null],
    ['（Asia/Shanghai）2026-01-25T18:58 后可重试（北京时间）', '2026-01-25T10:58:00Z'],
    ['2026-01-25 (UTC) 的 18：58 后可重试', '2026-01-25T18:58:00Z'],
    ['北京时间的 18:58 后可重试（UTC）', null],
    ['Asia/Shanghai 18:58 后可重试（UTC）', null],
    ['Mars/Phobos 18:58 后可重试（Asia/Shanghai）', null],
    ['Asia/Shanghai 的 18：58 后可重试（北京时间）', '2026-01-24T10:58:00Z'],
    ['18:58（东八区）后（UTC）可重试', null],
    ['北京时间 18:58 后可重试（CST）', null],
    ['北京时间 18:58 后可重试（Asia/Shanghai）', '2026-01-24T10:58:00Z'],
    ['UTC 18:58 后可重试（Etc/GMT）', '2026-01-24T18:58:00Z'],
    ['17:58 后可重试（Asia/Shanghai）', '2026-01-25T09:58:00Z'],
  ])('validates the complete Chinese clock and its zones in %s', (message, resetAt) => {
    expect(extractUsageLimitRecoveryHint({ errorStatus: 429, message }, NOW))
      .toEqual({ resetAtMs: resetAt === null ? null : Date.parse(resetAt) });
  });

  it.each(['', ' ', '的', '，', ',', '、', ':', '：'])(
    'keeps date qualifiers separate from clock punctuation across "%s"',
    (separator) => {
      const hint = (message: string) => extractUsageLimitRecoveryHint({ errorStatus: 429, message }, NOW);
      for (const date of ['23日', '01/23', '昨天', '下周一']) {
        const message = `${date}${separator}UTC 18:58 后可重试`;
        expect(hint(message), message).toEqual({ resetAtMs: null });
        expect(hint(`${message}。UTC 19:30 后可重试`))
          .toEqual({ resetAtMs: Date.parse('2026-01-24T19:30:00Z') });
      }
      for (const date of ['2026-01-26', '2026年1月26日', '1月26日']) {
        expect(hint(`${date}${separator}UTC 18:58 后可重试`))
          .toEqual({ resetAtMs: Date.parse('2026-01-26T18:58:00Z') });
      }
      const yesterday = `昨天${separator}（UTC）18:58 后可重试`;
      expect(hint(yesterday)).toEqual({ resetAtMs: null });
      expect(hint(`${yesterday}。UTC 19:30 后可重试`))
        .toEqual({ resetAtMs: Date.parse('2026-01-24T19:30:00Z') });
      expect(hint(`明天${separator}UTC 18：58 后可重试`))
        .toEqual({ resetAtMs: Date.parse('2026-01-25T18:58:00Z') });
      expect(hint(`明天${separator}18:19：30 后可重试（UTC）`)).toEqual({ resetAtMs: null });
    },
  );

  it('respects explicit Chinese dates and rejects unparsed date qualifiers', () => {
    expect(
      extractUsageLimitRecoveryHint(
        { errorStatus: 429, message: '请求过于频繁，明天北京时间 18:58 后可重试' },
        NOW,
      ),
    ).toEqual({ resetAtMs: Date.parse('2026-01-25T10:58:00.000Z') });
    expect(
      extractUsageLimitRecoveryHint(
        { errorStatus: 429, message: '请求过于频繁，北京时间明天 18:58 后可重试' },
        NOW,
      ),
    ).toEqual({ resetAtMs: Date.parse('2026-01-25T10:58:00.000Z') });
    expect(
      extractUsageLimitRecoveryHint(
        { errorStatus: 429, message: '请求过于频繁，今天北京时间 18:58 后可重试' },
        NOW,
      ),
    ).toEqual({ resetAtMs: Date.parse('2026-01-24T10:58:00.000Z') });
    expect(
      extractUsageLimitRecoveryHint(
        { errorStatus: 429, message: '请求过于频繁，今天北京时间 17:58 后可重试' },
        NOW,
      ),
    ).toEqual({ resetAtMs: null });
    expect(
      extractUsageLimitRecoveryHint(
        { errorStatus: 429, message: '请求过于频繁，后天北京时间 09:00 后可重试' },
        NOW,
      ),
    ).toEqual({ resetAtMs: Date.parse('2026-01-26T01:00:00.000Z') });
    expect(
      extractUsageLimitRecoveryHint(
        { errorStatus: 429, message: '请求过于频繁，明天 18:58 后可重试（Asia/Shanghai）' },
        NOW,
      ),
    ).toEqual({ resetAtMs: Date.parse('2026-01-25T10:58:00.000Z') });
    expect(
      extractUsageLimitRecoveryHint(
        { errorStatus: 429, message: '请求过于频繁，2026-01-25 北京时间 18:58 后可重试' },
        NOW,
      ),
    ).toEqual({ resetAtMs: Date.parse('2026-01-25T10:58:00.000Z') });
    expect(
      extractUsageLimitRecoveryHint(
        { errorStatus: 429, message: '请求过于频繁，北京时间 2026-01-25 18:58 后可重试' },
        NOW,
      ),
    ).toEqual({ resetAtMs: Date.parse('2026-01-25T10:58:00.000Z') });
    expect(
      extractUsageLimitRecoveryHint(
        { errorStatus: 429, message: '请求过于频繁，2026年1月25日北京时间 18:58 后可重试' },
        NOW,
      ),
    ).toEqual({ resetAtMs: Date.parse('2026-01-25T10:58:00.000Z') });
    expect(
      extractUsageLimitRecoveryHint(
        { errorStatus: 429, message: '请求过于频繁，2026-01-25 18:58 后可重试（UTC+8）' },
        NOW,
      ),
    ).toEqual({ resetAtMs: Date.parse('2026-01-25T10:58:00.000Z') });
    expect(
      extractUsageLimitRecoveryHint(
        { errorStatus: 429, message: '请求过于频繁，1月25日北京时间 18:58 后可重试' },
        NOW,
      ),
    ).toEqual({ resetAtMs: Date.parse('2026-01-25T10:58:00.000Z') });
    expect(
      extractUsageLimitRecoveryHint(
        { errorStatus: 429, message: '请求过于频繁，18:58 后可重试（Etc/UTC）' },
        NOW,
      ),
    ).toEqual({ resetAtMs: Date.parse('2026-01-24T18:58:00.000Z') });

    for (const message of [
      '请求过于频繁，2026-01-24 北京时间 17:58 后可重试',
      '请求过于频繁，2026-01-23 北京时间 18:58 后可重试',
      '请求过于频繁，2026-02-30 北京时间 18:58 后可重试',
      '请求过于频繁，1月24日北京时间 17:58 后可重试',
      '请求过于频繁，昨天北京时间 18:58 后可重试',
      '请求过于频繁，大后天北京时间 18:58 后可重试',
      '请求过于频繁，下周一北京时间 18:58 后可重试',
      '请求过于频繁，1/25 北京时间 18:58 后可重试',
      '请求过于频繁，25日北京时间 18:58 后可重试',
      '请求过于频繁，明年1月25日北京时间 18:58 后可重试',
      '请求过于频繁，明天下午 6:58 后可重试（Asia/Shanghai）',
      '请求过于频繁，今晚 18:58 后可重试（Asia/Shanghai）',
    ]) {
      expect(extractUsageLimitRecoveryHint({ errorStatus: 429, message }, NOW)?.resetAtMs).toBeNull();
    }
  });

  it("parses Pi's approximate ChatGPT relative reset", () => {
    expect(
      extractUsageLimitRecoveryHint(
        { message: 'You have hit your ChatGPT usage limit (plus plan). Try again in ~12 min.' },
        NOW,
      )?.resetAtMs,
    ).toBe(NOW + 12 * 60_000);
  });

  it('extracts the organization plan and reset time from the Codex 429 payload', () => {
    expect(
      extractUsageLimitRecoveryHint(
        {
          message:
            'API Error: Request rejected (429) · {"error":{"type":"usage_limit_reached","message":"The usage limit has been reached","plan_type":"business","resets_at":1788220709,"eligible_promo":null,"resets_in_seconds":1264528}}',
        },
        Date.parse('2026-08-17T00:00:00.000Z'),
      ),
    ).toEqual({
      resetAtMs: Date.parse('2026-08-31T23:58:29.000Z'),
      isAccountUsageLimit: true,
      planType: 'business',
    });
  });

  it('does not classify a transient Codex 429 as an account usage limit', () => {
    expect(
      extractUsageLimitRecoveryHint(
        {
          errorStatus: 429,
          codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } },
          message: 'Too many requests',
        },
        NOW,
      ),
    ).toEqual({ resetAtMs: null });
    expect(
      extractUsageLimitRecoveryHint(
        {
          codexErrorInfo: 'rateLimitExceeded',
          message: 'Too many requests',
        },
        NOW,
      ),
    ).toEqual({ resetAtMs: null });
    expect(
      extractUsageLimitRecoveryHint(
        {
          errorStatus: 429,
          message: 'Your prompt was flagged as potentially violating our usage policy.',
        },
        NOW,
      ),
    ).toBeNull();
  });

  it('parses the real Claude session-limit wording with a named timezone', () => {
    expect(
      extractUsageLimitRecoveryHint(
        {
          message: "You've hit your session limit · resets 9:10pm (Asia/Shanghai)",
        },
        NOW,
      ),
    ).toEqual({ resetAtMs: Date.parse('2026-01-24T13:10:00.000Z') });
  });

  it.each(["You've hit your 5-hour limit", 'You’ve hit your 5-hour limit'])(
    'parses the five-hour deadline without SDK metadata: %s', (message) => {
      expect(extractUsageLimitRecoveryHint(
        { message: `${message} · resets 2:30am (Pacific/Auckland)` },
        Date.parse('2026-11-11T10:00:00Z'),
        { localTimeZoneTrusted: false },
      )).toEqual({ resetAtMs: Date.parse('2026-11-11T13:30:00Z') });
    },
  );

  it('normalizes Intl midnight hour 24 while parsing a time-of-day reset', () => {
    const originalFormatToParts = Intl.DateTimeFormat.prototype.formatToParts;
    vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts').mockImplementation(function (
      this: Intl.DateTimeFormat,
      date,
    ) {
      return [
        ...originalFormatToParts
          .call(this, date)
          .map((part) =>
            part.type === 'hour' && part.value === '00' ? { ...part, value: '24' } : part,
          ),
        { type: 'weekday', value: 'not-a-number' },
      ];
    });

    expect(
      extractUsageLimitRecoveryHint(
        {
          sdkError: 'rate_limit',
          message: "You've hit your session limit · resets 12:00am (UTC)",
        },
        Date.parse('2026-01-24T23:00:00.000Z'),
      ),
    ).toEqual({ resetAtMs: Date.parse('2026-01-25T00:00:00.000Z') });
  });

  it('keeps weekly limits actionable without guessing an unsupported weekday reset time', () => {
    expect(
      extractUsageLimitRecoveryHint(
        {
          message: "You've hit your weekly limit · resets Mon 12:00am (Asia/Shanghai)",
        },
        NOW,
      ),
    ).toEqual({ resetAtMs: null });
  });

  it('keeps a restorable limit actionable when the reset time is unknown', () => {
    expect(
      extractUsageLimitRecoveryHint({ errorStatus: 429, message: 'Too many requests' }, NOW),
    ).toEqual({ resetAtMs: null });
  });

  it('excludes billing depletion and temporary upstream overload', () => {
    expect(
      extractUsageLimitRecoveryHint(
        { sdkError: 'billing_error', message: 'Credit balance too low' },
        NOW,
      ),
    ).toBeNull();
    expect(
      extractUsageLimitRecoveryHint(
        {
          errorStatus: 529,
          codexErrorInfo: 'serverOverloaded',
          message: 'Selected model is at capacity',
        },
        NOW,
      ),
    ).toBeNull();
    expect(
      extractUsageLimitRecoveryHint({ message: 'insufficient_quota: add billing credits' }, NOW),
    ).toBeNull();
    expect(
      extractUsageLimitRecoveryHint({ message: 'HTTP 402: Usage limit reached' }, NOW),
    ).toBeNull();
  });

  it('keeps an upstream overload that also says "rate limit exceeded" out of the limit path', () => {
    expect(
      extractUsageLimitRecoveryHint(
        { message: 'rate limit exceeded: The engine is currently overloaded, please try again later' },
        NOW,
      ),
    ).toBeNull();
  });

  it('uses structured OpenAI codes before rate, billing or overload wording', () => {
    expect(extractUsageLimitRecoveryHint({
      errorStatus: 429, message: '{"error":{"code":"credit_balance_exhausted","message":"upstream overloaded"}}',
    }, NOW)).toBeNull();
    expect(extractUsageLimitRecoveryHint({
      errorStatus: 429, message: '{"error":{"code":"rate_limit_exceeded","type":"insufficient_quota"}}',
    }, NOW)).toEqual({ resetAtMs: null });
  });

  it('recognizes plugin-engine quota limits and excludes plugin overload', () => {
    const expectedReset = NOW + (2 * 3600 + 13 * 60 + 2) * 1000;
    expect(
      extractUsageLimitRecoveryHint(
        {
          message:
            'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h13m2s.',
        },
        NOW,
      ),
    ).toEqual({ resetAtMs: expectedReset });
    expect(
      extractUsageLimitRecoveryHint(
        {
          reason: 'acp-usage-limit',
          usageLimit: true,
          usageResetAt: expectedReset,
          message: 'Individual quota reached.',
        },
        NOW,
      ),
    ).toEqual({ resetAtMs: expectedReset, isAccountUsageLimit: true });
    expect(
      extractUsageLimitRecoveryHint(
        { reason: 'acp-overloaded', message: 'The plugin engine service is temporarily busy.' },
        NOW,
      ),
    ).toBeNull();
  });
});
