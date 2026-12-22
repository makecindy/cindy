import { z } from "zod";

export const authRegionSchema = z.enum(["cn", "global"]);
export type AuthRegion = z.infer<typeof authRegionSchema>;

export const socialProviderSchema = z.enum(["apple", "google", "wechat"]);
export type SocialProvider = z.infer<typeof socialProviderSchema>;

export const orgSplashFitModeSchema = z.enum(["cover", "contain"]);
export type OrgSplashFitMode = z.infer<typeof orgSplashFitModeSchema>;

export const orgSplashStatusBarStyleSchema = z.enum(["dark", "light"]);
export type OrgSplashStatusBarStyle = z.infer<typeof orgSplashStatusBarStyleSchema>;

export const orgSplashPlatformSlotSchema = z.object({
  lightUrl: z.string().nullable().default(null),
  darkUrl: z.string().nullable().default(null),
  bgLight: z.string().nullable().default(null),
  bgDark: z.string().nullable().default(null),
});
export type OrgSplashPlatformSlot = z.infer<typeof orgSplashPlatformSlotSchema>;

export const orgSplashMobileSlotSchema = orgSplashPlatformSlotSchema.extend({
  statusBarLight: orgSplashStatusBarStyleSchema.nullable().default(null),
  statusBarDark: orgSplashStatusBarStyleSchema.nullable().default(null),
});
export type OrgSplashMobileSlot = z.infer<typeof orgSplashMobileSlotSchema>;

export const orgSplashConfigSchema = z.object({
  version: z.number().int().nonnegative(),
  fitMode: orgSplashFitModeSchema.catch("cover"),
  desktop: orgSplashPlatformSlotSchema,
  mobile: orgSplashMobileSlotSchema,
  tablet: orgSplashPlatformSlotSchema,
});
export type OrgSplashConfig = z.infer<typeof orgSplashConfigSchema>;

export const membershipSchema = z.object({
  tapdbChargeAlias: z.string().optional(),
  tapdbUsageAlias: z.string().optional(),
  id: z.string().min(1),
  passportId: z.string().min(1).optional(),
  kind: z.enum(["personal", "org"]),
  role: z.enum(["owner", "admin", "member"]),
  displayName: z.string(),
  avatarUrl: z.string().nullable().optional(),
  email: z.string().nullable(),
  orgId: z.string().nullable(),
  orgName: z.string().nullable(),
  enterpriseName: z.string().nullable().optional(),
  department: z.string().nullable().optional(),
  departmentPath: z.array(z.string()).nullable().optional(),
  orgLogoUrl: z.string().nullable().optional(),
  orgSplash: orgSplashConfigSchema.nullable().catch(null).optional(),
});
export type AuthMembership = z.infer<typeof membershipSchema>;

export const captchaRequiredActionSchema = z.enum([
  "email_request_code",
  "phone_request_code",
]);
export type CaptchaRequiredAction = z.infer<typeof captchaRequiredActionSchema>;

export const captchaConfigSchema = z.object({
  provider: z.literal("turnstile"),
  siteKey: z.string().min(1),
  requiredFor: z
    .array(z.string())
    .transform((actions) =>
      actions.filter(
        (action): action is CaptchaRequiredAction =>
          captchaRequiredActionSchema.safeParse(action).success,
      ),
    ),
});
export type CaptchaConfig = z.infer<typeof captchaConfigSchema>;

export const CAPTCHA_CHALLENGE_PAGE_PATH = "/captcha/turnstile";

export const providerConfigSchema = z.object({
  region: authRegionSchema,
  attribution: z.enum(["phone", "email"]),
  email: z.boolean(),
  phone: z.boolean(),
  social: z.array(socialProviderSchema),
  captcha: captchaConfigSchema.optional(),
});
export type ProviderConfig = z.infer<typeof providerConfigSchema>;

export const ssoOrgConnectionSchema = z.object({
  connectionId: z.string().min(1),
  protocol: z.enum(["oidc", "saml", "cas"]),
  connectionName: z.string(),
});
export type SsoOrgConnection = z.infer<typeof ssoOrgConnectionSchema>;

export const ssoOrgDiscoverySchema = z.object({
  region: authRegionSchema,
  orgName: z.string(),
  connections: z.array(ssoOrgConnectionSchema),
});
export type SsoOrgDiscovery = z.infer<typeof ssoOrgDiscoverySchema>;

export const loginMethodSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("email_code") }),
  z.object({
    type: z.literal("sso"),
    connectionId: z.string().min(1),
    protocol: z.enum(["oidc", "saml", "cas"]),
    orgName: z.string(),
    connectionName: z.string(),
    ssoRequired: z.boolean(),
  }),
]);
export type LoginMethod = z.infer<typeof loginMethodSchema>;

const knownLoginMethodTypes = new Set(["email_code", "sso"]);

export function recognizeLoginMethods(items: readonly unknown[]): LoginMethod[] {
  return items.flatMap((item) => {
    if (
      typeof item === "object" &&
      item !== null &&
      "type" in item &&
      typeof item.type === "string" &&
      item.type.length > 0 &&
      !knownLoginMethodTypes.has(item.type)
    ) {
      return [];
    }
    return [loginMethodSchema.parse(item)];
  });
}

export function ssoOrgDiscoveryToMethods(
  discovery: SsoOrgDiscovery,
): LoginMethod[] {
  return discovery.connections.map((connection) => ({
    type: "sso" as const,
    connectionId: connection.connectionId,
    protocol: connection.protocol,
    orgName: discovery.orgName,
    connectionName: connection.connectionName,
    ssoRequired: false,
  }));
}

export type SsoLoginMethod = Extract<LoginMethod, { type: "sso" }>;

export function soleLoginMethod(
  methods: readonly LoginMethod[],
): LoginMethod | null {
  return methods.length === 1 ? (methods[0] ?? null) : null;
}

export function soleAutoStartSsoMethod(
  methods: readonly LoginMethod[],
): SsoLoginMethod | null {
  const sole = soleLoginMethod(methods);
  return sole?.type === "sso" ? sole : null;
}

export const tokenPairSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  membership: membershipSchema,
});
export type AuthTokenPair = z.infer<typeof tokenPairSchema>;

export const accountTokenPairSchema = z.object({
  accountToken: z.string().min(1),
  accountRefreshToken: z.string().min(1),
});
export type AccountTokenPair = z.infer<typeof accountTokenPairSchema>;

const optionalAccountTokenFields = {
  accountToken: z.string().min(1).optional(),
  accountRefreshToken: z.string().min(1).optional(),
  accountDeletionRestored: z.literal(true).optional(),
};

const okOutcomeSchema = tokenPairSchema.extend({
  status: z.literal("ok"),
  ...optionalAccountTokenFields,
});
const selectAccountOutcomeSchema = z.object({
  status: z.literal("select_account"),
  loginTicket: z.string().min(1),
  accounts: z.array(membershipSchema).min(1),
  ...optionalAccountTokenFields,
});
const bindingRequiredOutcomeSchema = z.object({
  status: z.literal("binding_required"),
  bindType: z.enum(["phone", "email"]),
  bindTicket: z.string().min(1),
});
const ssoVerificationRequiredOutcomeSchema = z.object({
  status: z.literal("sso_verification_required"),
  verificationTicket: z.string().min(1),
  channel: z.enum(["email", "sms"]),
  targetMasked: z.string().min(1),
});
const signupRequiredOutcomeSchema = z.object({
  status: z.literal("signup_required"),
  signupTicket: z.string().min(1),
  channel: z.string().min(1).max(32),
  targetMasked: z.string().min(1).optional(),
});
export const loginOutcomeSchema = z
  .discriminatedUnion("status", [
    okOutcomeSchema,
    selectAccountOutcomeSchema,
    bindingRequiredOutcomeSchema,
    ssoVerificationRequiredOutcomeSchema,
    signupRequiredOutcomeSchema,
  ])
  .superRefine((outcome, ctx) => {
    if (outcome.status !== "ok" && outcome.status !== "select_account") return;
    if (
      Boolean(outcome.accountToken) !== Boolean(outcome.accountRefreshToken)
    ) {
      ctx.addIssue({
        code: "custom",
        message:
          "accountToken and accountRefreshToken must be returned together",
      });
    }
  });
export type LoginOutcome = z.infer<typeof loginOutcomeSchema>;
export type AuthSuccess = z.infer<typeof okOutcomeSchema>;
export type SignupRequiredOutcome = z.infer<typeof signupRequiredOutcomeSchema>;

export const SIGNUP_CONFIRMATION_CAPABILITY = "signup_confirmation_v1";

const qrRegionSchema = authRegionSchema;
const qrExpiresAtSchema = z.string().min(1);

export const qrLoginHandoffCreatedSchema = z.object({
  handoffId: z.string().min(1),
  scanToken: z.string().min(1),
  expiresAt: qrExpiresAtSchema,
  region: qrRegionSchema,
});
export type QrLoginHandoffCreated = z.infer<typeof qrLoginHandoffCreatedSchema>;

export const qrRequesterInfoSchema = z.object({
  clientType: z.enum(["desktop", "mobile", "web"]),
  deviceName: z.string().optional(),
  platform: z.string().optional(),
});
export type QrRequesterInfo = z.infer<typeof qrRequesterInfoSchema>;

export const qrLoginPollSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending"), expiresAt: qrExpiresAtSchema }),
  z.object({ status: z.literal("denied") }),
  z.object({ status: z.literal("expired") }),
  z.object({ status: z.literal("approved"), outcome: loginOutcomeSchema }),
]);
export type QrLoginPoll = z.infer<typeof qrLoginPollSchema>;

export const qrHandoffStateSchema = z.union([
  z.object({
    status: z.enum(["pending", "claimed", "approved", "denied"]),
    expiresAt: qrExpiresAtSchema,
    requester: qrRequesterInfoSchema.optional(),
  }),
  z.object({ status: z.literal("expired") }),
]);
export type QrHandoffState = z.infer<typeof qrHandoffStateSchema>;

export const accountMembershipSchema = membershipSchema.extend({
  orgSlug: z.string().nullable(),
});
export type AccountMembership = z.infer<typeof accountMembershipSchema>;

export const meResponseSchema = z.object({
  membership: membershipSchema.extend({
    companyTokenReporting: z.object({ participating: z.boolean(), models: z.array(z.string()), orgRevision: z.number().int().nonnegative(), memberRevision: z.number().int().nonnegative() }).optional().catch(undefined),
  }),
  passportId: z.string().min(1),
  identities: z.array(membershipSchema),
});
export type AuthMe = z.infer<typeof meResponseSchema>;

export const accountDeletionAvailabilitySchema = z.object({
  available: z.boolean(),
  verification: z
    .object({
      channel: z.enum(["email", "sms"]),
      maskedTarget: z.string().min(1),
    })
    .optional(),
  manualAppleRevocationRequired: z.boolean(),
});
export type AccountDeletionAvailability = z.infer<
  typeof accountDeletionAvailabilitySchema
>;

export const accountDeletionChallengeSchema = z.object({
  challengeId: z.string().min(1),
  receiptToken: z.string().min(1),
  channel: z.enum(["email", "sms"]),
  maskedTarget: z.string().min(1),
  expiresAt: z.string().datetime(),
});
export type AccountDeletionChallenge = z.infer<
  typeof accountDeletionChallengeSchema
>;

export const accountDeletionStatusSchema = z.object({
  status: z.enum(["pending", "processing", "completed", "cancelled"]),
  requestedAt: z.string().datetime(),
  deleteAfter: z.string().datetime(),
  processingAt: z.string().datetime().optional(),
  completedAt: z.string().datetime().optional(),
  cancelledAt: z.string().datetime().optional(),
});
export type AccountDeletionStatus = z.infer<
  typeof accountDeletionStatusSchema
>;

export const accountContactSchema = z.object({
  id: z.string().min(1).optional(),
  type: z.enum(["email", "phone"]),
  value: z.string().min(1),
  verifiedAt: z.string(),
  changeable: z.boolean().optional(),
});
export type AccountContact = z.infer<typeof accountContactSchema>;

export const accountIdentitiesSchema = z.object({
  contacts: z.array(accountContactSchema),
});

export const contactChangeCodeSentSchema = z.object({
  status: z.literal("sent"),
  channel: z.enum(["email", "sms"]),
  maskedTarget: z.string().min(1),
});
export type ContactChangeCodeSent = z.infer<typeof contactChangeCodeSentSchema>;

export const contactChangeTicketSchema = z.object({
  changeTicket: z.string().min(1),
  type: z.enum(["email", "phone"]),
  expiresAt: z.string().datetime(),
});
export type ContactChangeTicket = z.infer<typeof contactChangeTicketSchema>;

export const contactChangeConfirmedSchema = z.object({
  status: z.literal("ok"),
  contact: accountContactSchema,
});

export type ContactChangeTarget =
  | { type: "phone"; phone: string }
  | { type: "email"; email: string };

export const desktopAuthorizationPollSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.literal("ok"), code: z.string().min(1) }),
  z.object({ status: z.literal("error"), error: z.string().min(1) }),
  z.object({ status: z.literal("expired") }),
]);
export type DesktopAuthorizationPoll = z.infer<
  typeof desktopAuthorizationPollSchema
>;

export type AuthClientType = "desktop" | "mobile" | "web";
export type VerificationKind = "email" | "phone";
export type SsoVerificationChannel = "email" | "sms";

export function captchaRequiredActionForVerificationKind(
  kind: VerificationKind,
): CaptchaRequiredAction {
  return kind === "email" ? "email_request_code" : "phone_request_code";
}

export type AuthFlowState =
  | { step: "identifier"; providers: ProviderConfig }
  | {
      step: "realm-confirmation";
      targetRegion: AuthRegion;
      email?: string;
      personalLoginAvailable?: boolean;
      providers: ProviderConfig;
      methods: LoginMethod[];
    }
  | { step: "method-choice"; email: string; methods: LoginMethod[] }
  | { step: "verification-code"; kind: VerificationKind; identifier: string }
  | { step: "browser-redirect"; label: string }
  | { step: "account-selection"; accounts: AuthMembership[] }
  | {
      step: "sso-verification";
      channel: SsoVerificationChannel;
      targetMasked: string;
      codeRequested: boolean;
    }
  | {
      step: "binding";
      bindType: VerificationKind;
      codeRequested: boolean;
      contact?: string;
    }
  | { step: "completed"; membership: AuthMembership }
  | { step: "signup-confirmation"; channel: string; targetMasked?: string }
  | { step: "qr-region-switch"; targetRegion: AuthRegion }
  | { step: "qr-waiting"; expiresAt: string }
  | {
      step: "error";
      code: string;
      recoverTo: Exclude<AuthFlowState["step"], "error">;
    };

export type AuthFlowAction =
  | { type: "providers-loaded"; providers: ProviderConfig }
  | {
      type: "realm-switch-required";
      targetRegion: AuthRegion;
      email?: string;
      personalLoginAvailable?: boolean;
      providers: ProviderConfig;
      methods: LoginMethod[];
    }
  | { type: "discovery-loaded"; email: string; methods: LoginMethod[] }
  | { type: "code-requested"; kind: VerificationKind; identifier: string }
  | { type: "browser-started"; label: string }
  | { type: "outcome"; outcome: LoginOutcome }
  | {
      type: "sso-verification-code-requested";
      channel: SsoVerificationChannel;
      targetMasked: string;
    }
  | {
      type: "binding-code-requested";
      bindType: VerificationKind;
      contact: string;
    }
  | { type: "qr-region-switch-required"; targetRegion: AuthRegion }
  | { type: "qr-waiting"; expiresAt: string }
  | {
      type: "failed";
      code: string;
      recoverTo: Exclude<AuthFlowState["step"], "error">;
    };

export function reduceAuthFlow(
  _state: AuthFlowState | null,
  action: AuthFlowAction,
): AuthFlowState {
  switch (action.type) {
    case "providers-loaded":
      return { step: "identifier", providers: action.providers };
    case "realm-switch-required":
      return {
        step: "realm-confirmation",
        targetRegion: action.targetRegion,
        ...(action.email !== undefined ? { email: action.email } : {}),
        ...(action.personalLoginAvailable ? { personalLoginAvailable: true } : {}),
        providers: action.providers,
        methods: action.methods,
      };
    case "discovery-loaded":
      return {
        step: "method-choice",
        email: action.email,
        methods: action.methods,
      };
    case "code-requested":
      return {
        step: "verification-code",
        kind: action.kind,
        identifier: action.identifier,
      };
    case "browser-started":
      return { step: "browser-redirect", label: action.label };
    case "binding-code-requested":
      return {
        step: "binding",
        bindType: action.bindType,
        codeRequested: true,
        contact: action.contact,
      };
    case "sso-verification-code-requested":
      return {
        step: "sso-verification",
        channel: action.channel,
        targetMasked: action.targetMasked,
        codeRequested: true,
      };
    case "qr-region-switch-required":
      return { step: "qr-region-switch", targetRegion: action.targetRegion };
    case "qr-waiting":
      return { step: "qr-waiting", expiresAt: action.expiresAt };
    case "failed":
      return { step: "error", code: action.code, recoverTo: action.recoverTo };
    case "outcome":
      if (action.outcome.status === "ok") {
        return { step: "completed", membership: action.outcome.membership };
      }
      if (action.outcome.status === "select_account") {
        return { step: "account-selection", accounts: action.outcome.accounts };
      }
      if (action.outcome.status === "sso_verification_required") {
        return {
          step: "sso-verification",
          channel: action.outcome.channel,
          targetMasked: action.outcome.targetMasked,
          codeRequested: false,
        };
      }
      if (action.outcome.status === "signup_required") {
        return {
          step: "signup-confirmation",
          channel: action.outcome.channel,
          ...(action.outcome.targetMasked
            ? { targetMasked: action.outcome.targetMasked }
            : {}),
        };
      }
      return {
        step: "binding",
        bindType: action.outcome.bindType,
        codeRequested: false,
      };
  }
}
