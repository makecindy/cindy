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

function createDateFormatter(nowMs: number) {
  const locale = i18n.resolvedLanguage || i18n.language;
  const now = new Date(nowMs);
  const dayStart = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const today = dayStart(now);
  let clock: Intl.DateTimeFormat | undefined;
  let month: Intl.DateTimeFormat | undefined;
  let year: Intl.DateTimeFormat | undefined;
  return (mtimeMs: number): string => {
    if (!mtimeMs) return '';
    const date = new Date(mtimeMs);
    const days = Math.round((today - dayStart(date)) / 86_400_000);
    if (days === 0 || days === 1) {
      clock ??= new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' });
      const time = clock.format(date);
      return days === 0
        ? i18n.t('files.presentation.grid.today', { time })
        : i18n.t('files.presentation.grid.yesterday', { time });
    }
    if (date.getFullYear() === now.getFullYear()) {
      month ??= new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' });
      return month.format(date);
    }
    year ??= new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric' });
    return year.format(date);
  };
}

export function formatFileBrowserDate(mtimeMs: number, nowMs: number): string {
  return createDateFormatter(nowMs)(mtimeMs);
}

export function buildFileBrowserGridItems(
  entries: readonly FileBrowserRemoteOpEntry[],
  sort: FileBrowserSortMode,
  nowMs: number,
) {
  const formatDate = createDateFormatter(nowMs);
  return buildFileBrowserGridItemsShared(entries, sort, nowMs).map((item) => ({
    ...item,
    metaLabel: item.kind === 'dir'
      ? formatDate(item.mtimeMs)
      : [formatByteSize(item.sizeBytes), formatDate(item.mtimeMs)].filter(Boolean).join(' · '),
  }));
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
