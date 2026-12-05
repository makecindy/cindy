/**
 * WeCom QR one-click bot registration protocol tests.
 * Verifies official endpoint parsing, origin guard against spoofed auth_url,
 * and polling transitions (init -> scanned -> success / expired).
 */
import { describe, expect, it, vi } from "vitest";

import {
  pollWecomAppRegistration,
  requestWecomAppRegistration,
} from "../appRegistration.js";

describe("WeCom QR app registration", () => {
  it("parses scode, auth_url, and browser QR page URL on generate", async () => {
    const httpGetJson = vi.fn(async () => ({
      status: 200,
      body: {
        data: {
          scode: "sc-abc-123",
          auth_url: "https://work.weixin.qq.com/ai/qc/c?s=sc-abc-123",
        },
      },
    }));

    const session = await requestWecomAppRegistration(httpGetJson, {
      platform: "darwin",
      source: "cindy",
    });

    expect(httpGetJson).toHaveBeenCalledWith(
      "https://work.weixin.qq.com/ai/qc/generate?source=cindy&sourceID=cindy&plat=1",
    );
    expect(session.scode).toBe("sc-abc-123");
    expect(session.verificationUrl).toBe(
      "https://work.weixin.qq.com/ai/qc/c?s=sc-abc-123",
    );
    expect(session.qrPageUrl).toBe(
      "https://work.weixin.qq.com/ai/qc/gen?source=cindy&sourceID=cindy&scode=sc-abc-123",
    );
    expect(session.expiresIn).toBe(300);
  });

  it("rejects auth_url from an untrusted origin", async () => {
    const httpGetJson = vi.fn(async () => ({
      status: 200,
      body: {
        data: {
          scode: "sc-evil",
          auth_url: "https://evil.example.com/phish",
        },
      },
    }));

    await expect(requestWecomAppRegistration(httpGetJson)).rejects.toThrow(
      /Unexpected WeCom authorization origin/i,
    );
  });

  it("maps poll responses across init, scaned, success, and expired", async () => {
    const responses = [
      { status: 200, body: { data: { status: "init" } } },
      { status: 200, body: { data: { status: "scaned" } } },
      {
        status: 200,
        body: {
          data: {
            status: "success",
            bot_info: { botid: "aib_123", secret: "sec_456" },
          },
        },
      },
      { status: 200, body: { data: { status: "expired" } } },
    ];
    let idx = 0;
    const httpGetJson = vi.fn(async () => responses[idx++]!);

    expect(await pollWecomAppRegistration(httpGetJson, "sc-1")).toEqual({
      status: "pending",
    });
    expect(await pollWecomAppRegistration(httpGetJson, "sc-1")).toEqual({
      status: "scanned",
    });
    expect(await pollWecomAppRegistration(httpGetJson, "sc-1")).toEqual({
      status: "success",
      result: { botId: "aib_123", secret: "sec_456" },
    });
    const expired = await pollWecomAppRegistration(httpGetJson, "sc-1");
    expect(expired.status).toBe("expired");
  });
});
