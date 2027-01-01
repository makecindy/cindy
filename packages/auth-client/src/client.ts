import { z } from "zod";

import {
  accountDeletionAvailabilitySchema,
  accountDeletionChallengeSchema,
  accountDeletionStatusSchema,
  accountIdentitiesSchema,
  accountMembershipSchema,
  contactChangeCodeSentSchema,
  contactChangeConfirmedSchema,
  contactChangeTicketSchema,
  type AccountContact,
  type ContactChangeCodeSent,
  type ContactChangeTarget,
  type ContactChangeTicket,
  accountTokenPairSchema,
  authRegionSchema,
  loginOutcomeSchema,
  recognizeLoginMethods,
  meResponseSchema,
  providerConfigSchema,
  qrHandoffStateSchema,
  qrLoginHandoffCreatedSchema,
  qrLoginPollSchema,
  ssoOrgDiscoverySchema,
  tokenPairSchema,
  type AuthClientType,
  type AccountDeletionAvailability,
  type AccountDeletionChallenge,
  type AccountDeletionStatus,
  type AccountMembership,
  type AccountTokenPair,
  type AuthMe,
  type AuthTokenPair,
  type AuthRegion,
  type LoginMethod,
  type LoginOutcome,
  type ProviderConfig,
  type QrHandoffState,
  type QrLoginHandoffCreated,
  type QrLoginPoll,
  type SocialProvider,
  type SsoOrgDiscovery,
  type VerificationKind,
} from "./types.js";

export interface AuthFetchResponse {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
  text?(): Promise<string>;
}

export type AuthFetch = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<AuthFetchResponse>;

export interface AuthClientOptions {
  baseUrl: string;
  region: AuthRegion;
  deviceId: string;
  clientType: AuthClientType;
  locale?: string;
  fetch: AuthFetch;
  timeoutMs?: number;
  capabilities?: readonly string[];
  onRequestError?: (path: string, status: number, error: unknown) => void;
}

export class AuthApiError extends Error {
  constructor(
    public readonly code: string,
    public readonly statusCode: number,
    message: string,
    public readonly retryAt?: number,
    public readonly serverCode?: string,
    public readonly requestId?: string,
  ) {
    super(message);
    this.name = "AuthApiError";
  }
}

const REQUEST_ID_HEADERS = ["x-request-id", "x-litellm-call-id"] as const;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PHONE_SHAPED_REQUEST_ID =
  /^(?:\+\d{1,3}[\s.-]?)?(?:\d[\s.-]?){6,14}\d$/;
const SECRET_PREFIX =
  /^(?:sk-|pk-|rk-|ak-|gh[pousr]_|github_pat_|xox[baprs]-)/i;
const CREDENTIAL_WORD_PREFIX =
  /^(?:Bearer|Basic|Token)(?:\s|sk-|pk-|[A-Za-z0-9._:-]{8,})/i;

function logSafeRequestId(value: string): string | undefined {
  if (!REQUEST_ID_PATTERN.test(value)) return undefined;
  if (PHONE_SHAPED_REQUEST_ID.test(value)) return undefined;
  if (SECRET_PREFIX.test(value) || CREDENTIAL_WORD_PREFIX.test(value)) {
    return undefined;
  }
  return value;
}

function logSafeServerErrorCode(value: string): string | undefined {
  if (!REQUEST_ID_PATTERN.test(value)) return undefined;
  if (PHONE_SHAPED_REQUEST_ID.test(value)) return undefined;
  if (SECRET_PREFIX.test(value)) return undefined;
  return value;
}

export function authRequestId(
  response: Pick<AuthFetchResponse, "headers">,
): string | undefined {
  for (const name of REQUEST_ID_HEADERS) {
    const value = response.headers?.get(name)?.trim();
    if (!value) continue;
    const safe = logSafeRequestId(value);
    if (safe) return safe;
  }
  return undefined;
}

export function retryAfterDeadline(response: Pick<AuthFetchResponse, "headers">): number | undefined {
  const value = response.headers?.get("retry-after")?.trim();
  if (!value) return undefined;
  const now = Date.now();
  let deadline: number;
  if (/^\d+$/.test(value)) {
    deadline = now + Number(value) * 1000;
  } else {
    if (!/[A-Za-z]{3}/.test(value)) return undefined;
    const date = Date.parse(value);
    const serverDate = Date.parse(response.headers?.get("date") ?? "");
    deadline = Number.isFinite(serverDate)
      ? now + Math.max(0, date - serverDate)
      : date;
  }
  return Number.isSafeInteger(deadline) && deadline >= 0 && deadline <= 8.64e15
    ? Math.max(now, deadline)
    : undefined;
}

const QR_LOGIN_POLL_TIMEOUT_MS = 15_000;

const errorResponseSchema = z.object({
  error: z
    .object({ code: z.string().optional(), message: z.string().optional() })
    .optional(),
  code: z.string().optional(),
  message: z.string().optional(),
});

function serverErrorCode(data: unknown): string | undefined {
  const parsed = errorResponseSchema.safeParse(data);
  const code = parsed.success
    ? (parsed.data.error?.code ?? parsed.data.code)
    : undefined;
  return code && logSafeServerErrorCode(code) ? code : undefined;
}

function contactChangeTargetBody(
  target: ContactChangeTarget,
): { phone: string } | { email: string } {
  return target.type === "phone" ? { phone: target.phone } : { email: target.email };
}

const RESPONSE_BODY_TIMEOUT_MS = 5_000;

export class CindyAuthClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(private readonly options: AuthClientOptions) {
    let baseUrl = options.baseUrl;
    while (baseUrl.endsWith("/")) baseUrl = baseUrl.slice(0, -1);
    this.baseUrl = baseUrl;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    authRegionSchema.parse(options.region);
  }

  async getProviders(): Promise<ProviderConfig> {
    const providers = await this.request(
      "/api/auth/providers",
      providerConfigSchema,
    );
    if (providers.region !== this.options.region) {
      throw new AuthApiError(
        "REGION_MISMATCH",
        0,
        `Configured ${this.options.region} build received ${providers.region} auth deployment`,
      );
    }
    return providers;
  }

  async discover(email: string): Promise<LoginMethod[]> {
    const result = await this.request(
      "/api/auth/discovery",
      z.object({ methods: z.array(z.unknown()) }),
      { email },
    );
    let methods: LoginMethod[];
    try {
      methods = recognizeLoginMethods(result.methods);
    } catch {
      throw new AuthApiError(
        "INVALID_RESPONSE",
        200,
        "Authentication server returned a malformed known login method",
      );
    }
    if (result.methods.length > 0 && methods.length === 0) {
      throw new AuthApiError(
        "INVALID_RESPONSE",
        200,
        "Authentication server returned no recognized login methods",
      );
    }
    return methods;
  }

  async discoverSsoOrg(org: string): Promise<SsoOrgDiscovery> {
    const discovery = await this.request(
      "/api/auth/sso/discovery",
      ssoOrgDiscoverySchema,
      { org },
    );
    if (discovery.region !== this.options.region) {
      throw new AuthApiError(
        "REGION_MISMATCH",
        0,
        `Queried ${this.options.region} auth deployment returned ${discovery.region}`,
      );
    }
    if (discovery.connections.length === 0) {
      throw new AuthApiError(
        "ORG_SSO_NOT_FOUND",
        200,
        "Enterprise exists but has no SSO connection enabled",
      );
    }
    return discovery;
  }

  async requestCode(
    kind: VerificationKind,
    identifier: string,
    options: { captchaToken?: string } = {},
  ): Promise<void> {
    const body = {
      ...(kind === "email" ? { email: identifier } : { phone: identifier }),
      locale: this.options.locale,
      ...(options.captchaToken ? { captchaToken: options.captchaToken } : {}),
    };
    await this.request(
      `/api/auth/${kind}/request-code`,
      z.object({ status: z.literal("sent") }),
      body,
    );
  }

  verifyCode(
    kind: VerificationKind,
    identifier: string,
    code: string,
  ): Promise<LoginOutcome> {
    const body = {
      ...(kind === "email" ? { email: identifier } : { phone: identifier }),
      code,
      deviceId: this.options.deviceId,
      clientType: this.options.clientType,
      locale: this.options.locale,
      ...this.capabilityField(),
    };
    return this.request(
      `/api/auth/${kind}/verify-code`,
      loginOutcomeSchema,
      body,
    );
  }

  exchangeAuthorizationCode(
    code: string,
    codeVerifier: string,
  ): Promise<LoginOutcome> {
    return this.request("/api/auth/token", loginOutcomeSchema, {
      grantType: "authorization_code",
      code,
      codeVerifier,
      deviceId: this.options.deviceId,
    });
  }

  exchangeNativeSocial(
    provider: SocialProvider,
    credential:
      | { idToken: string }
      | {
          identityToken: string;
          authorizationCode?: string;
          rawNonce: string;
          user?: { name?: string };
          email?: string | null;
        }
      | { code: string },
  ): Promise<LoginOutcome> {
    return this.request(`/api/auth/social/${provider}`, loginOutcomeSchema, {
      ...credential,
      deviceId: this.options.deviceId,
      clientType: this.options.clientType,
      locale: this.options.locale,
      ...this.capabilityField(),
    });
  }

  signup(signupTicket: string): Promise<LoginOutcome> {
    return this.request("/api/auth/signup", loginOutcomeSchema, {
      signupTicket,
      deviceId: this.options.deviceId,
    });
  }

  createQrHandoff(accessToken: string): Promise<QrLoginHandoffCreated> {
    return this.request("/api/auth/qr-login/handoffs", qrLoginHandoffCreatedSchema, {}, { token: accessToken });
  }

  claimQrHandoff(input: {
    handoffId: string;
    scanToken: string;
    pollSecretHash: string;
    deviceName?: string;
    platform?: string;
  }): Promise<{ status: "claimed"; expiresAt: string }> {
    return this.request(
      `/api/auth/qr-login/handoffs/${encodeURIComponent(input.handoffId)}/claim`,
      z.object({ status: z.literal("claimed"), expiresAt: z.string() }),
      {
        scanToken: input.scanToken,
        pollSecretHash: input.pollSecretHash,
        deviceId: this.options.deviceId,
        clientType: this.options.clientType,
        ...(input.deviceName ? { deviceName: input.deviceName.slice(0, 64) } : {}),
        ...(input.platform ? { platform: input.platform.slice(0, 16) } : {}),
      },
    );
  }

  qrHandoffState(
    accessToken: string,
    handoffId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<QrHandoffState> {
    return this.request(
      `/api/auth/qr-login/handoffs/${encodeURIComponent(handoffId)}/state`,
      qrHandoffStateSchema,
      {},
      { token: accessToken, timeoutMs: QR_LOGIN_POLL_TIMEOUT_MS, signal: options.signal },
    );
  }

  async decideQrHandoff(accessToken: string, handoffId: string, approve: boolean): Promise<void> {
    await this.request(
      `/api/auth/qr-login/handoffs/${encodeURIComponent(handoffId)}/decision`,
      z.object({ status: z.enum(["approved", "denied"]) }),
      { approve },
      { token: accessToken },
    );
  }

  pollQrHandoff(
    handoffId: string,
    pollSecret: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<QrLoginPoll> {
    return this.request(
      `/api/auth/qr-login/handoffs/${encodeURIComponent(handoffId)}/poll`,
      qrLoginPollSchema,
      { pollSecret, deviceId: this.options.deviceId },
      { timeoutMs: QR_LOGIN_POLL_TIMEOUT_MS, signal: options.signal },
    );
  }

  private capabilityField(): { capabilities?: string[] } {
    const capabilities = this.options.capabilities;
    return capabilities && capabilities.length > 0
      ? { capabilities: [...capabilities] }
      : {};
  }

  selectAccount(loginTicket: string, accountId: string): Promise<LoginOutcome> {
    return this.request("/api/auth/select-account", loginOutcomeSchema, {
      loginTicket,
      accountId,
      deviceId: this.options.deviceId,
    });
  }

  async requestBindingCode(
    bindTicket: string,
    bindType: VerificationKind,
    contact: string,
  ): Promise<void> {
    await this.request(
      "/api/auth/binding/request-code",
      z.object({ status: z.literal("sent") }),
      {
        bindTicket,
        [bindType]: contact,
        locale: this.options.locale,
      },
    );
  }

  verifyBinding(
    bindTicket: string,
    bindType: VerificationKind,
    contact: string,
    code: string,
  ): Promise<LoginOutcome> {
    return this.request("/api/auth/binding/verify", loginOutcomeSchema, {
      bindTicket,
      [bindType]: contact,
      code,
      deviceId: this.options.deviceId,
    });
  }

  refresh(
    refreshToken: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<AuthTokenPair> {
    return this.request(
      "/api/auth/refresh",
      tokenPairSchema,
      {
        refreshToken,
        deviceId: this.options.deviceId,
      },
      { timeoutMs: 0, signal: options.signal, preserveResponseOnAbort: true },
    );
  }

  async getAccountMemberships(
    accountToken: string,
  ): Promise<AccountMembership[]> {
    const response = await this.request(
      "/api/auth/account",
      z.object({ memberships: z.array(accountMembershipSchema) }),
      undefined,
      { token: accountToken },
    );
    return response.memberships;
  }

  exchangeAccountMembership(
    accountToken: string,
    membershipId: string,
  ): Promise<AuthTokenPair> {
    return this.request(
      "/api/auth/account/exchange",
      tokenPairSchema,
      { membershipId },
      { token: accountToken },
    );
  }

  refreshAccount(accountRefreshToken: string): Promise<AccountTokenPair> {
    return this.request(
      "/api/auth/account/refresh",
      accountTokenPairSchema,
      { accountRefreshToken, deviceId: this.options.deviceId },
      { timeoutMs: 0 },
    );
  }

  async logoutAccount(accountToken: string): Promise<void> {
    await this.request(
      "/api/auth/account/logout",
      z.object({ status: z.literal("ok") }),
      {},
      { token: accountToken },
    );
  }

  async requestSsoVerificationCode(verificationTicket: string): Promise<void> {
    await this.request(
      "/api/auth/sso/verification/request-code",
      z.object({ status: z.literal("sent") }),
      { verificationTicket, deviceId: this.options.deviceId },
    );
  }

  verifySsoVerification(
    verificationTicket: string,
    code: string,
  ): Promise<LoginOutcome> {
    return this.request(
      "/api/auth/sso/verification/verify",
      loginOutcomeSchema,
      { verificationTicket, code, deviceId: this.options.deviceId },
    );
  }

  getMe(
    accessToken: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<AuthMe> {
    return this.request("/api/me", meResponseSchema, undefined, {
      token: accessToken,
      signal: options.signal,
    });
  }

  getAccountDeletionAvailability(
    accessToken: string,
  ): Promise<AccountDeletionAvailability> {
    return this.request(
      "/api/auth/account/deletion",
      accountDeletionAvailabilitySchema,
      undefined,
      { token: accessToken },
    );
  }

  requestAccountDeletionChallenge(
    accessToken: string,
  ): Promise<AccountDeletionChallenge> {
    return this.request(
      "/api/auth/account/deletion/challenge",
      accountDeletionChallengeSchema,
      { locale: this.options.locale },
      { token: accessToken },
    );
  }

  confirmAccountDeletion(
    accessToken: string,
    input: {
      challengeId: string;
      receiptToken: string;
      code: string;
      acknowledged: true;
    },
  ): Promise<AccountDeletionStatus> {
    return this.request(
      "/api/auth/account/deletion/confirm",
      accountDeletionStatusSchema,
      input,
      { token: accessToken },
    );
  }

  getAccountDeletionStatus(
    receiptToken: string,
  ): Promise<AccountDeletionStatus> {
    return this.request(
      "/api/auth/account/deletion/status",
      accountDeletionStatusSchema,
      { receiptToken },
    );
  }

  async getAccountContacts(accountToken: string): Promise<AccountContact[]> {
    const response = await this.request(
      "/api/me/identities",
      accountIdentitiesSchema,
      undefined,
      { token: accountToken },
    );
    return response.contacts;
  }

  requestCurrentContactChangeCode(
    accountToken: string,
    contactId: string,
  ): Promise<ContactChangeCodeSent> {
    return this.request(
      "/api/me/contact/change/current/request-code",
      contactChangeCodeSentSchema,
      { contactId, locale: this.options.locale },
      { token: accountToken },
    );
  }

  verifyCurrentContactChange(
    accountToken: string,
    contactId: string,
    code: string,
  ): Promise<ContactChangeTicket> {
    return this.request(
      "/api/me/contact/change/current/verify",
      contactChangeTicketSchema,
      { contactId, code },
      { token: accountToken },
    );
  }

  async requestNewContactChangeCode(
    accountToken: string,
    changeTicket: string,
    target: ContactChangeTarget,
  ): Promise<void> {
    await this.request(
      "/api/me/contact/change/request-code",
      z.object({ status: z.literal("sent") }),
      { changeTicket, ...contactChangeTargetBody(target), locale: this.options.locale },
      { token: accountToken },
    );
  }

  async confirmContactChange(
    accountToken: string,
    changeTicket: string,
    target: ContactChangeTarget,
    code: string,
  ): Promise<AccountContact> {
    const response = await this.request(
      "/api/me/contact/change/confirm",
      contactChangeConfirmedSchema,
      { changeTicket, ...contactChangeTargetBody(target), code },
      { token: accountToken },
    );
    return response.contact;
  }

  async logout(accessToken: string): Promise<void> {
    await this.request(
      "/api/auth/logout",
      z.object({ status: z.literal("ok") }),
      {},
      { token: accessToken },
    );
  }

  buildAuthorizeUrl(input: {
    kind: "social" | "sso";
    providerOrConnectionId: string;
    redirectUri: string;
    codeChallenge: string;
    state: string;
  }): string {
    const segment =
      input.kind === "social"
        ? `/api/auth/social/${encodeURIComponent(input.providerOrConnectionId)}/authorize`
        : `/api/auth/sso/${encodeURIComponent(input.providerOrConnectionId)}/authorize`;
    const url = new URL(this.baseUrl + segment);
    url.search = new URLSearchParams({
      client_type: this.options.clientType,
      device_id: this.options.deviceId,
      redirect_uri: input.redirectUri,
      code_challenge: input.codeChallenge,
      code_challenge_method: "S256",
      client_state: input.state,
      ...(this.options.locale ? { ui_locale: this.options.locale } : {}),
      ...(input.kind === "social" && this.options.capabilities?.length
        ? { capabilities: this.options.capabilities.join(",") }
        : {}),
    }).toString();
    return url.toString();
  }

  private async request<T>(
    path: string,
    schema: z.ZodType<T>,
    body?: unknown,
    requestOptions: {
      token?: string;
      timeoutMs?: number;
      signal?: AbortSignal;
      preserveResponseOnAbort?: boolean;
    } = {},
  ): Promise<T> {
    const timeoutMs = requestOptions.timeoutMs ?? this.timeoutMs;
    const controller = new AbortController();
    const timer =
      timeoutMs > 0
        ? setTimeout(() => controller.abort(), timeoutMs)
        : undefined;
    const external = requestOptions.signal;
    const forwardAbort = () => controller.abort();
    if (external?.aborted) controller.abort();
    else external?.addEventListener("abort", forwardAbort, { once: true });

    try {
      let response: AuthFetchResponse;
      try {
        response = await this.options.fetch(this.baseUrl + path, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            "Content-Type": "application/json",
            ...(requestOptions.token
              ? { Authorization: `Bearer ${requestOptions.token}` }
              : {}),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          ...(timeoutMs > 0 || external ? { signal: controller.signal } : {}),
        });
      } catch (error) {
        this.logRequestError(path, 0, error);
        throw this.describeTransportFailure(error, external);
      }

      if (requestOptions.preserveResponseOnAbort && response.ok) {
        external?.removeEventListener("abort", forwardAbort);
      }

      const retryAt =
        (response.status === 429 || response.status === 503) ? retryAfterDeadline(response) : undefined;
      const requestId = authRequestId(response);
      let data: unknown;
      try {
        if (requestOptions.preserveResponseOnAbort && response.ok) {
          let bodyTimer: ReturnType<typeof setTimeout> | undefined;
          const bodyTimeout = new Promise<never>((_, reject) => {
            bodyTimer = setTimeout(() => {
              controller.abort();
              reject(
                Object.assign(new Error("Authentication response body timed out"), {
                  name: "AbortError",
                }),
              );
            }, RESPONSE_BODY_TIMEOUT_MS);
          });
          const bodyPromise = response.json();
          void bodyPromise.catch(() => undefined);
          try {
            data = await Promise.race([bodyPromise, bodyTimeout]);
          } finally {
            if (bodyTimer !== undefined) clearTimeout(bodyTimer);
          }
        } else {
          data = await response.json();
        }
      } catch (error) {
        this.logRequestError(path, response.status, error);
        if (error instanceof Error && error.name === "AbortError") {
          throw this.describeTransportFailure(error, external);
        }
        if (response.status === 429) {
          throw new AuthApiError(
            "RATE_LIMITED",
            429,
            "Too many requests",
            retryAt,
            undefined,
            requestId,
          );
        }
        throw new AuthApiError(
          "INVALID_RESPONSE",
          response.status,
          "Authentication server returned invalid JSON",
          retryAt,
          undefined,
          requestId,
        );
      }
      if (!response.ok) {
        const parsed = errorResponseSchema.safeParse(data);
        const serverCode = serverErrorCode(data);
        const code =
          response.status === 429
            ? "RATE_LIMITED"
            : serverCode ?? "AUTH_REQUEST_FAILED";
        const message = parsed.success
          ? (parsed.data.error?.message ??
            parsed.data.message ??
            "Authentication request failed")
          : "Authentication request failed";
        throw new AuthApiError(
          code,
          response.status,
          message,
          retryAt,
          response.status === 429 ? serverCode : undefined,
          requestId,
        );
      }
      const parsed = schema.safeParse(data);
      if (!parsed.success) {
        this.logRequestError(path, response.status, parsed.error);
        throw new AuthApiError(
          "INVALID_RESPONSE",
          response.status,
          "Authentication server response did not match the client contract",
          undefined,
          undefined,
          requestId,
        );
      }
      return parsed.data;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      external?.removeEventListener("abort", forwardAbort);
    }
  }

  private logRequestError(path: string, status: number, error: unknown): void {
    try {
      const detail = error && typeof error === "object" && "name" in error && error.name === "SyntaxError"
        ? "SyntaxError"
        : error;
      this.options.onRequestError?.(path, status, detail);
    } catch {
    }
  }

  private describeTransportFailure(
    error: unknown,
    external: AbortSignal | undefined,
  ): AuthApiError {
    const aborted = error instanceof Error && error.name === "AbortError";
    const code = !aborted
      ? "NETWORK_ERROR"
      : external?.aborted
        ? "USER_CANCELLED"
        : "REQUEST_TIMEOUT";
    return new AuthApiError(
      code,
      0,
      code === "REQUEST_TIMEOUT"
        ? "Authentication request timed out"
        : code === "USER_CANCELLED"
          ? "Authentication request was cancelled"
          : "Authentication network request failed",
    );
  }
}
