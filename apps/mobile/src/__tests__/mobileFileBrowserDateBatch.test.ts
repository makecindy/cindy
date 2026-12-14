import { afterEach, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { buildFileBrowserGridItems, formatFileBrowserDate } from '@/session/fileBrowserGrid';
import {
  buildFileBrowserGridItems as sharedGridItems,
  type FileBrowserRemoteOpEntry,
  type FileBrowserSortMode,
} from '@cindy/maker-shared/file-browser-grid';
import { formatByteSize } from '@cindy/maker-shared/file-preview';

const localeAtStart = i18n.language;
afterEach(async () => {
  vi.restoreAllMocks();
  await i18n.changeLanguage(localeAtStart);
});

// Independent compatibility oracle for the old per-entry format and local calendar-day behavior.
function previousDate(mtime: number, nowMs: number): string {
  if (!mtime) return '';
  const date = new Date(mtime);
  const now = new Date(nowMs);
  const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const ageDays = Math.round((midnight(now) - midnight(date)) / 86_400_000);
  const locale = i18n.resolvedLanguage || i18n.language;
  const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(date);
  if (ageDays === 0) return i18n.t('files.presentation.grid.today', { time });
  if (ageDays === 1) return i18n.t('files.presentation.grid.yesterday', { time });
  return new Intl.DateTimeFormat(locale, {
    day: 'numeric', month: 'short', ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' as const }),
  }).format(date);
}

function previousGrid(entries: readonly FileBrowserRemoteOpEntry[], sort: FileBrowserSortMode, nowMs: number) {
  return sharedGridItems(entries, sort, nowMs).map(item => {
    const date = previousDate(item.mtimeMs, nowMs);
    return { ...item, metaLabel: item.kind === 'dir' ? date : [formatByteSize(item.sizeBytes), date].filter(Boolean).join(' · ') };
  });
}

const local = (year: number, month: number, day: number, hour: number, minute = 0) =>
  new Date(year, month - 1, day, hour, minute).getTime();

const cases = [
  { now: local(2026, 1, 1, 0, 2), dates: [local(2026, 1, 1, 0, 1), local(2025, 12, 31, 23, 59),
    local(2025, 12, 29, 15), local(2026, 1, 3, 5, 15), 0] },
  { now: local(2026, 3, 9, 10, 30), dates: [local(2026, 3, 9, 1, 2), local(2026, 3, 8, 23, 59),
    local(2026, 3, 7, 23), local(2025, 1, 1, 7, 2), local(2026, 3, 11, 6), 0] },
  { now: local(2026, 11, 2, 8), dates: [local(2026, 11, 2, 0, 1), local(2026, 11, 1, 1, 59),
    local(2026, 10, 31, 22, 15), local(2025, 11, 21, 9, 12), 0] },
];

function directory(size: number, dates: readonly number[]): FileBrowserRemoteOpEntry[] {
  return Array.from({ length: size }, (_, index) => {
    const name = index % 7 === 0 ? 'Folder ' + (size - index) : 'File ' + (size - index) + (index % 2 ? '.jpg' : '.md');
    return { name, relPath: name, type: index % 7 === 0 ? 'directory' : 'file', size: index * 1024, mtimeMs: dates[index % dates.length] };
  });
}

it.each(['en', 'fr', 'ja', 'zh-CN', 'ar'])('keeps exact folder order and localized metadata labels in %s', async locale => {
  await i18n.changeLanguage(locale);
  for (const { now, dates } of cases) {
    for (const mtime of dates) expect(formatFileBrowserDate(mtime, now)).toBe(previousDate(mtime, now));
    const entries = directory(31, dates);
    for (const sort of ['name', 'mtime', 'size'] as const) {
      expect(buildFileBrowserGridItems(entries, sort, now)).toEqual(previousGrid(entries, sort, now));
    }
  }
});

it('does not construct an Intl date formatter per file in a large mobile grid', () => {
  const sample = cases[1];
  const entries = directory(400, sample.dates);
  const expected = previousGrid(entries, 'name', sample.now);
  const NativeFormatter = Intl.DateTimeFormat;
  const spy = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function(locale, options) {
    return new NativeFormatter(locale, options);
  });
  expect(buildFileBrowserGridItems(entries, 'name', sample.now)).toEqual(expected);
  const constructorsAcrossMixedDates = spy.mock.calls.length;
  spy.mockClear();
  expect(buildFileBrowserGridItems(directory(100, [0]), 'mtime', sample.now)).toHaveLength(100);
  expect(spy).not.toHaveBeenCalled();
  expect(constructorsAcrossMixedDates).toBe(3);
});

it('uses the new locale on the next directory projection even with the same entries', async () => {
  const { now, dates } = cases[1];
  const entries = directory(14, dates);
  await i18n.changeLanguage('en');
  const english = buildFileBrowserGridItems(entries, 'name', now);
  await i18n.changeLanguage('fr');
  const french = buildFileBrowserGridItems(entries, 'name', now);
  expect(french).toEqual(previousGrid(entries, 'name', now));
  expect(french.map(item => item.metaLabel)).not.toEqual(english.map(item => item.metaLabel));
});
