const NAMED_ZONE_SOURCE =
  '北京时间|东八区|(?:UTC|GMT)\\s*[+-]\\s*\\d{1,2}(?::?\\d{2})?|UTC|GMT|CST|EST|PST';
const PATH_ZONE_SOURCE = '[A-Za-z][A-Za-z0-9_+-]*(?:/[A-Za-z0-9_+-]+)+';
const PATH_ZONE_START_SOURCE =
  '(?:(?<![A-Za-z][A-Za-z0-9_+/-]{0,64}?)|(?<=\\d{4}[-/.]\\d{1,2}[-/.]\\d{1,2}T?))';
const PATH_ZONE_END_SOURCE =
  '(?:(?![A-Za-z0-9_+/-])|(?=\\d\\s*[月:：点时]|\\d{4}\\s*[年.]|'
    + '(?:UTC|GMT)(?:\\s+[+-]\\s*\\d|[+-](?:\\s+\\d|\\d{1,2}:\\d{2}))))';
const WHOLE_PATH_ZONE_SOURCE = `${PATH_ZONE_START_SOURCE}${PATH_ZONE_SOURCE}${PATH_ZONE_END_SOURCE}`;
const PARENTHESIZED_ZONE_SOURCE = '[（(][^（(）)]+[）)]';

const INLINE_DATE_SOURCE =
  '\\d{4}\\s*年\\s*\\d{1,2}\\s*月\\s*\\d{1,2}\\s*[日号]|\\d{4}[-/.]\\d{1,2}[-/.]\\d{1,2}|\\d{1,2}\\s*月\\s*\\d{1,2}\\s*[日号]|今天|今日|当天|当日|明天|明日|次日|后天';

const LEADING_ZONE_RE = new RegExp(
  `(?:${NAMED_ZONE_SOURCE}|${PATH_ZONE_SOURCE}|${PARENTHESIZED_ZONE_SOURCE})`,
  'gi',
);
const LEADING_ZONE_SOURCE =
  `(?:${NAMED_ZONE_SOURCE}|${WHOLE_PATH_ZONE_SOURCE}|${PARENTHESIZED_ZONE_SOURCE})`;
const QUALIFIER_SEPARATOR_SOURCE = '\\s*(?:[的，,、:：]\\s*)?';
const LEADING_ZONES_SOURCE = `(?:${LEADING_ZONE_SOURCE}${QUALIFIER_SEPARATOR_SOURCE})*`;

const CHINESE_CLOCK_RETRY_RE = new RegExp(
  `(${LEADING_ZONES_SOURCE})`
    + `(?:(${INLINE_DATE_SOURCE})(?:T\\s*|${QUALIFIER_SEPARATOR_SOURCE})(${LEADING_ZONES_SOURCE}))?`
    + `(?:(\\d{1,2})\\s*[:：]\\s*(\\d{2})|(\\d{1,2})\\s*[点时](?:\\s*(\\d{1,2})(?:\\s*分)?)?)\\s*`
    + `(?:[（(]([^）)]+)[）)]\\s*)?`
    + `(之前|前|之后|以后|后)`
    + `(?:\\s*[（(]([^）)]+)[）)])?`
    + `(?:\\s*(不再|不能|不可|无法|禁止|请勿|勿|别))?`
    + `(?:\\s*(?:可以?|再|重新|恢复))?`
    + `\\s*(?:重试|请求|尝试|使用)`
    + `(?:\\s*[（(]([^）)]+)[）)])?`
    + `(?=$|[\\s，。,;；:：.!！])`,
  'gi',
);

const UNSUPPORTED_PREFIX_RE = new RegExp(
  `(?:大前天|前天|昨天|昨日|大后天|本周|这周|下周|上周|本星期|下星期|这星期|上星期|(?:星期|礼拜|周)[一二三四五六日天末]|本月|这个月|下个月|下月|上个月|上月|次月|每月|月底|月初|明年|今年|后年|去年|每日|每天|每晚|每早|次早|次晚|今早|今晚|明早|明晚|今晨|明晨|昨早|昨晚|午夜|半夜|凌晨|上午|下午|早上|早晨|中午|傍晚|晚上|夜间|夜里|午后|早间|晚间)${QUALIFIER_SEPARATOR_SOURCE}$`,
);

const NUMERIC_DATE_SEPARATOR_SOURCE = `(?:[T\\s]*T)?${QUALIFIER_SEPARATOR_SOURCE}`;

const UNSUPPORTED_NUMERIC_DATE_RE = new RegExp(
  String.raw`(?:^|[^\d])(?:\d{1,2}[-/.]\d{1,2}${NUMERIC_DATE_SEPARATOR_SOURCE}|\d{1,2}\s*[日号]${QUALIFIER_SEPARATOR_SOURCE})$`,
);

const ABSOLUTE_ZH_DATE_RE = new RegExp(
  String.raw`(?:^|[^\d])(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]${QUALIFIER_SEPARATOR_SOURCE}$`,
);

const ABSOLUTE_NUMERIC_DATE_RE = new RegExp(
  String.raw`(?:^|[^\d])(\d{4})([-/.])(\d{1,2})\2(\d{1,2})${NUMERIC_DATE_SEPARATOR_SOURCE}$`,
);

const MONTH_DAY_ZH_DATE_RE = new RegExp(
  String.raw`(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]${QUALIFIER_SEPARATOR_SOURCE}$`,
);

const RELATIVE_DAY_RE = new RegExp(
  `(今天|今日|当天|当日|明天|明日|次日|后天)${QUALIFIER_SEPARATOR_SOURCE}$`,
);

const RELATIVE_DAY_OFFSETS: Record<string, number> = {
  今天: 0,
  今日: 0,
  当天: 0,
  当日: 0,
  明天: 1,
  明日: 1,
  次日: 1,
  后天: 2,
};

type ZoneSpec = { kind: 'iana'; timeZone: string } | { kind: 'offset'; offsetMinutes: number };

type DateQualifier =
  | { kind: 'none' }
  | { kind: 'unsupported' }
  | { kind: 'relative'; dayOffset: number }
  | { kind: 'absolute'; year: number; month: number; day: number }
  | { kind: 'monthDay'; month: number; day: number };

const CANONICAL_IANA_TIME_ZONES: ReadonlyMap<string, string> | null = (() => {
  try {
    const supportedValuesOf = (Intl as { supportedValuesOf?: (key: string) => string[] })
      .supportedValuesOf;
    if (typeof supportedValuesOf !== 'function') return null;
    const map = new Map<string, string>();
    for (const timeZone of supportedValuesOf('timeZone')) {
      map.set(timeZone.toLowerCase(), timeZone);
    }
    return map;
  } catch {
    return null;
  }
})();

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() + 1 === month &&
    check.getUTCDate() === day
  );
}

function parseDateQualifier(raw: string): DateQualifier {
  if (!raw) return { kind: 'none' };
  if (UNSUPPORTED_PREFIX_RE.test(raw)) return { kind: 'unsupported' };
  const absZh = ABSOLUTE_ZH_DATE_RE.exec(raw);
  if (absZh) {
    const year = Number(absZh[1]);
    const month = Number(absZh[2]);
    const day = Number(absZh[3]);
    return isValidCalendarDate(year, month, day)
      ? { kind: 'absolute', year, month, day }
      : { kind: 'unsupported' };
  }
  const absNum = ABSOLUTE_NUMERIC_DATE_RE.exec(raw);
  if (absNum) {
    const year = Number(absNum[1]);
    const month = Number(absNum[3]);
    const day = Number(absNum[4]);
    return isValidCalendarDate(year, month, day)
      ? { kind: 'absolute', year, month, day }
      : { kind: 'unsupported' };
  }
  const monthDay = MONTH_DAY_ZH_DATE_RE.exec(raw);
  if (monthDay) {
    const before = raw.slice(0, monthDay.index);
    if (/(?:去年|今年|明年|后年|\d\s*年|\d)\s*$/.test(before)) {
      return { kind: 'unsupported' };
    }
    const month = Number(monthDay[1]);
    const day = Number(monthDay[2]);
    return month >= 1 && month <= 12 && day >= 1 && day <= 31
      ? { kind: 'monthDay', month, day }
      : { kind: 'unsupported' };
  }
  if (UNSUPPORTED_NUMERIC_DATE_RE.test(raw)) return { kind: 'unsupported' };
  const rel = RELATIVE_DAY_RE.exec(raw);
  if (rel) {
    const dayOffset = RELATIVE_DAY_OFFSETS[rel[1]];
    return dayOffset !== undefined ? { kind: 'relative', dayOffset } : { kind: 'unsupported' };
  }
  return { kind: 'none' };
}

function partsInTimeZone(timestamp: number, timeZone: string): Record<string, number> | null {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      hourCycle: 'h23',
    });
    const parts: Record<string, number> = {};
    for (const part of formatter.formatToParts(new Date(timestamp))) {
      if (
        part.type !== 'year' &&
        part.type !== 'month' &&
        part.type !== 'day' &&
        part.type !== 'hour' &&
        part.type !== 'minute' &&
        part.type !== 'second'
      ) {
        continue;
      }
      const value = Number(part.value);
      if (!Number.isFinite(value)) continue;
      parts[part.type] = part.type === 'hour' && value === 24 ? 0 : value;
    }
    return parts;
  } catch {
    return null;
  }
}

function partsInZone(timestamp: number, zone: ZoneSpec): Record<string, number> | null {
  if (zone.kind === 'offset') {
    const shifted = new Date(timestamp + zone.offsetMinutes * 60_000);
    return {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
      hour: shifted.getUTCHours(),
      minute: shifted.getUTCMinutes(),
      second: shifted.getUTCSeconds(),
    };
  }
  return partsInTimeZone(timestamp, zone.timeZone);
}

function zonedDateTimeToMs(
  input: { year: number; month: number; day: number; hour: number; minute: number },
  zone: ZoneSpec,
): number | null {
  if (zone.kind === 'offset') {
    return Date.UTC(input.year, input.month - 1, input.day, input.hour, input.minute, 0)
      - zone.offsetMinutes * 60_000;
  }
  const targetAsUtc = Date.UTC(input.year, input.month - 1, input.day, input.hour, input.minute, 0);
  let guess = targetAsUtc;
  for (let i = 0; i < 3; i += 1) {
    const actual = partsInTimeZone(guess, zone.timeZone);
    if (!actual) return null;
    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      actual.second,
    );
    guess += targetAsUtc - actualAsUtc;
  }
  const verified = partsInTimeZone(guess, zone.timeZone);
  if (
    !verified ||
    verified.year !== input.year ||
    verified.month !== input.month ||
    verified.day !== input.day ||
    verified.hour !== input.hour ||
    verified.minute !== input.minute
  ) {
    return null;
  }
  return guess;
}

function resolveZone(raw: string | undefined): ZoneSpec | null {
  if (!raw) return null;
  const value = raw.trim();
  if (!value) return null;
  if (value === '北京时间' || value === '东八区') return { kind: 'iana', timeZone: 'Asia/Shanghai' };
  if (/^(?:UTC|GMT|Etc\/UTC|Etc\/GMT)$/i.test(value)) return { kind: 'offset', offsetMinutes: 0 };
  const offset = /^(?:UTC|GMT)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?$/i.exec(value);
  if (offset) {
    const hours = Number(offset[2]);
    const minutes = Number(offset[3] ?? 0);
    if (hours > 14 || minutes > 59 || (hours === 14 && minutes > 0)) return null;
    return {
      kind: 'offset',
      offsetMinutes: (offset[1] === '-' ? -1 : 1) * (hours * 60 + minutes),
    };
  }
  if (!value.includes('/')) return null;
  const canonical = CANONICAL_IANA_TIME_ZONES?.get(value.toLowerCase());
  if (CANONICAL_IANA_TIME_ZONES && !canonical) return null;
  const timeZone = canonical ?? value;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(0);
    return { kind: 'iana', timeZone };
  } catch {
    return null;
  }
}

const MAX_MATCH_LENGTH = 8000;
const IRRELEVANT_TEXT = '#';
const WORD_RE = /[A-Za-z0-9_+/-]+/g;
const RELEVANT_WORD_RE = /[\d/]|UTC|GMT|CST|EST|PST|^T+$|^[+-]$/i;
const PATTERN_CHARACTERS = [...new Set(
  [
    CHINESE_CLOCK_RETRY_RE,
    UNSUPPORTED_PREFIX_RE,
    UNSUPPORTED_NUMERIC_DATE_RE,
    ABSOLUTE_ZH_DATE_RE,
    ABSOLUTE_NUMERIC_DATE_RE,
    MONTH_DAY_ZH_DATE_RE,
    RELATIVE_DAY_RE,
  ].flatMap(({ source }) => source.match(/[^ -~]/g) ?? []),
)].join('');
const IRRELEVANT_TEXT_RE = new RegExp(`[^\\sA-Za-z0-9０-９_+/(),.:;!${PATTERN_CHARACTERS}-]+`, 'g');
const IRRELEVANT_TERMINATOR_RE = /(?<!重试|请求|尝试|使用|[）)])[。；;！!]/g;
const REPEATED_SEPARATOR_RE = /([的，,、:：])(?: ?[的，,、:：])*( ?[的，,、:：])/g;
const CLOCK_DIRECTION_RE = /[\d点时分）)]\s*(?:之前|前|之后|以后|后)/;

function condenseLongText(text: string): string {
  const pieces = text
    .replace(WORD_RE, (word) => (RELEVANT_WORD_RE.test(word) ? word : IRRELEVANT_TEXT))
    .replace(IRRELEVANT_TERMINATOR_RE, IRRELEVANT_TEXT)
    .replace(IRRELEVANT_TEXT_RE, IRRELEVANT_TEXT)
    .replace(/\s+/g, ' ')
    .replace(REPEATED_SEPARATOR_RE, `$1${IRRELEVANT_TEXT}$2`)
    .split(IRRELEVANT_TEXT);
  const kept: string[] = [];
  let groupStart = 0;
  let insideParentheses = false;
  pieces.forEach((piece, index) => {
    const open = Math.max(piece.lastIndexOf('('), piece.lastIndexOf('（'));
    const close = Math.max(piece.lastIndexOf(')'), piece.lastIndexOf('）'));
    if (open !== close) insideParentheses = open > close;
    if (insideParentheses && index < pieces.length - 1) return;
    const group = pieces.slice(groupStart, index + 1);
    groupStart = index + 1;
    if (group.some((part) => CLOCK_DIRECTION_RE.test(part))) kept.push(group.join(IRRELEVANT_TEXT));
    else if (index === pieces.length - 1) kept.push('');
  });
  return IRRELEVANT_TEXT + kept.join(IRRELEVANT_TEXT);
}

export function parseChineseTimeOfDayResetAt(
  text: string,
  nowMs: number,
): number | null {
  if (text.length <= MAX_MATCH_LENGTH) return findResetAt(text, nowMs);
  const condensed = condenseLongText(text);
  return condensed.length <= MAX_MATCH_LENGTH ? findResetAt(condensed, nowMs) : null;
}

function findResetAt(text: string, nowMs: number): number | null {
  for (const match of text.matchAll(CHINESE_CLOCK_RETRY_RE)) {
    const prefix = text.slice(0, match.index ?? 0);
    if (/^\d/.test(match[0]) && /[\d０-９](?:\s*[:：]\s*)?$/.test(prefix)) continue;
    const hour = Number(match[4] ?? match[6]);
    const minute = Number(match[5] ?? match[7] ?? 0);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23 || minute < 0 || minute > 59) continue;
    const direction = match[9];
    const before = direction === '前' || direction === '之前';
    if (before !== Boolean(match[11])) continue;
    const leadingZones = [match[1], match[3] ?? ''].flatMap((segment) =>
      Array.from(segment.matchAll(LEADING_ZONE_RE), ([token]) =>
        token.replace(/^[（(]([^）)]+)[）)]$/, '$1'),
      ),
    );
    const zones = [...leadingZones, match[8], match[10], match[12]]
      .filter((value) => value !== undefined)
      .map(resolveZone);
    const zone = zones[0];
    if (!zone || zones.some((other) => {
      if (zone.kind === 'offset') {
        return other?.kind !== 'offset' || other.offsetMinutes !== zone.offsetMinutes;
      }
      return other?.kind !== 'iana' || other.timeZone !== zone.timeZone;
    })) continue;

    const prefixDate = parseDateQualifier(prefix);
    const inlineDateRaw = match[2];
    const inlineDate = inlineDateRaw
      ? (/^\d/.test(inlineDateRaw) && /\d$/.test(prefix)
        ? { kind: 'unsupported' as const }
        : parseDateQualifier(prefix + inlineDateRaw))
      : { kind: 'none' as const };
    if (prefixDate.kind === 'unsupported' || inlineDate.kind === 'unsupported') continue;
    if (prefixDate.kind !== 'none' && inlineDate.kind !== 'none') continue;
    const dateQualifier = inlineDate.kind !== 'none' ? inlineDate : prefixDate;

    const current = partsInZone(nowMs, zone);
    if (!current) continue;
    if (dateQualifier.kind === 'absolute') {
      const candidate = zonedDateTimeToMs(
        {
          year: dateQualifier.year,
          month: dateQualifier.month,
          day: dateQualifier.day,
          hour,
          minute,
        },
        zone,
      );
      if (candidate !== null && candidate > nowMs) return candidate;
      continue;
    }
    if (dateQualifier.kind === 'monthDay') {
      if (!isValidCalendarDate(current.year, dateQualifier.month, dateQualifier.day)) continue;
      const candidate = zonedDateTimeToMs(
        {
          year: current.year,
          month: dateQualifier.month,
          day: dateQualifier.day,
          hour,
          minute,
        },
        zone,
      );
      if (candidate !== null && candidate > nowMs) return candidate;
      continue;
    }
    if (dateQualifier.kind === 'relative') {
      const date = new Date(
        Date.UTC(current.year, current.month - 1, current.day + dateQualifier.dayOffset),
      );
      const candidate = zonedDateTimeToMs(
        {
          year: date.getUTCFullYear(),
          month: date.getUTCMonth() + 1,
          day: date.getUTCDate(),
          hour,
          minute,
        },
        zone,
      );
      if (candidate !== null && candidate > nowMs) return candidate;
      continue;
    }
    for (let dayOffset = 0; dayOffset <= 1; dayOffset += 1) {
      const date = new Date(Date.UTC(current.year, current.month - 1, current.day + dayOffset));
      const candidate = zonedDateTimeToMs(
        {
          year: date.getUTCFullYear(),
          month: date.getUTCMonth() + 1,
          day: date.getUTCDate(),
          hour,
          minute,
        },
        zone,
      );
      if (candidate !== null && candidate > nowMs) return candidate;
    }
  }
  return null;
}
