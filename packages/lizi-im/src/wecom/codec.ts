import { chunkDiscordText } from "../discord/chunk.js";

const GROUP_LANE_PREFIX = "group/";
export const WECOM_MAX_MESSAGE_BYTES = 18 * 1024;

export interface WecomLane {
  kind: "single" | "group";
  targetId: string;
}

export function encodeWecomGroupLane(chatId: string): string {
  if (!chatId) throw new Error("WECOM_CHAT_ID_REQUIRED");
  return `${GROUP_LANE_PREFIX}${Buffer.from(chatId, "utf8").toString("base64url")}`;
}

export function decodeWecomLane(userId: string): WecomLane {
  if (!userId.startsWith(GROUP_LANE_PREFIX)) {
    if (!userId) throw new Error("WECOM_USER_ID_REQUIRED");
    return { kind: "single", targetId: userId };
  }
  const encoded = userId.slice(GROUP_LANE_PREFIX.length);
  if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
    throw new Error("WECOM_GROUP_LANE_INVALID");
  }
  try {
    const targetId = Buffer.from(encoded, "base64url").toString("utf8");
    if (
      !targetId ||
      Buffer.from(targetId, "utf8").toString("base64url") !== encoded
    ) {
      throw new Error("WECOM_GROUP_LANE_INVALID");
    }
    return { kind: "group", targetId };
  } catch {
    throw new Error("WECOM_GROUP_LANE_INVALID");
  }
}

export function chunkWecomMarkdown(source: string): string[] {
  const normalized = source.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [];

  if (Buffer.byteLength(normalized, "utf8") <= WECOM_MAX_MESSAGE_BYTES) return [normalized];
  return chunkDiscordText(normalized, Math.floor(WECOM_MAX_MESSAGE_BYTES / 3));
}

export function escapeWecomMarkdown(source: string): string {
  return source.replace(/([\\`*_{}[\]()#+\-.!>])/g, "\\$1");
}
