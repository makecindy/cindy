import type { IMAttachment, IMUnsupportedEntry } from "../types.js";

export interface DingTalkInboundEnvelope {
  conversationId: string;
  conversationType: "1" | "2";
  messageId: string;
  messageType: string;
  robotCode: string;
  senderId: string;
  senderName: string;
  senderStaffId: string;
  sessionWebhook: string | null;
  sessionWebhookExpiresAt: number | null;
  mentioned: boolean;
  raw: Record<string, unknown>;
}

export interface DingTalkInboundFile {
  /** 平台签发的下载凭据; 私聊里的 file / video 消息都带这个。 */
  downloadCode: string;
  /** 平台给的原始文件名(不可信, host 负责消毒)。 */
  fileName: string;
  kind: "file" | "video";
}

export interface DingTalkInboundContent {
  text: string;
  downloadCodes: string[];
  /** 私聊里可下载的文件 / 视频; 群聊里平台不投递这些类型。 */
  files: DingTalkInboundFile[];
  unsupported: IMUnsupportedEntry[];
}

export function parseInboundEnvelope(
  raw: unknown,
): DingTalkInboundEnvelope | null {
  if (!isRecord(raw)) return null;
  const conversationId = readString(raw, "conversationId");
  const conversationType = readString(raw, "conversationType");
  const messageId = readString(raw, "msgId");
  const messageType = readString(raw, "msgtype");
  const robotCode = readString(raw, "robotCode");
  const senderId = readString(raw, "senderId");
  const senderStaffId = readString(raw, "senderStaffId");
  if (
    !conversationId ||
    (conversationType !== "1" && conversationType !== "2") ||
    !messageId ||
    !messageType ||
    !robotCode ||
    (!senderId && !senderStaffId)
  ) {
    return null;
  }

  return {
    conversationId,
    conversationType,
    messageId,
    messageType,
    robotCode,
    senderId: senderStaffId || senderId,
    senderStaffId,
    senderName: readString(raw, "senderNick") || "钉钉用户",
    sessionWebhook: readString(raw, "sessionWebhook") || null,
    sessionWebhookExpiresAt: normalizeEpochMs(
      readFiniteNumber(raw, "sessionWebhookExpiredTime"),
    ),
    mentioned: isBotMentioned(raw, robotCode),
    raw,
  };
}

export function parseInboundContent(
  envelope: DingTalkInboundEnvelope,
): DingTalkInboundContent {
  const raw = envelope.raw;
  switch (envelope.messageType) {
    case "text":
      return result(readNestedString(raw, "text", "content"));
    case "richText":
      return parseRichText(raw);
    case "picture":
      return {
        text: "",
        downloadCodes: [
          readNestedString(raw, "content", "downloadCode") ||
            readString(raw, "downloadCode"),
        ].filter(Boolean),
        files: [],
        unsupported: [],
      };
    case "audio": {
      const recognition =
        readString(raw, "recognition") ||
        readNestedString(raw, "content", "recognition");
      return recognition
        ? result(recognition)
        : unsupported("audio", "语音（没有可用的文字识别结果）");
    }
    case "video":
      return parseFileMessage(raw, envelope, "video");
    case "file":
      return parseFileMessage(raw, envelope, "file");
    default:
      return unsupported(
        envelope.messageType,
        `暂不支持的消息类型 ${envelope.messageType}`,
      );
  }
}

export function imageAttachment(
  absPath: string,
  url: string,
  mimeType: string,
): IMAttachment {
  return {
    kind: "image",
    absPath,
    originalName: `dingtalk-image.${extensionForMime(mimeType)}`,
    mimeType,
    url,
  };
}

function result(text: string): DingTalkInboundContent {
  return { text: text.trim(), downloadCodes: [], files: [], unsupported: [] };
}

function unsupported(type: string, label: string): DingTalkInboundContent {
  return { text: "", downloadCodes: [], files: [], unsupported: [{ type, label }] };
}

/**
 * 钉钉只在「人与机器人单聊」里投递文件 / 视频(群聊里平台不投递这些类型), 所以
 * 群聊收到的一律按不支持回执, 不让用户以为文件已经收到。回调里已经带
 * `downloadCode`, 下载凭据齐备时按文件交给 host(图片/音视频进总仓, 其余进文件
 * 暂存), 不再像以前那样直接丢弃。
 */
function parseFileMessage(
  raw: Record<string, unknown>,
  envelope: DingTalkInboundEnvelope,
  kind: "file" | "video",
): DingTalkInboundContent {
  const label = kind === "video" ? "视频" : "文件";
  if (envelope.conversationType === "2") {
    return unsupported(kind, `${label}（群聊不支持）`);
  }
  const downloadCode =
    readNestedString(raw, "content", "downloadCode") ||
    readString(raw, "downloadCode");
  if (!downloadCode) {
    return unsupported(kind, `${label}（没有可用的下载凭据）`);
  }
  const fileName =
    readNestedString(raw, "content", "fileName") ||
    readString(raw, "fileName") ||
    (kind === "video" ? "dingtalk-video.mp4" : "dingtalk-file");
  return {
    text: "",
    downloadCodes: [],
    files: [{ downloadCode, fileName, kind }],
    unsupported: [],
  };
}

function parseRichText(raw: Record<string, unknown>): DingTalkInboundContent {
  const content = isRecord(raw.content) ? raw.content : {};
  const richText = content.richText;
  const parts: string[] = [];
  const downloadCodes: string[] = [];
  visitRichText(richText, parts, downloadCodes);
  return {
    text: parts
      .join("")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
    downloadCodes: Array.from(new Set(downloadCodes)),
    files: [],
    unsupported: [],
  };
}

function visitRichText(
  value: unknown,
  parts: string[],
  downloadCodes: string[],
): void {
  if (typeof value === "string") {
    parts.push(value);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => {
      visitRichText(entry, parts, downloadCodes);
      if (index < value.length - 1 && isRecord(entry)) parts.push("\n");
    });
    return;
  }
  if (!isRecord(value)) return;
  const type = readString(value, "type");
  const downloadCode =
    readString(value, "downloadCode") ||
    (type === "picture" ? readString(value, "pictureUrl") : "");
  if (downloadCode) downloadCodes.push(downloadCode);
  for (const key of ["text", "content", "title"]) {
    if (typeof value[key] === "string") parts.push(value[key] as string);
  }
  for (const key of ["richText", "children", "items"]) {
    if (value[key] !== undefined)
      visitRichText(value[key], parts, downloadCodes);
  }
}

function isBotMentioned(
  raw: Record<string, unknown>,
  robotCode: string,
): boolean {
  if (raw.isInAtList === true) return true;
  const atUsers = raw.atUsers;
  if (!Array.isArray(atUsers)) return false;
  return atUsers.some((entry) => {
    if (!isRecord(entry)) return false;
    return Object.values(entry).some((value) => value === robotCode);
  });
}

function extensionForMime(mimeType: string): string {
  switch (mimeType) {
    case "image/jpeg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    default:
      return "png";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readString(value: Record<string, unknown>, key: string): string {
  return typeof value[key] === "string" ? (value[key] as string).trim() : "";
}

function readNestedString(
  value: Record<string, unknown>,
  parent: string,
  key: string,
): string {
  return isRecord(value[parent])
    ? readString(value[parent] as Record<string, unknown>, key)
    : "";
}

function readFiniteNumber(
  value: Record<string, unknown>,
  key: string,
): number | null {
  return typeof value[key] === "number" && Number.isFinite(value[key])
    ? (value[key] as number)
    : null;
}

function normalizeEpochMs(value: number | null): number | null {
  if (value === null) return null;
  return value < 1_000_000_000_000 ? value * 1_000 : value;
}
