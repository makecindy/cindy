/**
 * Host admission for a plugin task's saved model route.
 *
 * The Host runs plugin tasks on this computer only; it rejects another computer at
 * execution and cannot revalidate a remote catalog for a new plugin-task choice.
 * An already-saved remote route therefore stays editable in every other preference,
 * while changing where or what runs still fails closed.
 */
import {
  isUnchangedSavedRemotePluginTaskRoute,
  type PluginTaskSavedModelRoute,
} from '../../../desktop/src/shared/pluginTasks.js';

export function assertSavedRemotePluginTaskRouteUnchanged(
  previous: PluginTaskSavedModelRoute | null | undefined,
  next: PluginTaskSavedModelRoute,
): void {
  if (isUnchangedSavedRemotePluginTaskRoute(previous, next)) return;
  throw new Error('远程运行位置校验暂不可用，请选择本机模型');
}
