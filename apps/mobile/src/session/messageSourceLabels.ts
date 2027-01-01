import {
  isPeerSourcePluginId,
  messageSourceIdEntries,
  sanitizeSourceName,
  type MessageSourceDevice,
  type MessageSourceGroupRequest,
  type MessageSourceGroupThread,
  type MessageSourceIdKind,
  type MessageSourcePlugin,
} from "@cindy/maker-shared/message-source";
import { i18n } from "@/i18n";
import type { TFunction } from "i18next";
import type { MessageSender } from "@cindy/maker-shared/message-sender";

export function agentSenderName(sender: MessageSender, t: TFunction): string {
  if (sender.kind === 'lead') return t('interaction.collab.sender.lead');
  if (sender.kind === 'worker') return sender.role ?? t('interaction.collab.sender.worker');
  if (sender.kind === 'workers') return t('interaction.collab.sender.workers', { count: sender.count });
  return [sender.buddyName, sender.title].filter(Boolean).join(' · ') || t('interaction.collab.sender.task');
}


export function orcaAutoBridgeBatchCount(origin: unknown): number | undefined {
  const record = origin && typeof origin === 'object' ? origin as Record<string, unknown> : null;
  return record?.kind === 'orca' && record.autoBridge === true
    && Number.isSafeInteger(record.autoBridgeBatchCount) && (record.autoBridgeBatchCount as number) >= 2
    ? record.autoBridgeBatchCount as number : undefined;
}

export const MOBILE_IM_PLATFORMS = [
  "slack",
  "telegram",
  "x",
  "feishu",
  "lark",
  "discord",
  "wechat",
  "wecom",
  "dingtalk",
  "taptap",
  "imessage",
] as const;

export type MobileImPlatform = (typeof MOBILE_IM_PLATFORMS)[number];

export function isMobileImPlatform(value: unknown): value is MobileImPlatform {
  return (
    typeof value === "string" &&
    (MOBILE_IM_PLATFORMS as readonly string[]).includes(value)
  );
}

export function imSourceHeaderTitle(im: string, source?: { platformName?: string; senderName?: string }): string {
  const platform = source?.platformName ?? (isMobileImPlatform(im) ? i18n.t(`message.renderer.imPlatform.${im}`) : im);
  return source?.senderName ? [source.senderName, platform].join(' · ') : i18n.t("message.renderer.cindyFrom", { platform });
}

export interface SourceDeviceDirectoryEntry {
  deviceId: string;
  name: string;
}

const SHORT_DEVICE_ID_LENGTH = 6;

export function shortDeviceId(deviceId: string): string {
  return deviceId.slice(0, SHORT_DEVICE_ID_LENGTH);
}

function normalizedName(name: string): string {
  return name.trim().toLocaleLowerCase();
}

export function sourceDeviceDisplayName(
  device: MessageSourceDevice,
  directory: readonly SourceDeviceDirectoryEntry[],
): string | undefined {
  const live = directory.find((entry) => entry.deviceId === device.deviceId);
  const name = sanitizeSourceName(live?.name) ?? device.name;
  if (!name) return undefined;
  const key = normalizedName(name);
  const collides = directory.some(
    (entry) =>
      entry.deviceId !== device.deviceId && normalizedName(entry.name) === key,
  );
  return collides ? `${name} (${shortDeviceId(device.deviceId)})` : name;
}

export function sourceDeviceLabel(
  device: MessageSourceDevice,
  directory: readonly SourceDeviceDirectoryEntry[],
): string {
  const name = sourceDeviceDisplayName(device, directory);
  if (device.platform === "mobile") {
    return name
      ? i18n.t("message.renderer.sourceDeviceMobileNamed", { name })
      : i18n.t("message.renderer.sourceDeviceMobile");
  }
  return name
    ? i18n.t("message.renderer.sourceDeviceDesktopNamed", { name })
    : i18n.t("message.renderer.sourceDeviceDesktop");
}

export function isSourceDeviceRemoved(
  deviceId: string,
  directory: readonly SourceDeviceDirectoryEntry[],
): boolean {
  return (
    directory.length > 0 &&
    !directory.some((entry) => entry.deviceId === deviceId)
  );
}

export function sourcePluginLabel(plugin: MessageSourcePlugin): string {
  if (isPeerSourcePluginId(plugin.pluginId)) {
    return plugin.name
      ? i18n.t('message.renderer.sourcePeer', { name: plugin.name })
      : i18n.t('message.renderer.sourcePeerUnnamed');
  }
  if (plugin.pluginId.startsWith('local-app:')) {
    return i18n.t('message.renderer.sourceLocalApp', { name: plugin.name ?? plugin.pluginId.slice(10) });
  }
  if (plugin.pluginId.startsWith('mcp-app:')) {
    return i18n.t('mcpApps.messageSource', {
      name: plugin.name ?? plugin.pluginId.slice(8),
    });
  }
  return plugin.name
    ? i18n.t("message.renderer.sourcePluginNamed", { name: plugin.name })
    : i18n.t("message.renderer.sourcePlugin");
}

export function automationOriginLabel(origin: {
  scheduleName?: string;
}): string {
  return origin.scheduleName
    ? i18n.t("message.renderer.automationOriginNamed", {
        name: origin.scheduleName,
      })
    : i18n.t("message.renderer.automationOrigin");
}

export function sessionOriginLabel(origin: {
  senderBotName?: string;
  senderSessionTitle?: string;
  groupRequest?: MessageSourceGroupRequest;
  groupThread?: MessageSourceGroupThread;
}): string {
  const groupOrigin = origin.groupRequest ?? origin.groupThread;
  if (groupOrigin) {
    return i18n.t(
      origin.groupRequest ? "message.renderer.groupRequestSent" : "message.renderer.groupThreadSent",
      {
        name: groupOrigin.speakerName ?? groupOrigin.speakerId,
        group: groupOrigin.groupName ?? groupOrigin.groupId,
      },
    );
  }
  return origin.senderBotName
    ? i18n.t("message.renderer.botOriginNamed", { name: origin.senderBotName })
    : origin.senderSessionTitle
      ? i18n.t("message.renderer.sessionOriginNamed", {
          name: origin.senderSessionTitle,
        })
      : i18n.t("message.renderer.sessionOrigin");
}

export function orcaMessageTitle(
  source: "lead" | "worker",
  senderLabel?: string,
  autoBridgeBatchCount?: number,
): string {
  if (autoBridgeBatchCount) return i18n.t('interaction.collab.fromWorkerBatch', { count: autoBridgeBatchCount });
  if (source === "lead") return i18n.t("interaction.collab.fromLead");
  const role = sanitizeSourceName(senderLabel);
  return role && !/^(lead|worker)$/i.test(role)
    ? i18n.t("interaction.collab.fromWorkerNamed", { role })
    : i18n.t("interaction.collab.fromWorker");
}

const SOURCE_ID_I18N_KEYS: Record<MessageSourceIdKind, string> = {
  plugin: "message.renderer.sourcePluginId",
  mcpApp: "mcpApps.serverId",
  localApp: "message.renderer.sourceLocalAppId",
  teammate: "message.renderer.sourceTeammateId",
  session: "message.renderer.sourceSessionId",
  automation: "message.renderer.sourceAutomationId",
  member: "message.renderer.sourceMemberId",
};

export function sourceIdText(meta: unknown): string | undefined {
  const lines = messageSourceIdEntries(meta).map(({ kind, id }) => i18n.t(SOURCE_ID_I18N_KEYS[kind], { id }));
  return lines.length > 0 ? lines.join("\n") : undefined;
}

