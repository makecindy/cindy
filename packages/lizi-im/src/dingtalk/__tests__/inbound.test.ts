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

  it("uses audio recognition for voice messages", () => {
    const audio = parseInboundEnvelope(
      envelope({ msgtype: "audio", recognition: "明天提醒我" }),
    );
    expect(audio && parseInboundContent(audio).text).toBe("明天提醒我");
  });

  it("extracts downloadCode and fileName from file messages", () => {
    const parsed = parseInboundEnvelope(
      envelope({
        msgtype: "file",
        content: { downloadCode: "code-1", fileName: "总结.xlsx" },
      }),
    );
    expect(parsed && parseInboundContent(parsed)).toMatchObject({
      text: "",
      downloadCodes: [],
      unsupported: [],
      media: [{ kind: "file", downloadCode: "code-1", fileName: "总结.xlsx" }],
    });
  });

  it("extracts downloadCode from video messages and defaults the extension", () => {
    const parsed = parseInboundEnvelope(
      envelope({
        msgtype: "video",
        content: { downloadCode: "code-2", fileName: "clip.mp4" },
      }),
    );
    expect(parsed && parseInboundContent(parsed)).toMatchObject({
      media: [{ kind: "video", downloadCode: "code-2", fileName: "clip.mp4" }],
    });

    const nameless = parseInboundEnvelope(
      envelope({ msgtype: "video", content: { downloadCode: "code-3" } }),
    );
    expect(nameless && parseInboundContent(nameless)).toMatchObject({
      media: [{ kind: "video", downloadCode: "code-3", fileName: "video.mp4" }],
    });
  });

  it("marks file and video unsupported only when downloadCode is missing", () => {
    const file = parseInboundEnvelope(envelope({ msgtype: "file" }));
    expect(file && parseInboundContent(file).unsupported).toEqual([
      { type: "file", label: "文件" },
    ]);

    const video = parseInboundEnvelope(envelope({ msgtype: "video" }));
    expect(video && parseInboundContent(video).unsupported).toEqual([
      { type: "video", label: "视频" },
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
