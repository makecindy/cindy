import { randomUUID } from "node:crypto";
import {
  IlinkApiClient,
  type QrStatusResponse,
  validateTencentIlinkBaseUrl,
} from "./apiClient.js";
import { WechatIlinkError } from "./errors.js";
import type {
  WechatAuthChallenge,
  WechatAuthorizationObserver,
  WechatCredentials,
  WechatPollFailureCode,
} from "./types.js";

function requiredString(value: unknown, field: string): string {
  if (typeof value === "string" && value.trim()) return value;
  throw new WechatIlinkError("BAD_RESPONSE", `iLink omitted ${field}.`, false);
}

function requiredTencentQrUrl(value: unknown): string {
  const raw = requiredString(value, "qrcode_img_content");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WechatIlinkError(
      "BAD_RESPONSE",
      "iLink returned an invalid QR URL.",
      false,
    );
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    !(
      url.hostname === "weixin.qq.com" ||
      url.hostname.endsWith(".weixin.qq.com")
    )
  ) {
    throw new WechatIlinkError(
      "BAD_RESPONSE",
      "iLink returned an invalid QR URL.",
      false,
    );
  }
  return url.toString();
}

interface ActiveAuthorization {
  qrCode: string;
  pollBaseUrl: string;
  localTokens: string[];
  createdAt: number;
  pollFailure?: WechatPollFailureCode;
}

const AUTHORIZATION_TTL_MS = 5 * 60_000;
const POLL_RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000];

function authorizationTimeout(cause?: unknown): WechatIlinkError {
  return new WechatIlinkError(
    "AUTH_TIMEOUT",
    "The WeChat authorization timed out.",
    true,
    { cause },
  );
}

function authorizationAborted(cause?: unknown): WechatIlinkError {
  return new WechatIlinkError(
    "ABORTED",
    "The iLink operation was cancelled.",
    true,
    { cause },
  );
}

function isTransientPollFailure(
  error: unknown,
): error is WechatIlinkError & { code: WechatPollFailureCode } {
  return (
    error instanceof WechatIlinkError &&
    error.retryable &&
    (error.code === "NETWORK_ERROR" || error.code === "HTTP_ERROR")
  );
}

function waitForRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(authorizationAborted());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class IlinkAuthorization {
  private readonly active = new Map<string, ActiveAuthorization>();

  constructor(
    private readonly api: IlinkApiClient,
    private readonly observer: WechatAuthorizationObserver = {},
  ) {}

  async begin(
    localTokens: string[],
    signal: AbortSignal,
  ): Promise<WechatAuthChallenge> {
    const response = await this.api.beginQr(localTokens, signal);
    const challenge = {
      id: randomUUID(),
      qrCodeUrl: requiredTencentQrUrl(response.qrcode_img_content),
      createdAt: Date.now(),
    };
    this.active.set(challenge.id, {
      qrCode: requiredString(response.qrcode, "qrcode"),
      pollBaseUrl: "https://ilinkai.weixin.qq.com",
      localTokens: [...localTokens],
      createdAt: challenge.createdAt,
    });
    return challenge;
  }

  async wait(
    challenge: WechatAuthChallenge,
    signal: AbortSignal,
  ): Promise<WechatCredentials> {
    const active = this.active.get(challenge.id);
    if (!active) {
      throw new WechatIlinkError(
        "AUTH_EXPIRED",
        "The WeChat authorization challenge is no longer active.",
        true,
      );
    }
    let verificationCode: string | undefined;
    let currentChallenge = { ...challenge };
    let refreshCount = 0;
    try {
      while (!signal.aborted) {
        const status = await this.pollStatus(active, verificationCode, signal);
        switch (status.status) {
          case "wait":
            await this.observer.onEvent?.({ status: "waiting" });
            break;
          case "scaned":
            verificationCode = undefined;
            await this.observer.onEvent?.({ status: "scanned" });
            break;
          case "need_verifycode":
            if (!this.observer.requestVerificationCode) {
              throw new WechatIlinkError(
                "PROTOCOL_ERROR",
                "A WeChat verification code is required.",
                true,
              );
            }
            await this.observer.onEvent?.({
              status: "verification-required",
              retry: verificationCode !== undefined,
            });
            verificationCode = await this.observer.requestVerificationCode(
              verificationCode !== undefined,
              signal,
            );
            if (!/^\d{1,12}$/.test(verificationCode)) {
              throw new WechatIlinkError(
                "PROTOCOL_ERROR",
                "The WeChat verification code is invalid.",
                false,
              );
            }
            break;
          case "verify_code_blocked":
            throw new WechatIlinkError(
              "AUTH_TIMEOUT",
              "Verification attempts were blocked.",
              true,
            );
          case "expired":
            refreshCount += 1;
            if (refreshCount > 3) {
              throw new WechatIlinkError(
                "AUTH_EXPIRED",
                "The WeChat QR code expired too many times.",
                true,
              );
            }
            {
              const response = await this.api.beginQr(
                active.localTokens,
                signal,
              );
              active.qrCode = requiredString(response.qrcode, "qrcode");
              active.pollBaseUrl = "https://ilinkai.weixin.qq.com";
              currentChallenge = {
                id: challenge.id,
                qrCodeUrl: requiredTencentQrUrl(response.qrcode_img_content),
                createdAt: Date.now(),
              };
            }
            verificationCode = undefined;
            await this.observer.onEvent?.({
              status: "qr-refreshed",
              challenge: currentChallenge,
            });
            break;
          case "binded_redirect":
            throw new WechatIlinkError(
              "AUTH_ALREADY_BOUND",
              "This WeChat connection is already bound.",
              false,
            );
          case "scaned_but_redirect":
            if (
              !status.redirect_host ||
              !/^[A-Za-z0-9.-]+$/.test(status.redirect_host)
            ) {
              throw new WechatIlinkError(
                "BAD_RESPONSE",
                "iLink returned an invalid authorization redirect.",
                true,
              );
            }
            active.pollBaseUrl = validateTencentIlinkBaseUrl(
              `https://${status.redirect_host}`,
            ).origin;
            break;
          case "confirmed":
            validateTencentIlinkBaseUrl(
              requiredString(status.baseurl, "baseurl"),
            );
            return {
              token: requiredString(status.bot_token, "bot_token"),
              botId: requiredString(status.ilink_bot_id, "ilink_bot_id"),
              userId: requiredString(status.ilink_user_id, "ilink_user_id"),
              baseUrl: requiredString(status.baseurl, "baseurl"),
            };
          default:
            throw new WechatIlinkError(
              "BAD_RESPONSE",
              "iLink returned an unknown authorization status.",
              true,
            );
        }
      }
      throw authorizationAborted();
    } finally {
      this.active.delete(challenge.id);
    }
  }

  private reportPoll(
    status: "poll-retrying" | "poll-recovered",
    code: WechatPollFailureCode,
  ): void {
    void Promise.resolve()
      .then(() => this.observer.onEvent?.({ status, code }))
      .catch(() => undefined);
  }

  private async pollStatus(
    active: ActiveAuthorization,
    verificationCode: string | undefined,
    signal: AbortSignal,
  ): Promise<QrStatusResponse> {
    for (let attempt = 0; ; attempt += 1) {
      if (signal.aborted) throw authorizationAborted();
      if (Date.now() - active.createdAt > AUTHORIZATION_TTL_MS) {
        throw authorizationTimeout();
      }
      try {
        const response = await this.api.pollQr(
          active.qrCode,
          verificationCode,
          signal,
          active.pollBaseUrl,
        );
        if (active.pollFailure && response !== IlinkApiClient.pollTimeout && !signal.aborted) {
          this.reportPoll("poll-recovered", active.pollFailure);
          delete active.pollFailure;
        }
        return response;
      } catch (error) {
        if (signal.aborted) throw authorizationAborted(error);
        if (!isTransientPollFailure(error)) throw error;
        const delayMs = POLL_RETRY_DELAYS_MS[attempt];
        if (delayMs === undefined) throw error;
        if (Date.now() + delayMs - active.createdAt > AUTHORIZATION_TTL_MS) {
          throw authorizationTimeout(error);
        }
        if (!active.pollFailure) {
          active.pollFailure = error.code;
          this.reportPoll("poll-retrying", error.code);
        }
        await waitForRetry(delayMs, signal);
      }
    }
  }
}
