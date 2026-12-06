/**
 * 在任务里选智能路由却没换成时，告诉用户真正的原因：路由里每个来源为什么用不了，或这次请求被拒绝的原因。
 * 不把请求失败（任务已删除、选择已变化等）一律说成「路由里没有能用的来源」。
 */
import { MODEL_GROUPS_IPC, type ModelGroupResolveResult } from '../../../shared/modelGroups';
import {
  modelGroupSkippedSourcesText,
  type ModelGroupLocationName,
  type ModelGroupTranslate,
} from '../../../shared/modelGroupRouteNoteText';
import { extractIpcError, extractRemoteOptionalReadMiss, mapIpcErrorToI18nKey } from '@/utils/ipcError';

/** 路由选不出能用的来源：说出路由名，以及每个被跳过的来源为什么用不了。 */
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

/**
 * 选路或登记被拒绝：说出拒绝的原因。登记时的 NOT_FOUND 是任务本身不在了(旧版本的电脑对已归档的任务
 * 也这样回，所以文案两种都提；对端缺少这个接口的回执除外)；其余按错误码给出各自的说明。
 */
export function modelGroupSwitchFailedText(
  error: unknown,
  name: string,
  t: ModelGroupTranslate,
  step: 'resolve' | 'stage',
): string {
  const taskGone = step === 'stage' && extractIpcError(error)?.code === 'NOT_FOUND'
    && !extractRemoteOptionalReadMiss(error, MODEL_GROUPS_IPC.BIND_SESSION);
  const reason = taskGone
    ? t('modelGroups.picker.taskGone')
    : t(mapIpcErrorToI18nKey(error, { fallback: 'ipcError.INTERNAL' }));
  return t('modelGroups.picker.switchFailedWhy', { name, reason });
}
