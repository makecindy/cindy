import type { TFunction } from "i18next";
import type { PluginDetailModel } from "./pluginDetailModel";
import type { PluginNoticeProps } from "./PluginNotice";

export function pluginAccountReconnectNotice(
  model: PluginDetailModel,
  device: string,
  t: TFunction,
): PluginNoticeProps | undefined {
  if (!model.accountReconnect) return undefined;
  return {
    testID: "plugins.accountReconnect",
    icon: "warning",
    title: t("plugins.notice.title.accountReconnect"),
    detail: t("plugins.detail.accountReconnect." + model.accountReconnect, { device }),
  };
}
