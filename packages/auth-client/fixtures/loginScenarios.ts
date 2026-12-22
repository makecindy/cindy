import type { AuthFetch, AuthFetchResponse } from "../src/client.js";
import type { AuthMembership, AuthRegion } from "../src/types.js";

export const CINDY_LOGIN_FIXTURE_SENTINEL = "__CINDY_LOGIN_FIXTURE_SENTINEL__";

export const LOGIN_SCENARIO_TOKENS = Object.freeze([
  "providers:non-json-418",
  "providers:phone-only",
  "providers:email-only",
  "providers:both",
  "providers:cn-social",
  "providers:global-social",
  "providers:email-captcha",
  "sso:single",
  "sso:multi",
  "sso:required",
  "outcome:select-account",
  "outcome:binding-phone",
  "outcome:binding-email",
  "outcome:signup-required",
] as const);

export const LOGIN_SCENARIO_ERROR_ENDPOINTS = Object.freeze([
  "providers",
  "discover",
  "sso-discovery",
  "request-code",
  "verify-code",
  "social-exchange",
  "select-account",
  "request-binding-code",
  "verify-binding",
] as const);
export type LoginScenarioErrorEndpoint =
  (typeof LOGIN_SCENARIO_ERROR_ENDPOINTS)[number];

export const LOGIN_SCENARIO_ERROR_CODES = Object.freeze([
  "AUTH_SERVICE_UNAVAILABLE",
  "AUTH_REQUEST_FAILED",
  "NETWORK_ERROR",
  "REQUEST_TIMEOUT",
  "INVALID_PARAMS",
  "INVALID_CODE",
  "CODE_ATTEMPTS_EXCEEDED",
  "RATE_LIMITED",
  "CAPTCHA_REQUIRED",
  "CAPTCHA_INVALID",
  "CAPTCHA_UNAVAILABLE",
  "SSO_LOGIN_REQUIRED",
  "ORG_SSO_NOT_FOUND",
  "SOCIAL_TOKEN_INVALID",
  "SOCIAL_PROVIDER_DISABLED",
  "SOCIAL_PROVIDER_NOT_CONFIGURED",
  "SOCIAL_PROVIDER_UNAVAILABLE",
  "USER_CANCELLED",
  "STATE_MISMATCH",
  "INVALID_AUTH_CODE",
  "INVALID_LOGIN_TICKET",
  "INVALID_BIND_TICKET",
  "REGION_MISMATCH",
  "LOGIN_BUSY",
  "UNKNOWN_CODE",
] as const);

const fakeValue = (name: string): string => ["scenario", name].join("-");

const MEMBER_PRIMARY: AuthMembership = {
  id: "scenario-account-1",
  kind: "personal",
  role: "owner",
  displayName: "Scenario User",
  email: "scenario@example.com",
  orgId: null,
  orgName: null,
};
const MEMBER_ORG: AuthMembership = {
  id: "scenario-account-2",
  kind: "org",
  role: "member",
  displayName: "Scenario Org User",
  email: "scenario@example.com",
  orgId: "scenario-org",
  orgName: "Example Org",
};

const okOutcome = () => ({
  status: "ok" as const,
  accessToken: fakeValue("access"),
  refreshToken: fakeValue("refresh"),
  membership: MEMBER_PRIMARY,
});

const SSO_CONNECTION_A = {
  connectionId: "scenario-conn-1",
  protocol: "oidc",
  connectionName: "Example SSO",
} as const;
const SSO_CONNECTION_B = {
  connectionId: "scenario-conn-2",
  protocol: "saml",
  connectionName: "Example SAML",
} as const;
const SSO_ORG_NAME = "Example Org";

export interface ParsedLoginScenario {
  kind: "providers" | "sso" | "outcome" | "error";
  variant: string;
  errorEndpoint?: LoginScenarioErrorEndpoint;
  errorCode?: string;
}

export function parseLoginScenario(raw: string): ParsedLoginScenario {
  const token = raw.trim();
  if ((LOGIN_SCENARIO_TOKENS as readonly string[]).includes(token)) {
    const [kind, variant] = token.split(":") as [
      ParsedLoginScenario["kind"],
      string,
    ];
    return { kind, variant };
  }
  if (token.startsWith("error:")) {
    const parts = token.split(":");
    if (parts.length === 3) {
      const [, endpoint, code] = parts;
      if (
        (LOGIN_SCENARIO_ERROR_ENDPOINTS as readonly string[]).includes(
          endpoint,
        ) &&
        (LOGIN_SCENARIO_ERROR_CODES as readonly string[]).includes(code)
      ) {
        return {
          kind: "error",
          variant: token,
          errorEndpoint: endpoint as LoginScenarioErrorEndpoint,
          errorCode: code,
        };
      }
    }
  }
  throw new Error(
    `[loginScenarios] 非法 scenario token: "${raw}"(合法值域见 implementation-plan 附录 A)`,
  );
}

function endpointOf(path: string): LoginScenarioErrorEndpoint | null {
  if (path === "/api/auth/providers") return "providers";
  if (path === "/api/auth/discovery") return "discover";
  if (path === "/api/auth/sso/discovery") return "sso-discovery";
  if (/^\/api\/auth\/(email|phone)\/request-code$/.test(path))
    return "request-code";
  if (/^\/api\/auth\/(email|phone)\/verify-code$/.test(path))
    return "verify-code";
  if (path === "/api/auth/token" || /^\/api\/auth\/social\/[^/]+$/.test(path))
    return "social-exchange";
  if (path === "/api/auth/select-account") return "select-account";
  if (path === "/api/auth/binding/request-code") return "request-binding-code";
  if (path === "/api/auth/binding/verify") return "verify-binding";
  return null;
}

function jsonResponse(status: number, payload: unknown): AuthFetchResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

function providersFor(
  scenario: ParsedLoginScenario,
  region: AuthRegion,
): unknown {
  const defaults = {
    region,
    attribution: region === "cn" ? "phone" : "email",
    email: true,
    phone: true,
    social: region === "cn" ? ["apple"] : ["apple", "google"],
  };
  if (scenario.kind !== "providers") return defaults;
  switch (scenario.variant) {
    case "phone-only":
      return { region, attribution: "phone", email: false, phone: true, social: [] };
    case "email-only":
      return { region, attribution: "email", email: true, phone: false, social: [] };
    case "email-captcha":
      return {
        region,
        attribution: "email",
        email: true,
        phone: false,
        social: [],
        captcha: {
          provider: "turnstile",
          siteKey: fakeValue("captcha-sitekey"),
          requiredFor: ["email_request_code"],
        },
      };
    case "both":
      return { ...defaults, social: [] };
    case "cn-social":
      return { region, attribution: "phone", email: true, phone: true, social: ["apple"] };
    case "global-social":
      return { region, attribution: "email", email: true, phone: true, social: ["apple", "google"] };
    default:
      return defaults;
  }
}

function discoveryFor(scenario: ParsedLoginScenario): unknown {
  if (scenario.kind === "sso") {
    if (scenario.variant === "single") {
      return {
        methods: [
          { type: "email_code" },
          { type: "sso", ...SSO_CONNECTION_A, orgName: SSO_ORG_NAME, ssoRequired: false },
        ],
      };
    }
    if (scenario.variant === "multi") {
      return {
        methods: [
          { type: "email_code" },
          { type: "sso", ...SSO_CONNECTION_A, orgName: SSO_ORG_NAME, ssoRequired: false },
          { type: "sso", ...SSO_CONNECTION_B, orgName: SSO_ORG_NAME, ssoRequired: false },
        ],
      };
    }
    return {
      methods: [
        { type: "sso", ...SSO_CONNECTION_A, orgName: SSO_ORG_NAME, ssoRequired: true },
      ],
    };
  }
  return { methods: [{ type: "email_code" }] };
}

function ssoOrgDiscoveryFor(
  scenario: ParsedLoginScenario,
  region: AuthRegion,
): unknown {
  const connections =
    scenario.kind === "sso" && scenario.variant === "multi"
      ? [SSO_CONNECTION_A, SSO_CONNECTION_B]
      : [SSO_CONNECTION_A];
  return { region, orgName: SSO_ORG_NAME, connections };
}

function loginOutcomeFor(scenario: ParsedLoginScenario): unknown {
  if (scenario.kind === "outcome") {
    if (scenario.variant === "select-account") {
      return {
        status: "select_account",
        loginTicket: fakeValue("login-ticket"),
        accounts: [MEMBER_PRIMARY, MEMBER_ORG],
      };
    }
    if (scenario.variant === "signup-required") {
      return {
        status: "signup_required",
        signupTicket: fakeValue("signup-ticket"),
        channel: "email",
        targetMasked: "a***@example.com",
      };
    }
    return {
      status: "binding_required",
      bindType: scenario.variant === "binding-phone" ? "phone" : "email",
      bindTicket: fakeValue("bind-ticket"),
    };
  }
  return okOutcome();
}

export function createScenarioFetch(
  rawScenario: string,
  opts: { region: AuthRegion },
): AuthFetch {
  const scenario = parseLoginScenario(rawScenario);
  const { region } = opts;

  return async (input: string): Promise<AuthFetchResponse> => {
    const path = new URL(input).pathname;
    const endpoint = endpointOf(path);

    if (scenario.kind === "providers" && scenario.variant === "non-json-418" && endpoint === "providers") {
      const body = '<html><title>418</title><body>Request blocked by proxy</body></html>';
      return {
        ok: false, status: 418,
        headers: { get: (name) => ({ server: 'scenario-proxy', via: '1.1 scenario-proxy' })[name as 'server' | 'via'] ?? null },
        text: async () => body,
        json: async () => JSON.parse(body),
      };
    }
    if (scenario.kind === "error" && endpoint === scenario.errorEndpoint) {
      return jsonResponse(400, {
        error: {
          code: scenario.errorCode,
          message: `scenario error ${scenario.errorCode}`,
        },
      });
    }

    switch (endpoint) {
      case "providers":
        return jsonResponse(200, providersFor(scenario, region));
      case "discover":
        return jsonResponse(200, discoveryFor(scenario));
      case "sso-discovery":
        return jsonResponse(200, ssoOrgDiscoveryFor(scenario, region));
      case "request-code":
      case "request-binding-code":
        return jsonResponse(200, { status: "sent" });
      case "verify-code":
      case "social-exchange":
        return jsonResponse(200, loginOutcomeFor(scenario));
      case "select-account":
      case "verify-binding":
        return jsonResponse(200, okOutcome());
      default:
        break;
    }
    if (path === "/api/auth/signup") return jsonResponse(200, okOutcome());
    const handoff = /^\/api\/auth\/qr-login\/handoffs\/[A-Za-z0-9_-]+\/(claim|poll)$/.exec(path);
    if (handoff) {
      const expiresAt = new Date(Date.now() + 120_000).toISOString();
      return jsonResponse(200, handoff[1] === "claim" ? { status: "claimed", expiresAt } : { status: "pending", expiresAt });
    }
    if (path === "/api/auth/refresh") {
      return jsonResponse(200, {
        accessToken: fakeValue("access"),
        refreshToken: fakeValue("refresh"),
        membership: MEMBER_PRIMARY,
      });
    }
    if (path === "/api/me") {
      return jsonResponse(200, {
        membership: MEMBER_PRIMARY,
        passportId: fakeValue("passport"),
        identities: [MEMBER_PRIMARY, MEMBER_ORG],
      });
    }
    if (path === "/api/auth/logout") {
      return jsonResponse(200, { status: "ok" });
    }
    return jsonResponse(404, {
      error: { code: "AUTH_REQUEST_FAILED", message: `scenario fetch 未覆盖端点 ${path}` },
    });
  };
}

export function createMalformedResponseFetch(
  endpoint: LoginScenarioErrorEndpoint,
  opts: { region: AuthRegion },
): AuthFetch {
  const base = createScenarioFetch("providers:both", opts);
  return async (input, init) => {
    const path = new URL(input).pathname;
    if (endpointOf(path) === endpoint) {
      return jsonResponse(200, { totally: "unexpected-shape" });
    }
    return base(input, init);
  };
}

export function resolveLoginScenarioFetch(input: {
  devModeActive: boolean;
  scenario: string | undefined | null;
  region: AuthRegion;
}): AuthFetch | null {
  if (!input.devModeActive) return null;
  const scenario = input.scenario?.trim();
  if (!scenario) return null;
  if (scenario === CINDY_LOGIN_FIXTURE_SENTINEL) return null;
  return createScenarioFetch(scenario, { region: input.region });
}
