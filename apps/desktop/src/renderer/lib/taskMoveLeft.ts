import type { TFunction } from 'i18next';
import type { TaskMoveLeft } from '@cindy/device-link';

const counted = (value: unknown): number =>
  Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : 0;

export function taskMoveLeftList(t: TFunction, value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const left = value as { [Key in keyof TaskMoveLeft]: unknown };
  const entries = counted(left.entries);
  const images = counted(left.images);
  const queued = counted(left.queued);
  return [
    left.files === 'all'
      ? t('taskMove.left.files')
      : left.files === 'rebuildable'
        ? t('taskMove.left.rebuildable')
        : '',
    left.history === true && left.files !== 'all' ? t('taskMove.left.history') : '',
    entries ? t('taskMove.left.entries', { count: entries }) : '',
    images ? t('taskMove.left.images', { count: images }) : '',
    queued ? t('taskMove.left.queued', { count: queued }) : '',
  ]
    .filter(Boolean)
    .join(t('taskMove.banner.listSeparator'));
}
