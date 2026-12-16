import { MODEL_GROUPS_IPC, type ModelGroupResolveResult } from '../../../shared/modelGroups';
import {
  modelGroupSkippedSourcesText,
  type ModelGroupLocationName,
  type ModelGroupTranslate,
} from '../../../shared/modelGroupRouteNoteText';
import { extractIpcError, extractRemoteOptionalReadMiss, mapIpcErrorToI18nKey } from '@/utils/ipcError';

export function modelGroupSwitchUnavailableText(
  result: ModelGroupResolveResult | null,
  fallbackName: string,
  t: ModelGroupTranslate,
  locale: string,
  locationName: ModelGroupLocationName,
): string {
  const name = result?.groupName || fallbackName;
  const reasons = result ? modelGroupSkippedSourcesText(result.trace, t, locale, locationName) : '';
  return reasons
    ? t('modelGroups.picker.switchUnavailableWhy', { name, reasons })
    : t('modelGroups.picker.switchUnavailable', { name });
}

export function modelGroupSwitchFailedText(
  error: unknown,
  name: string,
  t: ModelGroupTranslate,
  step: 'resolve' | 'stage' | 'apply',
): string {
  const taskGone = step === 'stage' && extractIpcError(error)?.code === 'NOT_FOUND'
    && !extractRemoteOptionalReadMiss(error, MODEL_GROUPS_IPC.BIND_SESSION);
  const reason = taskGone
    ? t('modelGroups.picker.taskGone')
    : t(mapIpcErrorToI18nKey(error, { fallback: 'ipcError.INTERNAL' }));
  return t('modelGroups.picker.switchFailedWhy', { name, reason });
}
