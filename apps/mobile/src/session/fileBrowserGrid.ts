import { i18n } from '@/i18n';
import {
  buildFileBrowserGridItems as buildFileBrowserGridItemsShared,
  buildWorkdirPathLevels as buildWorkdirPathLevelsShared,
  type FileBrowserRemoteOpEntry,
  type FileBrowserSortMode,
} from '@cindy/maker-shared/file-browser-grid';
import { formatByteSize } from '@cindy/maker-shared/file-preview';

export {
  fileThumbKind,
  filterFileNameMatches,
  joinRelPath,
  normalizeRemoteOpDirEntries,
  parentRelPath,
  type FileBrowserGridItem,
  type FileBrowserNameMatch,
  type FileBrowserPathLevel,
  type FileBrowserRemoteOpEntry,
  type FileBrowserSortMode,
  type FileBrowserViewMode,
} from '@cindy/maker-shared/file-browser-grid';

export function formatFileBrowserDate(mtimeMs: number, nowMs: number): string {
  if (!mtimeMs) return '';
  const date = new Date(mtimeMs);
  return createListingDateFormatter(nowMs)(date);
}

function createListingDateFormatter(nowMs: number): (date: Date) => string {
  const locale = i18n.resolvedLanguage || i18n.language;
  const now = new Date(nowMs);
  const dayStart = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const todayStart = dayStart(now);
  const currentYear = now.getFullYear();
  // Scope these to one projection, so a subsequent listing observes a new locale or time zone.
  let clock: Intl.DateTimeFormat | undefined;
  let monthDay: Intl.DateTimeFormat | undefined;
  let yearMonthDay: Intl.DateTimeFormat | undefined;
  return (date) => {
    const diffDays = Math.round((todayStart - dayStart(date)) / 86_400_000);
    if (diffDays === 0 || diffDays === 1) {
      const time = (clock ??= new Intl.DateTimeFormat(locale, {
        hour: '2-digit',
        minute: '2-digit',
      })).format(date);
      return i18n.t(diffDays === 0 ? 'files.presentation.grid.today' : 'files.presentation.grid.yesterday', { time });
    }
    const format = date.getFullYear() === currentYear
      ? (monthDay ??= new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' }))
      : (yearMonthDay ??= new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric' }));
    return format.format(date);
  };
}

export function buildFileBrowserGridItems(
  entries: readonly FileBrowserRemoteOpEntry[],
  sort: FileBrowserSortMode,
  nowMs: number,
) {
  const formatDate = createListingDateFormatter(nowMs);
  return buildFileBrowserGridItemsShared(entries, sort, nowMs).map((item) => {
    const date = item.mtimeMs ? formatDate(new Date(item.mtimeMs)) : '';
    return {
      ...item,
      metaLabel: item.kind === 'dir' ? date : [formatByteSize(item.sizeBytes), date].filter(Boolean).join(' · '),
    };
  });
}

export function summarizeFileBrowserGrid(items: readonly { kind: 'dir' | 'file' }[]): string {
  const dirs = items.filter((item) => item.kind === 'dir').length;
  const files = items.length - dirs;
  if (items.length === 0) return i18n.t('files.presentation.grid.empty');
  const dirLabel = dirs > 0 ? i18n.t('files.presentation.grid.summaryDirs', { count: dirs }) : '';
  const fileLabel = files > 0 ? i18n.t('files.presentation.grid.summaryFiles', { count: files }) : '';
  return dirs > 0 && files > 0
    ? i18n.t('files.presentation.grid.summaryMixed', { dirs: dirLabel, files: fileLabel })
    : dirLabel || fileLabel;
}

export function buildWorkdirPathLevels(workdirPath: string, relPath: string) {
  const levels = buildWorkdirPathLevelsShared(workdirPath, relPath);
  if (!workdirPath && levels.length > 0) {
    levels[levels.length - 1] = {
      ...levels[levels.length - 1],
      label: i18n.t('files.presentation.grid.workdir'),
    };
  }
  return levels;
}
