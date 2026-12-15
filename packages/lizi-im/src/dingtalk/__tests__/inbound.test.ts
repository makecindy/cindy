import { describe, expect, it } from "vitest";

import { parseInboundContent, parseInboundEnvelope } from "../inbound.js";

function envelope(overrides: Record<string, unknown> = {}) {
  return {
    conversationId: "chat-1",
    conversationType: "1",
    msgId: "message-1",
    msgtype: "text",
    robotCode: "app-key",
    senderId: "sender-id",
    senderStaffId: "staff-id",
    senderNick: "Alice",
    sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession",
    sessionWebhookExpiredTime: 2_000_000_000,
    text: { content: " hello " },
    ...overrides,
  };
}

describe("dingtalk inbound normalization", () => {
  it("normalizes identifiers and second-based webhook expiry", () => {
    const parsed = parseInboundEnvelope(envelope());
    expect(parsed).toMatchObject({
      senderId: "staff-id",
      senderName: "Alice",
      sessionWebhookExpiresAt: 2_000_000_000_000,
    });
    expect(parsed && parseInboundContent(parsed)).toMatchObject({
      text: "hello",
      unsupported: [],
    });
  });

  it("detects a group mention from the bot code", () => {
    const parsed = parseInboundEnvelope(
      envelope({
        conversationType: "2",
        atUsers: [{ dingtalkId: "app-key" }],
      }),
    );
    expect(parsed?.mentioned).toBe(true);
  });

  it("uses audio recognition and fails closed for raw media", () => {
    const audio = parseInboundEnvelope(
      envelope({ msgtype: "audio", recognition: "明天提醒我" }),
    );
    expect(audio && parseInboundContent(audio).text).toBe("明天提醒我");

    // 没有下载凭据的视频仍然只能如实标不支持。
    const video = parseInboundEnvelope(envelope({ msgtype: "video" }));
    expect(video && parseInboundContent(video).unsupported).toEqual([
      { type: "video", label: "视频（没有可用的下载凭据）" },
    ]);
  });

  // #14765: 钉钉在「人与机器人单聊」里支持文件 / 视频, 回调已经带 downloadCode,
  // 以前被直接标成不支持丢掉。群聊里平台不投递这些类型, 收到也要如实回执。
  it("keeps downloadable files and videos from direct chats", () => {
    const file = parseInboundEnvelope(
      envelope({
        msgtype: "file",
        content: { downloadCode: "file-1", fileName: "报价.xlsx" },
      }),
    );
    expect(file && parseInboundContent(file)).toMatchObject({
      text: "",
      downloadCodes: [],
      files: [
        { downloadCode: "file-1", fileName: "报价.xlsx", kind: "file" },
      ],
      unsupported: [],
    });

    const video = parseInboundEnvelope(
      envelope({
        msgtype: "video",
        content: { downloadCode: "video-1", fileName: "clip.mp4" },
      }),
    );
    expect(video && parseInboundContent(video).files).toEqual([
      { downloadCode: "video-1", fileName: "clip.mp4", kind: "video" },
    ]);
  });

  it("reports group chats and missing download codes as unsupported", () => {
    const group = parseInboundEnvelope(
      envelope({
        conversationType: "2",
        msgtype: "file",
        content: { downloadCode: "file-1", fileName: "报价.xlsx" },
      }),
    );
    expect(group && parseInboundContent(group).unsupported).toEqual([
      { type: "file", label: "文件（群聊不支持）" },
    ]);

    const noCode = parseInboundEnvelope(
      envelope({ msgtype: "file", content: { fileName: "报价.xlsx" } }),
    );
    expect(noCode && parseInboundContent(noCode).unsupported).toEqual([
      { type: "file", label: "文件（没有可用的下载凭据）" },
    ]);
  });

  it("collects text and image download codes from rich text content", () => {
    const parsed = parseInboundEnvelope(
      envelope({
        msgtype: "richText",
        content: {
          richText: [
            { type: "text", text: "first" },
            { type: "picture", downloadCode: "image-1" },
            { type: "text", text: "second" },
          ],
        },
      }),
    );
    expect(parsed && parseInboundContent(parsed)).toMatchObject({
      text: "first\n\nsecond",
      downloadCodes: ["image-1"],
    });
  });
});
