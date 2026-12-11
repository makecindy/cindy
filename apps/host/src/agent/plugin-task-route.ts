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
