export interface UsageLimitResetParseOptions {
  localTimeZoneTrusted?: boolean;
}

const CHINESE_CLOCK_RETRY_RE =
  /(?:(北京时间|东八区|UTC|GMT|UTC\s*[+-]\s*\d{1,2}(?::?\d{2})?|GMT\s*[+-]\s*\d{1,2}(?::?\d{2})?)\s*)?(?:(\d{1,2})[:：](\d{2})|(\d{1,2})\s*[点时](?:\s*(\d{1,2})\s*分?)?)\s*(?:[（(]([^）)]+)[）)]\s*)?(之前|前|之后|以后|后)\s*(?:[（(]([^）)]+)[）)])?\s*(不再|不能|不可|无法|禁止|请勿|勿|别|可|可以|再|重新|恢复|重试|请求|尝试|使用)/g;

type ZoneSpec = { kind: 'iana'; timeZone: string } | { kind: 'offset'; offsetMinutes: number };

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
  if (/^(?:UTC|GMT)$/i.test(value)) return { kind: 'iana', timeZone: 'UTC' };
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
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(0);
    return { kind: 'iana', timeZone: value };
  } catch {
    return null;
  }
}

export function parseChineseTimeOfDayResetAt(
  text: string,
  nowMs: number,
  opts?: UsageLimitResetParseOptions,
): number | null {
  CHINESE_CLOCK_RETRY_RE.lastIndex = 0;
  for (const match of text.matchAll(CHINESE_CLOCK_RETRY_RE)) {
    const hour = Number(match[2] ?? match[4]);
    const minute = Number(match[3] ?? match[5] ?? 0);
    if (!Number.isInteger(hour) || hour < 0 || hour > 23 || minute < 0 || minute > 59) continue;
    const direction = match[7];
    const cue = match[9];
    const before = direction === '前' || direction === '之前';
    const negativeCue = /^(?:不再|不能|不可|无法|禁止|请勿|勿|别)/.test(cue);
    const positiveCue = /^(?:可|可以|再|重新|恢复|重试|请求|尝试|使用)/.test(cue);
    if (before ? !negativeCue : !positiveCue) continue;

    const suffixZone = /^\s*[^\s，。,;；:：（(\n]{0,8}\s*[（(]([^）)]+)[）)]/.exec(
      text.slice((match.index ?? 0) + match[0].length, (match.index ?? 0) + match[0].length + 32),
    )?.[1]?.trim();
    const explicitZone = match[1]?.trim() || match[6]?.trim() || match[8]?.trim() || suffixZone;
    let zone: ZoneSpec | null;
    if (explicitZone) {
      zone = resolveZone(explicitZone);
      if (!zone) continue;
    } else {
      if (opts?.localTimeZoneTrusted === false) continue;
      const local = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      zone = { kind: 'iana', timeZone: local };
    }

    const current = partsInZone(nowMs, zone);
    if (!current) continue;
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
